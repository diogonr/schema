// Valkey publishes no schema. src/config.c is the table it loads valkey.conf against; the annotated valkey.conf
// describes the directives.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, emit } = require('../lib/emit.ts');
const { github, download } = require('../lib/upstream.ts');
const { choose } = require('../lib/versions.ts');
const { parse, matches, match, string } = require('../lib/source.ts');

const REPOSITORY = 'valkey-io/valkey';

// The text of a single string literal.
const literal = node => (node?.type === 'string_literal' ? string(node) : undefined);
// The identifiers of an expression, as the flags `MODIFIABLE_CONFIG | MEMORY_CONFIG`.
const identifiers = node => new Set(node ? matches(node, '(identifier) @name').map(({ name }) => name.text) : []);

// `#define NAME value`, whatever `#if` branch it is in.
const DEFINE = '(preproc_def name: (identifier) @name value: (preproc_arg) @body)';
// The body of a macro as an expression: the grammar reads it where an initializer would be. The newline ends a `//`
// comment, which the grammar leaves in the body.
async function expression(body) {
  const root = await parse('c', `int value = ${body}\n;`);
  return root.hasError ? undefined : match(root, '(init_declarator value: (_) @value)')?.value;
}

// `#define NAME value` of server.h, where there is one value only: the value as an expression.
async function defines(header) {
  const found = new Map();
  for (const { name, body } of matches(await parse('c', header), DEFINE)) {
    const value = await expression(body.text);
    const differs = found.has(name.text) && found.get(name.text)?.text !== value?.text;
    found.set(name.text, differs ? undefined : value);
  }
  return found;
}
const LIMITS = { INT_MIN: -2147483648, INT_MAX: 2147483647, UINT_MAX: 4294967295 };
// `-1`, `100` or `10ULL`.
const INTEGER_LITERAL = /^-?\d+(u?ll?)?$/i;

// An integer expression of literals, limits, macros, `*` and `<<`. Limits of 64 bits are left out. A macro may stand
// for another, five deep at most.
function number(node, macros, seen = 0) {
  if (!node) return;
  if (node.type === 'number_literal') return INTEGER_LITERAL.test(node.text) ? parseInt(node.text, 10) : undefined;
  if (node.type === 'identifier') {
    if (LIMITS[node.text] !== undefined) return LIMITS[node.text];
    return seen < 5 ? number(macros.get(node.text), macros, seen + 1) : undefined;
  }
  if (node.type === 'parenthesized_expression')
    return number(
      node.namedChildren.find(child => child.type !== 'comment'),
      macros,
      seen,
    );
  if (node.type !== 'binary_expression') return;
  const operator = node.childForFieldName('operator').type;
  const [a, b] = ['left', 'right'].map(side => number(node.childForFieldName(side), macros, seen));
  if (a === undefined || b === undefined) return;
  if (operator === '*') return a * b;
  if (operator === '<<') return a * 2 ** b;
}

// The table of directives, up to its `{NULL}` entry, and one `createBoolConfig("appendonly", …)` of it.
const CONFIG_TABLE = `(init_declarator
  declarator: (array_declarator declarator: (identifier) @name (#eq? @name "static_configs"))
  value: (initializer_list) @rows)`;
const CONFIG_CALL = `(call_expression
  function: (identifier) @function (#match? @function "^create\\\\w+Config$")
  arguments: (argument_list) @arguments) @call`;
// Only debug builds that log requests have these. Inside a table, the grammar leaves `#ifdef` and `#endif` as errors
// around the rows; elsewhere the block is whole.
const DEBUG_BLOCK = '(preproc_ifdef name: (identifier) @name (#eq? @name "LOG_REQ_RES")) @block';
const DEBUG_START = '(ERROR "#ifdef" . (identifier) @name (#eq? @name "LOG_REQ_RES")) @start';
const DEBUG_END = '((preproc_directive) @end (#eq? @end "#endif"))';

// Where the debug blocks of the table start and end.
function debugBlocks(rows) {
  const blocks = matches(rows, DEBUG_BLOCK).map(({ block }) => [block.startIndex, block.endIndex]);
  const ends = matches(rows, DEBUG_END).map(({ end }) => end.startIndex);
  for (const { start } of matches(rows, DEBUG_START)) {
    blocks.push([start.startIndex, ends.find(end => end > start.startIndex) ?? Infinity]);
  }
  return blocks;
}

