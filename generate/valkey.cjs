// Valkey publishes no schema. src/config.c is the table it loads valkey.conf against; the annotated valkey.conf
// describes the directives.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, github, download, emit, newestStable, releasedSince } = require('../lib/schema.cjs');

const REPOSITORY = 'valkey-io/valkey';

// A C string or character literal (group 1), or a `/* */` or `//` comment.
const LITERAL_OR_COMMENT = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
// Comments and literals are matched together, so that neither is read inside the other.
const uncomment = source => source.replace(LITERAL_OR_COMMENT, (_, literal) => literal || ' ');
// A whole string literal.
const STRING_LITERAL = /^"(?:\\.|[^"\\\n])*"$/;
const string = text => (STRING_LITERAL.test(text) ? text.slice(1, -1).replace(/\\(.)/g, '$1') : undefined);

// `#define NAME value`
const DEFINE = /^[ \t]*#[ \t]*define[ \t]+(\w+)[ \t]+(\S[^\n]*)$/gm;

// `#define NAME value` of server.h, where there is one value only.
function defines(header) {
  const found = new Map();
  for (const [, name, value] of uncomment(header).matchAll(DEFINE)) {
    const differs = found.has(name) && found.get(name) !== value.trim();
    found.set(name, differs ? undefined : value.trim());
  }
  return found;
}
const LIMITS = { INT_MIN: -2147483648, INT_MAX: 2147483647, UINT_MAX: 4294967295 };
// `-1`, `100` or `10ULL`.
const INTEGER_LITERAL = /^-?\d+(u?ll?)?$/i;

// One factor of an expression: a literal, a limit or a macro.
function factor(part, macros, seen) {
  if (INTEGER_LITERAL.test(part)) return parseInt(part, 10);
  if (LIMITS[part] !== undefined) return LIMITS[part];
  // A macro may stand for another, five deep at most.
  if (seen < 5 && macros.get(part)) return number(macros.get(part), macros, seen + 1);
}

// An integer expression of literals, `*` and `<<`. Limits of 64 bits are left out.
function number(text, macros, seen = 0) {
  const shift = text.split('<<');
  if (shift.length === 2) {
    const [a, b] = shift.map(part => number(part, macros, seen));
    return a === undefined || b === undefined ? undefined : a * 2 ** b;
  }
  const factors = text.replace(/[()]/g, '').split('*');
  let product = 1;
  for (const part of factors.map(part => part.trim())) {
    const value = factor(part, macros, seen);
    if (value === undefined) return;
    product *= value;
  }
  return product;
}

// The body of the table of directives, up to its `{NULL}` entry.
const CONFIG_TABLE = /\bstandardConfig static_configs\[\]\s*=\s*\{([\s\S]*?)\{\s*NULL\s*\}/;
// Only debug builds that log requests have these.
const DEBUG_BLOCK = /^#ifdef LOG_REQ_RES$[\s\S]*?^#endif$/gm;
// `createBoolConfig("appendonly", …)`: the kind and the arguments, which may hold strings and one level of parentheses.
const CONFIG_CALL = /\bcreate(\w+)Config\(((?:"(?:\\.|[^"\\\n])*"|\([^()]*\)|[^()"])*)\)/g;
// One argument: the commas inside strings and parentheses do not end it.
const ARGUMENT = /(?:"(?:\\.|[^"\\\n])*"|\([^()]*\)|[^,"()])+/g;

// The entries of static_configs[], each as its macro and arguments.
function entries(source) {
  const table = source.match(CONFIG_TABLE)?.[1];
  if (!table) throw new Error('No static_configs[]');
  const built = table.replace(DEBUG_BLOCK, '');
  return [...built.matchAll(CONFIG_CALL)].map(([, kind, body]) => ({
    kind,
    args: body.match(ARGUMENT).map(part => part.trim()),
  }));
}

// `configEnum name[] = { … };` and one `{"word", CONSTANT}` of it.
const ENUM_TABLE = /\bconfigEnum (\w+)\[\]\s*=\s*\{([\s\S]*?)\};/g;
const ENUM_ROW = /\{\s*"([^"]*)",\s*([^{}]*?)\s*\}/g;

