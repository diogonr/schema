// Mimir publishes no JSON Schema, but its repository holds a descriptor of the whole YAML configuration.
const path = require('node:path');
const { DIALECT, emit } = require('../../lib/emit.ts');
const { download, github } = require('../../lib/upstream.ts');

// Go's notation of a time.Duration in nanoseconds.
function duration(ns) {
  if (!ns) return '0s';
  // Below a second, a single unit.
  for (const [unit, size] of [
    ['ns', 1],
    ['µs', 1e3],
    ['ms', 1e6],
  ])
    if (ns < size * 1e3) return `${ns / size}${unit}`;
  // From a second on, `1h0m5s`: the leading units that are zero are left out.
  const hours = Math.floor(ns / 3600e9),
    minutes = Math.floor((ns % 3600e9) / 60e9),
    seconds = (ns % 60e9) / 1e9;
  const hourPart = hours ? `${hours}h` : '';
  const minutePart = hours || minutes ? `${minutes}m` : '';
  return `${hourPart}${minutePart}${seconds}s`;
}

const string = { type: 'string' };
const map = values => ({ type: 'object', additionalProperties: values });
const DURATION = { type: ['string', 'integer'] };
const TYPES = {
  string,
  url: string,
  time: string,
  boolean: { type: 'boolean' },
  int: { type: 'integer' },
  float: { type: 'number' },
  duration: DURATION,
  'list of strings': { type: 'array', items: string },
  'list of durations': { type: 'array', items: DURATION },
  'relabel_config...': { type: 'array', items: { type: 'object' } },
  'map of string to string': map(string),
  'map of string to int': map({ type: 'integer' }),
  'map of string to float64': map({ type: 'number' }),
  'map of tracker name (string) to matcher (string)': map(string),
};

function convert(descriptor) {
  const unknown = new Set();
  const block = node => ({
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(node.blockEntries.map(entry => [entry.name, property(entry)])),
  });
  function property(node) {
    let schema;
    // A block without members is a type the descriptor cannot see into, such as a secret or a time.
    if (node.kind === 'block') schema = node.blockEntries ? block(node) : {};
    else if (node.kind === 'map') schema = map(block(node.fieldElement));
    else if (node.kind === 'slice' || node.fieldType === 'slice')
      schema = { type: 'array', items: node.fieldElement ? block(node.fieldElement) : {} };
    else {
      if (!TYPES[node.fieldType]) unknown.add(node.fieldType);
      schema = structuredClone(TYPES[node.fieldType] || {});
      // Byte sizes are described as integers but also read strings such as `10MB`.
      if (node.fieldType === 'int' && /bytes/.test(node.name)) schema.type = ['integer', 'string'];
      const value = node.fieldDefaultValue;
      if (value !== null && value !== undefined) {
        if (node.fieldType === 'duration' && typeof value === 'number') schema.default = duration(value);
        else if (node.fieldType !== 'url') schema.default = value;
      }
    }
    if (node.desc) schema.description = node.desc;
    if (node.fieldCategory === 'deprecated') schema.deprecated = true;
    return schema;
  }
  const schema = { $schema: DIALECT, title: 'mimir.yaml', ...block(descriptor) };
  // A new type would otherwise accept anything, unnoticed.
  if (unknown.size) throw new Error(`Unknown field types: ${[...unknown].join(', ')}`);
  return schema;
}

const stable = /^mimir-\d+\.\d+\.\d+$/;
// Releases of Mimir itself; the repository also releases Helm charts and tools.
async function releases() {
  const found = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await github(`grafana/mimir/releases?per_page=100&page=${page}`);
    found.push(...batch.filter(r => !r.draft && /^mimir-\d+\.\d+\.\d+(-rc\.\d+)?$/.test(r.tag_name)));
    if (batch.length < 100 || found.some(r => stable.test(r.tag_name))) break;
  }
  return found;
}
// Patch releases of older branches are published late, so the newest is by number rather than date.
const newest = found =>
  found
    .map(r => r.tag_name)
    .filter(tag => stable.test(tag))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];

async function recent(since) {
  const found = await releases();
  const list = found
    .filter(r => Date.parse(r.published_at) >= since)
    .map(r => ({ version: r.tag_name, prerelease: r.prerelease || !stable.test(r.tag_name) }));
  return list.length ? list : [{ version: newest(found), prerelease: false }];
}

async function main(version, out = path.join(__dirname, '../../grafana/mimir')) {
  version ||= newest(await releases());
  if (!version) throw new Error('No Mimir release');
  const source = `https://raw.githubusercontent.com/grafana/mimir/${version}/cmd/mimir/config-descriptor.json`;
  const schema = convert(JSON.parse(await download(source)));
  const count = node =>
    Object.values(node.properties || {}).reduce((sum, child) => sum + (child.properties ? count(child) : 1), 0);
  const keys = count(schema);
  if (keys < 1000 || !schema.properties.limits || !schema.properties.blocks_storage)
    throw new Error(`Incomplete descriptor: ${keys} keys`);
  emit(out, { schemas: { mimir: schema }, version, source });
  console.log(`mimir ${version}: ${Object.keys(schema.properties).length} top-level keys, ${keys} settings`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
