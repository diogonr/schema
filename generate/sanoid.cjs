// sanoid publishes no schema. It refuses any setting that sanoid.defaults.conf does not list.
const path = require('node:path');
const { DIALECT, download, github, emit, release } = require('../lib/schema.cjs');

const REPOSITORY = 'jimsalterjrs/sanoid';

// The keys of [template_default], with the comment above each group of them.
function read(defaults) {
  const keys = new Map();
  let section,
    docs = [],
    used = false;
  for (const line of defaults.split('\n').map(line => line.trim())) {
    const header = line.match(/^\[(.+)\]$/);
    if (header) {
      section = header[1];
      docs = [];
      continue;
    }
    if (section !== 'template_default') continue;
    const option = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (option) {
      keys.set(option[1], { value: option[2], description: docs.join('\n').trim() });
      used = true;
      continue;
    }
    if (used || !line) docs = [];
    used = false;
    if (line.startsWith('#')) docs.push(line.replace(/^#+\s?/, ''));
  }
  return keys;
}

// A Perl list in the script, such as `my @istrue=(1,"true");`.
function list(script, name) {
  const body = script.match(new RegExp(`my @${name}\\s*=\\s*\\(([^)]*)\\)`))?.[1];
  if (!body) throw new Error(`No @${name} in the sanoid script`);
  return body.split(',').map(value => value.trim().replace(/^['"]|['"]$/g, ''));
}

// The settings that are on or off, in any of the script's words for that.
function toggleSchema(key, words) {
  // `recursive = zfs` takes one recursive snapshot.
  const extra = key === 'recursive' ? ['zfs'] : [];
  return { anyOf: [{ type: 'boolean' }, { enum: [0, 1] }, { type: 'string', enum: ['0', '1', ...words, ...extra] }] };
}

// An age or count threshold, which may have a unit: `90m`.
const threshold = () => ({
  anyOf: [
    { type: 'integer', minimum: 0 },
    { type: 'string', pattern: '^[0-9]+[ywdhmsYWDHMS]?$' },
  ],
});

// The schema of a setting whose default in sanoid.defaults.conf is `value`.
function settingSchema(key, value, toggles, words) {
  if (toggles.has(key)) return toggleSchema(key, words);
  if (/_(warn|crit)$/.test(key) && !key.startsWith('capacity_')) return threshold();
  if (!/^\d+$/.test(value)) return { type: 'string' };
  // Percentages.
  const percent = /^(capacity_|prune_defer$)/.test(key);
  return { type: 'integer', minimum: 0, ...(percent && { maximum: 100 }) };
}

function convert(defaults, script) {
  const toggles = new Set(list(script, 'toggles'));
  // Digits are listed apart.
  const words = [...list(script, 'istrue'), ...list(script, 'isfalse')].filter(value => !/^\d$/.test(value));
  const properties = {};
  for (const [key, { value, description }] of read(defaults)) {
    const schema = settingSchema(key, value, toggles, words);
    if (description) schema.description = description;
    if (value) {
      const numeric = schema.type === 'integer' || (/^\d+$/.test(value) && !toggles.has(key));
      schema.default = numeric ? Number(value) : value;
    }
    properties[key] = schema;
  }
  return {
    $schema: DIALECT,
    title: 'sanoid.conf',
    type: 'object',
    additionalProperties: { $ref: '#/definitions/section' },
    definitions: { section: { type: 'object', properties, additionalProperties: false } },
  };
}

async function recent(since) {
  const found = [];
  for (const entry of await github(`${REPOSITORY}/releases?per_page=100`)) {
    if (!entry.draft && Date.parse(entry.published_at) >= since)
      found.push({ version: entry.tag_name, prerelease: entry.prerelease });
  }
  return found.length ? found : [{ version: await release(REPOSITORY), prerelease: false }];
}

async function main(version, out = path.join(__dirname, '../sanoid')) {
  version ||= await release(REPOSITORY);
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const schema = convert(await download(`${base}/sanoid.defaults.conf`), await download(`${base}/sanoid`));
  const count = Object.keys(schema.definitions.section.properties).length;
  if (count < 35 || !schema.definitions.section.properties.use_template)
    throw new Error(`Incomplete sanoid.defaults.conf parse: ${count} keys`);
  emit(out, { schemas: { sanoid: schema }, version, source: `${base}/sanoid.defaults.conf` });
  console.log(`sanoid ${version}: ${count} keys`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