// Table name to its [word, constant] pairs.
function enums(source) {
  const tables = [...source.matchAll(ENUM_TABLE)].map(([, name, body]) => [
    name,
    [...body.matchAll(ENUM_ROW)].map(([, value, constant]) => [value, constant]),
  ]);
  return new Map(tables);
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
  if (!/\bMEMORY_CONFIG\b/.test(flags)) return ['-?\\d+'];
  const forms = [`\\d+(${either(['b', 'k', 'kb', 'm', 'mb', 'g', 'gb'])})?`];
  if (/\bSIGNED_MEMORY_CONFIG\b/.test(flags)) forms.push('-\\d+');
  if (/\bPERCENT_CONFIG\b/.test(flags)) forms.push('\\d+%');
  return forms;
}

const safe = value => value !== undefined && Number.isSafeInteger(value);

// `lower` and `upper` are the declared bounds, `flags` the argument that says how the number is written.
function numeric([lower, upper], flags, macros) {
  const min = number(lower, macros),
    max = number(upper, macros);
  if (/\bOCTAL_CONFIG\b/.test(flags)) {
    // Written and read in octal: the digits of `700`, not the number.
    return { type: ['integer', 'string'], minimum: 0, maximum: 777, pattern: '^[0-7]{1,4}$' };
  }
  const forms = numericForms(flags);
  // A negative number stands for a percentage, which the file writes with `%`.
  const minimum = /\bPERCENT_CONFIG\b/.test(flags) ? 0 : min;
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
  return { schema: TEXT, value: string(set) ?? string(macros.get(set) ?? '') };
}

function enumDirective(name, args, lists) {
  const choices = lists.get(args[3]);
  if (!choices) throw new Error(`Unknown values of ${name}: ${args[3]}`);
  const values = choices.map(([choice]) => choice);
  if (/\bMULTI_ARG_CONFIG\b/.test(args[2])) {
    // Several words in one string, or a list of them.
    const schema = {
      anyOf: [
        { type: 'string', pattern: `^\\s*(${either(values)}(\\s+|$))*$` },
        { type: 'array', items: words(values) },
      ],
    };
    return { schema };
  }
  const value = choices.find(([, constant]) => constant === args[5])?.[0];
  return { schema: words(values), value };
}

function numberDirective(args, macros) {
  const schema = numeric(args.slice(3, 5), args[7], macros);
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
const LOADER = /\bvoid loadServerConfigFromString\(([\s\S]*?)^\}/m;
// `!strcasecmp(argv[0], "include")`
const LOADER_DIRECTIVE = /!strcasecmp\(argv\[0\], "([\w-]+)"\)/g;
const DEPRECATED_LIST = /deprecated_configs\[\]\s*=\s*\{([\s\S]*?)\{\s*NULL/;
const DEPRECATED_ROW = /\{\s*"([\w-]+)"/g;

// `text` is config.c, `conf` valkey.conf and `header` server.h.
function convert(text, conf = '', header = '') {
  const source = uncomment(text);
  const lists = enums(source),
    macros = defines(header);
  const properties = {},
    aliases = [];
  for (const entry of entries(source)) {
    const name = string(entry.args[0]),
      alias = string(entry.args[1]);
    if (name === undefined) throw new Error(`A name is not a literal: ${entry.args[0]}`);
    const { schema, value } = directive(entry, name, lists, macros);
    properties[name] = { ...schema, ...(value !== undefined && { default: value }) };
    if (alias !== undefined) aliases.push([alias, name]);
  }
  // Directives the file loader reads itself, each of which may repeat.
  const loader = source.match(LOADER)?.[1] || '';
  for (const [, name] of loader.matchAll(LOADER_DIRECTIVE)) {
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
  const gone = loader.match(DEPRECATED_LIST)?.[1] || '';
  for (const [, name] of gone.matchAll(DEPRECATED_ROW)) {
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
const recent = async since => releasedSince(await releases(), since, 'Valkey');

async function main(version, out = path.join(__dirname, '../valkey')) {
  version ||= newestStable(await releases(), 'Valkey');
  const raw = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const source = `${raw}/src/config.c`;
  const schema = convert(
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
