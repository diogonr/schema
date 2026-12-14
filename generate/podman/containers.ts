// containers.conf and storage.conf have no schema. Upstream ships each with every option commented out
// under its documentation; the value shown gives the option's type. The files leave options out and put some under
// the wrong table, so the Go structs that decode them say which keys each table has.
import { parse as parseToml } from 'smol-toml';
import type { Schema } from '../../lib/emit.ts';
import { cli, defineGenerator } from '../../lib/generator.ts';
import * as go from '../../lib/go.ts';
import { document } from '../../lib/shape.ts';
import { matches, type Node, parse } from '../../lib/source.ts';
import { newestTag } from '../../lib/versions.ts';

const REPOSITORY = 'containers/container-libs';

// The JSON type of a parsed TOML value; an array takes that of its first item.
function typeOf(value: unknown): Schema {
  if (typeof value === 'bigint') return { type: 'integer' };
  if (Array.isArray(value)) return { type: 'array', ...(value.length && { items: typeOf(value[0]) }) };
  return { type: typeof value };
}

// The schema of an example value, or nothing when the text after `=` is prose rather than TOML.
function valueType(text: string): Schema | undefined {
  try {
    return typeOf(parseToml(`v = ${text}`, { integersAsBigInt: true }).v);
  } catch {
    return;
  }
}

const table = (): Schema => ({ type: 'object', properties: {} });

// `[engine]`, or a commented-out `# [engine.volume]`, which needs a dot so that prose in brackets is not a table.
const HEADER = /^\[([\w.-]+)\]\s*$/;
const COMMENTED_HEADER = /^#\s?\[([\w-]+\.[\w.-]+)\]\s*$/;
// `key = value` or `#key = value`
const OPTION = /^#?\s?([a-z][\w-]*)\s*=\s*(\S.*)$/;

