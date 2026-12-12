// PostgreSQL publishes no schema. Its GUC tables are: guc_parameters.dat from 19, guc_tables.c before. The sources are
// read, never built, so whatever depends on the build is left out or taken at its loosest.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, save, emit, github } = require('../lib/schema.cjs');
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

// A C string or character literal (group 1), or a `/* … */` comment.
const LITERAL_OR_COMMENT = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\//g;
// Comments and literals are matched together, so that neither is read inside the other.
const uncomment = source => source.replace(LITERAL_OR_COMMENT, (_, literal) => literal || ' ');
// The inside of a C string literal.
const STRING = /"((?:\\.|[^"\\\n])*)"/g;
const unescape = text => text.replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t' })[c] || c);

// Adjacent string literals, also inside gettext_noop(), as one string; nothing when an expression takes part.
function literal(text) {
  const inner = text?.trim().replace(/^gettext_noop\(([\s\S]*)\)$/, '$1');
  if (inner === undefined || !inner.startsWith('"') || inner.replace(STRING, '').trim()) return;
  return [...inner.matchAll(STRING)].map(match => unescape(match[1])).join('');
}
// The top-level comma-separated parts of an initializer.
function split(text) {
  const parts = [];
  let depth = 0,
    start = 0;
  for (const match of text.matchAll(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[{}(),]/g)) {
    const token = match[0];
    if (token === '{' || token === '(') depth++;
    else if (token === '}' || token === ')') depth--;
    else if (token === ',' && !depth) {
      parts.push(text.slice(start, match.index).trim());
      start = match.index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}
const inside = text => text.slice(text.indexOf('{') + 1, text.lastIndexOf('}'));

// `#define NAME body`, a macro without parameters.
const DEFINE = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)[ \t]+(.+)$/gm;

// Every definition of every object-like macro. A name with several depends on the platform or the build.
function macros(files) {
  const found = new Map();
  for (const text of files.values()) {
    // Lines continued with a backslash are one definition.
    const joined = text.replace(/\\\n/g, ' ');
    for (const [, name, body] of joined.matchAll(DEFINE)) {
      // Also drops a comment that goes on to the next line, and a `//` one.
      const value = uncomment(body)
        .replace(/\/\*.*$|\/\/.*$/, '')
        .trim();
      if (!value) continue;
      if (!found.has(name)) found.set(name, new Set());
      found.get(name).add(value);
    }
  }
  return found;
}

const LIMITS = { INT_MAX: [2147483647], INT_MIN: [-2147483648] };
// A name in an expression; the `x` of `0x10` and the `e` of `1e3` are not one.
const NAME = /(?<![\w.])[A-Za-z_]\w*/g;
// The C suffix of a number: `10U`, `0xFFL`.
const SUFFIX = /(?<=\b(?:0x[\da-f]+|\d+(?:\.\d+)?))(?:u|l)+\b/gi;
// The leading zero of an octal number, which JavaScript writes `0o`.
const OCTAL_ZERO = /(?<![\w.])0(?=[0-7]+(?![\w.]))/g;
// Nothing but numbers, operators and parentheses, so that it is safe to evaluate.
const ARITHMETIC = /^(?:0x[\da-fA-F]+|0o[0-7]+|[\d\s.+*/()-]|(?<=\d)[eE])+$/;

// The values a name can stand for; NaN among them when one is unknown.
function valuesOf(name, defines, depth) {
  if (LIMITS[name]) return LIMITS[name];
  return [...(defines.get(name) || [])].flatMap(body => {
    const found = numbers(body, defines, depth + 1);
    return found.length ? found : [NaN];
  });
}

// The value of an expression with no names left, or NaN.
function calculate(expression) {
  const plain = expression.replace(SUFFIX, '').replace(OCTAL_ZERO, '0o');
  if (!ARITHMETIC.test(plain)) return NaN;
  const value = Function(`"use strict"; return (${plain});`)();
  // C divides integers to integers.
  const integerDivision = plain.includes('/') && !/\d\.\d/.test(plain);
  return integerDivision ? Math.trunc(value) : value;
}

// The values a constant expression can have; none when any part of it is unknown.
function numbers(expression, defines, depth = 0) {
  if (depth > 8) return [];
  const names = [...new Set(expression.match(NAME) || [])];
  // One expression for each combination of the definitions of its names.
  let variants = [expression];
  for (const name of names) {
    const values = valuesOf(name, defines, depth);
    if (!values.length || values.some(Number.isNaN) || variants.length * values.length > 16) return [];
    const use = new RegExp(`(?<![\\w.])${name}(?!\\w)`, 'g');
    variants = variants.flatMap(variant => values.map(value => variant.replace(use, `(${value})`)));
  }
  return [...new Set(variants.map(calculate))].filter(Number.isFinite);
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

// guc_parameters.dat: a Perl list of hashes of quoted strings.
function fromData(text) {
  const source = text.replace(STRING_OR_HASH_COMMENT, (_, literal) => literal || '');
  const found = [...source.matchAll(RECORD)].map(([, body]) => record(body));
  // A record the pattern cannot read would otherwise be dropped in silence.
  const records = source.match(/\bname\s*=>/g)?.length;
  if (found.length !== records) throw new Error(`Read ${found.length} of ${records} records of guc_parameters.dat`);
  return found;
}

// `config_int ConfigureNamesInt[] = { … };`: the type and the entries.
const C_TABLE = /\bconfig_(bool|int|real|string|enum)\s+ConfigureNames\w+\[\]\s*=\s*\{([\s\S]*?)\n\};/g;
const ELSE_DIRECTIVE = /^[ \t]*#[ \t]*(else|elif)/m;
// From `#else` or `#elif` to `#endif`.
const ELSE_BRANCH = /^[ \t]*#[ \t]*(?:else|elif)[\s\S]*?^[ \t]*#[ \t]*endif.*$/gm;
const DIRECTIVE_LINE = /^[ \t]*#.*$/gm;

// The fields that only some types have, from those after the boot value.
function typeFields(type, rest) {
  if (type === 'int' || type === 'real') return { min: rest[0], max: rest[1] };
  if (type === 'enum') return { options: rest[0] };
  return {};
}

// One `{{name, context, group, short, long, flags}, variable, boot, ...}` entry, or undefined.
function tableEntry(type, text) {
  // Of alternatives within an entry only the first is read, and it is no certain default.
  const conditional = ELSE_DIRECTIVE.test(text);
  const part = text.replace(ELSE_BRANCH, '').replace(DIRECTIVE_LINE, '').trim();
  if (!part.startsWith('{')) return;
  const [head, , boot, ...rest] = split(inside(part));
  if (!head?.startsWith('{')) return;
  const [name, context, , short, long, flags] = split(inside(head));
  // The list ends with a nameless entry.
  if (literal(name) === undefined) return;
  return {
    name: literal(name),
    type,
    context,
    flags,
    short: literal(short),
    long: literal(long),
    boot: conditional ? undefined : boot,
    ...typeFields(type, rest),
  };
}

// guc_tables.c (guc.c before 15): arrays of entries, one array for each type.
function fromC(text) {
  const tables = [...uncomment(text).matchAll(C_TABLE)];
  return tables.flatMap(([, type, table]) =>
    split(table)
      .map(part => tableEntry(type, part))
      .filter(Boolean),
  );
}

// `array` or `array + 1`.
const OPTIONS_EXPRESSION = /^(\w+)(?:\s*\+\s*(\d+))?$/;
// `{"name", SYMBOL, false}`: name, symbol and whether it is hidden.
const OPTION = /\{\s*"([^"]*)"\s*,\s*([^,{}]+?)\s*(?:,\s*(true|false)\s*)?\}/g;

// The entries of an enum's option array, every conditional one included.
function choices(expression, files, main) {
  // `array + 1` leaves the first entry out.
  const [, array, skip = 0] = expression.match(OPTIONS_EXPRESSION) || [];
  const pattern = new RegExp(`\\bconfig_enum_entry\\s+${array}\\[\\]\\s*=\\s*\\{([\\s\\S]*?)\\};`);
  const text = [main, ...files.values()].find(source => pattern.test(source));
  if (!text) return [];
  const body = uncomment(text.match(pattern)[1]).replace(DIRECTIVE_LINE, '');
  return [...body.matchAll(OPTION)]
    .map(([, name, symbol, hidden]) => ({ name, symbol, hidden: hidden === 'true' }))
    .slice(+skip);
}

// `{"MB", GUC_UNIT_KB,`: a unit and the base unit it converts to.
const UNIT_CONVERSION = /\{\s*"(\w+)"\s*,\s*GUC_UNIT_(\w+)\s*,/g;

// Units of each base unit, from guc.c's conversion tables.
function units(source) {
  const found = new Map();
  for (const [, unit, base] of source.matchAll(UNIT_CONVERSION)) {
    if (!found.has(base)) found.set(base, new Set());
    found.get(base).add(unit);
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
const onlyDefinition = (name, defines) => (defines.get(name)?.size === 1 ? [...defines.get(name)][0] : undefined);
// A symbol standing for another, as long as there is only one way to read it.
function expand(symbol, defines) {
  for (let i = 0; i < 8 && defines.get(symbol)?.size === 1; i++) symbol = onlyDefinition(symbol, defines);
  return symbol;
}
const only = values => (values.length === 1 ? values[0] : undefined);

// Each of the functions below gives { schema, value } for one type of entry, `value` being the default.
function boolSetting(entry, { defines }) {
  const schema = { type: ['boolean', 'integer', 'string'], pattern: BOOLEAN, minimum: 0, maximum: 1 };
  // Before C23, `true` is itself a macro.
  const boot = /^(true|false)$/.test(entry.boot) ? entry.boot : expand(entry.boot, defines);
  const value = boot === 'true' || boot === 'false' ? boot === 'true' : undefined;
  return { schema, value };
}

function numericSetting(entry, { defines, conversions }, unit) {
  if (unit && !(conversions.has(unit) && UNIT_NAMES[unit])) throw new Error(`Unknown unit of ${entry.name}: ${unit}`);
  // With a unit, a fraction is rounded to the base unit.
  const type = entry.type === 'int' && !unit ? 'integer' : 'number';
  const suffix = unit ? `\\s*(${[...conversions.get(unit)].join('|')})?` : '';
  const schema = { type: [type, 'string'], pattern: `^\\s*${NUMBER}${suffix}\\s*$` };
  const low = numbers(entry.min || '', defines),
    high = numbers(entry.max || '', defines);
  if (low.length) schema.minimum = Math.min(...low);
  // DBL_MAX and the like are no limit worth stating.
  if (high.length) schema.maximum = Math.max(...high);
  return { schema, value: only(numbers(entry.boot || '', defines)) };
}

// The name of the option whose symbol the boot value is, or stands for.
function bootOption(symbol, options, defines) {
  for (let i = 0; i < 8 && symbol; i++) {
    const found = options.find(option => !option.hidden && option.symbol === symbol);
    if (found) return found.name;
    symbol = onlyDefinition(symbol, defines);
  }
}

function enumSetting(entry, { defines, sources, main }) {
  const options = choices(entry.options, sources, main);
  if (!options.length) throw new Error(`Unknown options of ${entry.name}: ${entry.options}`);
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
  return { schema, value: bootOption(entry.boot, options, defines) };
}

const stringSetting = (entry, { defines }) => ({
  schema: { type: 'string' },
  value: literal(expand(entry.boot, defines)),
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

// The list of renamed settings in guc.c, and one `"old", "new"` pair of it.
const OLD_NAMES = /map_old_guc_names\[\]\s*=\s*\{([\s\S]*?)NULL/;
const NAME_PAIR = /"(\w+)"\s*,\s*"(\w+)"/g;
// Read by the file parser itself.
const DIRECTIVES = [
  ['include', 'Reads another configuration file.'],
  ['include_if_exists', 'Reads another configuration file, if it exists.'],
  ['include_dir', 'Reads the .conf files of a directory.'],
];

// `files` maps the paths of the source tree to their texts.
function convert(files) {
  const data = files.get('src/backend/utils/misc/guc_parameters.dat');
  const tables = files.get('src/backend/utils/misc/guc_tables.c');
  const guc = files.get('src/backend/utils/misc/guc.c');
  if (!guc) throw new Error('No guc.c');
  const main = tables || guc;
  const entries = data ? fromData(data) : fromC(main);
  if (!entries.length) throw new Error('No GUC entries');
  const sources = new Map([...files].filter(([file]) => /\.[ch]$/.test(file)));
  const context = { main, sources, defines: macros(sources), conversions: units(guc) };

  const properties = {};
  for (const entry of entries) {
    // Neither may stand in a configuration file.
    if (entry.context === 'PGC_INTERNAL' || /\bGUC_DISALLOW_IN_FILE\b/.test(entry.flags)) continue;
    properties[entry.name] = property(entry, context);
  }

  // Old names the server still maps to new ones.
  const old = guc.match(OLD_NAMES)?.[1] || '';
  for (const [, from, to] of old.matchAll(NAME_PAIR)) {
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
  const schema = convert(files);
  const count = Object.keys(schema.properties).length;
  const expected = ['shared_buffers', 'work_mem', 'wal_level', 'DateStyle', 'shared_preload_libraries'];
  if (count < 300 || !expected.every(name => schema.properties[name])) {
    throw new Error(`Incomplete GUC parse: ${count} parameters`);
  }
  const rest = others.convert(texts);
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
