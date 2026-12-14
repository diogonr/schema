// containers.conf and storage.conf have no schema. Upstream ships each with every option commented out
// under its documentation; the value shown gives the option's type. The files leave options out and put some under
// the wrong table, so the Go structs that decode them say which keys each table has.
const path = require('node:path');
const toml = require('smol-toml');
const { DIALECT, emit } = require('../../lib/emit.ts');
const { download } = require('../../lib/upstream.ts');
const { newestTag } = require('../../lib/versions.ts');
const { parse, matches } = require('../../lib/source.ts');
const go = require('../../lib/go.ts');

// The JSON type of a parsed TOML value; an array takes that of its first item.
function typeOf(value) {
  if (typeof value === 'bigint') return { type: 'integer' };
  if (Array.isArray(value)) return { type: 'array', ...(value.length && { items: typeOf(value[0]) }) };
  return { type: typeof value };
}

// The schema of an example value, or nothing when the text after `=` is prose rather than TOML.
function valueType(text) {
  let value;
  try {
    value = toml.parse(`v = ${text}`, { integersAsBigInt: true }).v;
  } catch {
    return;
  }
  return typeOf(value);
}

const table = () => ({ type: 'object', properties: {} });

// `[engine]`, or a commented-out `# [engine.volume]`, which needs a dot so that prose in brackets is not a table.
const HEADER = /^\[([\w.-]+)\]\s*$/;
const COMMENTED_HEADER = /^#\s?\[([\w-]+\.[\w.-]+)\]\s*$/;
// `key = value` or `#key = value`
const OPTION = /^#?\s?([a-z][\w-]*)\s*=\s*(\S.*)$/;

// The table at a dotted path, made where missing; a key that was not a table keeps its description.
function tableAt(root, dotted) {
  let current = root;
  for (const key of dotted.split('.')) {
    const known = current.properties?.[key];
    if (known?.properties) {
      current = known;
      continue;
    }
    current.properties ||= {};
    current.properties[key] = { ...table(), ...(known?.description && { description: known.description }) };
    current = current.properties[key];
  }
  return current;
}

// Adds an example of `key` to a table.
function addOption(current, key, schema, docs) {
  const known = current.properties[key];
  if (!known) current.properties[key] = { ...schema, ...(docs.length && { description: docs.join('\n').trim() }) };
  else if (known.type !== schema.type && !known.properties) delete known.type; // Upstream shows two kinds of value.
}

function convert(text, title) {
  const root = table();
  // The table being read, and the comment lines since the last option or table.
  let current = root,
    docs = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i].match(HEADER) || lines[i].match(COMMENTED_HEADER);
    if (header) {
      current = tableAt(root, header[1]);
      if (docs.length) current.description = docs.join('\n').trim();
      docs = [];
      continue;
    }
    const option = lines[i].match(OPTION);
    if (option) {
      let [, key, value] = option;
      // A list may continue over several commented lines.
      while (value.startsWith('[') && !/\]\s*$/.test(value) && i + 1 < lines.length)
        value += `\n${lines[++i].replace(/^#?\s*/, '')}`;
      const schema = valueType(value.trim());
      if (schema) {
        addOption(current, key, schema, docs);
        docs = [];
        continue;
      }
    }
    if (lines[i].startsWith('#')) docs.push(lines[i].replace(/^#\s?/, ''));
    else docs = [];
  }
  return { $schema: DIALECT, title, ...root };
}

// The structs of Go sources as { name: [{ key, type, description }] }, by their toml tags; `type` is the field's type
// node. An anonymous struct is named for its field. `methods` holds `Type.Method` of each method, and `basic` the type
// that a named non-struct type stands for.
function structs(roots) {
  const out = {},
    basic = {},
    methods = new Set();
  const fields = struct =>
    go
      .fields(struct)
      .map(field => ({ field, key: go.tags(field.tag).toml?.split(',')[0] }))
      .filter(({ field, key }) => field.names.length === 1 && key && key !== '-')
      .map(({ field, key }) => {
        let type = field.type;
        // A struct of its own, such as `Storage struct { … }`, that is more than another embedded.
        if (type.type === 'struct_type' && !embeds(type)) {
          out[`anonymous${field.names[0]}`] = fields(type);
          type = { anonymous: `anonymous${field.names[0]}` };
        }
        return { type, key, description: field.doc.trim() };
      });
  for (const root of roots) {
    for (const [name, spec] of go.types(root)) {
      const type = spec.childForFieldName('type');
      if (type.type === 'struct_type' && !embeds(type)) out[name] = fields(type);
      else basic[name] ??= embeds(type) || type;
    }
    for (const { type, name } of matches(
      root,
      '(method_declaration receiver: (parameter_list (parameter_declaration type: [(type_identifier) @type (pointer_type (type_identifier) @type)])) name: (field_identifier) @name)',
    ))
      methods.add(`${type.text}.${name.text}`);
  }
  return { types: out, basic, methods };
}

// The one type a struct only embeds, as in `struct{ OverlayOptionsConfig }`, which stands for that type.
function embeds(struct) {
  const all = struct.type === 'struct_type' && go.fields(struct);
  return all?.length === 1 && !all[0].names.length && !all[0].tag ? all[0].type : undefined;
}

