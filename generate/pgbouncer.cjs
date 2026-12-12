// PgBouncer publishes no schema of pgbouncer.ini. The settings of [pgbouncer] are the table in src/main.c, the
// parameters of the other sections are what src/loader.c compares each key with, and doc/config.md describes them.
const path = require('node:path');
const { DIALECT, download, emit, github, releasedSince, newestStable } = require('../lib/schema.cjs');

const REPOSITORY = 'pgbouncer/pgbouncer';
const TAG = /^pgbouncer_\d+_\d+_\d+/;

// `[text](#anchor)` is its text.
const unlink = text => text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');

// The text of each `### name` of each `## …` part: parts 'databases', 'users', 'peers', and the general one.
function manual(markdown) {
  const found = { pgbouncer: new Map(), databases: new Map(), users: new Map(), peers: new Map() };
  for (const part of markdown.split(/^## /m).slice(1)) {
    const section = part.match(/^Section \[(\w+)\]/)?.[1] ?? 'pgbouncer';
    for (const item of part.split(/^### /m).slice(1)) {
      const [name, ...lines] = item.split('\n');
      const text = unlink(lines.join('\n'))
        .replace(/^\[[\w-]+\]: .*$/gm, '')
        .trim();
      found[section]?.set(name.trim(), text);
    }
  }
  return found;
}

// A `CF_ABS("name", OPS, variable, flags, default)` row: name, ops and default.
const SETTING = /^\s*CF_ABS\("(\w+)",\s*(CF_LOOKUP\((\w+)\)|\w+),\s*\w+,\s*\w+,\s*("(?:\\.|[^"\\])*"|\w+)\)/gm;
// `struct CfLookup name[] = { … };`
const LOOKUP = /\bstruct CfLookup (\w+)\[\] = \{([\s\S]*?)\n\};/g;

const anyCase = word => [...word].map(c => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c)).join('');
// One of the words, in any case.
const oneOf = words => ({
  anyOf: [
    { type: 'string', enum: words },
    { type: 'string', pattern: `^(${words.map(anyCase).join('|')})$` },
  ],
});
// What strtol() reads with base 0, the whole value.
const integer = { type: ['integer', 'string'], pattern: '^[+-]?(0[xX][0-9a-fA-F]+|[0-9]+)$' };
// Seconds, possibly with a fraction.
const time = {
  type: ['number', 'string'],
  minimum: 0,
  pattern: '^\\+?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?$',
};

const TYPES = {
  CF_STR: { type: 'string' },
  CF_AUTHDB: { type: 'string' },
  CF_INT: integer,
  DEFER_OPS: integer,
  CF_UINT: { ...integer, minimum: 0 },
  CF_TIME_USEC: time,
};

// The default the table writes, where it is a literal.
function initial(ops, written) {
  if (!written.startsWith('"')) return;
  const value = written.slice(1, -1);
  if (!value) return;
  // A leading zero is octal, which a JSON number cannot say.
  if (ops !== 'CF_STR' && /^(0|[1-9]\d*)$/.test(value)) return Number(value);
  return value;
}

function settings(main, texts) {
  const lookups = new Map(
    [...main.matchAll(LOOKUP)].map(([, name, body]) => [name, [...body.matchAll(/\{\s*"([^"]+)"/g)].map(m => m[1])]),
  );
  const table = main.match(/bouncer_params\s*\[\]\s*=\s*\{([\s\S]*?)\n\};/)?.[1];
  if (!table) throw new Error('No bouncer_params');
  const rows = [...table.matchAll(SETTING)];
  const all = table.match(/\bCF_ABS\(/g)?.length;
  if (rows.length !== all) throw new Error(`Read ${rows.length} of ${all} rows of bouncer_params`);
  const properties = {};
  for (const [, name, ops, lookup, written] of rows) {
    const words = lookup && lookups.get(lookup);
    const schema = words ? oneOf(words) : TYPES[ops];
    if (!schema) throw new Error(`Unknown ops of ${name}: ${ops}`);
    const description = texts.get(name);
    const value = initial(ops, written);
    properties[name] = {
      ...schema,
      ...(description && { description }),
      ...(value !== undefined && { default: value }),
    };
  }
  return properties;
}

// The parameters a connection string or a list of user settings can have, from the parser of a section.
function parameters(loader, main, name, texts) {
  const source = loader.match(new RegExp(`^bool ${name}\\([\\s\\S]*?^\\}`, 'm'))?.[0];
  if (!source) throw new Error(`No ${name}()`);
  const lookups = new Map(
    [...main.matchAll(LOOKUP)].map(([, map, body]) => [map, [...body.matchAll(/\{\s*"([^"]+)"/g)].map(m => m[1])]),
  );
  // `cv.extra = (const void *)pool_mode_map;`
  const values = new Map(
    [...source.matchAll(/(\w+)\.extra = \(const void \*\)(\w+);/g)].map(([, value, map]) => [value, lookups.get(map)]),
  );
  const keys = [...source.matchAll(/strcmp\("(\w+)", key\) == 0/g)];
  if (!keys.length) throw new Error(`No parameters in ${name}()`);
  const properties = {};
  keys.forEach((match, index) => {
    const code = source.slice(match.index, keys[index + 1]?.index);
    const key = match[1];
    const lookup = code.match(/cf_set_lookup\(&(\w+), val\)/)?.[1];
    if (lookup && !values.get(lookup)) throw new Error(`Unknown values of ${key}`);
    let schema = { type: 'string' };
    if (lookup) schema = oneOf(values.get(lookup));
    else if (/\batoi\(val\)/.test(code)) schema = { type: ['integer', 'string'], pattern: '^-?[0-9]+$' };
    // An older spelling shares the text of the newer one.
    const description = texts.get(key) ?? (key === 'reserve_pool' ? 'Old name of reserve_pool_size.' : undefined);
    properties[key] = {
      ...schema,
      ...(description && { description }),
      ...(key === 'reserve_pool' && { deprecated: true }),
    };
  });
  return properties;
}

// A section of lines `name = key=value …`, whose value the JSON view may also give as an object.
function entries(properties, description, required) {
  return {
    type: 'object',
    description,
    additionalProperties: {
      anyOf: [
        { type: 'string', description: 'The line as written: key=value pairs.' },
        { type: 'object', additionalProperties: false, ...(required && { required }), properties },
      ],
    },
  };
}

// `sources` holds the texts of src/main.c, src/loader.c and doc/config.md.
function convert({ main, loader, markdown }) {
  const texts = manual(markdown);
  const of = (parser, section) => parameters(loader, main, parser, texts[section]);
  const peers = entries(of('parse_peer', 'peers'), 'Other PgBouncer processes, by peer_id.', ['host']);
  peers.propertyNames = { pattern: '^[0-9]+$' };
  return {
    $schema: DIALECT,
    title: 'pgbouncer.ini',
    type: 'object',
    additionalProperties: false,
    properties: {
      pgbouncer: { type: 'object', additionalProperties: false, properties: settings(main, texts.pgbouncer) },
      databases: entries(
        of('parse_database', 'databases'),
        'The databases clients can connect to, by name; `*` stands for any other.',
      ),
      users: entries(of('parse_user', 'users'), 'Settings of single users, by name.'),
      peers,
      '%include': {
        description: 'The files that `%include` lines name.',
        anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      },
    },
  };
}

async function releases() {
  const found = (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(release => !release.draft && TAG.test(release.tag_name))
    .map(release => ({
      version: release.tag_name,
      prerelease: release.prerelease,
      published: Date.parse(release.published_at),
    }));
  if (!found.length) throw new Error('No PgBouncer release');
  return found;
}
const recent = async since => releasedSince(await releases(), since, 'PgBouncer');

async function main(version, out = path.join(__dirname, '../pgbouncer')) {
  version ||= newestStable(await releases(), 'PgBouncer');
  if (!TAG.test(version)) throw new Error(`Not a PgBouncer release: ${version}`);
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const get = file => download(`${base}/${file}`);
  const schema = convert({
    main: await get('src/main.c'),
    loader: await get('src/loader.c'),
    markdown: await get('doc/config.md'),
  });
  const all = schema.properties.pgbouncer.properties;
  const count = Object.keys(all).length;
  const described = Object.values(all).filter(property => property.description).length;
  if (count < 80 || described < count - 10) {
    throw new Error(`Incomplete parse: ${count} settings, ${described} described`);
  }
  emit(out, {
    schemas: { pgbouncer: schema },
    license: await get('COPYRIGHT'),
    version,
    source: `https://github.com/${REPOSITORY}/tree/${version}`,
  });
  console.log(`PgBouncer ${version}: ${count} settings (${described} described)`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
