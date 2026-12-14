// Ghostty publishes no schema. Its options are the fields of `Config` in Config.zig, with their docs.

import { commentAbove } from '../lib/docs.ts';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { deprecated, document, integer, many } from '../lib/shape.ts';
import { matches, type Node, parse, string } from '../lib/source.ts';
import { githubReleases, newestTag } from '../lib/versions.ts';

const REPOSITORY = 'ghostty-org/ghostty';
const SCALAR = ['string', 'number', 'boolean'];

// A Zig identifier, `font_size` or the quoted `@"font-size"`, as its name.
function name(node: Node): string {
  const first = node.namedChild(0);
  return first ? string(first) : node.text;
}

// `pub const Name = enum { … };` or `enum(u8) { … };` at the top level of the file.
const ENUM = '(source_file (variable_declaration "pub" (identifier) @name (enum_declaration) @body))';
// In an enum, `const default: Name = .member;`.
const ENUM_DEFAULT = `(variable_declaration (identifier) @name (#eq? @name "default") type: (identifier)
  (field_expression !object member: (identifier) @member))`;

interface Enums {
  // Name to members of each enum.
  members: Map<string, string[]>;
  // The member each enum declares as its default.
  defaults: Map<string, string>;
}

function enums(root: Node): Enums {
  const found: Enums = { members: new Map(), defaults: new Map() };
  for (const { name: id, body } of matches(root, ENUM)) {
    const members: string[] = [];
    // The members come before the declarations.
    for (const child of body.namedChildren) {
      if (!child || /_declaration$/.test(child.type)) break;
      const member = child.childForFieldName('name');
      if (child.type === 'container_field' && member) members.push(name(member));
    }
    found.members.set(id.text, members);
    const [declared] = matches(body, ENUM_DEFAULT);
    if (declared) found.defaults.set(id.text, name(declared.member));
  }
  return found;
}

// These keys may be written once per value.
const REPEATABLE = /^(Repeatable\w*|Palette|Keybinds|SelectionWordChars|KeyRemapSet|ColorList|ClipboardCodepointMap)$/;

// The type without its optional `?`.
const bare = (node: Node): Node => (node.type === 'nullable_type' ? (node.namedChild(0) as Node) : node);

// The schema of a field's Zig type, an optional one like any other.
function type(node: Node, known: Enums): Schema {
  const t = bare(node);
  if (t.type === 'builtin_type') {
    if (t.text === 'bool') return { type: 'boolean' };
    if (/^u\d+$|^usize$/.test(t.text)) return integer({ unsigned: true });
    if (/^i\d+$|^isize$/.test(t.text)) return integer();
    if (/^f\d+$/.test(t.text)) return { type: 'number' };
  }
  const members = t.type === 'identifier' ? known.members.get(t.text) : undefined;
  if (members) return { type: 'string', enum: members };
  // `[]const u8` and `[:0]const u8` are strings.
  if (t.type === 'slice_type') {
    const sentinel = t.childForFieldName('sentinel');
    const constant = t.children.some(child => child.type === 'const');
    if (constant && t.namedChildren.at(-1)?.text === 'u8' && (!sentinel || sentinel.text === '0'))
      return { type: 'string' };
  }
  if (t.type === 'identifier' && REPEATABLE.test(t.text)) return many({ type: 'string' });
  return { type: SCALAR }; // A type with its own parser: any one value.
}

// A field of Config at the top level of the file, `@"font-size": f32 = 13,`.
const FIELD = '(source_file (container_field name: (identifier) @name type: (_) @type) @field)';

// The value after a field's `=`, if any.
function fallbackOf(field: Node): Node | null | undefined {
  const equals = field.children.findIndex(child => child.type === '=');
  return equals < 0 ? undefined : field.child(equals + 1);
}

// A default that JSON reads as it is: a boolean or a decimal number.
const isPlain = (node: Node) =>
  node.type === 'boolean' || (/^(integer|float)$/.test(node.type) && /^\d+(\.\d+)?$/.test(node.text));

function fieldSchema(field: Node, zig: Node, docs: string[], known: Enums): Schema {
  const schema = type(zig, known);
  if (docs.length) schema.description = docs.join('\n').trim();
  const fallback = fallbackOf(field);
  if (fallback && isPlain(fallback)) schema.default = JSON.parse(fallback.text);
  // A default that names an enum member: `.block` or `.@"block_hollow"`; `.default` names that declaration.
  else if (fallback?.type === 'field_expression' && !fallback.childForFieldName('object') && schema.enum) {
    const member = name(fallback.childForFieldName('member') as Node);
    schema.default = member === 'default' ? known.defaults.get(bare(zig).text) : member;
  }
  return schema;
}

// `.{ "old", cli.compatibilityRenamed(Config, "new") },`
const RENAMED = `(initializer_list . (string) @old .
  (call_expression
    function: (field_expression object: (identifier) @cli (#eq? @cli "cli")
      member: (identifier) @function (#eq? @function "compatibilityRenamed"))
    . (identifier) @config (#eq? @config "Config") . (string) @renamed .))`;
// `.{ "old", compatOld },`: still read, by a function of its own.
const COMPATIBILITY =
  '(initializer_list . (string) @old . (identifier) @handler (#match? @handler "^compat\\\\w+$") .)';

export async function convert(source: string): Promise<Schema> {
  const root = await parse('zig', source);
  const known = enums(root);
  const properties: Record<string, Schema> = {};
  for (const { name: id, type: zig, field } of matches(root, FIELD)) {
    // A bare name that starts with `_`, such as `_arena`, is Ghostty's own state.
    if (!id.text.startsWith('_')) properties[name(id)] = fieldSchema(field, zig, commentAbove(field, '///'), known);
  }
  // Keys Ghostty still reads under their old names.
  for (const { old, renamed } of matches(root, RENAMED)) {
    const [from, to] = [string(old), string(renamed)];
    if (properties[to]) properties[from] = deprecated(properties[to], `Renamed to ${to}.`);
  }
  for (const { old } of matches(root, COMPATIBILITY)) properties[string(old)] ||= deprecated({ type: SCALAR });
  return document({ title: 'Ghostty config', additionalProperties: false, properties });
}

const releases = githubReleases(REPOSITORY, { filter: release => release.tag_name !== 'tip' });

const generator = defineGenerator({
  app: 'ghostty',
  repository: REPOSITORY,
  // shared: releases, falling back to the newest tag when none is recent
  async versions(since) {
    const list = await releases(since);
    if (list.some(release => (release.published ?? 0) >= since)) return list;
    return [{ version: await newestTag(REPOSITORY), prerelease: false }];
  },
  sources: { config: 'src/config/Config.zig' },
  async convert({ config }) {
    return { schemas: { config: await convert(config) } };
  },
  expect: { config: { keys: 150 } },
  source: 'config',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
