// Neovim publishes no schema. src/nvim/options.lua declares every option; it is read as data, never run.
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { deprecated, document, escapeRegExp } from '../lib/shape.ts';
import { match, type Node, parse, string } from '../lib/source.ts';
import { githubReleases, semverVersioning } from '../lib/versions.ts';

const REPOSITORY = 'neovim/neovim';

const OPAQUE = Symbol('expression');

// A value of the table as data: a table, a string, a number or a boolean, or the mark of an expression that is none.
interface Table {
  list: Value[];
  fields: Record<string, Value>;
}
type Value = Table | string | number | boolean | typeof OPAQUE;

// What an option declares, as far as it is read.
interface Declaration {
  full_name: string;
  abbreviation?: string;
  alias?: string | Table;
  type: string;
  list?: string;
  scope?: Table;
  validation_cb?: string;
  schema?: { fields: Shape };
  defaults?: Value;
  short_desc?: string;
  desc?: string;
  immutable?: boolean;
}
// The `schema` of an option: the words or keys it accepts.
interface Shape {
  flags?: Table;
  enum?: Table;
  set?: Table;
  dict?: Table;
  chars?: Table;
}

// `local options = { … }`: the table the file declares.
const OPTIONS = `(chunk (variable_declaration (assignment_statement
  (variable_list . name: (identifier) @name (#eq? @name "options") .)
  (expression_list . value: (table_constructor) @table .))))`;

// The text of a Lua string. A long string `[[ … ]]` is read as it is, without the line break after its opening
// brackets; a quoted one with its escapes read.
function text(node: Node): string {
  const content = string(node.childForFieldName('content')) ?? '';
  return node.text.startsWith('[') ? content.replace(/^\r?\n/, '') : content;
}

// A value of the table as data. Names, calls, field accesses and concatenations are opaque, except `N_('text')`, a
// string marked for translation.
function value(node: Node): Value {
  switch (node.type) {
    case 'table_constructor':
      return constructor(node);
    case 'string':
      return text(node);
    case 'number':
      return Number(node.text);
    case 'true':
      return true;
    case 'false':
      return false;
    case 'parenthesized_expression':
      return value(node.namedChild(0) as Node);
    case 'unary_expression': {
      const operand = node.childForFieldName('operand') as Node;
      return node.child(0)?.type === '-' && operand.type === 'number' ? -Number(operand.text) : OPAQUE;
    }
    case 'function_call': {
      const [argument, ...rest] = (node.childForFieldName('arguments') as Node).namedChildren;
      if (node.childForFieldName('name')?.text === 'N_' && argument && !rest.length) return value(argument);
      return OPAQUE;
    }
    default:
      return OPAQUE;
  }
}

// `{ 'a', key = value, ['other key'] = value }`
function constructor(node: Node): Table {
  const result: Table = { list: [], fields: {} };
  for (const field of node.namedChildren) {
    if (field?.type !== 'field') continue;
    const key = field.childForFieldName('name');
    const item = value(field.childForFieldName('value') as Node);
    if (!key) result.list.push(item);
    // `[key] = value` gives the key as an expression, `key = value` as a name.
    else result.fields[field.child(0)?.type === '[' ? String(value(key)) : key.text] = item;
  }
  return result;
}

// The table after `local options =`.
async function optionsTable(source: string): Promise<Table> {
  const found = match(await parse('lua', source), OPTIONS);
  if (!found) throw new Error('No options table');
  return constructor(found.table);
}

// Validators that accept exactly the values the option's schema names, and what each accepts besides.
const EXACT: Record<string, { values?: string[]; pattern?: string }> = {
  validate_str_generic: {},
  validate_backupcopy: {},
  validate_buftype: {},
  validate_fileformat: {},
  validate_sessionoptions: {},
  validate_cursorlineopt: {},
  validate_lispoptions: {},
  validate_backspace: { values: ['2'] },
  validate_signcolumn: { pattern: 'auto:[1-8]-[2-9]' },
};
// The words of a list, each as written or the first of its entry.
const strings = (node?: Table): string[] =>
  (node?.list ?? []).map(item => (typeof item === 'string' ? item : ((item as Table).list[0] as string)));

// What a key of a dictionary option takes, by its declared kind.
const KINDS: Record<string, string[]> = {
  num: ['integer', 'string', 'boolean'],
  snum: ['integer', 'string', 'boolean'],
  str: ['string', 'integer', 'boolean'],
};

// One `'name'` or `{ 'name', 'kind', extra }` of a `dict`, as [name, schema].
function dictKey(item: Value): [string, Schema] {
  if (typeof item === 'string') return [item, { type: 'boolean' }];
  const [name, kind, extra] = (item as Table).list as [string, string, Table];
  if (kind === 'enum')
    return [name, { type: ['string', 'boolean'], enum: [...strings(extra.fields.values as Table), false] }];
  if (!KINDS[kind]) throw new Error(`Unknown kind of key: ${kind}`);
  return [name, { type: KINDS[kind] }];
}

// The keys of a `key:value` option given as a table.
function map(shape: Shape): Record<string, Schema> | undefined {
  if (shape.dict) return Object.fromEntries(shape.dict.list.map(dictKey));
  if (shape.chars) return Object.fromEntries(strings(shape.chars).map(name => [name, { type: ['string', 'boolean'] }]));
}

