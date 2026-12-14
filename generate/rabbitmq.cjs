// RabbitMQ publishes no schema. Its cuttlefish schemas are what it checks rabbitmq.conf against.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, emit } = require('../lib/emit.ts');
const { github, download } = require('../lib/upstream.ts');
const { choose } = require('../lib/versions.ts');
const { parse, matches } = require('../lib/source.ts');

const REPOSITORY = 'rabbitmq/rabbitmq-server';
const FILES = /^deps\/[^/]+\/priv\/schema\/[^/]+\.(schema|partial)$/;

// Erlang terms, read from the syntax tree. A tuple is { tuple }, a list an array, a "string" { string }, a binary
// `<<"text">>` its string, an atom its name and a number a number.
// `\n`, or a character code in octal: string and quoted atom tokens keep their escapes.
const ESCAPE = /\\(\d{1,3}|[\s\S])/g;

const unquote = text =>
  text.slice(1, -1).replace(ESCAPE, (_, c) => {
    if (/^\d/.test(c)) return String.fromCharCode(parseInt(c, 8));
    return { n: '\n', t: '\t' }[c] ?? c;
  });

// `1_000`, `1.5e3` or `16#ff`.
function number(text) {
  const [digits, base] = text.replaceAll('_', '').split('#').reverse();
  return base ? Number.parseInt(digits, Number(base)) : Number(digits);
}

// The terms inside a tuple, list or binary; comments between them are not terms.
const items = node => node.namedChildren.filter(child => child.type !== 'comment').map(term);

