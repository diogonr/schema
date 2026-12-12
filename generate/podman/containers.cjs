// containers.conf and storage.conf have no schema. Upstream ships each with every option commented out
// under its documentation; the value shown gives the option's type. The files leave options out and put some under
// the wrong table, so the Go structs that decode them say which keys each table has.
const path = require('node:path');
const toml = require('smol-toml');
const { DIALECT, download, release, emit } = require('../../lib/schema.cjs');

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

// The structs of Go sources as { name: [{ key, type, description }] }, by their toml tags. An anonymous struct is named
// for its field, and one that only embeds another is that other.
function structs(source) {
  const out = {};
  const flat = source
    .replace(/(\w+)\s+struct\s*\{\s*(\w+)\s*\}/g, '$1 $2')
    .replace(/^\t(\w+) struct \{\n([\s\S]*?)^\t\} (`.*`)$/gm, (_, name, body, tag) => {
      out[`anonymous${name}`] = fields(body.replace(/^\t/gm, ''));
      return `\t${name} anonymous${name} ${tag}`;
    });
  for (const [, name, body] of flat.matchAll(/^type (\w+) struct \{\n([\s\S]*?)^\}/gm)) out[name] = fields(body);
  return out;
}
function fields(body) {
  const out = [];
  let docs = [];
  for (const line of body.split('\n')) {
    const comment = line.match(/^\t\/\/ ?(.*)$/);
    if (comment) {
      docs.push(comment[1]);
      continue;
    }
    const field = line.match(/^\t\w+\s+(\S+)\s+`.*\btoml:"([^",]*)/);
    if (field?.[2] && field[2] !== '-')
      out.push({ type: field[1], key: field[2], description: docs.join('\n').trim() });
    docs = [];
  }
  return out;
}

// `*Name`, `pkg.Name` → Name.
const named = type => type.replace(/^\*/, '').replace(/^\w+\./, '');

// The schema of a Go type as TOML writes it.
function goType(type, types, source) {
  const bare = type.replace(/^\*/, '');
  const list = bare.match(/^\[\](.+)$/);
  if (list) return { type: 'array', items: goType(list[1], types, source) };
  const map = bare.match(/^map\[string\](.+)$/);
  if (map) return { type: 'object', additionalProperties: goType(map[1], types, source) };
  if (bare === 'configfile.Slice') return { type: 'array', items: { type: 'string' } };
  if (bare === 'string' || bare === 'types.IPNet') return { type: 'string' };
  if (bare === 'bool') return { type: 'boolean' };
  if (bare === 'os.FileMode' || /^u?int(8|16|32|64)?$/.test(bare)) return { type: 'integer' };
  const name = named(bare);
  if (types[name])
    return {
      type: 'object',
      properties: Object.fromEntries(types[name].map(field => [field.key, goField(field, types, source)])),
    };
  // A type that reads its own text, or a name for a basic type.
  if (new RegExp(`func \\(\\w+ \\*?${name}\\) UnmarshalText\\(`).test(source)) return { type: 'string' };
  const basic = source.match(new RegExp(`^type ${name} (\\w+)$`, 'm'))?.[1];
  if (!basic) throw new Error(`Unknown Go type ${type}`);
  return goType(basic, types, source);
}
const goField = ({ type, description }, types, source) => ({
  ...goType(type, types, source),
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
    relocate(child, field && !/^\*?(map|\[\])/.test(field.type) ? named(field.type) : undefined, types, here);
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

// The schema of an example file, held to the struct `root` of the Go `source` that decodes it.
function merge(schema, source, root) {
  const types = structs(source);
  if (!types[root]) throw new Error(`No Go struct ${root}`);
  relocate(schema, root, types);
  complete(schema, goType(root, types, source));
  return schema;
}

async function main(commit, out = path.join(__dirname, '../../podman/containers')) {
  // The two files live in one repository that tags its modules apart; `common/` releases carry both.
  commit ||= await release('containers/container-libs', { prefix: 'common/v' });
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
    schemas[name] = merge(schema, source.join('\n'), root);
  }
  emit(out, { schemas, version: commit, source: `https://github.com/containers/container-libs/tree/${commit}` });
  console.log(`containers ${commit}: ${Object.keys(schemas).join(', ')}`);
}
module.exports = { convert, merge, main };
if (require.main === module) main(process.argv[2]);
