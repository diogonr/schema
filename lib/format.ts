// `<name>.format.json`: how a config file maps to the JSON view its schema describes (format.schema.json). SchemaStore's
// validator refuses keywords it does not know, so what a writer needs beyond the schema goes in this file beside it.
import fs from 'node:fs';
import path from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import { RAW } from './catalog.ts';
import type { Schema } from './emit.ts';

const SCHEMA = path.join(import.meta.dirname, '../format.schema.json');
let compiled: ValidateFunction | undefined;
const check = () => {
  compiled ||= new Ajv({ strict: true, allErrors: true }).compile(JSON.parse(fs.readFileSync(SCHEMA, 'utf8')));
  return compiled;
};

interface Keys {
  names: Set<string>;
  patterns: RegExp[];
}

// The keys a schema names at its top level, wherever `strict` may have moved them, and its key patterns.
function keysOf(schema: Schema, out: Keys = { names: new Set(), patterns: [] }): Keys {
  if (!schema || typeof schema !== 'object') return out;
  for (const name of Object.keys(schema.properties || {})) out.names.add(name);
  for (const pattern of Object.keys(schema.patternProperties || {})) out.patterns.push(new RegExp(pattern, 'u'));
  for (const key of ['allOf', 'anyOf', 'oneOf']) for (const part of schema[key] || []) keysOf(part, out);
  for (const key of ['if', 'then', 'else']) keysOf(schema[key], out);
  return out;
}

// The schema of a section: the object a top-level property holds, or an array of it, with references followed.
function sectionOf(schema: Schema, section: string): Schema | undefined {
  let node: Schema | undefined = schema?.properties?.[section];
  for (let i = 0; i < 5 && node; i++) {
    if (node.$ref) node = schema.definitions?.[node.$ref.slice('#/definitions/'.length)];
    else if (node.properties) return node;
    else node = node.anyOf?.find((part: Schema) => part.properties || part.$ref) || node.items;
  }
}
// Whether `schema` has `key` at its top level, or, where the key names the sections it stands in (`scope`) and the
// schema has them, in each of them: an ini file's keys are under their sections.
function known(schema: Schema, key: string, scope: string[] = []): boolean {
  const { names, patterns } = keysOf(schema);
  const has = ({ names, patterns }: Keys) => names.has(key) || patterns.some(re => re.test(key));
  if (has({ names, patterns })) return true;
  const sections = scope.map(section => sectionOf(schema, section));
  return sections.length > 0 && sections.every(section => section && has(keysOf(section)));
}

// Throws unless `format` follows format.schema.json and names only keys `schema` has.
function verifyFormat(format: Schema, schema: Schema, name = 'format') {
  const valid = check();
  if (!valid(format)) throw new Error(`${name}: ${JSON.stringify(valid.errors)}`);
  const unknown = Object.entries<{ scope?: string[] }>(format.keys)
    .filter(([key, { scope }]) => !known(schema, key, scope))
    .map(([key]) => key);
  if (unknown.length) throw new Error(`${name}: keys the schema does not have: ${unknown.join(', ')}`);
}

// What a generator gives for a format file: the release the rules were read from, and the keys.
export interface Format {
  syntax: string;
  upstream: { url: string; version: string };
  keys: Schema;
}

// A format document, its keys sorted as the schema sorts them.
const formatDocument = ({ syntax, upstream, keys }: Format) => ({
  $schema: `${RAW}main/format.schema.json`,
  syntax,
  upstream,
  keys: Object.fromEntries(Object.entries(keys).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
});

export { formatDocument, keysOf, verifyFormat };
