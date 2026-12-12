// RabbitMQ publishes no schema. Its cuttlefish schemas are what it checks rabbitmq.conf against.
const path = require('node:path');
const fs = require('node:fs');
const semver = require('semver');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'rabbitmq/rabbitmq-server';
const FILES = /^deps\/[^/]+\/priv\/schema\/[^/]+\.(schema|partial)$/;

// Just enough of Erlang's term syntax for mappings. Comments are matched with literals, so neither is read inside the other.
const TOKEN = /\s+|(%[^\n]*)|("(?:\\[\s\S]|[^"\\])*")|('(?:\\[\s\S]|[^'\\])*')|(<<|>>|[{}[\],])|([^\s{}[\],"'%<>]+)/y;
const unquote = text =>
  text
    .slice(1, -1)
    .replace(/\\(\d{1,3}|[\s\S])/g, (_, c) =>
      /^\d/.test(c) ? String.fromCharCode(parseInt(c, 8)) : ({ n: '\n', t: '\t' }[c] ?? c),
    );
function read(text, at) {
  const next = () => {
    for (;;) {
      TOKEN.lastIndex = at;
      const match = TOKEN.exec(text);
      if (!match) throw new Error(`Cannot read term: ${text.slice(at, at + 60)}`);
      at = TOKEN.lastIndex;
      if (match[2] || match[3] || match[4] || match[5]) return match;
    }
  };
  const term = ([, , string, quoted, punctuation, word]) => {
    if (string) return { string: unquote(string) };
    if (quoted) return unquote(quoted);
    if (word) return /^-?\d+(\.\d+)?$/.test(word) ? Number(word) : word;
    if (punctuation === '<<') {
      const inner = term(next());
      next();
      return inner;
    }
    if (punctuation !== '{' && punctuation !== '[') throw new Error(`Unexpected ${punctuation}`);
    const close = punctuation === '{' ? '}' : ']',
      items = [];
    for (let token = next(); token[4] !== close; token = next()) if (token[4] !== ',') items.push(term(token));
    return punctuation === '{' ? { tuple: items } : items;
  };
  return term(next());
}

