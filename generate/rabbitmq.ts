// RabbitMQ publishes no schema. Its cuttlefish schemas are what it checks rabbitmq.conf against.
import path from 'node:path';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator, type Output } from '../lib/generator.ts';
import { document, escapeRegExp } from '../lib/shape.ts';
import { children, matches, type Node, parse } from '../lib/source.ts';
import { githubReleases, semverVersioning } from '../lib/versions.ts';

const REPOSITORY = 'rabbitmq/rabbitmq-server';
const FILES = /^deps\/[^/]+\/priv\/schema\/[^/]+\.(schema|partial)$/;

// Erlang terms, read from the syntax tree. A tuple is { tuple }, a list an array, a "string" { string }, a binary
// `<<"text">>` its string, an atom its name and a number a number.
type Term = string | number | Term[] | { tuple: Term[] } | { string: string };

const isTuple = (term: Term): term is { tuple: Term[] } => typeof term === 'object' && 'tuple' in term;
const isText = (term: Term): term is { string: string } => typeof term === 'object' && 'string' in term;
const isList = (term: Term): term is Term[] => Array.isArray(term);

function tupleOf(term: Term): Term[] {
  if (!isTuple(term)) throw new Error(`Not a tuple: ${JSON.stringify(term)}`);
  return term.tuple;
}
function textOf(term: Term): string {
  if (!isText(term)) throw new Error(`Not a string: ${JSON.stringify(term)}`);
  return term.string;
}

// `\n`, or a character code in octal: string and quoted atom tokens keep their escapes.
const ESCAPE = /\\(\d{1,3}|[\s\S])/g;

const unquote = (text: string) =>
  text.slice(1, -1).replace(ESCAPE, (_, c: string) => {
    if (/^\d/.test(c)) return String.fromCharCode(Number.parseInt(c, 8));
    return ({ n: '\n', t: '\t' } as Record<string, string>)[c] ?? c;
  });

// `1_000`, `1.5e3` or `16#ff`.
function number(text: string): number {
  const [digits, base] = text.replaceAll('_', '').split('#').reverse();
  return base ? Number.parseInt(digits, Number(base)) : Number(digits);
}

// The terms inside a tuple, list or binary; comments between them are not terms.
const items = (node: Node): Term[] => children(node).map(term);

function term(node: Node): Term {
  switch (node.type) {
    case 'tuple':
      return { tuple: items(node) };
    case 'list':
      return items(node);
    case 'string':
      return { string: unquote(node.text) };
    // Adjacent strings, `"a" "b"`, are one.
    case 'concatables':
      return { string: items(node).map(textOf).join('') };
    case 'atom':
      return node.text.startsWith("'") ? unquote(node.text) : node.text;
    case 'integer':
    case 'float':
      return number(node.text);
    case 'unary_op_expr': {
      const [operator, operand] = node.children;
      if (operator?.type === '-' && operand && ['integer', 'float'].includes(operand.type))
        return -(term(operand) as number);
      break;
    }
    case 'binary': {
      const [element] = children(node);
      const inner = element?.childForFieldName('element');
      if (node.namedChildCount === 1 && inner) return term(inner);
      break;
    }
  }
  throw new Error(`Cannot read term: ${node.text.slice(0, 60)}`);
}

// The `%` lines that end a text.
const TRAILING_COMMENT = /(?:^%.*\n)*(?![\s\S])/m;
// A section banner, an editor's mode line or a licence header.
const HEADER = /^\s*([=-]{3,}|vim:|-\*-)|Mozilla Public/;

