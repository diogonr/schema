// Neovim publishes no schema. src/nvim/options.lua declares every option; it is read as data, never run.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, download, github, emit, newestStable, releasedSince } = require('../lib/schema.cjs');

const REPOSITORY = 'neovim/neovim';

// One token of Lua. Without a group it is space or a comment (`-- …`, `--[[ … ]]`); the groups: 3 a long string
// `[[ … ]]`, 4 a quoted string, 5 a name, 6 an integer, 7 punctuation. Groups 1 and 2 are the `=` signs that have to
// match in `[==[ … ]==]`.
const TOKEN =
  /\s+|--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*|\[(=*)\[\n?([\s\S]*?)\]\2\]|("(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*')|([A-Za-z_]\w*)|(-?(?:0x[\da-fA-F]+|\d+))|(\.\.|[{}()[\]=,.;])/y;
const ESCAPES = { n: '\n', t: '\t', r: '\r' };
const OPAQUE = Symbol('expression');
// A `=` but not `==`: the name before it is a key of the table.
const ASSIGNMENT = /^\s*=(?!=)/;

const unquote = quoted => quoted.slice(1, -1).replace(/\\([\s\S])/g, (_, c) => ESCAPES[c] ?? c);

// A match of TOKEN as { value }, { name } or { punctuation }; undefined for space and comments.
function lexeme([, , , long, quoted, name, number, punctuation]) {
  if (long !== undefined) return { value: long };
  if (quoted) return { value: unquote(quoted) };
  if (name) return { name };
  if (number) return { value: Number(number) };
  if (punctuation) return { punctuation };
}

// The table constructor after `local options =`, as { list, fields }. Calls and concatenations are opaque values.
function table(source) {
  let position = source.search(/^local options = \{/m);
  if (position < 0) throw new Error('No options table');
  position = source.indexOf('{', position);
  // The token being looked at; {} at the end.
  let token;
  const next = () => {
    for (;;) {
      if (position >= source.length) return (token = {});
      TOKEN.lastIndex = position;
      const match = TOKEN.exec(source);
      if (!match)
        throw new Error(`Cannot read options.lua at ${JSON.stringify(source.slice(position, position + 40))}`);
      position = TOKEN.lastIndex;
      const found = lexeme(match);
      if (found) return (token = found);
    }
  };
  const is = punctuation => token.punctuation === punctuation;

  // `{ 'a', key = value, ['other key'] = value }`, from its `{` to after its `}`.
  function constructor() {
    const result = { list: [], fields: {} };
    for (next(); !is('}'); ) {
      if (is('[')) {
        next();
        const key = value();
        // `]` and `=`.
        next();
        next();
        result.fields[key] = value();
      } else if (token.name && ASSIGNMENT.test(source.slice(position, position + 80))) {
        const key = token.name;
        // The name and `=`.
        next();
        next();
        result.fields[key] = value();
      } else result.list.push(value());
      if (is(',') || is(';')) next();
    }
    next();
    return result;
  }

  // A value without what may follow it.
  function primary() {
    if (is('{')) return constructor();
    if (token.name === 'N_') {
      // A string marked for translation: `N_('text')`.
      next();
      next();
      const result = value();
      next();
      return result;
    }
    if (token.name) {
      const result = { true: true, false: false }[token.name] ?? OPAQUE;
      next();
      return result;
    }
    if ('value' in token) {
      const result = token.value;
      next();
      return result;
    }
    throw new Error(`Unexpected ${token.punctuation} in options.lua`);
  }

  // Skips the arguments of a call, to after its `)`.
  function skipCall() {
    for (let depth = 1; depth; ) {
      next();
      if (is('(')) depth++;
      else if (is(')')) depth--;
    }
    next();
  }

  // Reads the value that starts at `token` and leaves `token` after it.
  function value() {
    let result = primary();
    // A field access, a call or a concatenation makes it an expression.
    for (;;) {
      if (is('.')) {
        next();
        next();
      } else if (is('(')) skipCall();
      else if (is('..')) {
        next();
        value();
      } else return result;
      result = OPAQUE;
    }
  }
  next();
  return value();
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

function convert(text) {
  const options = table(text).fields.options?.list;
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
const recent = async since => releasedSince(await releases(), since, 'Neovim');

async function main(version, out = path.join(__dirname, '../neovim')) {
  version ||= newestStable(await releases(), 'Neovim');
  const source = `https://raw.githubusercontent.com/${REPOSITORY}/${version}/src/nvim/options.lua`;
  const schema = convert(await download(source));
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