// The entries of static_configs[], each as its kind and arguments.
function entries(root) {
  const rows = match(root, CONFIG_TABLE)?.rows;
  if (!rows) throw new Error('No static_configs[]');
  const blocks = debugBlocks(rows);
  return matches(rows, CONFIG_CALL)
    .filter(({ call }) => !blocks.some(([start, end]) => call.startIndex > start && call.startIndex < end))
    .map(({ function: name, arguments: list }) => ({
      kind: name.text.slice('create'.length, -'Config'.length),
      args: list.namedChildren.filter(arg => arg.type !== 'comment'),
    }));
}

// `configEnum name[] = { … };` and one `{"word", CONSTANT}` of it.
const ENUM_TABLE = `(declaration
  type: (type_identifier) @type (#eq? @type "configEnum")
  declarator: (init_declarator declarator: (array_declarator declarator: (identifier) @name) value: (initializer_list) @rows))`;
const ENUM_ROW = '(initializer_list . (string_literal) @value . (_) @constant)';

// Table name to its [word, constant] pairs.
function enums(root) {
  return new Map(
    matches(root, ENUM_TABLE).map(({ name, rows }) => [
      name.text,
      matches(rows, ENUM_ROW).map(({ value, constant }) => [string(value), constant.text]),
    ]),
  );
}

// A directive as set, `appendonly no`.
const SET_LINE = /^([a-z][\w-]*)(\s|$)/;
// A commented-out one, `# appendonly no`, with one to six arguments.
const COMMENTED_LINE = /^# ?([a-z][\w-]*)( (?:"[^"]*"|\S+)){1,6}$/;
// A rule of `----`, `====` or `****` in a comment block.
const RULE = /^[-=*]{4,}$/;

