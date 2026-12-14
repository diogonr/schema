// tmux publishes no schema. options-table.c is the table it checks `set-option` against.
import { DIALECT, type Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { match, matches, type Node, parse, string } from '../lib/source.ts';
import { githubReleases, type Versioning } from '../lib/versions.ts';

const REPOSITORY = 'tmux/tmux';
// `3.5a`, `3.8` or `3.7-rc2`: not semver. A release candidate comes before its release, a letter after it.
type Order = [number, number, string, number];
function order(version: string): Order | undefined {
  const match = version.match(/^(\d+)\.(\d+)([a-z]?)(?:-rc(\d*))?$/);
  return match ? [+match[1], +match[2], match[3], match[4] === undefined ? Infinity : +match[4] || 0] : undefined;
}
// Newest first. A tag that is no version is left out.
const versioning: Versioning<Order> = {
  parse: order,
  prerelease: key => key[3] !== Number.POSITIVE_INFINITY,
  compare(a, b) {
    for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] < b[i] ? 1 : -1;
    return 0;
  },
};

// Adjacent string literals as one string, or nothing when a macro or an expression takes part. A hook's fields are
// already text.
function literal(node: Node | string | null | undefined): string | undefined {
  if (typeof node === 'string') return node;
  if (node?.type === 'string_literal') return string(node);
  if (node?.type !== 'concatenated_string') return;
  const parts = node.namedChildren.filter(part => part && part.type !== 'comment') as Node[];
  if (parts.some(part => part.type !== 'string_literal')) return;
  return parts.map(part => string(part)).join('');
}
const LIMITS: Record<string, number> = { INT_MAX: 2147483647, UINT_MAX: 4294967295, SHRT_MAX: 32767, USHRT_MAX: 65535 };
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `static const char *name[] = { "a", "b", NULL };`
const STRING_LIST = `(init_declarator
  declarator: (pointer_declarator declarator: (array_declarator declarator: (identifier) @name))
  value: (initializer_list) @list)`;
// `const struct options_table_entry options_table[] = { … }`, and `options_other_names[]`.
const ARRAY = (name: string) => `(init_declarator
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
// An entry's fields: each a syntax node, or the text a hook macro stands for.
interface Entry {
  [field: string]: Node | string | string[] | undefined;
  name?: string;
  type?: string;
  flags: string[];
}

function hookEntry(hook: string, [name, value, text]: Node[]): Entry {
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
function fieldsEntry(row: Node): Entry {
  const fields: Record<string, Node> = Object.fromEntries(
    matches(row, FIELD).map(({ key, value }) => [key.text, value]),
  );
  return {
    ...fields,
    name: literal(fields.name),
    type: fields.type?.text.replace('OPTIONS_TABLE_', ''),
    flags: fields.flags ? matches(fields.flags, '(identifier) @flag').map(({ flag }) => flag.text) : [],
  };
}

// The entries of options_table[], up to its `{ .name = NULL }` one.
function tableEntries(rows: Node): Entry[] {
  const found: Entry[] = [];
  for (const row of rows.namedChildren) {
    if (!row) continue;
    const hook = row.type === 'call_expression' && match(row, HOOK);
    if (hook) {
      const args = hook.arguments.namedChildren.filter(arg => arg && arg.type !== 'comment') as Node[];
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
function entries(root: Node) {
  const lists = new Map<string, string[]>(
    matches(root, STRING_LIST)
      .filter(({ list }) => list.lastNamedChild?.type === 'null')
      .map(({ name, list }) => [
        name.text,
        list.namedChildren.filter(item => item?.type === 'string_literal').map(item => string(item as Node)),
      ]),
  );
  const table = match(root, ARRAY('options_table'))?.rows;
  if (!table) throw new Error('No options_table[]');
  const renamed = match(root, ARRAY('options_other_names'))?.rows;
  const aliases: [string, string][] = renamed
    ? matches(renamed, NAME_PAIR).map(({ from, to }) => [string(from), string(to)])
    : [];
  return { found: tableEntries(table), lists, aliases };
}

// A whole number as written in C.
const INTEGER = /^-?\d+$/;
const integer = (node: Entry[string]) =>
  typeof node === 'object' && !Array.isArray(node) && INTEGER.test(node.text) ? Number(node.text) : undefined;
// A field's text, when it is a string literal or a hook's text.
const field = (node: Entry[string]) => (Array.isArray(node) ? undefined : literal(node));
const text = (node: Entry[string]) => (typeof node === 'object' && !Array.isArray(node) ? node.text : undefined);

// The words of a choice option.
function choiceSchema(choices: string[]): Schema {
  // tmux spells flags `on`/`off` and counts as digits, which the JSON view may give as such.
  const booleans = choices.includes('on') || choices.includes('off') ? [true, false] : [];
  const counts = choices.filter(choice => /^\d+$/.test(choice)).map(Number);
  if (!booleans.length && !counts.length) return { type: 'string', enum: choices };
  const type: string[] = ['string'];
  if (booleans.length) type.push('boolean');
  if (counts.length) type.push('integer');
  return { type, enum: [...choices, ...booleans, ...counts] };
}

// A glob such as `#*[0-9]?` as a regex.
function globPattern(glob: string): string {
  const wildcards: Record<string, string> = { '*': '.*', '?': '.' };
  // Splitting on a group keeps the wildcards, at the odd places.
  const parts = glob.split(/(\*|\?|\[[^\]]*\])/);
  return `^${parts.map((part, i) => (i % 2 ? (wildcards[part] ?? part) : escape(part))).join('')}$`;
}

