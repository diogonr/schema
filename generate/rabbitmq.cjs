// RabbitMQ publishes no schema. Its cuttlefish schemas are what it checks rabbitmq.conf against.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, github, download, emit, newestStable, releasedSince } = require('../lib/schema.cjs');

const REPOSITORY = 'rabbitmq/rabbitmq-server';
const FILES = /^deps\/[^/]+\/priv\/schema\/[^/]+\.(schema|partial)$/;

// Just enough of Erlang's term syntax for mappings. The groups: 1 a `% comment`, 2 a "string", 3 a 'quoted atom',
// 4 punctuation (`<<`, `>>`, braces, brackets and commas), 5 a bare word or number. Comments are matched with literals,
// so neither is read inside the other.
const TOKEN = /\s+|(%[^\n]*)|("(?:\\[\s\S]|[^"\\])*")|('(?:\\[\s\S]|[^'\\])*')|(<<|>>|[{}[\],])|([^\s{}[\],"'%<>]+)/y;
// `\n`, or a character code in octal.
const ESCAPE = /\\(\d{1,3}|[\s\S])/g;

const unquote = text =>
  text.slice(1, -1).replace(ESCAPE, (_, c) => {
    if (/^\d/.test(c)) return String.fromCharCode(parseInt(c, 8));
    return { n: '\n', t: '\t' }[c] ?? c;
  });

