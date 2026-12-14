// PgBouncer publishes no schema of pgbouncer.ini. The settings of [pgbouncer] are the table in src/main.c, the
// parameters of the other sections are what src/loader.c compares each key with, and doc/config.md describes them.
const path = require('node:path');
const { DIALECT, emit } = require('../lib/emit.ts');
const { download, github } = require('../lib/upstream.ts');
const { choose } = require('../lib/versions.ts');
const { parse, matches, match, string } = require('../lib/source.ts');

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

// `bouncer_params[] = { … }`: the table of settings.
const SETTINGS_TABLE = `(init_declarator
  declarator: (array_declarator declarator: (identifier) @name (#eq? @name "bouncer_params"))
  value: (initializer_list) @rows)`;
// A `CF_ABS("name", OPS, variable, flags, default)` row.
const SETTING =
  '(call_expression function: (identifier) @macro (#eq? @macro "CF_ABS") arguments: (argument_list) @arguments)';
// `CF_LOOKUP(map)` as the ops of a row.
const LOOKUP_OPS = `(call_expression
  function: (identifier) @macro (#eq? @macro "CF_LOOKUP")
  arguments: (argument_list . (identifier) @lookup .))`;
// `struct CfLookup name[] = { { "word", … }, … };`, and one word of it.
const LOOKUP = `(declaration
  type: (struct_specifier name: (type_identifier) @type (#eq? @type "CfLookup"))
  declarator: (init_declarator declarator: (array_declarator declarator: (identifier) @name) value: (initializer_list) @rows))`;
const LOOKUP_WORD = '(initializer_list . (string_literal) @word)';

// The words of each `struct CfLookup` of main.c.
const lookupsOf = root =>
  new Map(
    matches(root, LOOKUP).map(({ name, rows }) => [
      name.text,
      matches(rows, LOOKUP_WORD).map(({ word }) => string(word)),
    ]),
  );

// A row of bouncer_params as its name, ops, lookup table and default, or undefined when it has another shape.
function setting(args) {
  const [name, ops, variable, flags, written, ...rest] = args.namedChildren.filter(arg => arg.type !== 'comment');
  const lookup = ops?.type === 'call_expression' ? match(ops, LOOKUP_OPS)?.lookup.text : undefined;
  const plain = ops?.type === 'identifier';
  if (name?.type !== 'string_literal' || !(plain || lookup) || !variable || !flags || rest.length) return;
  if (!['string_literal', 'null', 'identifier'].includes(written?.type)) return;
  return { name: string(name), ops: ops.text, lookup, written };
}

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
  if (written.type !== 'string_literal') return;
  const value = string(written);
  if (!value) return;
  // A leading zero is octal, which a JSON number cannot say.
  if (ops !== 'CF_STR' && /^(0|[1-9]\d*)$/.test(value)) return Number(value);
  return value;
}

function settings(root, lookups, texts) {
  const table = match(root, SETTINGS_TABLE)?.rows;
  if (!table) throw new Error('No bouncer_params');
  const all = matches(table, SETTING);
  const rows = all.map(({ arguments: args }) => setting(args)).filter(Boolean);
  if (rows.length !== all.length) throw new Error(`Read ${rows.length} of ${all.length} rows of bouncer_params`);
  const properties = {};
  for (const { name, ops, lookup, written } of rows) {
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

// `bool parse_database(…) { … }`: the parser of a section.
const PARSER = name => `(function_definition
  type: (primitive_type) @type (#eq? @type "bool")
  declarator: (function_declarator declarator: (identifier) @name (#eq? @name "${name}"))
  body: (compound_statement) @body)`;
// `cv.extra = (const void *)pool_mode_map;`: the words a lookup value takes.
const EXTRA = `(assignment_expression
  left: (field_expression argument: (identifier) @value field: (field_identifier) @field (#eq? @field "extra"))
  right: (cast_expression value: (identifier) @map))`;
// `if (strcmp("port", key) == 0) { … }`: a key and the code that reads its value.
const KEY_CASE = `(if_statement
  condition: (parenthesized_expression (binary_expression
    left: (call_expression
      function: (identifier) @compare (#eq? @compare "strcmp")
      arguments: (argument_list . (string_literal) @key . (identifier) @subject (#eq? @subject "key") .))
    operator: "=="
    right: (number_literal) @zero (#eq? @zero "0")))
  consequence: (_) @code)`;
// `cf_set_lookup(&cv, val)` and `atoi(val)` in that code.
const SET_LOOKUP = `(call_expression
  function: (identifier) @call (#eq? @call "cf_set_lookup")
  arguments: (argument_list . (pointer_expression argument: (identifier) @lookup) . (identifier) @val (#eq? @val "val") .))`;
const READS_INTEGER = `(call_expression
  function: (identifier) @call (#eq? @call "atoi")
  arguments: (argument_list . (identifier) @val (#eq? @val "val") .))`;

// The parameters a connection string or a list of user settings can have, from the parser of a section.
function parameters(loader, lookups, name, texts) {
  const source = match(loader, PARSER(name))?.body;
  if (!source) throw new Error(`No ${name}()`);
  const values = new Map(matches(source, EXTRA).map(({ value, map }) => [value.text, lookups.get(map.text)]));
  const keys = matches(source, KEY_CASE);
  if (!keys.length) throw new Error(`No parameters in ${name}()`);
  const properties = {};
  for (const { key: literal, code } of keys) {
    const key = string(literal);
    const lookup = match(code, SET_LOOKUP)?.lookup.text;
    if (lookup && !values.get(lookup)) throw new Error(`Unknown values of ${key}`);
    let schema = { type: 'string' };
    if (lookup) schema = oneOf(values.get(lookup));
    else if (match(code, READS_INTEGER)) schema = { type: ['integer', 'string'], pattern: '^-?[0-9]+$' };
    // An older spelling shares the text of the newer one.
    const description = texts.get(key) ?? (key === 'reserve_pool' ? 'Old name of reserve_pool_size.' : undefined);
    properties[key] = {
      ...schema,
      ...(description && { description }),
      ...(key === 'reserve_pool' && { deprecated: true }),
    };
  }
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
async function convert({ main, loader, markdown }) {
  const texts = manual(markdown);
  const [code, parsers] = [await parse('c', main), await parse('c', loader)];
  const lookups = lookupsOf(code);
  const of = (parser, section) => parameters(parsers, lookups, parser, texts[section]);
  const peers = entries(of('parse_peer', 'peers'), 'Other PgBouncer processes, by peer_id.', ['host']);
  peers.propertyNames = { pattern: '^[0-9]+$' };
  return {
    $schema: DIALECT,
    title: 'pgbouncer.ini',
    type: 'object',
    additionalProperties: false,
    properties: {
      pgbouncer: { type: 'object', additionalProperties: false, properties: settings(code, lookups, texts.pgbouncer) },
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
const recent = async since => choose(await releases(), since, 'PgBouncer');

async function main(version, out = path.join(__dirname, '../pgbouncer')) {
  version ||= choose(await releases(), Number.POSITIVE_INFINITY, 'PgBouncer')[0].version;
  if (!TAG.test(version)) throw new Error(`Not a PgBouncer release: ${version}`);
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const get = file => download(`${base}/${file}`);
  const schema = await convert({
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
