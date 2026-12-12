// Ghostty publishes no schema. Its options are the fields of `Config` in Config.zig, with their docs.
const path = require('node:path');
const { DIALECT, download, release, emit } = require('../lib/schema.cjs');

// A Zig identifier without the `@"…"` quoting of names such as `@"font-size"`.
const name = text => text.replace(/^@"|"$/g, '');
const SCALAR = ['string', 'number', 'boolean'];

// `pub const Name = enum { … };` or `enum(u8) { … };` at the margin: the name and the body.
const ENUM = /^pub const (\w+) = enum(?:\([\w]+\))? \{\n([\s\S]*?)^\};/gm;
// A member, `block,` or `@"block_hollow" = 2,`.
const MEMBER = /^ {4}(@"[^"]+"|\w+)(?: = \d+)?,/;

// An enum may name one of its members as its default.
const ENUM_DEFAULT = /const default: \w+ = \.(@"[^"]+"|\w+);/;

// Name to members of each enum, and in `defaults` the member each one declares as its default.
function enums(source) {
  const found = new Map();
  found.defaults = new Map();
  for (const [, id, body] of source.matchAll(ENUM)) {
    const members = [];
    for (const line of body.split('\n')) {
      // The members come before the declarations.
      if (/^\s*(pub )?(fn|const)\b/.test(line)) break;
      const member = line.match(MEMBER);
      if (member) members.push(name(member[1]));
    }
    found.set(id, members);
    const declared = body.match(ENUM_DEFAULT);
    if (declared) found.defaults.set(id, name(declared[1]));
  }
  return found;
}

// These keys may be written once per value.
const REPEATABLE = /^(Repeatable\w*|Palette|Keybinds|SelectionWordChars|KeyRemapSet|ColorList|ClipboardCodepointMap)$/;

// The schema of a field's Zig type, an optional one like any other.
function type(zig, known) {
  const t = zig.replace(/^\?/, '');
  if (t === 'bool') return { type: 'boolean' };
  if (/^u\d+$|^usize$/.test(t)) return { type: 'integer', minimum: 0 };
  if (/^i\d+$|^isize$/.test(t)) return { type: 'integer' };
  if (/^f\d+$/.test(t)) return { type: 'number' };
  if (known.has(t)) return { type: 'string', enum: known.get(t) };
  // `[]const u8` and `[:0]const u8` are strings.
  if (/^\[(:0)?\]const u8$|^\[:0\]const u8$/.test(t)) return { type: 'string' };
  if (REPEATABLE.test(t)) return { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };
  return { type: SCALAR }; // A type with its own parser: any one value.
}

// A field of Config, `@"font-size": f32 = 13,`: name, type and default.
const FIELD = /^(@"[\w-]+"|[a-z]\w*): (.+?)(?: = (.*?))?,?$/;
// A default that JSON reads as it is.
const LITERAL_DEFAULT = /^(true|false|\d+(\.\d+)?)$/;
// A default that names an enum member: `.block` or `.@"block_hollow"`.
const MEMBER_DEFAULT = /^\.@?"?[\w-]+"?$/;

function fieldSchema(zig, fallback, docs, known) {
  const schema = type(zig.trim(), known);
  if (docs.length) schema.description = docs.join('\n').trim();
  if (LITERAL_DEFAULT.test(fallback || '')) schema.default = JSON.parse(fallback);
  else if (MEMBER_DEFAULT.test(fallback || '') && schema.enum)
    // `.default` names that declaration, not a member.
    schema.default =
      fallback === '.default' ? known.defaults.get(zig.trim().replace(/^\?/, '')) : name(fallback.slice(1));
  return schema;
}

// `.{ "old", cli.compatibilityRenamed(Config, "new") },`
const RENAMED = /\.\{ "([\w-]+)", cli\.compatibilityRenamed\(Config, "([\w-]+)"\) \}/g;
// `.{ "old", compatOld },`: still read, by a function of its own.
const COMPATIBILITY = /\.\{ "([\w-]+)", compat\w+ \}/g;

function convert(source) {
  const known = enums(source);
  const properties = {};
  let docs = [];
  for (const line of source.split('\n')) {
    if (line.startsWith('///')) {
      docs.push(line.slice(4));
      continue;
    }
    const field = line.match(FIELD);
    // A line ending in `(` is the start of a function's parameters.
    if (field && !line.endsWith('(')) {
      const [, id, zig, fallback] = field;
      properties[name(id)] = fieldSchema(zig, fallback, docs, known);
    }
    docs = [];
  }
  // Keys Ghostty still reads under their old names.
  for (const [, old, renamed] of source.matchAll(RENAMED)) {
    if (properties[renamed])
      properties[old] = { ...properties[renamed], deprecated: true, deprecationMessage: `Renamed to ${renamed}.` };
  }
  for (const [, old] of source.matchAll(COMPATIBILITY)) properties[old] ||= { type: SCALAR, deprecated: true };
  return { $schema: DIALECT, title: 'Ghostty config', type: 'object', additionalProperties: false, properties };
}

async function main(version, out = path.join(__dirname, '../ghostty')) {
  version ||= await release('ghostty-org/ghostty');
  const url = `https://raw.githubusercontent.com/ghostty-org/ghostty/${version}/src/config/Config.zig`;
  const schema = convert(await download(url));
  const count = Object.keys(schema.properties).length;
  if (count < 150) throw new Error(`Incomplete Config.zig parse: ${count} keys`);
  emit(out, { schemas: { config: schema }, version, source: url });
  console.log(`Ghostty ${version}: ${count} keys`);
}
module.exports = { convert, main };
if (require.main === module) main(process.argv[2]);
