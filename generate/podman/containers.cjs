// containers.conf and storage.conf have no schema. Upstream ships each with every option commented out
// under its documentation; the value shown gives the option's type.
const path = require('node:path');
const toml = require('smol-toml');
const { DIALECT, download, release, write, metadata } = require('../../lib/schema.cjs');

// The schema of an example value, or nothing when the text after `=` is prose rather than TOML.
function valueType(text) {
  let value;
  try {
    value = toml.parse(`v = ${text}`, { integersAsBigInt: true }).v;
  } catch {
    return;
  }
  const of = value => {
    if (typeof value === 'bigint') return { type: 'integer' };
    if (Array.isArray(value)) return { type: 'array', ...(value.length && { items: of(value[0]) }) };
    return { type: typeof value };
  };
  return of(value);
}

const table = () => ({ type: 'object', properties: {} });

function convert(text, title) {
  const root = table();
  let current = root,
    docs = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i].match(/^\[([\w.-]+)\]\s*$/) || lines[i].match(/^#\s?\[([\w-]+\.[\w.-]+)\]\s*$/);
    if (header) {
      current = header[1].split('.').reduce(
        (parent, key) =>
          parent.properties?.[key]?.properties
            ? parent.properties[key]
            : ((parent.properties ||= {})[key] = {
                ...table(),
                ...(parent.properties?.[key]?.description && { description: parent.properties[key].description }),
              }),
        root,
      );
      if (docs.length) current.description = docs.join('\n').trim();
      docs = [];
      continue;
    }
    const option = lines[i].match(/^#?\s?([a-z][\w-]*)\s*=\s*(\S.*)$/);
    if (option) {
      let [, key, value] = option;
      // A list may continue over several commented lines.
      while (value.startsWith('[') && !/\]\s*$/.test(value) && i + 1 < lines.length)
        value += `\n${lines[++i].replace(/^#?\s*/, '')}`;
      const schema = valueType(value.trim());
      if (schema) {
        const known = current.properties[key];
        if (!known)
          current.properties[key] = { ...schema, ...(docs.length && { description: docs.join('\n').trim() }) };
        else if (known.type !== schema.type && !known.properties) delete known.type; // Upstream shows two kinds of value.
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
  const files = [];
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
    files.push(...write(out, name, new Map([[name, schema]])));
  }
  metadata(out, {
    version: commit,
    source: `https://github.com/containers/container-libs/tree/${commit}`,
    files: files.sort(),
  });
  console.log(`containers ${commit}: ${files.length} schemas`);
}
module.exports = { convert, main };
if (require.main === module) main(process.argv[2]);