// The comment block right above a mapping: its `@doc` if it has one, without the Erlang examples. A file's header
// and a section banner say nothing about the one key below them.
function comment(before) {
  const block = before.match(/(?:^%.*\n)*(?![\s\S])/m)[0];
  let lines = block
    .split('\n')
    .filter(Boolean)
    .map(line => line.replace(/^%+ ?/, ''));
  const doc = lines.findIndex(line => line.startsWith('@doc'));
  if (doc >= 0) lines = lines.slice(doc);
  else if (block.length === before.length || lines.some(line => /^\s*([=-]{3,}|vim:|-\*-)|Mozilla Public/.test(line)))
    return '';
  const example = lines.findIndex(line => /^\s*[{[]/.test(line));
  if (example >= 0) lines = lines.slice(0, example);
  return lines
    .map(line => line.replace(/^@doc\s*/, '').replace(/^@see\s+/, 'See '))
    .join('\n')
    .trim();
}

// The mappings of one file, with the partials it includes.
function mappings(text, partials) {
  const found = [];
  for (const match of text.matchAll(/^\s*\{\s*(mapping|include_partial)\s*,/gm)) {
    const start = match.index + match[0].indexOf('{');
    const [kind, ...rest] = read(text, start).tuple;
    if (kind === 'mapping') {
      const [key, , options] = rest;
      found.push({ key: key.string, options, description: comment(text.slice(0, start)) });
      continue;
    }
    const [
      {
        tuple: [, name],
      },
      list,
    ] = rest;
    const settings = Object.fromEntries(list.map(({ tuple: [option, value] }) => [option, value.string ?? value]));
    const partial = partials.get(name.string);
    if (!partial) throw new Error(`Unknown partial: ${name.string}`);
    if (settings.disable_with)
      found.push({
        key: settings.prefix,
        options: [{ tuple: ['datatype', { tuple: ['enum', [settings.disable_with]] }] }],
        description: '',
      });
    for (const mapping of mappings(partial, partials))
      found.push({ ...mapping, key: `${settings.prefix}.${mapping.key}` });
  }
  return found;
}

const BOUNDS = { min: 'minimum', max: 'maximum', gt: 'exclusiveMinimum', lt: 'exclusiveMaximum' };
function bounds(constraints) {
  if (constraints === 'positive') return { minimum: 1 };
  if (constraints === 'non_negative') return { minimum: 0 };
  return Object.assign(
    {},
    ...constraints.map(constraint => {
      if (constraint === 'positive' || constraint === 'non_negative') return bounds(constraint);
      const [name, value] = constraint.tuple || [];
      if (!BOUNDS[name]) throw new Error(`Unknown constraint: ${name ?? constraint}`);
      return { [BOUNDS[name]]: value };
    }),
  );
}
function datatype(type) {
  if (typeof type === 'string') {
    if (type === 'integer') return { type: 'integer' };
    if (type === 'byte') return { type: 'integer', minimum: 0, maximum: 255 };
    if (type === 'float') return { type: 'number' };
    if (type === 'boolean') return { type: 'boolean' };
    if (type === 'flag') return { type: 'string', enum: ['on', 'off'] };
    if (type === 'bytesize') return { type: ['integer', 'string'] };
    // `true` and `false` are atoms like any other.
    if (type === 'atom') return { type: ['string', 'boolean'] };
    if (['string', 'binary', 'file', 'ip', 'domain_socket', 'tagged_string', 'tagged_binary'].includes(type))
      return { type: 'string' };
    throw new Error(`Unknown datatype: ${type}`);
  }
  const [kind, argument] = type.tuple;
  if (kind === 'enum') {
    const values = argument.map(String);
    return values.includes('true') || values.includes('false')
      ? {
          type: ['string', 'boolean'],
          enum: [...values, ...values.filter(v => v === 'true' || v === 'false').map(v => v === 'true')],
        }
      : { type: 'string', enum: values };
  }
  if (kind === 'atom') return { type: 'string', enum: [argument] };
  if (kind === 'integer') return { type: 'integer', ...bounds(argument) };
  if (kind === 'float') return { type: 'number', ...bounds(argument) };
  if (kind === 'duration') return { type: ['integer', 'string'] };
  if (kind === 'list') return { type: 'string' };
  throw new Error(`Unknown datatype: ${kind}`);
}
// A value that any of the types takes.
function union(schemas) {
  if (schemas.length === 1) return schemas[0];
  // Beside free text, listed words add nothing.
  if (schemas.some(s => [s.type].flat().includes('string') && !s.enum)) {
    const types = [...new Set(schemas.flatMap(s => s.type))];
    const limits = Object.assign({}, ...schemas.map(({ type, enum: _, ...rest }) => rest));
    return { type: types.length > 1 ? types : types[0], ...limits };
  }
  return { anyOf: schemas };
}

// Validators whose whole rule JSON Schema can say. The others look at the node's files or parse text.
const VALIDATORS = {
  non_negative_integer: { minimum: 0 },
  non_zero_positive_integer: { minimum: 1 },
  port: { minimum: 1, maximum: 65534 },
  max_message_size: { minimum: 1, maximum: 536870912 },
  mirroring_sync_batch_size: { minimum: 1, maximum: 1000000 },
  connection_close_timeout: { maximum: 5000 },
  positive_16_bit_unsigned_integer: { minimum: 1, maximum: 65535 },
  positive_32_bit_unsigned_integer: { minimum: 1, maximum: 4294967295 },
  https_uri: { pattern: '^https://' },
  valid_regex: { minLength: 1 },
};

function property({ options, description }) {
  const option = name => options.filter(o => o.tuple?.[0] === name).map(o => o.tuple[1]);
  const [type] = option('datatype');
  // Without a datatype cuttlefish takes a string.
  const types = type === undefined ? ['string'] : [type].flat();
  const limits = Object.assign(
    {},
    ...option('validators')
      .flat()
      .map(name => VALIDATORS[name.string]),
  );
  const apply = schema => ({ ...schema, ...limits });
  const schema = union(types.map(datatype).map(s => (s.enum ? s : apply(s))));
  let [value] = option('default');
  if (value !== undefined) {
    value =
      value.string ??
      (Array.isArray(value)
        ? value.every(v => v.string !== undefined) && value.length === 1
          ? value[0].string
          : undefined
        : value);
    const names = [schema, ...(schema.anyOf || [])].flatMap(s => s.type);
    if ((value === 'true' || value === 'false') && names.includes('boolean')) value = value === 'true';
  }
  return { ...schema, ...(description && { description }), ...(value !== undefined && { default: value }) };
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// One part of a key, where `\.` is a dot inside a name.
const PART = '(?:[^.\\\\]|\\\\.)+';
function convert(sources) {
  const partials = new Map(),
    schemas = [];
  for (const [file, text] of [...sources].sort()) {
    if (file.endsWith('.partial')) partials.set(path.basename(file, '.partial'), text);
    else schemas.push(text);
  }
  const all = new Map();
  for (const mapping of schemas.flatMap(text => mappings(text, partials))) {
    const [alias] = mapping.options.filter(o => o.tuple?.[0] === 'alias').map(o => o.tuple[1].string);
    for (const key of [mapping.key, alias].filter(Boolean)) all.set(key, property(mapping));
  }
  const keys = [...all.keys()].sort();
  const variable = key => key.split('.').some(part => part.startsWith('$'));
  const literals = keys.filter(key => !variable(key));
  const properties = Object.fromEntries(literals.map(key => [key, all.get(key)]));
  const patternProperties = Object.fromEntries(
    keys.filter(variable).map(key => {
      const pattern = `^${key
        .split('.')
        .map(part => (part.startsWith('$') ? PART : escape(part)))
        .join('\\.')}$`;
      // A key with its own mapping is not also one of the named ones.
      const own = literals.filter(literal => new RegExp(pattern).test(literal));
      return [own.length ? `^(?!(?:${own.map(escape).join('|')})$)${pattern.slice(1)}` : pattern, all.get(key)];
    }),
  );
  return {
    $schema: DIALECT,
    title: 'rabbitmq.conf',
    type: 'object',
    properties,
    patternProperties,
    additionalProperties: false,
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
async function recent(since) {
  const all = await releases();
  const found = all.filter(release => release.published >= since);
  const list = found.length ? found : all.filter(release => !release.prerelease).slice(0, 1);
  if (!list.length) throw new Error('No RabbitMQ release');
  return list.map(({ version, prerelease }) => ({ version, prerelease }));
}

async function main(version, out = path.join(__dirname, '../rabbitmq')) {
  version ||= (await releases()).find(release => !release.prerelease)?.version;
  if (!version) throw new Error('No RabbitMQ release');
  const tree = await github(`${REPOSITORY}/git/trees/${version}?recursive=1`);
  if (tree.truncated) throw new Error('Truncated file list');
  const sources = new Map();
  for (const { path: file } of tree.tree.filter(entry => FILES.test(entry.path))) {
    sources.set(file, await download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/${file}`));
  }
  const schema = convert(sources);
  const count = Object.keys(schema.properties).length,
    patterns = Object.keys(schema.patternProperties).length;
  const expected = ['listeners.tcp.default', 'default_user', 'ssl_options.verify', 'management.tcp.port'];
  const accepts = key =>
    key in schema.properties || Object.keys(schema.patternProperties).some(pattern => new RegExp(pattern).test(key));
  if (count < 400 || patterns < 60 || !expected.every(accepts))
    throw new Error(`Incomplete cuttlefish parse: ${count} keys, ${patterns} patterns`);
  fs.rmSync(out, { recursive: true, force: true });
  const files = write(out, 'rabbitmq', new Map([['rabbitmq', schema]]));
  metadata(out, { version, source: `https://github.com/${REPOSITORY}/tree/${version}/deps`, files });
  console.log(`RabbitMQ ${version}: ${count} keys, ${patterns} patterns`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