// The schema of the value of one entry, and its default.
function valueOf(entry: Entry, lists: Map<string, string[]>): { schema: Schema; value: unknown } {
  const number = integer(entry.default_num);
  if (entry.type === 'FLAG') {
    return { schema: { type: 'boolean' }, value: number === undefined ? undefined : number !== 0 };
  }
  if (entry.type === 'NUMBER') {
    const schema: Schema = { type: 'integer' };
    for (const key of ['minimum', 'maximum']) {
      const limit = LIMITS[text(entry[key]) ?? ''] ?? integer(entry[key]);
      if (limit !== undefined) schema[key] = limit;
    }
    return { schema, value: number };
  }
  if (entry.type === 'CHOICE') {
    const choices = lists.get(text(entry.choices) ?? '');
    if (!choices) throw new Error(`Unknown choices of ${entry.name}: ${text(entry.choices)}`);
    // The default is the index of a choice.
    return { schema: choiceSchema(choices), value: number === undefined ? undefined : choices[number] };
  }
  if (['STRING', 'KEY', 'COMMAND', 'COLOUR'].includes(entry.type ?? '')) {
    const schema: Schema = { type: 'string' };
    const glob = field(entry.pattern);
    if (glob) schema.pattern = globPattern(glob);
    return { schema, value: field(entry.default_str) };
  }
  throw new Error(`Unknown type of ${entry.name}: ${entry.type}`);
}

const isArray = (entry: Entry) => entry.flags.includes('OPTIONS_TABLE_IS_ARRAY');

function property(entry: Entry, lists: Map<string, string[]>): Schema {
  const { schema, value } = valueOf(entry, lists);
  const description = [field(entry.text), field(entry.unit) && `Unit: ${field(entry.unit)}.`].filter(Boolean).join(' ');
  const annotations = { ...(description && { description }), ...(value !== undefined && { default: value }) };
  // An array option also takes one value.
  if (isArray(entry)) return { anyOf: [schema, { type: 'array', items: schema }], ...annotations };
  return { ...schema, ...annotations };
}

export async function convert(source: string): Promise<Schema> {
  const { found, lists, aliases } = entries(await parse('c', source));
  const properties: Record<string, Schema> = {},
    arrays: string[] = [];
  for (const entry of found) {
    const name = entry.name as string;
    properties[name] = property(entry, lists);
    if (isArray(entry)) arrays.push(name);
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

const generator = defineGenerator({
  app: 'tmux',
  repository: REPOSITORY,
  // Releases, newest version first. A release candidate counts as a pre-release whatever GitHub says.
  versions: githubReleases(REPOSITORY, {
    versioning,
    prerelease: release => release.prerelease || /-rc/.test(release.tag_name),
  }),
  sources: { options: 'options-table.c' },
  convert: async ({ options }) => ({ schemas: { options: await convert(options) } }),
  expect: { options: { keys: 120, has: ['prefix', 'status-style'] } },
  source: 'options',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
