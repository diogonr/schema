// Ghostty publishes no schema. Its options are the fields of `Config` in Config.zig, with their docs.
const path = require('node:path');
const { DIALECT, emit } = require('../lib/emit.ts');
const { download } = require('../lib/upstream.ts');
const { newestTag } = require('../lib/versions.ts');
const { parse, matches, string } = require('../lib/source.ts');

const SCALAR = ['string', 'number', 'boolean'];

// A Zig identifier, `font_size` or the quoted `@"font-size"`, as its name.
const name = node => (node.namedChildCount ? string(node.namedChild(0)) : node.text);

// `pub const Name = enum { … };` or `enum(u8) { … };` at the top level of the file.
const ENUM = '(source_file (variable_declaration "pub" (identifier) @name (enum_declaration) @body))';
// In an enum, `const default: Name = .member;`.
const ENUM_DEFAULT = `(variable_declaration (identifier) @name (#eq? @name "default") type: (identifier)
  (field_expression !object member: (identifier) @member))`;

// Name to members of each enum, and in `defaults` the member each one declares as its default.
function enums(root) {
  const found = new Map();
  found.defaults = new Map();
  for (const { name: id, body } of matches(root, ENUM)) {
    const members = [];
    // The members come before the declarations.
    for (const child of body.namedChildren) {
      if (/_declaration$/.test(child.type)) break;
      if (child.type === 'container_field') members.push(name(child.childForFieldName('name')));
    }
    found.set(id.text, members);
    const [declared] = matches(body, ENUM_DEFAULT);
    if (declared) found.defaults.set(id.text, name(declared.member));
  }
  return found;
}

// These keys may be written once per value.
const REPEATABLE = /^(Repeatable\w*|Palette|Keybinds|SelectionWordChars|KeyRemapSet|ColorList|ClipboardCodepointMap)$/;

// The type without its optional `?`.
const bare = node => (node.type === 'nullable_type' ? node.namedChild(0) : node);

// The schema of a field's Zig type, an optional one like any other.
function type(node, known) {
  const t = bare(node);
  if (t.type === 'builtin_type') {
    if (t.text === 'bool') return { type: 'boolean' };
    if (/^u\d+$|^usize$/.test(t.text)) return { type: 'integer', minimum: 0 };
    if (/^i\d+$|^isize$/.test(t.text)) return { type: 'integer' };
    if (/^f\d+$/.test(t.text)) return { type: 'number' };
  }
  if (t.type === 'identifier' && known.has(t.text)) return { type: 'string', enum: known.get(t.text) };
  // `[]const u8` and `[:0]const u8` are strings.
  if (t.type === 'slice_type') {
    const sentinel = t.childForFieldName('sentinel');
    const constant = t.children.some(child => child.type === 'const');
    if (constant && t.namedChildren.at(-1).text === 'u8' && (!sentinel || sentinel.text === '0'))
      return { type: 'string' };
  }
  if (t.type === 'identifier' && REPEATABLE.test(t.text))
    return { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };
  return { type: SCALAR }; // A type with its own parser: any one value.
}

// A field of Config at the top level of the file, `@"font-size": f32 = 13,`.
const FIELD = '(source_file (container_field name: (identifier) @name type: (_) @type) @field)';

// The value after a field's `=`, if any.
function fallbackOf(field) {
  const equals = field.children.findIndex(child => child.type === '=');
  return equals < 0 ? undefined : field.child(equals + 1);
}

function fieldSchema(field, zig, docs, known) {
  const schema = type(zig, known);
  if (docs.length) schema.description = docs.join('\n').trim();
  const fallback = fallbackOf(field);
  // A default that JSON reads as it is: a boolean or a decimal number.
  if (fallback?.type === 'boolean' || (/^(integer|float)$/.test(fallback?.type) && /^\d+(\.\d+)?$/.test(fallback.text)))
    schema.default = JSON.parse(fallback.text);
  // A default that names an enum member: `.block` or `.@"block_hollow"`; `.default` names that declaration.
  else if (fallback?.type === 'field_expression' && !fallback.childForFieldName('object') && schema.enum) {
    const member = name(fallback.childForFieldName('member'));
    schema.default = member === 'default' ? known.defaults.get(bare(zig).text) : member;
  }
  return schema;
}

// The `///` lines right above a node, without the marker and its space.
function docsAbove(node) {
  const docs = [];
  let row = node.startPosition.row;
  for (let comment = node.previousSibling; comment?.type === 'comment'; comment = comment.previousSibling) {
    if (comment.endPosition.row !== row - 1 || comment.startPosition.column || !comment.text.startsWith('///')) break;
    docs.unshift(comment.text.slice(4));
    row = comment.startPosition.row;
  }
  return docs;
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

async function convert(source) {
  const root = await parse('zig', source);
  const known = enums(root);
  const properties = {};
  for (const { name: id, type: zig, field } of matches(root, FIELD)) {
    // A bare name that starts with `_`, such as `_arena`, is Ghostty's own state.
    if (!id.text.startsWith('_')) properties[name(id)] = fieldSchema(field, zig, docsAbove(field), known);
  }
  // Keys Ghostty still reads under their old names.
  for (const { old, renamed } of matches(root, RENAMED)) {
    const [from, to] = [string(old), string(renamed)];
    if (properties[to])
      properties[from] = { ...properties[to], deprecated: true, deprecationMessage: `Renamed to ${to}.` };
  }
  for (const { old } of matches(root, COMPATIBILITY)) properties[string(old)] ||= { type: SCALAR, deprecated: true };
  return { $schema: DIALECT, title: 'Ghostty config', type: 'object', additionalProperties: false, properties };
}

async function main(version, out = path.join(__dirname, '../ghostty')) {
  version ||= await newestTag('ghostty-org/ghostty');
  const url = `https://raw.githubusercontent.com/ghostty-org/ghostty/${version}/src/config/Config.zig`;
  const schema = await convert(await download(url));
  const count = Object.keys(schema.properties).length;
  if (count < 150) throw new Error(`Incomplete Config.zig parse: ${count} keys`);
  emit(out, { schemas: { config: schema }, version, source: url });
  console.log(`Ghostty ${version}: ${count} keys`);
}
module.exports = { convert, main };
if (require.main === module) main(process.argv[2]);