// The comment block right above a mapping: its `@doc` if it has one, without the Erlang examples. A file's header
// and a section banner say nothing about the one key below them.
function comment(before: string): string {
  const block = before.match(TRAILING_COMMENT)?.[0] ?? '';
  let lines = block
    .split('\n')
    .filter(Boolean)
    .map(line => line.replace(/^%+ ?/, ''));
  const doc = lines.findIndex(line => line.startsWith('@doc'));
  if (doc >= 0) lines = lines.slice(doc);
  else if (block.length === before.length || lines.some(line => HEADER.test(line))) return '';
  // An example starts with `{` or `[`.
  const example = lines.findIndex(line => /^\s*[{[]/.test(line));
  if (example >= 0) lines = lines.slice(0, example);
  return lines
    .map(line => line.replace(/^@doc\s*/, '').replace(/^@see\s+/, 'See '))
    .join('\n')
    .trim();
}

// The file's `{mapping, …}` and `{include_partial, …}` forms.
const DECLARATION = '(source_file (tuple . (atom) @kind (#match? @kind "^(mapping|include_partial)$")) @form)';

// One `{mapping, "key", "setting", [options]}`.
interface Mapping {
  key: string;
  options: Term[];
  description: string;
}

// `{include_partial, Name, {partial, "x"}, [{prefix, "a"}, …]}`: the partial's mappings under the prefix.
async function included([name, list]: Term[], partials: Map<string, string>): Promise<Mapping[]> {
  const settings = Object.fromEntries(
    (list as Term[]).map(entry => {
      const [option, value] = tupleOf(entry);
      return [option as string, isText(value) ? value.string : (value as string)];
    }),
  );
  const partialName = textOf(tupleOf(name)[1]);
  const partial = partials.get(partialName);
  if (!partial) throw new Error(`Unknown partial: ${partialName}`);
  const found: Mapping[] = [];
  // The prefix alone then takes the one word that turns the listener or feature off.
  if (settings.disable_with) {
    const datatype = { tuple: ['datatype', { tuple: ['enum', [settings.disable_with]] }] };
    found.push({ key: settings.prefix, options: [datatype], description: '' });
  }
  for (const mapping of await mappings(partial, partials))
    found.push({ ...mapping, key: `${settings.prefix}.${mapping.key}` });
  return found;
}

// The mappings of one file, with the partials it includes.
async function mappings(text: string, partials: Map<string, string>): Promise<Mapping[]> {
  const root = await parse('erlang', text);
  if (root.hasError) {
    const [error] = root.descendantsOfType('ERROR');
    throw new Error(`Cannot parse cuttlefish schema at ${error?.text.slice(0, 60) ?? 'a missing token'}`);
  }
  const found: Mapping[] = [];
  for (const { form } of matches(root, DECLARATION)) {
    const [kind, ...rest] = tupleOf(term(form));
    if (kind === 'mapping') {
      const [key, , options] = rest;
      found.push({
        key: textOf(key),
        options: options as Term[],
        description: comment(text.slice(0, form.startIndex)),
      });
    } else found.push(...(await included(rest, partials)));
  }
  return found;
}

const BOUNDS: Record<string, string> = {
  min: 'minimum',
  max: 'maximum',
  gt: 'exclusiveMinimum',
  lt: 'exclusiveMaximum',
};
function bounds(constraints: Term): Schema {
  if (constraints === 'positive') return { minimum: 1 };
  if (constraints === 'non_negative') return { minimum: 0 };
  return Object.assign(
    {},
    ...(constraints as Term[]).map(constraint => {
      if (constraint === 'positive' || constraint === 'non_negative') return bounds(constraint);
      const [name, value] = isTuple(constraint) ? constraint.tuple : [];
      if (typeof name !== 'string' || !BOUNDS[name]) throw new Error(`Unknown constraint: ${name ?? constraint}`);
      return { [BOUNDS[name]]: value };
    }),
  );
}
// Datatypes named by an atom. `true` and `false` are atoms like any other.
const SIMPLE_TYPES: Record<string, Schema> = {
  integer: { type: 'integer' },
  byte: { type: 'integer', minimum: 0, maximum: 255 },
  float: { type: 'number' },
  boolean: { type: 'boolean' },
  flag: { type: 'string', enum: ['on', 'off'] },
  bytesize: { type: ['integer', 'string'] },
  atom: { type: ['string', 'boolean'] },
};
const TEXT_TYPES = ['string', 'binary', 'file', 'ip', 'domain_socket', 'tagged_string', 'tagged_binary'];

function namedType(type: string): Schema {
  if (Object.hasOwn(SIMPLE_TYPES, type)) return structuredClone(SIMPLE_TYPES[type]);
  if (TEXT_TYPES.includes(type)) return { type: 'string' };
  throw new Error(`Unknown datatype: ${type}`);
}

// `{enum, [a, b]}`; `true` and `false` among the words may also be booleans.
function enumType(words: Term[]): Schema {
  const values = words.map(String);
  const booleans = values.filter(value => value === 'true' || value === 'false').map(value => value === 'true');
  if (!booleans.length) return { type: 'string', enum: values };
  return { type: ['string', 'boolean'], enum: [...values, ...booleans] };
}

// A datatype is an atom, such as `integer`, or a tuple such as `{enum, […]}` or `{integer, […constraints]}`.
function datatype(type: Term): Schema {
  if (typeof type === 'string') return namedType(type);
  const [kind, argument] = tupleOf(type);
  if (kind === 'enum') return enumType(argument as Term[]);
  if (kind === 'atom') return { type: 'string', enum: [argument] };
  if (kind === 'integer') return { type: 'integer', ...bounds(argument) };
  if (kind === 'float') return { type: 'number', ...bounds(argument) };
  if (kind === 'duration') return { type: ['integer', 'string'] };
  if (kind === 'list') return { type: 'string' };
  throw new Error(`Unknown datatype: ${kind}`);
}
// A value that any of the types takes.
function union(schemas: Schema[]): Schema {
  if (schemas.length === 1) return schemas[0];
  // Beside free text, listed words add nothing.
  if (schemas.some(s => [s.type].flat().includes('string') && !s.enum)) {
    const types = [...new Set(schemas.flatMap(s => s.type))];
    const limits = Object.assign({}, ...schemas.map(({ type: _type, enum: _enum, ...rest }) => rest));
    return { type: types.length > 1 ? types : types[0], ...limits };
  }
  return { anyOf: schemas };
}

// Validators whose whole rule JSON Schema can say. The others look at the node's files or parse text.
const VALIDATORS: Record<string, Schema> = {
  non_negative_integer: { minimum: 0 },
  non_zero_positive_integer: { minimum: 1 },
  port: { minimum: 1, maximum: 65534 },
  max_message_size: { minimum: 1, maximum: 536870912 },
  mirroring_sync_batch_size: { minimum: 1, maximum: 1000000 },
  connection_close_timeout: { maximum: 5000 },
  positive_16_bit_unsigned_integer: { minimum: 1, maximum: 65535 },
  positive_32_bit_unsigned_integer: { minimum: 1, maximum: 4294967295 },
  https_uri: { pattern: '^https://' },
  valid_regex: { minLength: 1 },
};

// The values of every `{name, Value}` option of a mapping.
const optionValues = (options: Term[], name: string): Term[] =>
  options.filter(option => isTuple(option) && option.tuple[0] === name).map(option => tupleOf(option)[1]);

// The default of a term as the JSON view writes it: a "string", a list of one string, a number or an atom.
function plainDefault(value: Term): string | number | undefined {
  if (isText(value)) return value.string;
  if (!isList(value)) return value as string | number;
  const oneString = value.every(isText) && value.length === 1;
  return oneString ? textOf(value[0]) : undefined;
}

function defaultValue(options: Term[], schema: Schema): string | number | boolean | undefined {
  const [written] = optionValues(options, 'default');
  if (written === undefined) return;
  const value = plainDefault(written);
  const types = [schema, ...(schema.anyOf || [])].flatMap(s => s.type);
  if ((value === 'true' || value === 'false') && types.includes('boolean')) return value === 'true';
  return value;
}

function property({ options, description }: Mapping): Schema {
  const [type] = optionValues(options, 'datatype');
  // Without a datatype cuttlefish takes a string.
  const types = type === undefined ? ['string'] : [type].flat();
  const validators = optionValues(options, 'validators').flat();
  const limits = Object.assign({}, ...validators.map(name => isText(name) && VALIDATORS[name.string]));
  // A list of words needs no limits.
  const limited = types.map(datatype).map(s => (s.enum ? s : { ...s, ...limits }));
  const schema = union(limited);
  const value = defaultValue(options, schema);
  return { ...schema, ...(description && { description }), ...(value !== undefined && { default: value }) };
}

// One part of a key, where `\.` is a dot inside a name.
const PART = '(?:[^.\\\\]|\\\\.)+';
// Whether a key has a part the user names, such as `$name`.
const variable = (key: string) => key.split('.').some(part => part.startsWith('$'));

// A key with `$` parts as a pattern.
function keyPattern(key: string, literals: string[]): string {
  const parts = key.split('.').map(part => (part.startsWith('$') ? PART : escapeRegExp(part)));
  const pattern = `^${parts.join('\\.')}$`;
  // A key with its own mapping is not also one of the named ones.
  const own = literals.filter(literal => new RegExp(pattern).test(literal));
  return own.length ? `^(?!(?:${own.map(escapeRegExp).join('|')})$)${pattern.slice(1)}` : pattern;
}

// `sources` are the schema and partial files by path.
export async function convert(sources: Map<string, string>): Promise<Schema> {
  const partials = new Map<string, string>(),
    schemas: string[] = [];
  for (const [file, text] of [...sources].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (file.endsWith('.partial')) partials.set(path.basename(file, '.partial'), text);
    else schemas.push(text);
  }
  const all = new Map<string, Schema>();
  for (const mapping of (await Promise.all(schemas.map(text => mappings(text, partials)))).flat()) {
    const aliases = optionValues(mapping.options, 'alias')
      .slice(0, 1)
      .filter(isText)
      .map(alias => alias.string);
    for (const key of [mapping.key, ...aliases].filter(Boolean)) all.set(key, property(mapping));
  }
  const keys = [...all.keys()].sort();
  const literals = keys.filter(key => !variable(key));
  return document({
    title: 'rabbitmq.conf',
    properties: Object.fromEntries(literals.map(key => [key, all.get(key)])),
    patternProperties: Object.fromEntries(keys.filter(variable).map(key => [keyPattern(key, literals), all.get(key)])),
    additionalProperties: false,
  });
}

// Keys any release has, whether as a name or under a pattern.
const EXPECTED = ['listeners.tcp.default', 'default_user', 'ssl_options.verify', 'management.tcp.port'];

function incomplete({ schemas: { rabbitmq } }: Output): string[] {
  const keys = Object.keys(rabbitmq.properties).length;
  const patterns = Object.keys(rabbitmq.patternProperties);
  const accepts = (key: string) =>
    key in rabbitmq.properties || patterns.some(pattern => new RegExp(pattern).test(key));
  return keys < 400 || patterns.length < 60 || !EXPECTED.every(accepts)
    ? [`${keys} keys, ${patterns.length} patterns`]
    : [];
}

const generator = defineGenerator({
  app: 'rabbitmq',
  repository: REPOSITORY,
  versions: githubReleases(REPOSITORY, { versioning: semverVersioning }),
  sources: {},
  async convert(_, context) {
    return { schemas: { rabbitmq: await convert(await context.tree(FILES)) } };
  },
  expect: incomplete,
  source: context => `https://github.com/${REPOSITORY}/tree/${context.ref}/deps`,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
