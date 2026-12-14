// PgBouncer publishes no schema of pgbouncer.ini. The settings of [pgbouncer] are the table in src/main.c, the
// parameters of the other sections are what src/loader.c compares each key with, and doc/config.md describes them.
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { choice, document, many } from '../lib/shape.ts';
import { args, match, matches, type Node, parse, string, table } from '../lib/source.ts';
import { githubReleases } from '../lib/versions.ts';

const REPOSITORY = 'pgbouncer/pgbouncer';
const TAG = /^pgbouncer_\d+_\d+_\d+/;

// `[text](#anchor)` is its text.
const unlink = (text: string) => text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');

// The text of each `### name` of each `## …` part: parts 'databases', 'users', 'peers', and the general one.
function manual(markdown: string): Record<string, Map<string, string>> {
  const found: Record<string, Map<string, string>> = {
    pgbouncer: new Map(),
    databases: new Map(),
    users: new Map(),
    peers: new Map(),
  };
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
const lookupsOf = (root: Node): Map<string, string[]> =>
  new Map(
    matches(root, LOOKUP).map(({ name, rows }) => [
      name.text,
      matches(rows, LOOKUP_WORD).map(({ word }) => string(word)),
    ]),
  );

interface Row {
  name: string;
  ops: string;
  lookup?: string;
  // The node of the default.
  written: Node;
}

// A row of bouncer_params as its name, ops, lookup table and default, or undefined when it has another shape.
function setting(list: Node): Row | undefined {
  const [name, ops, variable, flags, written, ...rest] = args(list);
  const lookup = ops?.type === 'call_expression' ? match(ops, LOOKUP_OPS)?.lookup.text : undefined;
  const plain = ops?.type === 'identifier';
  if (name?.type !== 'string_literal' || !(plain || lookup) || !variable || !flags || rest.length) return;
  if (!['string_literal', 'null', 'identifier'].includes(written?.type)) return;
  return { name: string(name), ops: ops.text, lookup, written };
}

// One of the words, in any case.
const oneOf = (words: string[]) => choice(words, { ignoreCase: true });
// What strtol() reads with base 0, the whole value.
const INTEGER: Schema = { type: ['integer', 'string'], pattern: '^[+-]?(0[xX][0-9a-fA-F]+|[0-9]+)$' };
// Seconds, possibly with a fraction.
const TIME: Schema = {
  type: ['number', 'string'],
  minimum: 0,
  pattern: '^\\+?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?$',
};

const TYPES: Record<string, Schema> = {
  CF_STR: { type: 'string' },
  CF_AUTHDB: { type: 'string' },
  CF_INT: INTEGER,
  DEFER_OPS: INTEGER,
  CF_UINT: { ...INTEGER, minimum: 0 },
  CF_TIME_USEC: TIME,
};

// The default the table writes, where it is a literal.
function initial(ops: string, written: Node): string | number | undefined {
  if (written.type !== 'string_literal') return;
  const value = string(written);
  if (!value) return;
  // A leading zero is octal, which a JSON number cannot say.
  if (ops !== 'CF_STR' && /^(0|[1-9]\d*)$/.test(value)) return Number(value);
  return value;
}

function settings(root: Node, lookups: Map<string, string[]>, texts: Map<string, string>): Record<string, Schema> {
  const rows = table(root, 'bouncer_params');
  if (!rows) throw new Error('No bouncer_params');
  const all = matches(rows, SETTING);
  const read = all.map(({ arguments: list }) => setting(list)).filter(row => row !== undefined);
  if (read.length !== all.length) throw new Error(`Read ${read.length} of ${all.length} rows of bouncer_params`);
  const properties: Record<string, Schema> = {};
  for (const { name, ops, lookup, written } of read) {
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
const PARSER = (name: string) => `(function_definition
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
function parameters(
  loader: Node,
  lookups: Map<string, string[]>,
  name: string,
  texts: Map<string, string>,
): Record<string, Schema> {
  const source = match(loader, PARSER(name))?.body;
  if (!source) throw new Error(`No ${name}()`);
  const values = new Map(matches(source, EXTRA).map(({ value, map }) => [value.text, lookups.get(map.text)]));
  const keys = matches(source, KEY_CASE);
  if (!keys.length) throw new Error(`No parameters in ${name}()`);
  const properties: Record<string, Schema> = {};
  for (const { key: literal, code } of keys) {
    const key = string(literal);
    const lookup = match(code, SET_LOOKUP)?.lookup.text;
    const words = lookup === undefined ? undefined : values.get(lookup);
    if (lookup && !words) throw new Error(`Unknown values of ${key}`);
    let schema: Schema = { type: 'string' };
    if (words) schema = oneOf(words);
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
function entries(properties: Record<string, Schema>, description: string, required?: string[]): Schema {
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

// The texts of src/main.c, src/loader.c and doc/config.md.
interface Files {
  main: string;
  loader: string;
  markdown: string;
}

export async function convert({ main, loader, markdown }: Files): Promise<Schema> {
  const texts = manual(markdown);
  const [code, parsers] = [await parse('c', main), await parse('c', loader)];
  const lookups = lookupsOf(code);
  const of = (parser: string, section: string) => parameters(parsers, lookups, parser, texts[section]);
  const peers = entries(of('parse_peer', 'peers'), 'Other PgBouncer processes, by peer_id.', ['host']);
  peers.propertyNames = { pattern: '^[0-9]+$' };
  return document({
    title: 'pgbouncer.ini',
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
        ...many({ type: 'string' }),
      },
    },
  });
}

// Nearly every setting has a text in the manual: fewer is a parse that went wrong.
function incomplete({ schemas }: { schemas: Record<string, Schema> }): string[] {
  const all: Schema[] = Object.values(schemas.pgbouncer.properties.pgbouncer.properties);
  const described = all.filter(property => property.description).length;
  return all.length < 80 || described < all.length - 10
    ? [`pgbouncer: ${all.length} settings, ${described} described`]
    : [];
}

const generator = defineGenerator({
  app: 'pgbouncer',
  repository: REPOSITORY,
  versions: githubReleases(REPOSITORY, { filter: release => TAG.test(release.tag_name) }),
  release(version) {
    if (!TAG.test(version)) throw new Error(`Not a PgBouncer release: ${version}`);
    return Promise.resolve({ version, prerelease: false });
  },
  sources: { main: 'src/main.c', loader: 'src/loader.c', markdown: 'doc/config.md' },
  convert: async files => ({ schemas: { pgbouncer: await convert(files) } }),
  expect: incomplete,
  license: 'COPYRIGHT',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