const paragraph = block =>
  block
    .filter(line => !RULE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// The comment block above each directive of the annotated file, set or commented out.
function descriptions(conf, names) {
  const real = new Map(),
    commented = new Map();
  let block = [],
    used = false,
    previous = '';
  for (const line of conf.split('\n').map(line => line.trimEnd())) {
    const set = line.match(SET_LINE);
    const off = line.match(COMMENTED_LINE);
    // Prose also starts lines with these words; an example stands apart, is short and ends no sentence.
    const example =
      off &&
      names.has(off[1]) &&
      !/[.,:;]$/.test(line) &&
      (previous === '' || previous === '#' || used || line.split(' ').length <= 3);
    let name;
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

// `on` as `[oO][nN]`, and `either` of several words.
const anyCase = word => [...word].map(c => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c)).join('');
const either = words => `(${words.map(anyCase).join('|')})`;
// Valkey compares these whatever their case. The enum is there for completion, the pattern for other spellings.
function words(values) {
  const booleans = values.includes('yes') || values.includes('no');
  return {
    anyOf: [
      { type: 'string', enum: values },
      ...(booleans ? [{ type: 'boolean' }] : []),
      { type: 'string', pattern: `^${either(values)}$` },
    ],
  };
}
const several = items => ({ anyOf: [items, { type: 'array', items }] });
const TEXT = { type: 'string' };
const SCALAR = { type: ['string', 'number'] };

// The regexes of what a numeric directive takes, from the flags of its declaration.
function numericForms(flags) {
  if (!flags.has('MEMORY_CONFIG')) return ['-?\\d+'];
  const forms = [`\\d+(${either(['b', 'k', 'kb', 'm', 'mb', 'g', 'gb'])})?`];
  if (flags.has('SIGNED_MEMORY_CONFIG')) forms.push('-\\d+');
  if (flags.has('PERCENT_CONFIG')) forms.push('\\d+%');
  return forms;
}

const safe = value => value !== undefined && Number.isSafeInteger(value);

// `lower` and `upper` are the declared bounds, `flags` the identifiers of the argument that says how the number is
// written.
function numeric([lower, upper], flags, macros) {
  const min = number(lower, macros),
    max = number(upper, macros);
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
const SPECIAL = {
  dir: TEXT,
  'notify-keyspace-events': TEXT,
  'oom-score-adj-values': { anyOf: [TEXT, { type: 'array', items: SCALAR }] },
  'latency-tracking-info-percentiles': { anyOf: [SCALAR, { type: 'array', items: SCALAR }] },
};

// The kinds of createXConfig() that declare a number.
const NUMERIC_KIND = /^(Int|UInt|Long|ULong|LongLong|ULongLong|SizeT|SSizeT|TimeT|OffT)$/;

// Each of the functions below gives { schema, value } for one kind of entry, `value` being the default.
function boolDirective(args, macros) {
  const set = number(args[4], macros);
  const schema = words(['yes', 'no']);
  if (set === undefined) return { schema };
  return { schema, value: set ? 'yes' : 'no' };
}

function stringDirective(args, macros) {
  const set = args[5];
  return { schema: TEXT, value: literal(set) ?? literal(macros.get(set?.text)) };
}

function enumDirective(name, args, lists) {
  const choices = lists.get(args[3]?.text);
  if (!choices) throw new Error(`Unknown values of ${name}: ${args[3]?.text}`);
  const values = choices.map(([choice]) => choice);
  if (identifiers(args[2]).has('MULTI_ARG_CONFIG')) {
    // Several words in one string, or a list of them.
    const schema = {
      anyOf: [
        { type: 'string', pattern: `^\\s*(${either(values)}(\\s+|$))*$` },
        { type: 'array', items: words(values) },
      ],
    };
    return { schema };
  }
  const value = choices.find(([, constant]) => constant === args[5]?.text)?.[0];
  return { schema: words(values), value };
}

function numberDirective(args, macros) {
  const schema = numeric(args.slice(3, 5), identifiers(args[7]), macros);
  const set = number(args[6], macros);
  return { schema, value: safe(set) ? set : undefined };
}

function directive({ kind, args }, name, lists, macros) {
  if (kind === 'Bool') return boolDirective(args, macros);
  if (kind === 'String' || kind === 'SDS') return stringDirective(args, macros);
  if (kind === 'Enum') return enumDirective(name, args, lists);
  if (kind === 'Special') return { schema: SPECIAL[name] || several(TEXT) };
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
// `deprecated_configs[] = { {"name", …}, … }`, and the name of a row.
const DEPRECATED_LIST = `(init_declarator
  declarator: (array_declarator declarator: (identifier) @name (#eq? @name "deprecated_configs"))
  value: (initializer_list) @rows)`;
const DEPRECATED_ROW = '(initializer_list . (string_literal) @name)';

// `text` is config.c, `conf` valkey.conf and `header` server.h.
async function convert(text, conf = '', header = '') {
  const source = await parse('c', text);
  const lists = enums(source),
    macros = await defines(header);
  const properties = {},
    aliases = [];
  for (const entry of entries(source)) {
    const name = literal(entry.args[0]),
      alias = literal(entry.args[1]);
    if (name === undefined) throw new Error(`A name is not a literal: ${entry.args[0]?.text}`);
    const { schema, value } = directive(entry, name, lists, macros);
    properties[name] = { ...schema, ...(value !== undefined && { default: value }) };
    if (alias !== undefined) aliases.push([alias, name]);
  }
  // Directives the file loader reads itself, each of which may repeat.
  const loader = match(source, LOADER)?.body;
  for (const { name: directive } of loader ? matches(loader, LOADER_DIRECTIVE) : []) {
    const name = string(directive);
    if (name !== 'sentinel') properties[name] = several(TEXT);
  }
  const names = new Set([...Object.keys(properties), ...aliases.map(([alias]) => alias)]);
  const described = descriptions(conf, names);
  for (const [name, schema] of Object.entries(properties)) {
    const other = aliases.find(([, to]) => to === name)?.[0];
    const description = described.get(name) ?? described.get(other);
    if (description) properties[name] = { ...schema, description };
  }
  for (const [alias, name] of aliases) {
    const description = [`Alias of \`${name}\`.`, properties[name].description].filter(Boolean).join('\n\n');
    properties[alias] = { ...properties[name], description };
  }
  // Read and ignored.
  const gone = loader && match(loader, DEPRECATED_LIST)?.rows;
  for (const name of gone ? matches(gone, DEPRECATED_ROW).map(row => string(row.name)) : []) {
    properties[name] = {
      ...SCALAR,
      description: 'Ignored.',
      deprecated: true,
      deprecationMessage: 'Valkey ignores this directive.',
    };
  }
  // Modules add their own directives, as `module.name`.
  return {
    $schema: DIALECT,
    title: 'valkey.conf',
    type: 'object',
    properties: Object.fromEntries(Object.entries(properties).sort(([a], [b]) => a.localeCompare(b))),
    additionalProperties: true,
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
const recent = async since => choose(await releases(), since, 'Valkey');

async function main(version, out = path.join(__dirname, '../valkey')) {
  version ||= choose(await releases(), Number.POSITIVE_INFINITY, 'Valkey')[0].version;
  const raw = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const source = `${raw}/src/config.c`;
  const schema = await convert(
    await download(source),
    await download(`${raw}/valkey.conf`),
    await download(`${raw}/src/server.h`),
  );
  const count = Object.keys(schema.properties).length;
  if (count < 180 || !schema.properties.maxmemory || !schema.properties['maxmemory-policy'])
    throw new Error(`Incomplete config.c parse: ${count} directives`);
  const license = await download(`${raw}/COPYING`);
  emit(out, { schemas: { valkey: schema }, license, version, source });
  console.log(`valkey ${version}: ${count} directives`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