// A type node without its pointer.
const bare = type => (type.type === 'pointer_type' ? bare(type.namedChild(0)) : type);
// The struct a field's type names: `*Name`, `pkg.Name` → Name. A map or a list names none.
function named(type) {
  if (type.anonymous) return type.anonymous;
  const node = bare(type);
  if (node.type === 'qualified_type') return node.childForFieldName('name').text;
  if (node.type === 'type_identifier') return node.text;
  const embedded = embeds(node);
  return embedded && named(embedded);
}

// The schema of a Go type as TOML writes it.
function goType(type, known) {
  const node = type.anonymous ? type : bare(type);
  if (node.type === 'slice_type') return { type: 'array', items: goType(node.childForFieldName('element'), known) };
  if (node.type === 'map_type' && node.childForFieldName('key').text === 'string')
    return { type: 'object', additionalProperties: goType(node.childForFieldName('value'), known) };
  const text = node.text;
  if (text === 'configfile.Slice') return { type: 'array', items: { type: 'string' } };
  if (text === 'string' || text === 'types.IPNet') return { type: 'string' };
  if (text === 'bool') return { type: 'boolean' };
  if (text === 'os.FileMode' || /^u?int(8|16|32|64)?$/.test(text)) return { type: 'integer' };
  const name = named(node);
  if (!name) throw new Error(`Unknown Go type ${text}`);
  if (known.types[name])
    return {
      type: 'object',
      properties: Object.fromEntries(known.types[name].map(field => [field.key, goField(field, known)])),
    };
  // A type that reads its own text, or a name for a basic type.
  if (known.methods.has(`${name}.UnmarshalText`)) return { type: 'string' };
  const basic = known.basic[name];
  if (basic?.type !== 'type_identifier') throw new Error(`Unknown Go type ${text}`);
  return goType(basic, known);
}
const goField = ({ type, description }, known) => ({
  ...goType(type, known),
  ...(description && { description }),
});

// Moves an example that upstream shows under a table without such a key to the enclosing table that has it.
function relocate(node, type, types, outer = []) {
  const own = new Map((types[type] || []).map(field => [field.key, field]));
  const here = [...outer, { node, own }];
  for (const [key, child] of Object.entries(node.properties || {})) {
    if (!child.properties) continue;
    // A map has keys of the user's naming, so no struct.
    const field = own.get(key);
    const list = field && !field.type.anonymous && /^(map_type|slice_type)$/.test(bare(field.type).type);
    relocate(child, field && !list ? named(field.type) : undefined, types, here);
  }
  for (const [key, schema] of Object.entries(node.properties || {})) {
    if (own.has(key)) continue;
    const owner = outer.findLast(table => table.own.has(key));
    if (!owner) continue;
    owner.node.properties[key] ||= schema;
    delete node.properties[key];
  }
}

// Adds what a struct has and the examples lack. What an example shows stays.
function complete(node, expected) {
  if (expected.additionalProperties && node.type === 'object')
    node.additionalProperties ||= expected.additionalProperties;
  if (expected.items?.properties && node.items) complete(node.items, expected.items);
  if (!expected.properties) return;
  node.properties ||= {};
  for (const [key, schema] of Object.entries(expected.properties)) {
    if (!Object.hasOwn(node.properties, key)) node.properties[key] = schema;
    else complete(node.properties[key], schema);
  }
}

// The schema of an example file, held to the struct `root` of the Go sources that decode it.
async function merge(schema, sources, root) {
  const known = structs(await Promise.all([sources].flat().map(source => parse('go', source))));
  if (!known.types[root]) throw new Error(`No Go struct ${root}`);
  relocate(schema, root, known.types);
  complete(schema, goType({ anonymous: root }, known));
  return schema;
}

async function main(commit, out = path.join(__dirname, '../../podman/containers')) {
  // The two files live in one repository that tags its modules apart; `common/` releases carry both.
  commit ||= await newestTag('containers/container-libs', { prefix: 'common/v' });
  const fetched = file => download(`https://raw.githubusercontent.com/containers/container-libs/${commit}/${file}`);
  const schemas = {};
  for (const [name, example, root, sources, expected] of [
    ['containers', 'common/pkg/config/containers.conf', 'Config', ['common/pkg/config/config.go'], 'engine'],
    [
      'storage',
      'storage/storage.conf',
      'TomlConfig',
      ['storage/types/options.go', 'storage/pkg/config/config.go'],
      'storage',
    ],
  ]) {
    const source = [...(await Promise.all(sources.map(fetched)))];
    // Named string types of containers.conf are declared beside the struct that uses them.
    if (name === 'containers') source.push(await fetched('common/pkg/config/pod_exit_policy.go'));
    const schema = convert(await fetched(example), `${name}.conf`);
    const count = Object.keys(schema.properties[expected]?.properties || {}).length;
    if (count < 8) throw new Error(`Incomplete ${name}.conf parse: ${count} keys in [${expected}]`);
    schemas[name] = await merge(schema, source, root);
  }
  emit(out, { schemas, version: commit, source: `https://github.com/containers/container-libs/tree/${commit}` });
  console.log(`containers ${commit}: ${Object.keys(schemas).join(', ')}`);
}
module.exports = { convert, merge, main };
if (require.main === module) main(process.argv[2]);
