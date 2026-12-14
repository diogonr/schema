// PostgreSQL publishes no schema. Its GUC tables are: guc_parameters.dat from 19, guc_tables.c before. The sources are
// read, never built, so whatever depends on the build is left out or taken at its loosest.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, emit } = require('../lib/emit.ts');
const { save, github } = require('../lib/upstream.ts');
const { parse, matches, match, string, firstBranches, declared } = require('../lib/source.ts');
const others = require('./postgres/files.cjs');

const REPOSITORY = 'postgres/postgres';

// `REL_19_BETA2`, `REL_19_RC1`, `REL_19_0`, `REL_18_7`: major, stage, number. Releases before 10 are not read.
const RELEASE_TAG = /^REL_(\d{2,})_(BETA|RC)?(\d+)$/;
// How the stages of a major sort: betas, then candidates, then releases.
const STAGES = { BETA: 0, RC: 1 };
const RELEASED = 2;

// [major, stage, number], or null for another tag.
function order(tag) {
  const match = tag.match(RELEASE_TAG);
  if (!match) return match;
  const [, major, stage, number] = match;
  return [+major, stage ? STAGES[stage] : RELEASED, +number];
}
function compare(a, b) {
  const x = order(a),
    y = order(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// The string a C expression stands for: adjacent literals as one, also inside gettext_noop(); nothing for another
// expression.
function literal(node) {
  if (node?.type === 'call_expression' && node.childForFieldName('function').text === 'gettext_noop') {
    node = node.childForFieldName('arguments').namedChildren.filter(argument => argument.type !== 'comment')[0];
  }
  return node?.type === 'string_literal' || node?.type === 'concatenated_string' ? string(node) : undefined;
}

// A C expression read on its own, as the initializer of a declaration. Results are kept: the same text recurs.
const VALUE = '(translation_unit . (declaration declarator: (init_declarator value: (_) @value)) .)';
const expressions = new Map();
async function expression(text) {
  if (text === undefined) return;
  if (!expressions.has(text)) {
    const root = await parse('c', `int _ = ${text};`);
    expressions.set(text, { text: text.trim(), node: match(root, VALUE)?.value });
  }
  return expressions.get(text);
}

// `#define NAME body`, a macro without parameters. One inside an enum's list the grammar sees as a directive of its own,
// whose argument is the whole line after `#define`.
const DEFINE = '(preproc_def name: (identifier) @name value: (preproc_arg) @body)';
const DEFINE_LINE = `(preproc_call
  directive: (preproc_directive) @directive (#eq? @directive "#define")
  argument: (preproc_arg) @line)`;

// Every definition of every object-like macro in `root`, added to `found`: name to the expressions of its bodies. A
// name with several depends on the platform or the build.
async function addMacros(root, found) {
  const definitions = matches(root, DEFINE);
  for (const { line } of matches(root, DEFINE_LINE)) {
    definitions.push(...matches(await parse('c', `#define ${line.text}\n`), DEFINE));
  }
  for (const { name, body } of definitions) {
    // Lines continued with a backslash are one definition.
    const text = body.text.replace(/\\\r?\n/g, ' ').trim();
    if (!text) continue;
    if (!found.has(name.text)) found.set(name.text, new Map());
    if (!found.get(name.text).has(text)) found.get(name.text).set(text, await expression(text));
  }
}

const LIMITS = { INT_MAX: [2147483647], INT_MIN: [-2147483648] };
// An integer or a real number, in decimal, octal or hex, with the C suffixes of an integer: `10U`, `0xFFL`, `1e3`. The
// grammar reads a sign as part of a number.
const NUMBER_LITERAL = /^[-+]?(?:0x[\da-f]+|0[0-7]*|[1-9]\d*|\d+\.\d*(?:e[-+]?\d+)?|\d+e[-+]?\d+)(?:u|l)*$/i;

// The values a name can stand for; NaN among them when one is unknown.
function valuesOf(name, defines, depth) {
  if (LIMITS[name]) return LIMITS[name];
  return [...(defines.get(name)?.values() || [])].flatMap(body => {
    const found = numbers(body, defines, depth + 1);
    return found.length ? found : [NaN];
  });
}

// The names an expression uses, in order.
const names = node => [...new Set(matches(node, '(identifier) @name').map(found => found.name.text))];

// The value of an expression with each name given, as { value, real }, or NaN for what is not arithmetic.
function calculate(node, given) {
  const unknown = { value: Number.NaN };
  switch (node?.type) {
    case 'number_literal': {
      if (!NUMBER_LITERAL.test(node.text)) return unknown;
      const [, sign, digits] = node.text.replace(/[ul]+$/i, '').match(/^([-+]?)(.*)$/);
      const magnitude = /^0[0-7]+$/.test(digits) ? Number.parseInt(digits, 8) : Number(digits);
      return { value: sign === '-' ? -magnitude : magnitude, real: !/^0x/i.test(digits) && /[.e]/i.test(digits) };
    }
    case 'identifier': {
      const value = given.get(node.text);
      return { value, real: !Number.isInteger(value) };
    }
    case 'parenthesized_expression':
      return calculate(
        node.namedChildren.find(child => child.type !== 'comment'),
        given,
      );
    case 'unary_expression': {
      const operator = node.childForFieldName('operator').text;
      const { value, real } = calculate(node.childForFieldName('argument'), given);
      if (operator === '-') return { value: -value, real };
      return operator === '+' ? { value, real } : unknown;
    }
    case 'binary_expression': {
      const a = calculate(node.childForFieldName('left'), given),
        b = calculate(node.childForFieldName('right'), given);
      const real = a.real || b.real;
      switch (node.childForFieldName('operator').text) {
        case '+':
          return { value: a.value + b.value, real };
        case '-':
          return { value: a.value - b.value, real };
        case '*':
          return { value: a.value * b.value, real };
        // C divides integers to integers.
        case '/':
          return { value: real ? a.value / b.value : Math.trunc(a.value / b.value), real };
      }
    }
  }
  return unknown;
}

// The values a constant expression ({ node }) can have; none when any part of it is unknown.
function numbers(expression, defines, depth = 0) {
  const node = expression?.node;
  if (!node || depth > 8) return [];
  // One evaluation for each combination of the definitions of its names.
  let variants = [new Map()];
  for (const name of names(node)) {
    const values = valuesOf(name, defines, depth);
    if (!values.length || values.some(Number.isNaN) || variants.length * values.length > 16) return [];
    variants = variants.flatMap(variant => values.map(value => new Map([...variant, [name, value]])));
  }
  return [...new Set(variants.map(given => calculate(node, given).value))].filter(Number.isFinite);
}

// Comments also follow values: a quoted string (group 1) or `# …`.
const STRING_OR_HASH_COMMENT = /('(?:\\.|[^'\\])*')|#.*/g;
// `{ name => '…', type => '…', … }`; group 1 is what is between the braces.
const RECORD = /\{\s*((?:\w+\s*=>\s*'(?:\\.|[^'\\])*'\s*,?\s*)+)\}/g;
// `key => 'value'`
const PAIR = /(\w+)\s*=>\s*'((?:\\.|[^'\\])*)'/g;

