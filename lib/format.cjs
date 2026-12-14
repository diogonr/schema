// `<name>.format.json`: how a config file maps to the JSON view its schema describes (format.schema.json). SchemaStore's
// validator refuses keywords it does not know, so what a writer needs beyond the schema goes in this file beside it.
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');
const { RAW } = require('./catalog.cjs');

const SCHEMA = path.join(__dirname, '../format.schema.json');
let compiled;
const check = () => {
  compiled ||= new Ajv({ strict: true, allErrors: true }).compile(JSON.parse(fs.readFileSync(SCHEMA, 'utf8')));
  return compiled;
};

// The keys a schema names at its top level, wherever `strict` may have moved them, and its key patterns.
function keysOf(schema, out = { names: new Set(), patterns: [] }) {
  if (!schema || typeof schema !== 'object') return out;
  for (const name of Object.keys(schema.properties || {})) out.names.add(name);
  for (const pattern of Object.keys(schema.patternProperties || {})) out.patterns.push(new RegExp(pattern, 'u'));
  for (const key of ['allOf', 'anyOf', 'oneOf']) for (const part of schema[key] || []) keysOf(part, out);
  for (const key of ['if', 'then', 'else']) keysOf(schema[key], out);
  return out;
}

// The schema of a section: the object a top-level property holds, or an array of it, with references followed.
function sectionOf(schema, section) {
  let node = schema?.properties?.[section];
  for (let i = 0; i < 5 && node; i++) {
    if (node.$ref) node = schema.definitions?.[node.$ref.slice('#/definitions/'.length)];
    else if (node.properties) return node;
    else node = node.anyOf?.find(part => part.properties || part.$ref) || node.items;
  }
}
// Whether `schema` has `key` at its top level, or, where the key names the sections it stands in (`scope`) and the
// schema has them, in each of them: an ini file's keys are under their sections.
function known(schema, key, scope) {
  const { names, patterns } = keysOf(schema);
  const has = ({ names, patterns }) => names.has(key) || patterns.some(re => re.test(key));
  if (has({ names, patterns })) return true;
  const sections = (scope || []).map(section => sectionOf(schema, section));
  return sections.length > 0 && sections.every(section => section && has(keysOf(section)));
}

// Throws unless `format` follows format.schema.json and names only keys `schema` has.
function verifyFormat(format, schema, name = 'format') {
  const valid = check();
  if (!valid(format)) throw new Error(`${name}: ${JSON.stringify(valid.errors)}`);
  const unknown = Object.entries(format.keys)
    .filter(([key, { scope }]) => !known(schema, key, scope))
    .map(([key]) => key);
  if (unknown.length) throw new Error(`${name}: keys the schema does not have: ${unknown.join(', ')}`);
}

// A format document, its keys sorted as the schema sorts them.
const formatDocument = ({ syntax, upstream, keys }) => ({
  $schema: `${RAW}main/format.schema.json`,
  syntax,
  upstream,
  keys: Object.fromEntries(Object.entries(keys).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
});

module.exports = { verifyFormat, formatDocument, keysOf };
