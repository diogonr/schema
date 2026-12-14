// Neovim publishes no schema. src/nvim/options.lua declares every option; it is read as data, never run.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, emit } = require('../lib/emit.ts');
const { download, github } = require('../lib/upstream.ts');
const { choose } = require('../lib/versions.ts');
const { parse, match, string } = require('../lib/source.ts');

const REPOSITORY = 'neovim/neovim';

const OPAQUE = Symbol('expression');

// `local options = { … }`: the table the file declares.
const OPTIONS = `(chunk (variable_declaration (assignment_statement
  (variable_list . name: (identifier) @name (#eq? @name "options") .)
  (expression_list . value: (table_constructor) @table .))))`;

// The text of a Lua string. A long string `[[ … ]]` is read as it is, without the line break after its opening
// brackets; a quoted one with its escapes read.
function text(node) {
  const content = string(node.childForFieldName('content')) ?? '';
  return node.text.startsWith('[') ? content.replace(/^\r?\n/, '') : content;
}

// A value of the table as data: a table as { list, fields }, a string, a number or a boolean. Names, calls, field
// accesses and concatenations are opaque, except `N_('text')`, a string marked for translation.
function value(node) {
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
      return value(node.namedChild(0));
    case 'unary_expression': {
      const operand = node.childForFieldName('operand');
      return node.child(0).type === '-' && operand.type === 'number' ? -Number(operand.text) : OPAQUE;
    }
    case 'function_call': {
      const [argument, ...rest] = node.childForFieldName('arguments').namedChildren;
      if (node.childForFieldName('name').text === 'N_' && argument && !rest.length) return value(argument);
      return OPAQUE;
    }
    default:
      return OPAQUE;
  }
}

// `{ 'a', key = value, ['other key'] = value }`
function constructor(node) {
  const result = { list: [], fields: {} };
  for (const field of node.namedChildren) {
    if (field.type !== 'field') continue;
    const key = field.childForFieldName('name');
    const item = value(field.childForFieldName('value'));
    if (!key) result.list.push(item);
    // `[key] = value` gives the key as an expression, `key = value` as a name.
    else result.fields[field.child(0).type === '[' ? value(key) : key.text] = item;
  }
  return result;
}

// The table after `local options =`, as { list, fields }.
async function table(source) {
  const found = match(await parse('lua', source), OPTIONS);
  if (!found) throw new Error('No options table');
  return constructor(found.table);
}