// The table at a dotted path, made where missing; a key that was not a table keeps its description.
function tableAt(root: Schema, dotted: string): Schema {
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
function addOption(current: Schema, key: string, schema: Schema, docs: string[]): void {
  const known = current.properties[key];
  if (!known) current.properties[key] = { ...schema, ...(docs.length && { description: docs.join('\n').trim() }) };
  else if (known.type !== schema.type && !known.properties) delete known.type; // Upstream shows two kinds of value.
}

// The schema of an example file: the tables and options it shows, each with the comment above it.
export function convert(text: string, title: string): Schema {
  const root = table();
  // The table being read, and the comment lines since the last option or table.
  let current = root,
    docs: string[] = [];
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
      const [, key] = option;
      let value = option[2];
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
  return document({ title, properties: root.properties });
}

// A struct field's type: its syntax node, or for an anonymous struct the name it was given.
type Type = Node | { anonymous: string };
const isAnonymous = (type: Type): type is { anonymous: string } => 'anonymous' in type;

interface Field {
  key: string;
  type: Type;
  description: string;
}

interface Structs {
  // Struct name to its fields.
  types: Record<string, Field[]>;
  // The type that a named non-struct type stands for.
  basic: Record<string, Node>;
  // `Type.Method` of each method.
  methods: Set<string>;
}

const METHOD = `(method_declaration
  receiver: (parameter_list (parameter_declaration type: [(type_identifier) @type (pointer_type (type_identifier) @type)]))
  name: (field_identifier) @name)`;

// The one type a struct only embeds, as in `struct{ OverlayOptionsConfig }`, which stands for that type.
function embeds(struct: Node): Node | undefined {
  const all = struct.type === 'struct_type' ? go.fields(struct) : [];
  return all.length === 1 && !all[0].names.length && !all[0].tag ? all[0].type : undefined;
}

// The structs of Go sources by their toml tags. An anonymous struct is named for its field.
function structs(roots: Node[]): Structs {
  const found: Structs = { types: {}, basic: {}, methods: new Set() };
  const fields = (struct: Node): Field[] =>
    go
      .fields(struct)
      .map(field => ({ field, key: go.tags(field.tag).toml?.split(',')[0] }))
      .filter(({ field, key }) => field.names.length === 1 && key && key !== '-')
      .map(({ field, key }) => {
        let type: Type = field.type;
        // A struct of its own, such as `Storage struct { … }`, that is more than another embedded.
        if (field.type.type === 'struct_type' && !embeds(field.type)) {
          found.types[`anonymous${field.names[0]}`] = fields(field.type);
          type = { anonymous: `anonymous${field.names[0]}` };
        }
        return { type, key: key as string, description: field.doc.trim() };
      });
  for (const root of roots) {
    for (const [name, spec] of go.types(root)) {
      const type = spec.childForFieldName('type') as Node;
      if (type.type === 'struct_type' && !embeds(type)) found.types[name] = fields(type);
      else found.basic[name] ??= embeds(type) || type;
    }
    for (const { type, name } of matches(root, METHOD)) found.methods.add(`${type.text}.${name.text}`);
  }
  return found;
}

// A type node without its pointer.
const bare = (type: Node): Node => (type.type === 'pointer_type' ? bare(type.namedChild(0) as Node) : type);

// The struct a field's type names: `*Name`, `pkg.Name` → Name. A map or a list names none.
function named(type: Type): string | undefined {
  if (isAnonymous(type)) return type.anonymous;
  const node = bare(type);
  if (node.type === 'qualified_type') return node.childForFieldName('name')?.text;
  if (node.type === 'type_identifier') return node.text;
  const embedded = embeds(node);
  return embedded && named(embedded);
}

// The schema of a Go type as TOML writes it.
function goType(type: Type, known: Structs): Schema {
  const name = isAnonymous(type) ? type.anonymous : undefined;
  if (name) return structType(name, known);
  const node = bare(type as Node);
  const key = node.childForFieldName('key');
  if (node.type === 'slice_type')
    return { type: 'array', items: goType(node.childForFieldName('element') as Node, known) };
  if (node.type === 'map_type' && key?.text === 'string')
    return { type: 'object', additionalProperties: goType(node.childForFieldName('value') as Node, known) };
  const text = node.text;
  if (text === 'configfile.Slice') return { type: 'array', items: { type: 'string' } };
  if (text === 'string' || text === 'types.IPNet') return { type: 'string' };
  if (text === 'bool') return { type: 'boolean' };
  if (text === 'os.FileMode' || /^u?int(8|16|32|64)?$/.test(text)) return { type: 'integer' };
  const struct = named(node);
  if (!struct) throw new Error(`Unknown Go type ${text}`);
  if (known.types[struct]) return structType(struct, known);
  // A type that reads its own text, or a name for a basic type.
  if (known.methods.has(`${struct}.UnmarshalText`)) return { type: 'string' };
  const basic = known.basic[struct];
  if (basic?.type !== 'type_identifier') throw new Error(`Unknown Go type ${text}`);
  return goType(basic, known);
}

const structType = (name: string, known: Structs): Schema => ({
  type: 'object',
  properties: Object.fromEntries(known.types[name].map(field => [field.key, goField(field, known)])),
});

const goField = ({ type, description }: Field, known: Structs): Schema => ({
  ...goType(type, known),
  ...(description && { description }),
});

// A table of the example with the struct that decodes it.
interface Level {
  node: Schema;
  own: Map<string, Field>;
}

// Moves an example that upstream shows under a table without such a key to the enclosing table that has it.
function relocate(node: Schema, type: string | undefined, types: Structs['types'], outer: Level[] = []): void {
  const own = new Map((type ? (types[type] ?? []) : []).map(field => [field.key, field]));
  const here = [...outer, { node, own }];
  for (const [key, child] of Object.entries<Schema>(node.properties || {})) {
    if (!child.properties) continue;
    // A map has keys of the user's naming, so no struct.
    const field = own.get(key);
    const list = field && !isAnonymous(field.type) && /^(map_type|slice_type)$/.test(bare(field.type).type);
    relocate(child, field && !list ? named(field.type) : undefined, types, here);
  }
  for (const [key, schema] of Object.entries<Schema>(node.properties || {})) {
    if (own.has(key)) continue;
    const owner = outer.findLast(level => level.own.has(key));
    if (!owner) continue;
    owner.node.properties[key] ||= schema;
    delete node.properties[key];
  }
}

// Adds what a struct has and the examples lack. What an example shows stays.
function complete(node: Schema, expected: Schema): void {
  if (expected.additionalProperties && node.type === 'object')
    node.additionalProperties ||= expected.additionalProperties;
  if (expected.items?.properties && node.items) complete(node.items, expected.items);
  if (!expected.properties) return;
  node.properties ||= {};
  for (const [key, schema] of Object.entries<Schema>(expected.properties)) {
    if (!Object.hasOwn(node.properties, key)) node.properties[key] = schema;
    else complete(node.properties[key], schema);
  }
}

// The schema of an example file, held to the struct `root` of the Go sources that decode it.
export async function merge(schema: Schema, sources: string | string[], root: string): Promise<Schema> {
  const known = structs(await Promise.all([sources].flat().map(source => parse('go', source))));
  if (!known.types[root]) throw new Error(`No Go struct ${root}`);
  relocate(schema, root, known.types);
  complete(schema, goType({ anonymous: root }, known));
  return schema;
}

const generator = defineGenerator({
  app: 'containers',
  repository: REPOSITORY,
  // The two files live in one repository that tags its modules apart; `common/` releases carry both.
  versions: async () => [
    { version: await newestTag(REPOSITORY, { prefix: 'common/v', prerelease: true }), prerelease: false },
  ],
  sources: {
    containers: 'common/pkg/config/containers.conf',
    config: 'common/pkg/config/config.go',
    // Named string types of containers.conf are declared beside the struct that uses them.
    exitPolicy: 'common/pkg/config/pod_exit_policy.go',
    storage: 'storage/storage.conf',
    options: 'storage/types/options.go',
    storageConfig: 'storage/pkg/config/config.go',
  },
  async convert(files) {
    return {
      schemas: {
        containers: await merge(
          convert(files.containers, 'containers.conf'),
          [files.config, files.exitPolicy],
          'Config',
        ),
        storage: await merge(
          convert(files.storage, 'storage.conf'),
          [files.options, files.storageConfig],
          'TomlConfig',
        ),
      },
    };
  },
  expect: {
    containers: { at: '/properties/engine', keys: 8 },
    storage: { at: '/properties/storage', keys: 8 },
  },
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
