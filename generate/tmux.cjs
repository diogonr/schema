// tmux publishes no schema. options-table.c is the table it checks `set-option` against.
const path = require('node:path');
const { DIALECT, download, emit, github, newestStable, releasedSince } = require('../lib/schema.cjs');
const { parse, matches, match, string } = require('../lib/source.cjs');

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

// Adjacent string literals as one string, or nothing when a macro or an expression takes part. A hook's fields are
// already text.
function literal(node) {
  if (typeof node === 'string') return node;
  if (node?.type === 'string_literal') return string(node);
  if (node?.type !== 'concatenated_string') return;
  const parts = node.namedChildren.filter(part => part.type !== 'comment');
  if (parts.some(part => part.type !== 'string_literal')) return;
  return parts.map(string).join('');
}
const LIMITS = { INT_MAX: 2147483647, UINT_MAX: 4294967295, SHRT_MAX: 32767, USHRT_MAX: 65535 };
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `static const char *name[] = { "a", "b", NULL };`
const STRING_LIST = `(init_declarator
  declarator: (pointer_declarator declarator: (array_declarator declarator: (identifier) @name))
  value: (initializer_list) @list)`;
// `const struct options_table_entry options_table[] = { … }`, and `options_other_names[]`.
const ARRAY = name => `(init_declarator
  declarator: (array_declarator declarator: (identifier) @name (#eq? @name "${name}"))
  value: (initializer_list) @rows)`;
// A hook macro, such as `OPTIONS_TABLE_HOOK("name", "", "text")`: which hook, and its arguments.
const HOOK = `(call_expression
  function: (identifier) @hook (#match? @hook "^OPTIONS_TABLE_((AFTER_|PANE_|WINDOW_)?HOOK)$")
  arguments: (argument_list) @arguments)`;
// `.field = value`.
const FIELD = '(initializer_pair designator: (field_designator (field_identifier) @key) value: (_) @value)';
// Renamed options, `{ "old", "new" }`.
const NAME_PAIR = '(initializer_list . (string_literal) @from . (string_literal) @to .)';

// The fields a hook macro stands for: each a syntax node, or the text tmux would expand the macro to.
function hookEntry(hook, [name, value, text]) {
  if (hook !== 'AFTER_HOOK')
    return { name: literal(name), type: 'COMMAND', flags: ['OPTIONS_TABLE_IS_ARRAY'], default_str: value, text };
  return {
    name: `after-${literal(name)}`,
    type: 'COMMAND',
    flags: ['OPTIONS_TABLE_IS_ARRAY'],
    default_str: '',
    text: `Run after the ${literal(name)} command completes.`,
  };
}

// The fields of an entry written out, each as its syntax node but for the name, type and flags.
function fieldsEntry(row) {
  const fields = Object.fromEntries(matches(row, FIELD).map(({ key, value }) => [key.text, value]));
  return {
    ...fields,
    name: literal(fields.name),
    type: fields.type?.text.replace('OPTIONS_TABLE_', ''),
    flags: fields.flags ? matches(fields.flags, '(identifier) @flag').map(({ flag }) => flag.text) : [],
  };
}

// The entries of options_table[], up to its `{ .name = NULL }` one.
function tableEntries(rows) {
  const found = [];
  for (const row of rows.namedChildren) {
    const hook = row.type === 'call_expression' && match(row, HOOK);
    if (hook) {
      const args = hook.arguments.namedChildren.filter(arg => arg.type !== 'comment');
      found.push(hookEntry(hook.hook.text.slice('OPTIONS_TABLE_'.length), args));
    } else if (row.type === 'initializer_list') {
      const entry = fieldsEntry(row);
      if (entry.name === undefined) break;
      found.push(entry);
    }
  }
  return found;
}

// The entries of options_table[], the lists of words and the renamed options.
function entries(root) {
  const lists = new Map(
    matches(root, STRING_LIST)
      .filter(({ list }) => list.lastNamedChild?.type === 'null')
      .map(({ name, list }) => [
        name.text,
        list.namedChildren.filter(item => item.type === 'string_literal').map(string),
      ]),
  );
  const table = match(root, ARRAY('options_table'))?.rows;
  if (!table) throw new Error('No options_table[]');
  const renamed = match(root, ARRAY('options_other_names'))?.rows;
  const aliases = renamed ? matches(renamed, NAME_PAIR).map(({ from, to }) => [string(from), string(to)]) : [];
  return { found: tableEntries(table), lists, aliases };
}

// A whole number as written in C.
const INTEGER = /^-?\d+$/;
const integer = node => (INTEGER.test(node?.text) ? Number(node.text) : undefined);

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
      const limit = LIMITS[entry[key]?.text] ?? integer(entry[key]);
      if (limit !== undefined) schema[key] = limit;
    }
    return { schema, value: number };
  }
  if (entry.type === 'CHOICE') {
    const choices = lists.get(entry.choices?.text);
    if (!choices) throw new Error(`Unknown choices of ${entry.name}: ${entry.choices?.text}`);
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

const isArray = entry => entry.flags.includes('OPTIONS_TABLE_IS_ARRAY');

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

async function convert(text) {
  const { found, lists, aliases } = entries(await parse('c', text));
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
  const schema = await convert(await download(source));
  const count = Object.keys(schema.properties).length;
  if (count < 120 || !schema.properties.prefix || !schema.properties['status-style'])
    throw new Error(`Incomplete options-table.c parse: ${count} options`);
  emit(out, { schemas: { options: schema }, version, source });
  console.log(`tmux ${version}: ${count} options`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