// The term that starts at `at`: a tuple is { tuple }, a list an array and a "string" { string }.
function read(text, at) {
  // The next token that is not a space or a comment.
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
      // A binary, `<<"text">>`, reads as its string.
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

// The `%` lines that end a text.
const TRAILING_COMMENT = /(?:^%.*\n)*(?![\s\S])/m;
// A section banner, an editor's mode line or a licence header.
const HEADER = /^\s*([=-]{3,}|vim:|-\*-)|Mozilla Public/;

// The comment block right above a mapping: its `@doc` if it has one, without the Erlang examples. A file's header
// and a section banner say nothing about the one key below them.
function comment(before) {
  const block = before.match(TRAILING_COMMENT)[0];
  let lines = block
    .split('\n')
    .filter(Boolean)
    .map(line => line.replace(/^%+ ?/, ''));
  const doc = lines.findIndex(line => line.startsWith('@doc'));
  if (doc >= 0) lines = lines.slice(doc);
  else if (block.length === before.length || lines.some(line => HEADER.test(line))) return '';
  // An example starts with `{` or `[`.
  const example = lines.findIndex(line => /^\s*[{[]/.test(line));
  if (example >= 0) lines = lines.slice(0, example);
  return lines
    .map(line => line.replace(/^@doc\s*/, '').replace(/^@see\s+/, 'See '))
    .join('\n')
    .trim();
}

// The start of `{mapping, …}` or `{include_partial, …}`.
const DECLARATION = /^\s*\{\s*(mapping|include_partial)\s*,/gm;

// `{include_partial, Name, {partial, "x"}, [{prefix, "a"}, …]}`: the partial's mappings under the prefix.
function included(rest, partials) {
  const [
    {
      tuple: [, name],
    },
    list,
  ] = rest;
  const settings = Object.fromEntries(list.map(({ tuple: [option, value] }) => [option, value.string ?? value]));
  const partial = partials.get(name.string);
  if (!partial) throw new Error(`Unknown partial: ${name.string}`);
  const found = [];
  // The prefix alone then takes the one word that turns the listener or feature off.
  if (settings.disable_with) {
    const datatype = { tuple: ['datatype', { tuple: ['enum', [settings.disable_with]] }] };
    found.push({ key: settings.prefix, options: [datatype], description: '' });
  }
  for (const mapping of mappings(partial, partials))
    found.push({ ...mapping, key: `${settings.prefix}.${mapping.key}` });
  return found;
}

// The mappings of one file, with the partials it includes.
function mappings(text, partials) {
  const found = [];
  for (const match of text.matchAll(DECLARATION)) {
    const start = match.index + match[0].indexOf('{');
    const [kind, ...rest] = read(text, start).tuple;
    if (kind === 'mapping') {
      const [key, , options] = rest;
      found.push({ key: key.string, options, description: comment(text.slice(0, start)) });
    } else found.push(...included(rest, partials));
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
// Datatypes named by an atom. `true` and `false` are atoms like any other.
const SIMPLE_TYPES = {
  integer: { type: 'integer' },
  byte: { type: 'integer', minimum: 0, maximum: 255 },
  float: { type: 'number' },
  boolean: { type: 'boolean' },
  flag: { type: 'string', enum: ['on', 'off'] },
  bytesize: { type: ['integer', 'string'] },
  atom: { type: ['string', 'boolean'] },
};
const TEXT_TYPES = ['string', 'binary', 'file', 'ip', 'domain_socket', 'tagged_string', 'tagged_binary'];

function namedType(type) {
  if (Object.hasOwn(SIMPLE_TYPES, type)) return structuredClone(SIMPLE_TYPES[type]);
  if (TEXT_TYPES.includes(type)) return { type: 'string' };
  throw new Error(`Unknown datatype: ${type}`);
}

// `{enum, [a, b]}`; `true` and `false` among the words may also be booleans.
function enumType(words) {
  const values = words.map(String);
  const booleans = values.filter(value => value === 'true' || value === 'false').map(value => value === 'true');
  if (!booleans.length) return { type: 'string', enum: values };
  return { type: ['string', 'boolean'], enum: [...values, ...booleans] };
}

// A datatype is an atom, such as `integer`, or a tuple such as `{enum, […]}` or `{integer, […constraints]}`.
function datatype(type) {
  if (typeof type === 'string') return namedType(type);
  const [kind, argument] = type.tuple;
  if (kind === 'enum') return enumType(argument);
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

// The values of every `{name, Value}` option of a mapping.
const optionValues = (options, name) => options.filter(o => o.tuple?.[0] === name).map(o => o.tuple[1]);

// The default of a term as the JSON view writes it: a "string", a list of one string, a number or an atom.
function plainDefault(value) {
  if (value.string !== undefined) return value.string;
  if (!Array.isArray(value)) return value;
  const oneString = value.every(v => v.string !== undefined) && value.length === 1;
  return oneString ? value[0].string : undefined;
}

function defaultValue(options, schema) {
  const [written] = optionValues(options, 'default');
  if (written === undefined) return;
  const value = plainDefault(written);
  const types = [schema, ...(schema.anyOf || [])].flatMap(s => s.type);
  if ((value === 'true' || value === 'false') && types.includes('boolean')) return value === 'true';
  return value;
}

function property({ options, description }) {
  const [type] = optionValues(options, 'datatype');
  // Without a datatype cuttlefish takes a string.
  const types = type === undefined ? ['string'] : [type].flat();
  const validators = optionValues(options, 'validators').flat();
  const limits = Object.assign({}, ...validators.map(name => VALIDATORS[name.string]));
  // A list of words needs no limits.
  const limited = types.map(datatype).map(s => (s.enum ? s : { ...s, ...limits }));
  const schema = union(limited);
  const value = defaultValue(options, schema);
  return { ...schema, ...(description && { description }), ...(value !== undefined && { default: value }) };
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// One part of a key, where `\.` is a dot inside a name.
const PART = '(?:[^.\\\\]|\\\\.)+';
// Whether a key has a part the user names, such as `$name`.
const variable = key => key.split('.').some(part => part.startsWith('$'));

// A key with `$` parts as a pattern.
function keyPattern(key, literals) {
  const parts = key.split('.').map(part => (part.startsWith('$') ? PART : escape(part)));
  const pattern = `^${parts.join('\\.')}$`;
  // A key with its own mapping is not also one of the named ones.
  const own = literals.filter(literal => new RegExp(pattern).test(literal));
  return own.length ? `^(?!(?:${own.map(escape).join('|')})$)${pattern.slice(1)}` : pattern;
}

function convert(sources) {
  const partials = new Map(),
    schemas = [];
  for (const [file, text] of [...sources].sort()) {
    if (file.endsWith('.partial')) partials.set(path.basename(file, '.partial'), text);
    else schemas.push(text);
  }
  const all = new Map();
  for (const mapping of schemas.flatMap(text => mappings(text, partials))) {
    const [alias] = optionValues(mapping.options, 'alias').map(value => value.string);
    for (const key of [mapping.key, alias].filter(Boolean)) all.set(key, property(mapping));
  }
  const keys = [...all.keys()].sort();
  const literals = keys.filter(key => !variable(key));
  const properties = Object.fromEntries(literals.map(key => [key, all.get(key)]));
  const patterns = keys.filter(variable).map(key => [keyPattern(key, literals), all.get(key)]);
  return {
    $schema: DIALECT,
    title: 'rabbitmq.conf',
    type: 'object',
    properties,
    patternProperties: Object.fromEntries(patterns),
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
const recent = async since => releasedSince(await releases(), since, 'RabbitMQ');

async function main(version, out = path.join(__dirname, '../rabbitmq')) {
  version ||= newestStable(await releases(), 'RabbitMQ');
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
  emit(out, {
    schemas: { rabbitmq: schema },
    version,
    source: `https://github.com/${REPOSITORY}/tree/${version}/deps`,
  });
  console.log(`RabbitMQ ${version}: ${count} keys, ${patterns} patterns`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
