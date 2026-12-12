// Neovim publishes no schema. src/nvim/options.lua declares every option; it is read as data, never run.
const path = require('node:path');
const fs = require('node:fs');
const semver = require('semver');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'neovim/neovim';

const TOKEN =
  /\s+|--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*|\[(=*)\[\n?([\s\S]*?)\]\2\]|("(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*')|([A-Za-z_]\w*)|(-?(?:0x[\da-fA-F]+|\d+))|(\.\.|[{}()[\]=,.;])/y;
const ESCAPES = { n: '\n', t: '\t', r: '\r' };
const OPAQUE = Symbol('expression');
// The table constructor after `local options =`. Calls and concatenations are opaque values.
function table(source) {
  let position = source.search(/^local options = \{/m);
  if (position < 0) throw new Error('No options table');
  position = source.indexOf('{', position);
  let token;
  const next = () => {
    for (;;) {
      if (position >= source.length) return (token = {});
      TOKEN.lastIndex = position;
      const match = TOKEN.exec(source);
      if (!match)
        throw new Error(`Cannot read options.lua at ${JSON.stringify(source.slice(position, position + 40))}`);
      position = TOKEN.lastIndex;
      const [, , , long, quoted, name, number, punctuation] = match;
      if (long !== undefined) return (token = { value: long });
      if (quoted) return (token = { value: quoted.slice(1, -1).replace(/\\([\s\S])/g, (_, c) => ESCAPES[c] ?? c) });
      if (name) return (token = { name });
      if (number) return (token = { value: Number(number) });
      if (punctuation) return (token = { punctuation });
    }
  };
  const is = punctuation => token.punctuation === punctuation;
  // Reads the value that starts at `token` and leaves `token` after it.
  function value() {
    let result;
    if (is('{')) {
      result = { list: [], fields: {} };
      for (next(); !is('}'); ) {
        if (is('[')) {
          next();
          const key = value();
          next();
          next();
          result.fields[key] = value();
        } else if (token.name && /^\s*=(?!=)/.test(source.slice(position, position + 80))) {
          const key = token.name;
          next();
          next();
          result.fields[key] = value();
        } else result.list.push(value());
        if (is(',') || is(';')) next();
      }
      next();
    } else if (token.name === 'N_') {
      // A string marked for translation.
      next();
      next();
      result = value();
      next();
    } else if (token.name) {
      result = { true: true, false: false }[token.name] ?? OPAQUE;
      next();
    } else if ('value' in token) {
      result = token.value;
      next();
    } else throw new Error(`Unexpected ${token.punctuation} in options.lua`);
    for (;;) {
      if (is('.')) {
        next();
        next();
      } else if (is('(')) {
        for (let depth = 1; depth; ) {
          next();
          depth += is('(') ? 1 : is(')') ? -1 : 0;
        }
        next();
      } else if (is('..')) {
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

// The keys of a `key:value` option given as a table.
function map(shape) {
  if (shape.dict) {
    const kinds = {
      num: ['integer', 'string', 'boolean'],
      snum: ['integer', 'string', 'boolean'],
      str: ['string', 'integer', 'boolean'],
    };
    return Object.fromEntries(
      shape.dict.list.map(item => {
        if (typeof item === 'string') return [item, { type: 'boolean' }];
        const [name, kind, extra] = item.list;
        if (kind === 'enum')
          return [name, { type: ['string', 'boolean'], enum: [...strings(extra.fields.values), false] }];
        if (!kinds[kind]) throw new Error(`Unknown kind of key: ${kind}`);
        return [name, { type: kinds[kind] }];
      }),
    );
  }
  if (shape.chars) return Object.fromEntries(strings(shape.chars).map(name => [name, { type: ['string', 'boolean'] }]));
}

// The value of one option: its scalar `:set` form, and the tables `vim.opt` also takes.
function option(fields) {
  const { type, list, full_name: name } = fields;
  const shape = fields.schema?.fields || {};
  const flags = list === 'flags' || list === 'flagscomma';
  if (type === 'boolean') return { type: 'boolean' };
  if (type === 'number')
    return { type: name === 'wildchar' || name === 'wildcharm' ? ['integer', 'string'] : 'integer' };
  if (!['string', 'func', 'expr'].includes(type)) throw new Error(`Unknown type of ${name}: ${type}`);
  const exact = EXACT[fields.validation_cb];
  let values = exact
    ? [...strings(shape.flags), ...strings(shape.enum), ...strings(shape.set), ...(exact.values || [])]
    : [];
  if (!values.length) values = undefined;
  const string = { type: 'string' };
  if (values && !list) {
    // An empty string unsets the local value of a global-local option.
    if (strings(fields.scope).length > 1 && !values.includes('')) values.push('');
    if (exact.pattern) return { type: 'string', anyOf: [{ enum: values }, { pattern: `^${exact.pattern}$` }] };
    return { type: 'string', enum: values };
  }
  if (values) {
    const one = `(?:${values.map(escape).join('|')})`;
    string.pattern = `^(?:${one}(?:,|$))*$`;
  }
  if (!list && !shape.dict) return string;
  const branches = [string];
  if (list) branches.push({ type: 'array', items: values ? { type: 'string', enum: values } : { type: 'string' } });
  const keys = map(shape);
  if (flags) branches.push({ type: 'object', additionalProperties: { type: 'boolean' } });
  else if (shape.dict || list.endsWith('colon')) {
    branches.push(
      keys
        ? { type: 'object', properties: keys, additionalProperties: false }
        : { type: 'object', additionalProperties: { type: ['string', 'integer', 'boolean'] } },
    );
  }
  return { anyOf: branches };
}

function dedent(text) {
  const lines = text.replace(/\s+$/, '').split('\n');
  const indent = Math.min(...lines.filter(line => line.trim()).map(line => line.match(/^ */)[0].length));
  return lines.map(line => line.slice(indent)).join('\n');
}

function convert(text) {
  const options = table(text).fields.options?.list;
  if (!options) throw new Error('No options list');
  const properties = {},
    aliases = [];
  for (const { fields } of options) {
    const short = fields.short_desc;
    const deprecated = short === 'Deprecated';
    const description = [
      deprecated && 'Deprecated.',
      fields.immutable && 'Cannot be changed.',
      fields.desc ? dedent(fields.desc) : !deprecated && short,
    ]
      .filter(Boolean)
      .join('\n');
    // A table of defaults with `doc` or `condition` depends on the platform or the session.
    const given = fields.defaults?.fields;
    const value = given ? (given.condition || given.doc || given.meta ? undefined : given.if_true) : fields.defaults;
    properties[fields.full_name] = {
      ...option(fields),
      ...(description && { description }),
      ...(['string', 'number', 'boolean'].includes(typeof value) && { default: value }),
      ...(deprecated && { deprecated: true }),
    };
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
async function recent(since) {
  const all = await releases();
  const found = all.filter(release => release.published >= since);
  const list = found.length ? found : all.filter(release => !release.prerelease).slice(0, 1);
  if (!list.length) throw new Error('No Neovim release');
  return list.map(({ version, prerelease }) => ({ version, prerelease }));
}

async function main(version, out = path.join(__dirname, '../neovim')) {
  version ||= (await releases()).find(release => !release.prerelease)?.version;
  if (!version) throw new Error('No Neovim release');
  const source = `https://raw.githubusercontent.com/${REPOSITORY}/${version}/src/nvim/options.lua`;
  const schema = convert(await download(source));
  const count = Object.keys(schema.properties).length;
  const { number, shiftwidth, listchars } = schema.properties;
  if (count < 500 || !number || !shiftwidth || !listchars)
    throw new Error(`Incomplete options.lua parse: ${count} names`);
  fs.rmSync(out, { recursive: true, force: true });
  const files = write(out, 'options', new Map([['options', schema]]));
  // The descriptions are Neovim's, so its licence goes along.
  fs.writeFileSync(
    path.join(out, 'UPSTREAM-LICENSE.txt'),
    await download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/LICENSE.txt`),
  );
  files.push('UPSTREAM-LICENSE.txt');
  metadata(out, { version, source, files: files.sort() });
  console.log(`Neovim ${version}: ${count} option names`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