// The words a string option accepts, when its validator accepts no others.
function exactValues(validator: (typeof EXACT)[string] | undefined, shape: Shape): string[] | undefined {
  if (!validator) return;
  const values = [...strings(shape.flags), ...strings(shape.enum), ...strings(shape.set), ...(validator.values ?? [])];
  return values.length ? values : undefined;
}

// An option that holds one of `values`.
function choiceOption(declaration: Declaration, values: string[], pattern?: string): Schema {
  // An empty string unsets the local value of a global-local option.
  if (strings(declaration.scope).length > 1 && !values.includes('')) values.push('');
  if (pattern) return { type: 'string', anyOf: [{ enum: values }, { pattern: `^${pattern}$` }] };
  return { type: 'string', enum: values };
}

// The string form of an option: any text, or `values` separated by commas.
function listString(values?: string[]): Schema {
  if (!values) return { type: 'string' };
  const one = `(?:${values.map(escapeRegExp).join('|')})`;
  return { type: 'string', pattern: `^(?:${one}(?:,|$))*$` };
}

// The table form of a flag or `key:value` option.
function objectBranch(flags: boolean, shape: Shape, list: string): Schema | undefined {
  // Read for every option with a table form, so that an unknown kind of key is always reported.
  const keys = map(shape);
  if (flags) return { type: 'object', additionalProperties: { type: 'boolean' } };
  if (!shape.dict && !list.endsWith('colon')) return;
  if (keys) return { type: 'object', properties: keys, additionalProperties: false };
  return { type: 'object', additionalProperties: { type: ['string', 'integer', 'boolean'] } };
}

// The value of one option: its scalar `:set` form, and the tables `vim.opt` also takes.
function option(declaration: Declaration): Schema {
  const { type, list, full_name: name } = declaration;
  const shape = declaration.schema?.fields ?? {};
  const flags = list === 'flags' || list === 'flagscomma';
  if (type === 'boolean') return { type: 'boolean' };
  if (type === 'number') {
    // A key, which may be given by its name.
    const key = name === 'wildchar' || name === 'wildcharm';
    return { type: key ? ['integer', 'string'] : 'integer' };
  }
  if (!['string', 'func', 'expr'].includes(type)) throw new Error(`Unknown type of ${name}: ${type}`);
  const exact = declaration.validation_cb ? EXACT[declaration.validation_cb] : undefined;
  const values = exactValues(exact, shape);
  if (values && !list) return choiceOption(declaration, values, exact?.pattern);
  const text = listString(values);
  if (!list && !shape.dict) return text;
  const branches = [text];
  if (list) branches.push({ type: 'array', items: values ? { type: 'string', enum: values } : { type: 'string' } });
  const object = objectBranch(flags, shape, list ?? '');
  if (object) branches.push(object);
  return { anyOf: branches };
}

function dedent(text: string): string {
  const lines = text.replace(/\s+$/, '').split('\n');
  const indent = Math.min(
    ...lines.filter(line => line.trim()).map(line => (line.match(/^ */) as RegExpMatchArray)[0].length),
  );
  return lines.map(line => line.slice(indent)).join('\n');
}

// The default of an option, when it is the same everywhere.
function defaultOf({ defaults }: Declaration): Value | undefined {
  if (typeof defaults !== 'object') return defaults === OPAQUE ? undefined : defaults;
  // A table of defaults with `doc` or `condition` depends on the platform or the session.
  const { condition, doc, meta, if_true } = defaults.fields;
  return condition || doc || meta ? undefined : if_true;
}

function property(declaration: Declaration): Schema {
  const short = declaration.short_desc;
  const isDeprecated = short === 'Deprecated';
  const description = [
    isDeprecated && 'Deprecated.',
    declaration.immutable && 'Cannot be changed.',
    declaration.desc ? dedent(declaration.desc) : !isDeprecated && short,
  ]
    .filter(Boolean)
    .join('\n');
  const preset = defaultOf(declaration);
  const schema = {
    ...option(declaration),
    ...(description && { description }),
    ...(['string', 'number', 'boolean'].includes(typeof preset) && { default: preset }),
  };
  return isDeprecated ? deprecated(schema) : schema;
}

export async function convert(source: string): Promise<Schema> {
  const options = (await optionsTable(source)).fields.options as Table | undefined;
  if (!options) throw new Error('No options list');
  const properties: Record<string, Schema> = {};
  const aliases: [string, string][] = [];
  for (const { fields } of options.list as Table[]) {
    const declaration = fields as unknown as Declaration;
    properties[declaration.full_name] = property(declaration);
    const others = typeof declaration.alias === 'string' ? [declaration.alias] : strings(declaration.alias);
    for (const alias of [declaration.abbreviation, ...others]) if (alias) aliases.push([alias, declaration.full_name]);
  }
  for (const [from, to] of aliases) properties[from] ||= properties[to];
  return document({ title: 'Neovim options', properties, additionalProperties: false });
}

const generator = defineGenerator({
  app: 'neovim',
  repository: REPOSITORY,
  // The `stable` and `nightly` tags move, so they are no versions.
  versions: githubReleases(REPOSITORY, {
    versioning: semverVersioning,
    filter: release => /^v\d/.test(release.tag_name),
  }),
  sources: { options: 'src/nvim/options.lua' },
  convert: async ({ options }) => ({ schemas: { options: await convert(options) } }),
  expect: { options: { keys: 500, has: ['number', 'shiftwidth', 'listchars'] } },
  // The descriptions are Neovim's, so its licence goes along.
  license: 'LICENSE.txt',
  source: 'options',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
