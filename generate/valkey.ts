// Valkey publishes no schema. src/config.c is the table it loads valkey.conf against; the annotated valkey.conf
// describes the directives.
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { anyCase, choice, deprecated, document, many, sorted } from '../lib/shape.ts';
import { args, defines, evaluate, literal, match, matches, type Node, parse, string, table } from '../lib/source.ts';
import { githubReleases, semverVersioning } from '../lib/versions.ts';

const REPOSITORY = 'valkey-io/valkey';

// What each macro of server.h stands for, as an expression. A macro with two values has none.
type Macros = Map<string, Node | undefined>;

// The identifiers of an expression, as the flags `MODIFIABLE_CONFIG | MEMORY_CONFIG`.
const identifiers = (node: Node | undefined) =>
  new Set(node ? matches(node, '(identifier) @name').map(({ name }) => name.text) : []);

// The body of a macro as an expression: the grammar reads it where an initializer would be. The newline ends a `//`
// comment, which the grammar leaves in the body.
async function expression(body: string): Promise<Node | undefined> {
  const root = await parse('c', `int value = ${body}\n;`);
  return root.hasError ? undefined : match(root, '(init_declarator value: (_) @value)')?.value;
}

// The `#define NAME value` of server.h, where there is one value only: the value as an expression.
async function macrosOf(header: string): Promise<Macros> {
  const found: Macros = new Map();
  for (const { name, body } of defines(await parse('c', header))) {
    if (body === undefined) continue;
    const value = await expression(body);
    const differs = found.has(name) && found.get(name)?.text !== value?.text;
    found.set(name, differs ? undefined : value);
  }
  return found;
}

// The table of directives, up to its `{NULL}` entry, and one `createBoolConfig("appendonly", …)` of it.
const CONFIG_CALL = `(call_expression
  function: (identifier) @function (#match? @function "^create\\\\w+Config$")
  arguments: (argument_list)) @call`;
// Only debug builds that log requests have these. Inside a table, the grammar leaves `#ifdef` and `#endif` as errors
// around the rows; elsewhere the block is whole.
const DEBUG_BLOCK = '(preproc_ifdef name: (identifier) @name (#eq? @name "LOG_REQ_RES")) @block';
const DEBUG_START = '(ERROR "#ifdef" . (identifier) @name (#eq? @name "LOG_REQ_RES")) @start';
const DEBUG_END = '((preproc_directive) @end (#eq? @end "#endif"))';

// Where the debug blocks of the table start and end.
function debugBlocks(rows: Node): [number, number][] {
  const blocks = matches(rows, DEBUG_BLOCK).map(({ block }): [number, number] => [block.startIndex, block.endIndex]);
  const ends = matches(rows, DEBUG_END).map(({ end }) => end.startIndex);
  for (const { start } of matches(rows, DEBUG_START)) {
    blocks.push([start.startIndex, ends.find(end => end > start.startIndex) ?? Number.POSITIVE_INFINITY]);
  }
  return blocks;
}

interface Entry {
  // `Bool` of `createBoolConfig`.
  kind: string;
  args: Node[];
}

// The entries of static_configs[], each as its kind and arguments.
function entries(root: Node): Entry[] {
  const rows = table(root, 'static_configs');
  if (!rows) throw new Error('No static_configs[]');
  const blocks = debugBlocks(rows);
  return matches(rows, CONFIG_CALL)
    .filter(({ call }) => !blocks.some(([start, end]) => call.startIndex > start && call.startIndex < end))
    .map(({ function: name, call }) => ({
      kind: name.text.slice('create'.length, -'Config'.length),
      args: args(call),
    }));
}

// `configEnum name[] = { … };` and one `{"word", CONSTANT}` of it.
const ENUM_TABLE = `(declaration
  type: (type_identifier) @type (#eq? @type "configEnum")
  declarator: (init_declarator declarator: (array_declarator declarator: (identifier) @name) value: (initializer_list) @rows))`;
const ENUM_ROW = '(initializer_list . (string_literal) @value . (_) @constant)';

// Table name to its [word, constant] pairs.
function enums(root: Node): Map<string, [string, string][]> {
  return new Map(
    matches(root, ENUM_TABLE).map(({ name, rows }) => [
      name.text,
      matches(rows, ENUM_ROW).map(({ value, constant }): [string, string] => [string(value), constant.text]),
    ]),
  );
}

// A directive as set, `appendonly no`.
const SET_LINE = /^([a-z][\w-]*)(\s|$)/;
// A commented-out one, `# appendonly no`, with one to six arguments.
const COMMENTED_LINE = /^# ?([a-z][\w-]*)( (?:"[^"]*"|\S+)){1,6}$/;
// A rule of `----`, `====` or `****` in a comment block.
const RULE = /^[-=*]{4,}$/;

