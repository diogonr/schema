// tmux publishes no schema. options-table.c is the table it checks `set-option` against.
const path = require('node:path');
const { DIALECT, download, emit, github, newestStable, releasedSince } = require('../lib/schema.cjs');

const REPOSITORY = 'tmux/tmux';
// `3.5a`, `3.8` or `3.7-rc2`: not semver. A release candidate comes before its release, a letter after it.
function order(version) {
  const match = version.match(/^(\d+)\.(\d+)([a-z]?)(?:-rc(\d*))?$/);
  return match && [+match[1], +match[2], match[3], match[4] === undefined ? Infinity : +match[4] || 0];
}
function compare(a, b) {
  const x = order(a),
    y = order(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// Comments and string literals are matched together, so that neither is read inside the other.
const uncomment = source =>
  source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\//g, (_, literal) => literal || ' ');
const STRING = /"((?:\\.|[^"\\\n])*)"/g;
// Adjacent string literals as one string, or nothing when a macro or an expression takes part.
function literal(text) {
  if (text === undefined || text.replace(STRING, '').trim()) return;
  return [...text.matchAll(STRING)]
    .map(match => match[1].replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t' })[c] || c))
    .join('');
}
const LIMITS = { INT_MAX: 2147483647, UINT_MAX: 4294967295, SHRT_MAX: 32767, USHRT_MAX: 65535 };
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `static const char *name[] = { "a", "b", NULL };`
const STRING_LIST = /(\w+)\[\]\s*=\s*\{([^{}]*?)NULL\s*\}/g;
// The table, up to its `{ .name = NULL }` entry.
const OPTIONS_TABLE = /\boptions_table\[\]\s*=\s*\{([\s\S]*?)\{\s*\.name\s*=\s*NULL\s*\}/;
// One entry of the table: a hook macro, such as `OPTIONS_TABLE_HOOK("name", "")` (groups 1 and 2: which hook and its
// string arguments), or `{ .name = "status", … }` (group 3: the fields, whose braces are only inside strings).
const TABLE_ENTRY =
  /OPTIONS_TABLE_((?:AFTER_|PANE_|WINDOW_)?HOOK)\(((?:\s*"(?:\\.|[^"\\\n])*"\s*,?)+)\)|\{\s*(\.name\s*=(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^"'{}])*)\}/g;
// An argument made of adjacent strings: splits at the commas outside strings.
const STRING_ARGUMENT = /(?:\s*"(?:\\.|[^"\\\n])*")+/g;
// `.field = value`, the commas inside a string not ending the value.
const FIELD = /\.(\w+)\s*=\s*((?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^,"'])+)/g;
// Renamed options, `{ "old", "new" }`.
const OTHER_NAMES = /options_other_names\[\]\s*=\s*\{([\s\S]*?)\{\s*NULL/;
const NAME_PAIR = /\{\s*"([^"]+)",\s*"([^"]+)"\s*\}/g;

// The fields a hook macro stands for.
function hookEntry(hook, args) {
  const [name, value, text] = args.match(STRING_ARGUMENT);
  if (hook !== 'AFTER_HOOK')
    return { name: literal(name), type: 'COMMAND', flags: 'IS_ARRAY', default_str: value, text };
  return {
    name: `after-${literal(name)}`,
    type: 'COMMAND',
    flags: 'IS_ARRAY',
    default_str: '""',
    text: `"Run after the ${literal(name)} command completes."`,
  };
}

// The fields of an entry written out, each as its source text but for the name and type.
function fieldsEntry(body) {
  const fields = Object.fromEntries([...body.matchAll(FIELD)].map(([, key, value]) => [key, value.trim()]));
  return { ...fields, name: literal(fields.name), type: fields.type?.replace('OPTIONS_TABLE_', '') };
}

// The entries of options_table[], each as its fields' source text.
function entries(source) {
  const lists = new Map(
    [...source.matchAll(STRING_LIST)].map(([, name, body]) => [
      name,
      [...body.matchAll(STRING)].map(match => match[1]),
    ]),
  );
  const table = source.match(OPTIONS_TABLE)?.[1];
  if (!table) throw new Error('No options_table[]');
  const found = [...table.matchAll(TABLE_ENTRY)].map(([, hook, args, body]) =>
    hook ? hookEntry(hook, args) : fieldsEntry(body),
  );
  const renamed = source.match(OTHER_NAMES)?.[1] || '';
  const aliases = [...renamed.matchAll(NAME_PAIR)].map(([, from, to]) => [from, to]);
  return { found, lists, aliases };
}

// A whole number as written in C.
const INTEGER = /^-?\d+$/;
const integer = text => (INTEGER.test(text) ? Number(text) : undefined);

// The words of a choice option.
function choiceSchema(choices) {
  // tmux spells flags `on`/`off` and counts as digits, which the JSON view may give as such.
  const booleans = choices.includes('on') || choices.includes('off') ? [true, false] : [];
  const counts = choices.filter(choice => /^\d+$/.test(choice)).map(Number);
  if (!booleans.length && !counts.length) return { type: 'string', enum: choices };
  const type = ['string'];
  if (booleans.length) type.push('boolean');
  if (counts.length) type.push('integer');
  return { type, enum: [...choices, ...booleans, ...counts] };
}

// A glob such as `#*[0-9]?` as a regex.
function globPattern(glob) {
  const wildcards = { '*': '.*', '?': '.' };
  // Splitting on a group keeps the wildcards, at the odd places.
  const parts = glob.split(/(\*|\?|\[[^\]]*\])/);
  return `^${parts.map((part, i) => (i % 2 ? (wildcards[part] ?? part) : escape(part))).join('')}$`;
}

// The schema of the value of one entry, and its default.
function valueOf(entry, lists) {
  const number = integer(entry.default_num);
  if (entry.type === 'FLAG') {
    return { schema: { type: 'boolean' }, value: number === undefined ? undefined : number !== 0 };
  }
  if (entry.type === 'NUMBER') {
    const schema = { type: 'integer' };
    for (const key of ['minimum', 'maximum']) {
      const limit = LIMITS[entry[key]] ?? integer(entry[key]);
      if (limit !== undefined) schema[key] = limit;
    }
    return { schema, value: number };
  }
  if (entry.type === 'CHOICE') {
    const choices = lists.get(entry.choices);
    if (!choices) throw new Error(`Unknown choices of ${entry.name}: ${entry.choices}`);
    // The default is the index of a choice.
    return { schema: choiceSchema(choices), value: choices[number] };
  }
  if (['STRING', 'KEY', 'COMMAND', 'COLOUR'].includes(entry.type)) {
    const schema = { type: 'string' };
    const glob = literal(entry.pattern);
    if (glob) schema.pattern = globPattern(glob);
    return { schema, value: literal(entry.default_str) };
  }
  throw new Error(`Unknown type of ${entry.name}: ${entry.type}`);
}

const isArray = entry => /\bIS_ARRAY\b|OPTIONS_TABLE_IS_ARRAY/.test(entry.flags);

function property(entry, lists) {
  const { schema, value } = valueOf(entry, lists);
  const description = [literal(entry.text), literal(entry.unit) && `Unit: ${literal(entry.unit)}.`]
    .filter(Boolean)
    .join(' ');
  const annotations = { ...(description && { description }), ...(value !== undefined && { default: value }) };
  // An array option also takes one value.
  if (isArray(entry)) return { anyOf: [schema, { type: 'array', items: schema }], ...annotations };
  return { ...schema, ...annotations };
}

function convert(text) {
  const { found, lists, aliases } = entries(uncomment(text));
  const properties = {},
    arrays = [];
  for (const entry of found) {
    properties[entry.name] = property(entry, lists);
    if (isArray(entry)) arrays.push(entry.name);
  }
  for (const [from, to] of aliases) {
    if (!properties[to]) continue;
    properties[from] = properties[to];
    if (arrays.includes(to)) arrays.push(from);
  }
  // `name[0]` sets one member.
  const member = `^(${arrays.map(escape).join('|')})\\[[0-9]+\\]$`;
  return {
    $schema: DIALECT,
    title: 'tmux options',
    type: 'object',
    properties,
    patternProperties: {
      '^@': { description: 'A user option.' },
      ...(arrays.length && { [member]: { type: 'string', description: 'One member of an array option.' } }),
    },
    additionalProperties: false,
  };
}

// Releases, newest version first.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(release => !release.draft && order(release.tag_name))
    .map(release => ({
      version: release.tag_name,
      prerelease: release.prerelease || /-rc/.test(release.tag_name),
      published: Date.parse(release.published_at),
    }))
    .sort((a, b) => compare(b.version, a.version));
}
const recent = async since => releasedSince(await releases(), since, 'tmux');

async function main(version, out = path.join(__dirname, '../tmux')) {
  version ||= newestStable(await releases(), 'tmux');
  const source = `https://raw.githubusercontent.com/${REPOSITORY}/${version}/options-table.c`;
  const schema = convert(await download(source));
  const count = Object.keys(schema.properties).length;
  if (count < 120 || !schema.properties.prefix || !schema.properties['status-style'])
    throw new Error(`Incomplete options-table.c parse: ${count} options`);
  emit(out, { schemas: { options: schema }, version, source });
  console.log(`tmux ${version}: ${count} options`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
