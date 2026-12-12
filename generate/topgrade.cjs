// topgrade publishes no schema. topgrade.toml is read into the serde structs of config.rs.
const path = require('node:path');
const { DIALECT, download, release, write, metadata } = require('../lib/schema.cjs');

// serde's renaming of an enum variant.
const rename = (variant, rule) =>
  rule === 'snake_case'
    ? variant.replace(/(?!^)([A-Z])/g, '_$1').toLowerCase()
    : rule === 'kebab-case'
      ? variant.replace(/(?!^)([A-Z])/g, '-$1').toLowerCase()
      : rule === 'lowercase'
        ? variant.toLowerCase()
        : variant;

// Every `struct` and `enum` with the attributes above it, and its body.
function items(source) {
  const found = new Map();
  for (const [, attributes, kind, id, body] of source.matchAll(
    /((?:^#\[[\s\S]*?\]\n|^\/\/\/.*\n)*)^(?:pub )?(struct|enum) (\w+) \{\n([\s\S]*?)^\}/gm,
  )) {
    found.set(id, { kind, attributes, body });
  }
  return found;
}

// The fields or variants of a body, each with its doc comment and attributes.
function members(body, pattern) {
  const out = [];
  let docs = [],
    attributes = '';
  for (const line of body.split('\n').map(line => line.trim())) {
    if (line.startsWith('///')) docs.push(line.slice(3).trim());
    else if (line.startsWith('#[')) attributes += line;
    else {
      const match = line.match(pattern);
      if (match) {
        out.push({ match, docs: docs.join('\n'), attributes });
        docs = [];
        attributes = '';
      }
    }
  }
  return out;
}

function convert(source, stepSource) {
  const known = new Map([...items(source), ...items(stepSource)]);
  const definitions = {};
  function type(rust) {
    const option = rust.match(/^Option<(.*)>$/);
    if (option) return type(option[1]);
    const list = rust.match(/^Vec<(.*)>$/);
    if (list) return { type: 'array', items: type(list[1]) };
    if (rust === 'bool') return { type: 'boolean' };
    if (rust === 'String' || rust === 'PathBuf') return { type: 'string' };
    if (/^u(8|16|32|64|size)$/.test(rust)) return { type: 'integer', minimum: 0 };
    if (rust === 'Commands') return { type: 'object', additionalProperties: { type: 'string' } };
    if (known.has(rust)) return { $ref: `#/definitions/${define(rust)}` };
    return {};
  }
  function define(id) {
    if (definitions[id]) return id;
    const { kind, attributes, body } = known.get(id);
    const schema = (definitions[id] = {});
    if (kind === 'enum') {
      const rule = attributes.match(/serde\(rename_all = "([^"]+)"\)/)?.[1];
      const values = members(body, /^([A-Z]\w*),$/).flatMap(({ match, attributes }) => [
        attributes.match(/rename = "([^"]+)"/)?.[1] || rename(match[1], rule),
        ...[...attributes.matchAll(/alias = "([^"]+)"/g)].map(alias => alias[1]),
      ]);
      Object.assign(schema, { type: 'string', enum: values });
    } else {
      const properties = {};
      for (const { match, docs, attributes } of members(body, /^(?:pub )?(\w+): (.+),$/)) {
        const [, field, rust] = match;
        const property = { ...type(rust), ...(docs ? { description: docs } : {}) };
        for (const key of [
          attributes.match(/rename = "([^"]+)"/)?.[1] || field,
          ...[...attributes.matchAll(/alias = "([^"]+)"/g)].map(a => a[1]),
        ]) {
          properties[key] = property;
        }
      }
      Object.assign(schema, {
        type: 'object',
        additionalProperties: !attributes.includes('deny_unknown_fields'),
        properties,
      });
    }
    return id;
  }
  define('ConfigFile');
  return { $schema: DIALECT, title: 'topgrade.toml', allOf: [{ $ref: '#/definitions/ConfigFile' }], definitions };
}

// The key descriptions are the comments in config.example.toml: a block above the (often commented out) assignment.
function describe(schema, example) {
  let section,
    comment = [];
  for (const line of example.split(/\r?\n/)) {
    const table = line.match(/^\[([\w.]+)\]/);
    const entry = line.match(/^(?:# ?)?([a-z][\w-]*)\s*=\s*\S/);
    if (table) {
      section = table[1];
      comment = [];
    } else if (entry) {
      const reference = schema.definitions.ConfigFile.properties[section]?.$ref;
      const property = schema.definitions[reference?.split('/').pop()]?.properties[entry[1]];
      const inline = line.replace(/^#\s*/, '').match(/\s#\s*(.+)$/)?.[1];
      const text = comment.join(' ') || inline;
      if (property && !property.description && text) property.description = text;
      comment = [];
    } else if (line.startsWith('#')) comment.push(line.slice(1).trim());
    else comment = [];
  }
  return schema;
}

async function main(version, out = path.join(__dirname, '../topgrade')) {
  version ||= await release('topgrade-rs/topgrade');
  const base = `https://raw.githubusercontent.com/topgrade-rs/topgrade/${version}/src`;
  const schema = describe(
    convert(await download(`${base}/config.rs`), await download(`${base}/step.rs`)),
    await download(`https://raw.githubusercontent.com/topgrade-rs/topgrade/${version}/config.example.toml`),
  );
  const { ConfigFile, Misc, Step } = schema.definitions;
  if (Object.keys(ConfigFile.properties).length < 30 || !Misc || Step?.enum.length < 100)
    throw new Error('Incomplete config.rs parse');
  // The root itself describes the file, so tools see its tables without following a reference.
  const root = { $schema: DIALECT, title: schema.title, ...ConfigFile, definitions: schema.definitions };
  metadata(out, { version, source: `${base}/config.rs`, files: write(out, 'topgrade', new Map([['topgrade', root]])) });
  console.log(`topgrade ${version}: ${Object.keys(ConfigFile.properties).length} tables, ${Step.enum.length} steps`);
}
module.exports = { convert, describe, main };
if (require.main === module) main(process.argv[2]);
