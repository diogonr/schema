// topgrade publishes no schema. topgrade.toml is read into the serde structs of config.rs.
import { DIALECT, type Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { document, integer } from '../lib/shape.ts';
import { matches, type Node, parse, string } from '../lib/source.ts';
import { githubReleases, newestTag } from '../lib/versions.ts';

const REPOSITORY = 'topgrade-rs/topgrade';

// serde's renaming of an enum variant, `GitRepos` by each rule.
function rename(variant: string, rule: string | undefined): string {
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
function serde(attributes: Node[]) {
  const pairs = new Map<string, string[]>();
  const flags = new Set<string>();
  for (const attribute of attributes) {
    for (const { key, value } of matches(attribute, SERDE_PAIR)) {
      // A pair is `key = "value"`: the key's next token is the `=`.
      if (key.nextSibling?.type !== '=') continue;
      pairs.set(key.text, [...(pairs.get(key.text) ?? []), string(value)]);
    }
    for (const { flag } of matches(attribute, SERDE_FLAG)) if (flag.nextSibling?.type !== '=') flags.add(flag.text);
  }
  return { pairs, flags };
}

const isDoc = (node: Node) => node.type === 'line_comment' && !!node.childForFieldName('doc');
const docText = (node: Node) => node.text.slice(3).trim();

// The attributes right above an item, up to anything but a doc comment.
function above(item: Node): Node[] {
  const attributes: Node[] = [];
  for (let node = item.previousNamedSibling; node; node = node.previousNamedSibling) {
    if (node.type === 'attribute_item') attributes.unshift(node);
    else if (!isDoc(node)) break;
  }
  return attributes;
}

interface Item {
  kind: 'enum' | 'struct';
  attributes: Node[];
  body: Node;
}

// Every `struct` and `enum` with the attributes above it, and its body.
function items(root: Node): Map<string, Item> {
  const found = new Map<string, Item>();
  for (const { name, body, item } of matches(root, ITEM)) {
    found.set(name.text, { kind: item.type === 'enum_item' ? 'enum' : 'struct', attributes: above(item), body });
  }
  return found;
}

interface Member {
  node: Node;
  docs: string;
  attributes: Node[];
}

// The fields or variants of a body, each with its doc comment and attributes. Variants that hold data are not read.
function members(body: Node): Member[] {
  const out: Member[] = [];
  let docs: string[] = [];
  let attributes: Node[] = [];
  for (const node of body.namedChildren) {
    if (!node) continue;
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
function serdeNames(attributes: Node[], own: string): string[] {
  const { pairs } = serde(attributes);
  return [pairs.get('rename')?.[0] || own, ...(pairs.get('alias') ?? [])];
}

const nameOf = (node: Node): string => (node.childForFieldName('name') as Node).text;

function enumSchema(body: Node, attributes: Node[]): Schema {
  const rule = serde(attributes).pairs.get('rename_all')?.[0];
  const values = members(body).flatMap(({ node, attributes }) => serdeNames(attributes, rename(nameOf(node), rule)));
  return { type: 'string', enum: values };
}

// `type` gives the schema of a field's Rust type.
function structSchema(body: Node, attributes: Node[], type: (node: Node) => Schema): Schema {
  const properties: Record<string, Schema> = {};
  for (const { node, docs, attributes } of members(body)) {
    const property = { ...type(node.childForFieldName('type') as Node), ...(docs ? { description: docs } : {}) };
    for (const key of serdeNames(attributes, nameOf(node))) properties[key] = property;
  }
  return { type: 'object', additionalProperties: !serde(attributes).flags.has('deny_unknown_fields'), properties };
}

export async function convert(source: string, stepSource: string): Promise<Schema> {
  const known = new Map([...items(await parse('rust', source)), ...items(await parse('rust', stepSource))]);
  const definitions: Record<string, Schema> = {};
  // The schema of a Rust type: `Option<T>` as T, `Vec<T>` as an array, the scalars, and the items of the files.
  function type(node: Node): Schema {
    if (node.type === 'generic_type') {
      const [argument] = (node.childForFieldName('type_arguments') as Node).namedChildren;
      const generic = (node.childForFieldName('type') as Node).text;
      if (generic === 'Option') return type(argument as Node);
      if (generic === 'Vec') return { type: 'array', items: type(argument as Node) };
      return {};
    }
    const rust = node.text;
    if (node.type === 'primitive_type') {
      if (rust === 'bool') return { type: 'boolean' };
      if (/^u(8|16|32|64|size)$/.test(rust)) return integer({ unsigned: true });
      return {};
    }
    if (node.type !== 'type_identifier') return {};
    if (rust === 'String' || rust === 'PathBuf') return { type: 'string' };
    if (rust === 'Commands') return { type: 'object', additionalProperties: { type: 'string' } };
    if (known.has(rust)) return { $ref: `#/definitions/${define(rust)}` };
    return {};
  }
  function define(id: string): string {
    if (definitions[id]) return id;
    const { kind, attributes, body } = known.get(id) as Item;
    // Taken before reading, so that a type that holds itself does not recurse.
    const schema: Schema = (definitions[id] = {});
    Object.assign(schema, kind === 'enum' ? enumSchema(body, attributes) : structSchema(body, attributes, type));
    return id;
  }
  define('ConfigFile');
  return { $schema: DIALECT, title: 'topgrade.toml', allOf: [{ $ref: '#/definitions/ConfigFile' }], definitions };
}

// The key descriptions are the comments in config.example.toml: a block above the (often commented out) assignment.
export function describe(schema: Schema, example: string): Schema {
  let section: string | undefined;
  let comment: string[] = [];
  for (const line of example.split(/\r?\n/)) {
    // `[git]`, and `key = value` or `# key = value`.
    const table = line.match(/^\[([\w.]+)\]/);
    const entry = line.match(/^(?:# ?)?([a-z][\w-]*)\s*=\s*\S/);
    if (table) {
      section = table[1];
      comment = [];
    } else if (entry) {
      const reference = schema.definitions.ConfigFile.properties[section as string]?.$ref;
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

// The root itself describes the file, so tools see its tables without following a reference.
function rooted({ title, definitions }: Schema): Schema {
  return document({ title, ...definitions.ConfigFile, definitions });
}

const releases = githubReleases(REPOSITORY);

const generator = defineGenerator({
  app: 'topgrade',
  repository: REPOSITORY,
  // shared: releases, falling back to the newest tag when none is recent
  async versions(since) {
    const list = await releases(since);
    if (list.some(release => (release.published ?? 0) >= since)) return list;
    return [{ version: await newestTag(REPOSITORY), prerelease: false }];
  },
  sources: { config: 'src/config.rs', step: 'src/step.rs', example: 'config.example.toml' },
  async convert({ config, step, example }) {
    return { schemas: { topgrade: rooted(describe(await convert(config, step), example)) } };
  },
  expect({ schemas: { topgrade } }) {
    const { Misc, Step } = topgrade.definitions;
    const problems: string[] = [];
    if (Object.keys(topgrade.properties).length < 30) problems.push('fewer than 30 tables');
    if (!Misc) problems.push('no Misc');
    if (Step?.enum.length < 100) problems.push('fewer than 100 steps');
    return problems;
  },
  source: 'config',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