const paragraph = (block: string[]) =>
  block
    .filter(line => !RULE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// The comment block above each directive of the annotated file, set or commented out.
function descriptions(conf: string, names: Set<string>): Map<string, string> {
  const real = new Map<string, string>();
  const commented = new Map<string, string>();
  let block: string[] = [];
  let used = false;
  let previous = '';
  for (const line of conf.split('\n').map(line => line.trimEnd())) {
    const set = line.match(SET_LINE);
    const off = line.match(COMMENTED_LINE);
    // Prose also starts lines with these words; an example stands apart, is short and ends no sentence.
    const example =
      off &&
      names.has(off[1]) &&
      !/[.,:;]$/.test(line) &&
      (previous === '' || previous === '#' || used || line.split(' ').length <= 3);
    let name: string | undefined;
    if (set && names.has(set[1])) name = set[1];
    else if (example) name = off[1];
    if (name) {
      const target = set ? real : commented;
      const text = paragraph(block);
      if (text && !target.has(name)) target.set(name, text);
      used = true;
    } else if (/^##/.test(line)) {
      block = [];
      used = false;
    } else if (line.startsWith('#')) {
      // Prose after a gap starts over: what came before belongs to another directive.
      if ((used && line !== '#') || previous === '') {
        block = [];
        used = false;
      }
      if (!used) block.push(line.replace(/^# ?/, ''));
    } else if (line) {
      block = [];
      used = false;
    }
    previous = line;
  }
  return new Map([...commented, ...real]);
}

// `either` of several words, each in any case.
const either = (words: string[]) => `(${words.map(word => anyCase(word)).join('|')})`;
// Valkey compares these whatever their case.
const words = (values: string[]) => choice(values, { booleans: ['yes', 'no'], ignoreCase: true });
const TEXT: Schema = { type: 'string' };
const SCALAR: Schema = { type: ['string', 'number'] };

// The regexes of what a numeric directive takes, from the flags of its declaration.
function numericForms(flags: Set<string>): string[] {
  if (!flags.has('MEMORY_CONFIG')) return ['-?\\d+'];
  const forms = [`\\d+(${either(['b', 'k', 'kb', 'm', 'mb', 'g', 'gb'])})?`];
  if (flags.has('SIGNED_MEMORY_CONFIG')) forms.push('-\\d+');
  if (flags.has('PERCENT_CONFIG')) forms.push('\\d+%');
  return forms;
}

const safe = (value: number | undefined): value is number => value !== undefined && Number.isSafeInteger(value);

// `lower` and `upper` are the declared bounds, `flags` the identifiers of the argument that says how the number is
// written.
function numeric([lower, upper]: Node[], flags: Set<string>, macros: Macros): Schema {
  const min = evaluate(lower, { macros });
  const max = evaluate(upper, { macros });
  if (flags.has('OCTAL_CONFIG')) {
    // Written and read in octal: the digits of `700`, not the number.
    return { type: ['integer', 'string'], minimum: 0, maximum: 777, pattern: '^[0-7]{1,4}$' };
  }
  const forms = numericForms(flags);
  // A negative number stands for a percentage, which the file writes with `%`.
  const minimum = flags.has('PERCENT_CONFIG') ? 0 : min;
  return {
    type: ['integer', 'string'],
    ...(safe(minimum) && { minimum }),
    ...(safe(max) && { maximum: max }),
    pattern: `^(${forms.join('|')})$`,
  };
}

// Directives of several arguments, which the file may also repeat.
const SPECIAL: Record<string, Schema> = {
  dir: TEXT,
  'notify-keyspace-events': TEXT,
  'oom-score-adj-values': { anyOf: [TEXT, { type: 'array', items: SCALAR }] },
  'latency-tracking-info-percentiles': { anyOf: [SCALAR, { type: 'array', items: SCALAR }] },
};

// The kinds of createXConfig() that declare a number.
const NUMERIC_KIND = /^(Int|UInt|Long|ULong|LongLong|ULongLong|SizeT|SSizeT|TimeT|OffT)$/;

// What a directive takes, and its default.
interface Directive {
  schema: Schema;
  value?: unknown;
}

function boolDirective(args: Node[], macros: Macros): Directive {
  const set = evaluate(args[4], { macros });
  const schema = words(['yes', 'no']);
  if (set === undefined) return { schema };
  return { schema, value: set ? 'yes' : 'no' };
}

function stringDirective(args: Node[], macros: Macros): Directive {
  const set = args[5];
  return {
    schema: TEXT,
    value: literal(set, { concatenated: false }) ?? literal(macros.get(set?.text), { concatenated: false }),
  };
}

function enumDirective(name: string, args: Node[], lists: Map<string, [string, string][]>): Directive {
  const choices = lists.get(args[3]?.text);
  if (!choices) throw new Error(`Unknown values of ${name}: ${args[3]?.text}`);
  const values = choices.map(([choice]) => choice);
  if (identifiers(args[2]).has('MULTI_ARG_CONFIG')) {
    // Several words in one string, or a list of them.
    return {
      schema: {
        anyOf: [
          { type: 'string', pattern: `^\\s*(${either(values)}(\\s+|$))*$` },
          { type: 'array', items: words(values) },
        ],
      },
    };
  }
  const value = choices.find(([, constant]) => constant === args[5]?.text)?.[0];
  return { schema: words(values), value };
}

function numberDirective(args: Node[], macros: Macros): Directive {
  const schema = numeric(args.slice(3, 5), identifiers(args[7]), macros);
  const set = evaluate(args[6], { macros });
  return { schema, value: safe(set) ? set : undefined };
}

function directive(
  { kind, args }: Entry,
  name: string,
  lists: Map<string, [string, string][]>,
  macros: Macros,
): Directive {
  if (kind === 'Bool') return boolDirective(args, macros);
  if (kind === 'String' || kind === 'SDS') return stringDirective(args, macros);
  if (kind === 'Enum') return enumDirective(name, args, lists);
  if (kind === 'Special') return { schema: SPECIAL[name] || many(TEXT) };
  if (NUMERIC_KIND.test(kind)) return numberDirective(args, macros);
  throw new Error(`Unknown type of ${name}: ${kind}`);
}

// The body of the function that reads the file.
const LOADER = `(function_definition
  declarator: (function_declarator declarator: (identifier) @name (#eq? @name "loadServerConfigFromString"))
  body: (compound_statement) @body)`;
// `!strcasecmp(argv[0], "include")`
const LOADER_DIRECTIVE = `(unary_expression
  operator: "!"
  argument: (call_expression
    function: (identifier) @compare (#eq? @compare "strcasecmp")
    arguments: (argument_list
      . (subscript_expression argument: (identifier) @argv (#eq? @argv "argv") index: (number_literal) @index (#eq? @index "0"))
      . (string_literal) @name .)))`;
// A row of `deprecated_configs[] = { {"name", …}, … }`.
const DEPRECATED_ROW = '(initializer_list . (string_literal) @name)';

// `text` is config.c, `conf` valkey.conf and `header` server.h.
export async function convert(text: string, conf = '', header = ''): Promise<Schema> {
  const source = await parse('c', text);
  const lists = enums(source);
  const macros = await macrosOf(header);
  const properties: Record<string, Schema> = {};
  const aliases: [alias: string, name: string][] = [];
  for (const entry of entries(source)) {
    const name = literal(entry.args[0], { concatenated: false });
    const alias = literal(entry.args[1], { concatenated: false });
    if (name === undefined) throw new Error(`A name is not a literal: ${entry.args[0]?.text}`);
    const { schema, value } = directive(entry, name, lists, macros);
    properties[name] = { ...schema, ...(value !== undefined && { default: value }) };
    if (alias !== undefined) aliases.push([alias, name]);
  }
  // Directives the file loader reads itself, each of which may repeat.
  const loader = match(source, LOADER)?.body;
  for (const { name: directive } of loader ? matches(loader, LOADER_DIRECTIVE) : []) {
    const name = string(directive);
    if (name !== 'sentinel') properties[name] = many(TEXT);
  }
  const names = new Set([...Object.keys(properties), ...aliases.map(([alias]) => alias)]);
  const described = descriptions(conf, names);
  for (const [name, schema] of Object.entries(properties)) {
    const other = aliases.find(([, to]) => to === name)?.[0];
    const description = described.get(name) ?? (other === undefined ? undefined : described.get(other));
    if (description) properties[name] = { ...schema, description };
  }
  for (const [alias, name] of aliases) {
    const description = [`Alias of \`${name}\`.`, properties[name].description].filter(Boolean).join('\n\n');
    properties[alias] = { ...properties[name], description };
  }
  // Read and ignored.
  const gone = loader && table(loader, 'deprecated_configs');
  for (const name of gone ? matches(gone, DEPRECATED_ROW).map(row => string(row.name)) : []) {
    properties[name] = deprecated({ ...SCALAR, description: 'Ignored.' }, 'Valkey ignores this directive.');
  }
  // Modules add their own directives, as `module.name`.
  return document({
    title: 'valkey.conf',
    properties: sorted(properties, { locale: true }),
    additionalProperties: true,
  });
}

const generator = defineGenerator({
  app: 'valkey',
  repository: REPOSITORY,
  // Releases, newest version first.
  versions: githubReleases(REPOSITORY, { versioning: semverVersioning }),
  sources: { config: 'src/config.c', conf: 'valkey.conf', header: 'src/server.h' },
  convert: async ({ config, conf, header }) => ({ schemas: { valkey: await convert(config, conf, header) } }),
  expect: { valkey: { keys: 180, has: ['maxmemory', 'maxmemory-policy'] } },
  license: 'COPYING',
  source: 'config',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