function record(body) {
  const pairs = [...body.matchAll(PAIR)].map(([, key, value]) => [key, value.replace(/\\(['\\])/g, '$1')]);
  const field = Object.fromEntries(pairs);
  return { ...field, short: field.short_desc, long: field.long_desc, boot: field.boot_val };
}

// guc_parameters.dat: a Perl list of hashes of quoted strings, of which the values are C expressions.
async function fromData(text) {
  const source = text.replace(STRING_OR_HASH_COMMENT, (_, literal) => literal || '');
  const found = [...source.matchAll(RECORD)].map(([, body]) => record(body));
  // A record the pattern cannot read would otherwise be dropped in silence.
  const records = source.match(/\bname\s*=>/g)?.length;
  if (found.length !== records) throw new Error(`Read ${found.length} of ${records} records of guc_parameters.dat`);
  for (const entry of found) {
    for (const field of ['boot', 'min', 'max', 'options']) entry[field] = await expression(entry[field]);
  }
  return found;
}

// `struct config_int ConfigureNamesInt[] = { … };`: the type and the entries.
const C_TABLE = `(declaration
  type: (struct_specifier name: (type_identifier) @type (#match? @type "^config_(bool|int|real|string|enum)$"))
  declarator: (init_declarator
    declarator: (array_declarator declarator: (identifier) @name (#match? @name "^ConfigureNames"))
    value: (initializer_list) @table))`;
// A line that starts another branch of a conditional.
const ELSE_DIRECTIVE = /^[ \t]*#[ \t]*(else|elif)/;

// The fields that only some types have, from those after the boot value.
function typeFields(type, rest) {
  if (type === 'int' || type === 'real') return { min: rest[0], max: rest[1] };
  if (type === 'enum') return { options: rest[0] };
  return {};
}

const parts = node => node.namedChildren.filter(child => child.type !== 'comment');
const asExpression = node => node && { text: node.text, node };

// One `{{name, context, group, short, long, flags}, variable, boot, ...}` entry, or undefined. `conditional` tells
// whether the entry has other branches, of which only the first is read.
function tableEntry(type, entry, conditional) {
  if (entry.type !== 'initializer_list') return;
  const [head, , boot, ...rest] = parts(entry);
  if (head?.type !== 'initializer_list') return;
  const [name, context, , short, long, flags] = parts(head);
  // The list ends with a nameless entry.
  if (literal(name) === undefined) return;
  return {
    name: literal(name),
    type,
    context: context?.text,
    flags: flags?.text,
    short: literal(short),
    long: literal(long),
    // The first of several alternatives is no certain default.
    boot: conditional ? undefined : asExpression(boot),
    ...typeFields(type, rest.map(asExpression)),
  };
}

// guc_tables.c (guc.c before 15): arrays of entries, one array for each type, read with the first branch of each `#if`.
async function fromC(text) {
  const lines = text.split('\n');
  const conditional = node =>
    lines.slice(node.startPosition.row, node.endPosition.row + 1).some(line => ELSE_DIRECTIVE.test(line));
  const root = await parse('c', firstBranches(text));
  const found = matches(root, C_TABLE).flatMap(({ type, table }) =>
    parts(table)
      .map(entry => tableEntry(type.text.slice('config_'.length), entry, conditional(entry)))
      .filter(Boolean),
  );
  return found;
}

// `config_enum_entry wal_level_options[] = { … }`: the name and the entries.
const ENUM_TABLE = `(declaration
  type: (struct_specifier name: (type_identifier) @type (#eq? @type "config_enum_entry"))
  declarator: (init_declarator
    declarator: (array_declarator declarator: (identifier) @name)
    value: (initializer_list) @table))`;

// The arrays of enum options in `root`, added to `found` unless one of the name is there: name to its entries
// `{"name", SYMBOL, false}`, as { name, symbol, hidden }, every conditional one included.
function addChoices(root, found) {
  for (const { name, table } of matches(root, ENUM_TABLE)) {
    if (found.has(name.text)) continue;
    const entries = parts(table)
      .filter(entry => entry.type === 'initializer_list')
      .map(parts)
      .filter(([option, symbol]) => option?.type === 'string_literal' && symbol)
      .map(([option, symbol, hidden]) => ({
        name: string(option),
        symbol: symbol.text,
        hidden: hidden?.text === 'true',
      }));
    found.set(name.text, entries);
  }
}

// The entries of the enum's option array that an expression names: `array`, or `array + 1` to leave the first out.
function choices(expression, tables) {
  let node = expression?.node,
    skip = 0;
  if (node?.type === 'binary_expression' && node.childForFieldName('operator').text === '+') {
    const right = node.childForFieldName('right');
    if (right.type !== 'number_literal') return [];
    skip = Number(right.text);
    node = node.childForFieldName('left');
  }
  return (node?.type === 'identifier' && tables.get(node.text)?.slice(skip)) || [];
}

// `{"MB", GUC_UNIT_KB, 1024.0}`: a unit and the base unit it converts to.
const UNIT_CONVERSION = `(initializer_list . (string_literal) @unit . (identifier) @base (#match? @base "^GUC_UNIT_") . (_))`;

// Units of each base unit, from guc.c's conversion tables.
function units(root) {
  const found = new Map();
  for (const { unit, base } of matches(root, UNIT_CONVERSION)) {
    const name = base.text.slice('GUC_UNIT_'.length);
    if (!/^\w+$/.test(string(unit))) continue;
    if (!found.has(name)) found.set(name, new Set());
    found.get(name).add(string(unit));
  }
  return found;
}
// Block sizes are those of a default build.
const UNIT_NAMES = { BYTE: 'B', KB: 'kB', MB: 'MB', BLOCKS: '8kB', XBLOCKS: '8kB', MS: 'ms', S: 's', MIN: 'min' };

// `on` as `[oO][nN]`.
function anyCase(text) {
  const character = c => {
    if (/[a-z]/i.test(c)) return `[${c.toLowerCase()}${c.toUpperCase()}]`;
    return c.replace(/[.*+?^${}()|[\]\\]/, '\\$&');
  };
  return [...text].map(character).join('');
}
// What strtol() and strtod() read.
const NUMBER = '[+-]?(0[xX][0-9a-fA-F]+|([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?)';

// The first `from` letters of a word, then each further one optional after the one before.
function prefixes(word, from) {
  const rest = [...word.slice(from)].reduceRight((tail, c) => `(${anyCase(c)}${tail})?`, '');
  return anyCase(word.slice(0, from)) + rest;
}
// parse_bool() takes any unambiguous prefix, in any case: each word with the length that tells it apart.
const BOOLEAN_WORDS = [
  ['true', 1],
  ['false', 1],
  ['yes', 1],
  ['no', 1],
  ['on', 2],
  ['off', 2],
];
const BOOLEAN = `^(${BOOLEAN_WORDS.map(([word, from]) => prefixes(word, from)).join('|')}|1|0)$`;
const IDENTIFIER = '[A-Za-z_\\u0080-\\uffff][A-Za-z_0-9$\\u0080-\\uffff]*';

// The only definition of a macro, if it has exactly one.
const onlyDefinition = (name, defines) =>
  defines.get(name)?.size === 1 ? [...defines.get(name).values()][0] : undefined;
// The expression a symbol stands for, as long as there is only one way to read it.
function expand(expression, defines) {
  for (let i = 0; i < 8 && defines.get(expression?.text)?.size === 1; i++)
    expression = onlyDefinition(expression.text, defines);
  return expression;
}
const only = values => (values.length === 1 ? values[0] : undefined);

// Each of the functions below gives { schema, value } for one type of entry, `value` being the default.
function boolSetting(entry, { defines }) {
  const schema = { type: ['boolean', 'integer', 'string'], pattern: BOOLEAN, minimum: 0, maximum: 1 };
  // Before C23, `true` is itself a macro.
  const boot = /^(true|false)$/.test(entry.boot?.text) ? entry.boot.text : expand(entry.boot, defines)?.text;
  const value = boot === 'true' || boot === 'false' ? boot === 'true' : undefined;
  return { schema, value };
}

function numericSetting(entry, { defines, conversions }, unit) {
  if (unit && !(conversions.has(unit) && UNIT_NAMES[unit])) throw new Error(`Unknown unit of ${entry.name}: ${unit}`);
  // With a unit, a fraction is rounded to the base unit.
  const type = entry.type === 'int' && !unit ? 'integer' : 'number';
  const suffix = unit ? `\\s*(${[...conversions.get(unit)].join('|')})?` : '';
  const schema = { type: [type, 'string'], pattern: `^\\s*${NUMBER}${suffix}\\s*$` };
  const low = numbers(entry.min, defines),
    high = numbers(entry.max, defines);
  if (low.length) schema.minimum = Math.min(...low);
  // DBL_MAX and the like are no limit worth stating.
  if (high.length) schema.maximum = Math.max(...high);
  return { schema, value: only(numbers(entry.boot, defines)) };
}

// The name of the option whose symbol the boot value is, or stands for.
function bootOption(symbol, options, defines) {
  for (let i = 0; i < 8 && symbol; i++) {
    const found = options.find(option => !option.hidden && option.symbol === symbol);
    if (found) return found.name;
    symbol = onlyDefinition(symbol, defines)?.text;
  }
}

function enumSetting(entry, { defines, tables }) {
  const options = choices(entry.options, tables);
  if (!options.length) throw new Error(`Unknown options of ${entry.name}: ${entry.options?.text}`);
  const names = options.map(option => option.name);
  const shown = options.filter(option => !option.hidden).map(option => option.name);
  // What the JSON view may give as a boolean or a number.
  const has = (...words) => words.some(word => names.includes(word));
  const others = [];
  if (has('on', 'true')) others.push(true);
  if (has('off', 'false')) others.push(false);
  others.push(...names.filter(name => /^\d+$/.test(name)).map(Number));
  const schema = {
    anyOf: [{ enum: [...shown, ...others] }, { type: 'string', pattern: `^(${names.map(anyCase).join('|')})$` }],
  };
  return { schema, value: bootOption(entry.boot?.text, options, defines) };
}

const stringSetting = (entry, { defines }) => ({
  schema: { type: 'string' },
  value: literal(expand(entry.boot, defines)?.node),
});

const SETTINGS = {
  bool: boolSetting,
  int: numericSetting,
  real: numericSetting,
  enum: enumSetting,
  string: stringSetting,
};

function property(entry, context) {
  const unit = entry.flags?.match(/\bGUC_UNIT_(\w+)/)?.[1];
  if (!Object.hasOwn(SETTINGS, entry.type)) throw new Error(`Unknown type of ${entry.name}: ${entry.type}`);
  const { schema, value } = SETTINGS[entry.type](entry, context, unit);
  const description = [entry.short, entry.long, unit && `A number is in units of ${UNIT_NAMES[unit]}.`]
    .filter(Boolean)
    .join(' ');
  return {
    ...schema,
    ...(description && { description }),
    ...(value !== undefined && { default: value }),
    ...(/no longer (supported|used|has any effect)|\bdeprecated\b/i.test(description) && { deprecated: true }),
  };
}

// `map_old_guc_names[] = { "sort_mem", "work_mem", …, NULL }`: the list of renamed settings in guc.c, in pairs.
const OLD_NAMES = '(init_declarator declarator: (_) @declarator value: (initializer_list) @list)';
// Read by the file parser itself.
const DIRECTIVES = [
  ['include', 'Reads another configuration file.'],
  ['include_if_exists', 'Reads another configuration file, if it exists.'],
  ['include_dir', 'Reads the .conf files of a directory.'],
];

// `files` maps the paths of the source tree to their texts.
async function convert(files) {
  const data = files.get('src/backend/utils/misc/guc_parameters.dat');
  const tables = files.get('src/backend/utils/misc/guc_tables.c');
  const guc = files.get('src/backend/utils/misc/guc.c');
  if (!guc) throw new Error('No guc.c');
  const main = tables || guc;
  const entries = data ? await fromData(data) : await fromC(main);
  if (!entries.length) throw new Error('No GUC entries');
  // The C sources, read as they are, every branch of an `#if` with them: the main table's first, as its enums are
  // looked for there first. Each tree is let go once read.
  const sources = [main, ...[...files].filter(([file]) => /\.[ch]$/.test(file)).map(([, text]) => text)];
  const context = { defines: new Map(), tables: new Map() };
  for (const text of sources) {
    const root = await parse('c', text);
    await addMacros(root, context.defines);
    addChoices(root, context.tables);
    root.tree.delete();
  }
  const root = await parse('c', guc);
  context.conversions = units(root);
  const list = matches(root, OLD_NAMES).find(found => declared(found.declarator) === 'map_old_guc_names')?.list;
  const renamed = list
    ? parts(list)
        .filter(item => item.type === 'string_literal')
        .map(string)
    : [];
  root.tree.delete();

  const properties = {};
  for (const entry of entries) {
    // Neither may stand in a configuration file.
    if (entry.context === 'PGC_INTERNAL' || /\bGUC_DISALLOW_IN_FILE\b/.test(entry.flags)) continue;
    properties[entry.name] = property(entry, context);
  }

  // Old names the server still maps to new ones.
  for (let i = 0; i + 1 < renamed.length; i += 2) {
    const [from, to] = [renamed[i], renamed[i + 1]];
    if (properties[to]) properties[from] = { ...properties[to], description: `Old name of ${to}.`, deprecated: true };
  }
  for (const [name, description] of DIRECTIVES) properties[name] = { type: 'string', description };

  // Names are matched in any case.
  const inAnyCase = Object.entries(properties).map(([name, schema]) => [`^${anyCase(name)}$`, schema]);
  return {
    $schema: DIALECT,
    title: 'postgresql.conf',
    type: 'object',
    properties,
    patternProperties: {
      ...Object.fromEntries(inAnyCase),
      [`^${IDENTIFIER}(\\.${IDENTIFIER})+$`]: {
        type: ['string', 'number', 'boolean'],
        description: 'A parameter of an extension or a custom one.',
      },
    },
    additionalProperties: false,
  };
}

// Release tags, newest version first.
async function tags() {
  return (await github(`${REPOSITORY}/git/matching-refs/tags/REL_`))
    .map(ref => ref.ref.replace('refs/tags/', ''))
    .filter(order)
    .sort((a, b) => compare(b, a));
}
const stable = tag => order(tag)[1] === 2;
async function recent(since) {
  const all = await tags();
  const found = [];
  // Every maintained major releases on the same days, so each is walked back until it is too old.
  const newest = order(all[0] || 'REL_10_0')[0];
  for (let major = newest; major > newest - 7; major--) {
    for (const tag of all.filter(tag => order(tag)[0] === major)) {
      const { commit } = await github(`${REPOSITORY}/commits/${tag}`);
      if (Date.parse(commit.committer.date) < since) break;
      found.push(tag);
    }
  }
  const list = found.length ? found : all.filter(stable).slice(0, 1);
  if (!list.length) throw new Error('No PostgreSQL release');
  return list.map(version => ({ version, prerelease: !stable(version) }));
}

function read(root, directory, files = new Map()) {
  for (const item of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = `${directory}/${item.name}`;
    if (item.isDirectory()) read(root, file, files);
    else if (item.isFile() && /\.([ch]|dat)$/.test(item.name))
      files.set(file, fs.readFileSync(path.join(root, file), 'utf8'));
  }
  return files;
}

async function main(version, out = path.join(__dirname, '../postgres')) {
  version ||= (await tags()).find(stable);
  if (!version || !order(version)) throw new Error(`No PostgreSQL release: ${version}`);
  const source = `https://codeload.github.com/${REPOSITORY}/tar.gz/refs/tags/${version}`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'postgres-'));
  let files, texts, license;
  try {
    const archive = path.join(work, 'source.tar.gz'),
      tree = path.join(work, 'tree');
    await save(source, archive);
    fs.mkdirSync(tree);
    execFileSync('tar', ['-xzf', archive, '-C', tree, '--strip-components=1']);
    files = read(tree, 'src/include', read(tree, 'src/backend'));
    texts = Object.fromEntries(
      Object.entries(others.SOURCES).map(([key, file]) => [key, fs.readFileSync(path.join(tree, file), 'utf8')]),
    );
    license = fs.readFileSync(path.join(tree, 'COPYRIGHT'), 'utf8');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  const schema = await convert(files);
  const count = Object.keys(schema.properties).length;
  const expected = ['shared_buffers', 'work_mem', 'wal_level', 'DateStyle', 'shared_preload_libraries'];
  if (count < 300 || !expected.every(name => schema.properties[name])) {
    throw new Error(`Incomplete GUC parse: ${count} parameters`);
  }
  const rest = await others.convert(texts);
  const sizes = {
    methods: rest.pg_hba.items.anyOf?.[0].properties.method.enum ?? rest.pg_hba.items.properties.method.enum,
    parameters: Object.keys(rest.pg_service.definitions.service.properties),
  };
  if (sizes.methods.length < 10 || sizes.parameters.length < 30) {
    throw new Error(`Incomplete parse: ${sizes.methods.length} methods, ${sizes.parameters.length} parameters`);
  }
  emit(out, {
    schemas: { postgresql: schema, ...rest },
    license,
    version,
    ...(!stable(version) && { prerelease: true }),
    source,
  });
  console.log(
    `PostgreSQL ${version}: ${count} parameters, ${sizes.methods.length} authentication methods, ` +
      `${sizes.parameters.length} connection parameters`,
  );
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
