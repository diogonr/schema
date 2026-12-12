// sanoid publishes no schema. It refuses any setting that sanoid.defaults.conf does not list.
const fs = require('node:fs');
const path = require('node:path');
const { DIALECT, download, github, release, write, metadata } = require('../lib/schema.cjs');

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

function convert(defaults, script) {
  const toggles = new Set(list(script, 'toggles'));
  const words = [...list(script, 'istrue'), ...list(script, 'isfalse')].filter(value => !/^\d$/.test(value));
  const properties = {};
  for (const [key, { value, description }] of read(defaults)) {
    let schema;
    if (toggles.has(key)) {
      // `recursive = zfs` takes one recursive snapshot.
      schema = {
        anyOf: [
          { type: 'boolean' },
          { enum: [0, 1] },
          { type: 'string', enum: ['0', '1', ...words, ...(key === 'recursive' ? ['zfs'] : [])] },
        ],
      };
    } else if (/_(warn|crit)$/.test(key) && !key.startsWith('capacity_')) {
      schema = {
        anyOf: [
          { type: 'integer', minimum: 0 },
          { type: 'string', pattern: '^[0-9]+[ywdhmsYWDHMS]?$' },
        ],
      };
    } else if (/^\d+$/.test(value)) {
      schema = { type: 'integer', minimum: 0, ...(/^(capacity_|prune_defer$)/.test(key) && { maximum: 100 }) };
    } else schema = { type: 'string' };
    if (description) schema.description = description;
    if (value)
      schema.default = schema.type === 'integer' || (/^\d+$/.test(value) && !toggles.has(key)) ? Number(value) : value;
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
  fs.rmSync(out, { recursive: true, force: true });
  const files = write(out, 'sanoid', new Map([['sanoid', schema]]));
  metadata(out, { version, source: `${base}/sanoid.defaults.conf`, files });
  console.log(`sanoid ${version}: ${count} keys`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
