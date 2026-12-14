// topgrade publishes no schema. topgrade.toml is read into the serde structs of config.rs.
const path = require('node:path');
const { DIALECT, emit } = require('../lib/emit.ts');
const { download } = require('../lib/upstream.ts');
const { newestTag } = require('../lib/versions.ts');
const { parse, matches, string } = require('../lib/source.ts');

// serde's renaming of an enum variant, `GitRepos` by each rule.
function rename(variant, rule) {
  // Every capital but the first starts a word.
  if (rule === 'snake_case') return variant.replace(/(?!^)([A-Z])/g, '_$1').toLowerCase();
  if (rule === 'kebab-case') return variant.replace(/(?!^)([A-Z])/g, '-$1').toLowerCase();
  if (rule === 'lowercase') return variant.toLowerCase();
  return variant;
}

// A `struct` or `enum` with a body, at the top level of the file.
const ITEM = `
  (source_file (struct_item name: (type_identifier) @name body: (field_declaration_list) @body) @item)
  (source_file (enum_item name: (type_identifier) @name body: (enum_variant_list) @body) @item)`;
// In a `#[serde(…)]` attribute, `key = "value"`.
const SERDE_PAIR = `(attribute (identifier) @serde (#eq? @serde "serde")
  arguments: (token_tree (identifier) @key . (string_literal) @value))`;
// In a `#[serde(…)]` attribute, a bare flag such as `deny_unknown_fields`.
const SERDE_FLAG = `(attribute (identifier) @serde (#eq? @serde "serde") arguments: (token_tree (identifier) @flag))`;

// What the `#[serde(…)]` attributes say: `pairs` as key to its values in order, and the bare `flags`.
function serde(attributes) {
  const pairs = new Map(),
    flags = new Set();
  for (const attribute of attributes) {
    for (const { key, value } of matches(attribute, SERDE_PAIR)) {
      // A pair is `key = "value"`: the key's next token is the `=`.
      if (key.nextSibling?.type !== '=') continue;
      pairs.set(key.text, [...(pairs.get(key.text) || []), string(value)]);
    }
    for (const { flag } of matches(attribute, SERDE_FLAG)) if (flag.nextSibling?.type !== '=') flags.add(flag.text);
  }
  return { pairs, flags };
}

const isDoc = node => node.type === 'line_comment' && !!node.childForFieldName('doc');
const docText = node => node.text.slice(3).trim();

// The attributes and doc comments right above an item, up to anything else.
function above(item) {
  const attributes = [];
  for (let node = item.previousNamedSibling; node; node = node.previousNamedSibling) {
    if (node.type === 'attribute_item') attributes.unshift(node);
    else if (!isDoc(node)) break;
  }
  return attributes;
}

// Every `struct` and `enum` with the attributes above it, and its body.
function items(root) {
  const found = new Map();
  for (const { name, body, item } of matches(root, ITEM)) {
    found.set(name.text, { kind: item.type === 'enum_item' ? 'enum' : 'struct', attributes: above(item), body });
  }
  return found;
}

// The fields or variants of a body, each with its doc comment and attributes. Variants that hold data are not read.
function members(body) {
  const out = [];
  let docs = [],
    attributes = [];
  for (const node of body.namedChildren) {
    if (isDoc(node)) docs.push(docText(node));
    else if (node.type === 'attribute_item') attributes.push(node);
    else if (node.type === 'field_declaration' || (node.type === 'enum_variant' && !node.childForFieldName('body'))) {
      out.push({ node, docs: docs.join('\n'), attributes });
      docs = [];
      attributes = [];
    }
  }
  return out;
}

// The names serde reads a member by: its own, possibly renamed, and its aliases.
function serdeNames(attributes, own) {
  const { pairs } = serde(attributes);
  return [pairs.get('rename')?.[0] || own, ...(pairs.get('alias') || [])];
}

function enumSchema(body, attributes) {
  const rule = serde(attributes).pairs.get('rename_all')?.[0];
  const values = members(body).flatMap(({ node, attributes }) =>
    serdeNames(attributes, rename(node.childForFieldName('name').text, rule)),
  );
  return { type: 'string', enum: values };
}

// `type` gives the schema of a field's Rust type.
function structSchema(body, attributes, type) {
  const properties = {};
  for (const { node, docs, attributes } of members(body)) {
    const property = { ...type(node.childForFieldName('type')), ...(docs ? { description: docs } : {}) };
    for (const key of serdeNames(attributes, node.childForFieldName('name').text)) properties[key] = property;
  }
  return { type: 'object', additionalProperties: !serde(attributes).flags.has('deny_unknown_fields'), properties };
}

async function convert(source, stepSource) {
  const known = new Map([...items(await parse('rust', source)), ...items(await parse('rust', stepSource))]);
  const definitions = {};
  // The schema of a Rust type: `Option<T>` as T, `Vec<T>` as an array, the scalars, and the items of the files.
  function type(node) {
    if (node.type === 'generic_type') {
      const [argument] = node.childForFieldName('type_arguments').namedChildren;
      const generic = node.childForFieldName('type').text;
      if (generic === 'Option') return type(argument);
      if (generic === 'Vec') return { type: 'array', items: type(argument) };
      return {};
    }
    const rust = node.text;
    if (node.type === 'primitive_type') {
      if (rust === 'bool') return { type: 'boolean' };
      if (/^u(8|16|32|64|size)$/.test(rust)) return { type: 'integer', minimum: 0 };
      return {};
    }
    if (node.type !== 'type_identifier') return {};
    if (rust === 'String' || rust === 'PathBuf') return { type: 'string' };
    if (rust === 'Commands') return { type: 'object', additionalProperties: { type: 'string' } };
    if (known.has(rust)) return { $ref: `#/definitions/${define(rust)}` };
    return {};
  }
  function define(id) {
    if (definitions[id]) return id;
    const { kind, attributes, body } = known.get(id);
    // Taken before reading, so that a type that holds itself does not recurse.
    const schema = (definitions[id] = {});
    Object.assign(schema, kind === 'enum' ? enumSchema(body, attributes) : structSchema(body, attributes, type));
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
    // `[git]`, and `key = value` or `# key = value`.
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
  version ||= await newestTag('topgrade-rs/topgrade');
  const base = `https://raw.githubusercontent.com/topgrade-rs/topgrade/${version}/src`;
  const schema = describe(
    await convert(await download(`${base}/config.rs`), await download(`${base}/step.rs`)),
    await download(`https://raw.githubusercontent.com/topgrade-rs/topgrade/${version}/config.example.toml`),
  );
  const { ConfigFile, Misc, Step } = schema.definitions;
  if (Object.keys(ConfigFile.properties).length < 30 || !Misc || Step?.enum.length < 100)
    throw new Error('Incomplete config.rs parse');
  // The root itself describes the file, so tools see its tables without following a reference.
  const root = { $schema: DIALECT, title: schema.title, ...ConfigFile, definitions: schema.definitions };
  emit(out, { schemas: { topgrade: root }, version, source: `${base}/config.rs` });
  console.log(`topgrade ${version}: ${Object.keys(ConfigFile.properties).length} tables, ${Step.enum.length} steps`);
}
module.exports = { convert, describe, main };
if (require.main === module) main(process.argv[2]);