// Validators that accept exactly the values the option's schema names, and what each accepts besides.
const EXACT = {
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
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const strings = node => (node?.list || []).map(item => (typeof item === 'string' ? item : item.list[0]));

// What a key of a dictionary option takes, by its declared kind.
const KINDS = {
  num: ['integer', 'string', 'boolean'],
  snum: ['integer', 'string', 'boolean'],
  str: ['string', 'integer', 'boolean'],
};

// One `'name'` or `{ 'name', 'kind', extra }` of a `dict`, as [name, schema].
function dictKey(item) {
  if (typeof item === 'string') return [item, { type: 'boolean' }];
  const [name, kind, extra] = item.list;
  if (kind === 'enum') return [name, { type: ['string', 'boolean'], enum: [...strings(extra.fields.values), false] }];
  if (!KINDS[kind]) throw new Error(`Unknown kind of key: ${kind}`);
  return [name, { type: KINDS[kind] }];
}

// The keys of a `key:value` option given as a table.
function map(shape) {
  if (shape.dict) return Object.fromEntries(shape.dict.list.map(dictKey));
  if (shape.chars) return Object.fromEntries(strings(shape.chars).map(name => [name, { type: ['string', 'boolean'] }]));
}

// The words a string option accepts, when its validator accepts no others.
function exactValues(validator, shape) {
  if (!validator) return;
  const values = [...strings(shape.flags), ...strings(shape.enum), ...strings(shape.set), ...(validator.values || [])];
  return values.length ? values : undefined;
}

// An option that holds one of `values`.
function choiceOption(fields, values, pattern) {
  // An empty string unsets the local value of a global-local option.
  if (strings(fields.scope).length > 1 && !values.includes('')) values.push('');
  if (pattern) return { type: 'string', anyOf: [{ enum: values }, { pattern: `^${pattern}$` }] };
  return { type: 'string', enum: values };
}

// The string form of an option: any text, or `values` separated by commas.
function listString(values) {
  if (!values) return { type: 'string' };
  const one = `(?:${values.map(escape).join('|')})`;
  return { type: 'string', pattern: `^(?:${one}(?:,|$))*$` };
}

// The table form of a flag or `key:value` option.
function objectBranch(flags, shape, list) {
  // Read for every option with a table form, so that an unknown kind of key is always reported.
  const keys = map(shape);
  if (flags) return { type: 'object', additionalProperties: { type: 'boolean' } };
  if (!shape.dict && !list.endsWith('colon')) return;
  if (keys) return { type: 'object', properties: keys, additionalProperties: false };
  return { type: 'object', additionalProperties: { type: ['string', 'integer', 'boolean'] } };
}

// The value of one option: its scalar `:set` form, and the tables `vim.opt` also takes.
function option(fields) {
  const { type, list, full_name: name } = fields;
  const shape = fields.schema?.fields || {};
  const flags = list === 'flags' || list === 'flagscomma';
  if (type === 'boolean') return { type: 'boolean' };
  if (type === 'number') {
    // A key, which may be given by its name.
    const key = name === 'wildchar' || name === 'wildcharm';
    return { type: key ? ['integer', 'string'] : 'integer' };
  }
  if (!['string', 'func', 'expr'].includes(type)) throw new Error(`Unknown type of ${name}: ${type}`);
  const exact = EXACT[fields.validation_cb];
  const values = exactValues(exact, shape);
  if (values && !list) return choiceOption(fields, values, exact.pattern);
  const string = listString(values);
  if (!list && !shape.dict) return string;
  const branches = [string];
  if (list) branches.push({ type: 'array', items: values ? { type: 'string', enum: values } : { type: 'string' } });
  const object = objectBranch(flags, shape, list);
  if (object) branches.push(object);
  return { anyOf: branches };
}

function dedent(text) {
  const lines = text.replace(/\s+$/, '').split('\n');
  const indent = Math.min(...lines.filter(line => line.trim()).map(line => line.match(/^ */)[0].length));
  return lines.map(line => line.slice(indent)).join('\n');
}

// The default of an option, when it is the same everywhere.
function defaultOf(fields) {
  const given = fields.defaults?.fields;
  if (!given) return fields.defaults;
  // A table of defaults with `doc` or `condition` depends on the platform or the session.
  return given.condition || given.doc || given.meta ? undefined : given.if_true;
}

function property(fields) {
  const short = fields.short_desc;
  const deprecated = short === 'Deprecated';
  const description = [
    deprecated && 'Deprecated.',
    fields.immutable && 'Cannot be changed.',
    fields.desc ? dedent(fields.desc) : !deprecated && short,
  ]
    .filter(Boolean)
    .join('\n');
  const value = defaultOf(fields);
  return {
    ...option(fields),
    ...(description && { description }),
    ...(['string', 'number', 'boolean'].includes(typeof value) && { default: value }),
    ...(deprecated && { deprecated: true }),
  };
}

async function convert(source) {
  const options = (await table(source)).fields.options?.list;
  if (!options) throw new Error('No options list');
  const properties = {},
    aliases = [];
  for (const { fields } of options) {
    properties[fields.full_name] = property(fields);
    const others = typeof fields.alias === 'string' ? [fields.alias] : strings(fields.alias);
    for (const alias of [fields.abbreviation, ...others]) if (alias) aliases.push([alias, fields.full_name]);
  }
  for (const [from, to] of aliases) properties[from] ||= properties[to];
  return { $schema: DIALECT, title: 'Neovim options', type: 'object', properties, additionalProperties: false };
}

// Releases, newest version first. The `stable` and `nightly` tags move, so they are no versions.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(release => !release.draft && /^v\d/.test(release.tag_name) && semver.valid(release.tag_name))
    .map(release => ({
      version: release.tag_name,
      prerelease: release.prerelease || !!semver.prerelease(release.tag_name),
      published: Date.parse(release.published_at),
    }))
    .sort((a, b) => semver.rcompare(a.version, b.version));
}
const recent = async since => choose(await releases(), since, 'Neovim');

async function main(version, out = path.join(__dirname, '../neovim')) {
  version ||= choose(await releases(), Number.POSITIVE_INFINITY, 'Neovim')[0].version;
  const source = `https://raw.githubusercontent.com/${REPOSITORY}/${version}/src/nvim/options.lua`;
  const schema = await convert(await download(source));
  const count = Object.keys(schema.properties).length;
  const { number, shiftwidth, listchars } = schema.properties;
  if (count < 500 || !number || !shiftwidth || !listchars)
    throw new Error(`Incomplete options.lua parse: ${count} names`);
  emit(out, {
    schemas: { options: schema },
    // The descriptions are Neovim's, so its licence goes along.
    license: await download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/LICENSE.txt`),
    version,
    source,
  });
  console.log(`Neovim ${version}: ${count} option names`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
