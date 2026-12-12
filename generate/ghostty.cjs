// Ghostty publishes no schema. Its options are the fields of `Config` in Config.zig, with their docs.
const path = require('node:path');
const { DIALECT, download, release, write, metadata } = require('../lib/schema.cjs');

const name = text => text.replace(/^@"|"$/g, '');
const SCALAR = ['string', 'number', 'boolean'];

function enums(source) {
  const found = new Map();
  for (const [, id, body] of source.matchAll(/^pub const (\w+) = enum(?:\([\w]+\))? \{\n([\s\S]*?)^\};/gm)) {
    const members = [];
    for (const line of body.split('\n')) {
      if (/^\s*(pub )?(fn|const)\b/.test(line)) break;
      const member = line.match(/^ {4}(@"[^"]+"|\w+)(?: = \d+)?,/);
      if (member) members.push(name(member[1]));
    }
    found.set(id, members);
  }
  return found;
}

function type(zig, known) {
  const t = zig.replace(/^\?/, '');
  if (t === 'bool') return { type: 'boolean' };
  if (/^u\d+$|^usize$/.test(t)) return { type: 'integer', minimum: 0 };
  if (/^i\d+$|^isize$/.test(t)) return { type: 'integer' };
  if (/^f\d+$/.test(t)) return { type: 'number' };
  if (known.has(t)) return { type: 'string', enum: known.get(t) };
  if (/^\[(:0)?\]const u8$|^\[:0\]const u8$/.test(t)) return { type: 'string' };
  // These keys may be written once per value.
  if (/^(Repeatable\w*|Palette|Keybinds|SelectionWordChars|KeyRemapSet|ColorList|ClipboardCodepointMap)$/.test(t)) {
    return { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };
  }
  return { type: SCALAR }; // A type with its own parser: any one value.
}

function convert(source) {
  const known = enums(source);
  const properties = {};
  let docs = [];
  for (const line of source.split('\n')) {
    if (line.startsWith('///')) {
      docs.push(line.slice(4));
      continue;
    }
    const field = line.match(/^(@"[\w-]+"|[a-z]\w*): (.+?)(?: = (.*?))?,?$/);
    if (field && !line.endsWith('(')) {
      const [, id, zig, fallback] = field;
      const schema = type(zig.trim(), known);
      if (docs.length) schema.description = docs.join('\n').trim();
      if (/^(true|false|\d+(\.\d+)?)$/.test(fallback || '')) schema.default = JSON.parse(fallback);
      else if (/^\.@?"?[\w-]+"?$/.test(fallback || '') && schema.enum) schema.default = name(fallback.slice(1));
      properties[name(id)] = schema;
    }
    docs = [];
  }
  // Keys Ghostty still reads under their old names.
  for (const [, old, renamed] of source.matchAll(
    /\.\{ "([\w-]+)", cli\.compatibilityRenamed\(Config, "([\w-]+)"\) \}/g,
  )) {
    if (properties[renamed])
      properties[old] = { ...properties[renamed], deprecated: true, deprecationMessage: `Renamed to ${renamed}.` };
  }
  for (const [, old] of source.matchAll(/\.\{ "([\w-]+)", compat\w+ \}/g)) {
    properties[old] ||= { type: SCALAR, deprecated: true };
  }
  return { $schema: DIALECT, title: 'Ghostty config', type: 'object', additionalProperties: false, properties };
}

async function main(version, out = path.join(__dirname, '../ghostty')) {
  version ||= await release('ghostty-org/ghostty');
  const url = `https://raw.githubusercontent.com/ghostty-org/ghostty/${version}/src/config/Config.zig`;
  const schema = convert(await download(url));
  const count = Object.keys(schema.properties).length;
  if (count < 150) throw new Error(`Incomplete Config.zig parse: ${count} keys`);
  metadata(out, { version, source: url, files: write(out, 'config', new Map([['config', schema]])) });
  console.log(`Ghostty ${version}: ${count} keys`);
}
module.exports = { convert, main };
if (require.main === module) main(process.argv[2]);