function term(node) {
  switch (node.type) {
    case 'tuple':
      return { tuple: items(node) };
    case 'list':
      return items(node);
    case 'string':
      return { string: unquote(node.text) };
    // Adjacent strings, `"a" "b"`, are one.
    case 'concatables':
      return {
        string: items(node)
          .map(part => part.string)
          .join(''),
      };
    case 'atom':
      return node.text.startsWith("'") ? unquote(node.text) : node.text;
    case 'integer':
    case 'float':
      return number(node.text);
    case 'unary_op_expr': {
      const [operator, operand] = node.children;
      if (operator.type === '-' && ['integer', 'float'].includes(operand.type)) return -term(operand);
      break;
    }
    case 'binary': {
      const [element] = node.namedChildren;
      if (node.namedChildCount === 1) return term(element.childForFieldName('element'));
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
function comment(before) {
  const block = before.match(TRAILING_COMMENT)[0];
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

// `{include_partial, Name, {partial, "x"}, [{prefix, "a"}, …]}`: the partial's mappings under the prefix.
async function included(rest, partials) {
  const [
    {
      tuple: [, name],
    },
    list,
  ] = rest;
  const settings = Object.fromEntries(list.map(({ tuple: [option, value] }) => [option, value.string ?? value]));
  const partial = partials.get(name.string);
  if (!partial) throw new Error(`Unknown partial: ${name.string}`);
  const found = [];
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
async function mappings(text, partials) {
  const root = await parse('erlang', text);
  if (root.hasError) {
    const [error] = root.descendantsOfType('ERROR');
    throw new Error(`Cannot parse cuttlefish schema at ${error?.text.slice(0, 60) ?? 'a missing token'}`);
  }
  const found = [];
  for (const { form } of matches(root, DECLARATION)) {
    const [kind, ...rest] = term(form).tuple;
    if (kind === 'mapping') {
      const [key, , options] = rest;
      found.push({ key: key.string, options, description: comment(text.slice(0, form.startIndex)) });
    } else found.push(...(await included(rest, partials)));
  }
  return found;
}

const BOUNDS = { min: 'minimum', max: 'maximum', gt: 'exclusiveMinimum', lt: 'exclusiveMaximum' };
function bounds(constraints) {
  if (constraints === 'positive') return { minimum: 1 };
  if (constraints === 'non_negative') return { minimum: 0 };
  return Object.assign(
    {},
    ...constraints.map(constraint => {
      if (constraint === 'positive' || constraint === 'non_negative') return bounds(constraint);
      const [name, value] = constraint.tuple || [];
      if (!BOUNDS[name]) throw new Error(`Unknown constraint: ${name ?? constraint}`);
      return { [BOUNDS[name]]: value };
    }),
  );
}
// Datatypes named by an atom. `true` and `false` are atoms like any other.
const SIMPLE_TYPES = {
  integer: { type: 'integer' },
  byte: { type: 'integer', minimum: 0, maximum: 255 },
  float: { type: 'number' },
  boolean: { type: 'boolean' },
  flag: { type: 'string', enum: ['on', 'off'] },
  bytesize: { type: ['integer', 'string'] },
  atom: { type: ['string', 'boolean'] },
};
const TEXT_TYPES = ['string', 'binary', 'file', 'ip', 'domain_socket', 'tagged_string', 'tagged_binary'];

function namedType(type) {
  if (Object.hasOwn(SIMPLE_TYPES, type)) return structuredClone(SIMPLE_TYPES[type]);
  if (TEXT_TYPES.includes(type)) return { type: 'string' };
  throw new Error(`Unknown datatype: ${type}`);
}

// `{enum, [a, b]}`; `true` and `false` among the words may also be booleans.
function enumType(words) {
  const values = words.map(String);
  const booleans = values.filter(value => value === 'true' || value === 'false').map(value => value === 'true');
  if (!booleans.length) return { type: 'string', enum: values };
  return { type: ['string', 'boolean'], enum: [...values, ...booleans] };
}

// A datatype is an atom, such as `integer`, or a tuple such as `{enum, […]}` or `{integer, […constraints]}`.
function datatype(type) {
  if (typeof type === 'string') return namedType(type);
  const [kind, argument] = type.tuple;
  if (kind === 'enum') return enumType(argument);
  if (kind === 'atom') return { type: 'string', enum: [argument] };
  if (kind === 'integer') return { type: 'integer', ...bounds(argument) };
  if (kind === 'float') return { type: 'number', ...bounds(argument) };
  if (kind === 'duration') return { type: ['integer', 'string'] };
  if (kind === 'list') return { type: 'string' };
  throw new Error(`Unknown datatype: ${kind}`);
}
// A value that any of the types takes.
function union(schemas) {
  if (schemas.length === 1) return schemas[0];
  // Beside free text, listed words add nothing.
  if (schemas.some(s => [s.type].flat().includes('string') && !s.enum)) {
    const types = [...new Set(schemas.flatMap(s => s.type))];
    const limits = Object.assign({}, ...schemas.map(({ type, enum: _, ...rest }) => rest));
    return { type: types.length > 1 ? types : types[0], ...limits };
  }
  return { anyOf: schemas };
}

// Validators whose whole rule JSON Schema can say. The others look at the node's files or parse text.
const VALIDATORS = {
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
const optionValues = (options, name) => options.filter(o => o.tuple?.[0] === name).map(o => o.tuple[1]);

// The default of a term as the JSON view writes it: a "string", a list of one string, a number or an atom.
function plainDefault(value) {
  if (value.string !== undefined) return value.string;
  if (!Array.isArray(value)) return value;
  const oneString = value.every(v => v.string !== undefined) && value.length === 1;
  return oneString ? value[0].string : undefined;
}

function defaultValue(options, schema) {
  const [written] = optionValues(options, 'default');
  if (written === undefined) return;
  const value = plainDefault(written);
  const types = [schema, ...(schema.anyOf || [])].flatMap(s => s.type);
  if ((value === 'true' || value === 'false') && types.includes('boolean')) return value === 'true';
  return value;
}

function property({ options, description }) {
  const [type] = optionValues(options, 'datatype');
  // Without a datatype cuttlefish takes a string.
  const types = type === undefined ? ['string'] : [type].flat();
  const validators = optionValues(options, 'validators').flat();
  const limits = Object.assign({}, ...validators.map(name => VALIDATORS[name.string]));
  // A list of words needs no limits.
  const limited = types.map(datatype).map(s => (s.enum ? s : { ...s, ...limits }));
  const schema = union(limited);
  const value = defaultValue(options, schema);
  return { ...schema, ...(description && { description }), ...(value !== undefined && { default: value }) };
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// One part of a key, where `\.` is a dot inside a name.
const PART = '(?:[^.\\\\]|\\\\.)+';
// Whether a key has a part the user names, such as `$name`.
const variable = key => key.split('.').some(part => part.startsWith('$'));

// A key with `$` parts as a pattern.
function keyPattern(key, literals) {
  const parts = key.split('.').map(part => (part.startsWith('$') ? PART : escape(part)));
  const pattern = `^${parts.join('\\.')}$`;
  // A key with its own mapping is not also one of the named ones.
  const own = literals.filter(literal => new RegExp(pattern).test(literal));
  return own.length ? `^(?!(?:${own.map(escape).join('|')})$)${pattern.slice(1)}` : pattern;
}

async function convert(sources) {
  const partials = new Map(),
    schemas = [];
  for (const [file, text] of [...sources].sort()) {
    if (file.endsWith('.partial')) partials.set(path.basename(file, '.partial'), text);
    else schemas.push(text);
  }
  const all = new Map();
  for (const mapping of (await Promise.all(schemas.map(text => mappings(text, partials)))).flat()) {
    const [alias] = optionValues(mapping.options, 'alias').map(value => value.string);
    for (const key of [mapping.key, alias].filter(Boolean)) all.set(key, property(mapping));
  }
  const keys = [...all.keys()].sort();
  const literals = keys.filter(key => !variable(key));
  const properties = Object.fromEntries(literals.map(key => [key, all.get(key)]));
  const patterns = keys.filter(variable).map(key => [keyPattern(key, literals), all.get(key)]);
  return {
    $schema: DIALECT,
    title: 'rabbitmq.conf',
    type: 'object',
    properties,
    patternProperties: Object.fromEntries(patterns),
    additionalProperties: false,
  };
}

// Releases, newest version first.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(release => !release.draft && semver.valid(release.tag_name))
    .map(release => ({
      version: release.tag_name,
      prerelease: release.prerelease || !!semver.prerelease(release.tag_name),
      published: Date.parse(release.published_at),
    }))
    .sort((a, b) => semver.rcompare(a.version, b.version));
}
const recent = async since => choose(await releases(), since, 'RabbitMQ');

async function main(version, out = path.join(__dirname, '../rabbitmq')) {
  version ||= choose(await releases(), Number.POSITIVE_INFINITY, 'RabbitMQ')[0].version;
  const tree = await github(`${REPOSITORY}/git/trees/${version}?recursive=1`);
  if (tree.truncated) throw new Error('Truncated file list');
  const sources = new Map();
  for (const { path: file } of tree.tree.filter(entry => FILES.test(entry.path))) {
    sources.set(file, await download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/${file}`));
  }
  const schema = await convert(sources);
  const count = Object.keys(schema.properties).length,
    patterns = Object.keys(schema.patternProperties).length;
  const expected = ['listeners.tcp.default', 'default_user', 'ssl_options.verify', 'management.tcp.port'];
  const accepts = key =>
    key in schema.properties || Object.keys(schema.patternProperties).some(pattern => new RegExp(pattern).test(key));
  if (count < 400 || patterns < 60 || !expected.every(accepts))
    throw new Error(`Incomplete cuttlefish parse: ${count} keys, ${patterns} patterns`);
  emit(out, {
    schemas: { rabbitmq: schema },
    version,
    source: `https://github.com/${REPOSITORY}/tree/${version}/deps`,
  });
  console.log(`RabbitMQ ${version}: ${count} keys, ${patterns} patterns`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
