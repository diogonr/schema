// containers.conf and storage.conf have no schema. Upstream ships each with every option commented out
// under its documentation; the value shown gives the option's type.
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

async function main(commit, out = path.join(__dirname, '../../podman/containers')) {
  // The two files live in one repository that tags its modules apart; `common/` releases carry both.
  commit ||= await release('containers/container-libs', { prefix: 'common/v' });
  const schemas = {};
  for (const [name, source, expected] of [
    ['containers', 'common/pkg/config/containers.conf', 'engine'],
    ['storage', 'storage/storage.conf', 'storage'],
  ]) {
    const schema = convert(
      await download(`https://raw.githubusercontent.com/containers/container-libs/${commit}/${source}`),
      `${name}.conf`,
    );
    const count = Object.keys(schema.properties[expected]?.properties || {}).length;
    if (count < 8) throw new Error(`Incomplete ${name}.conf parse: ${count} keys in [${expected}]`);
    schemas[name] = schema;
  }
  emit(out, { schemas, version: commit, source: `https://github.com/containers/container-libs/tree/${commit}` });
  console.log(`containers ${commit}: ${Object.keys(schemas).join(', ')}`);
}
module.exports = { convert, main };
if (require.main === module) main(process.argv[2]);
