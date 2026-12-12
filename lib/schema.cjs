// What every generator shares: writing schemas (compact, with and without editor documentation) and fetching sources.
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const semver = require('semver');
const { minimize } = require('./minimize.cjs');
const { validate, equivalent } = require('./verify.cjs');

// Upstream texts often say a key is deprecated without flagging it. This reads the plain ways of saying so: a text
// that opens with it, or a sentence about "this option".
const DEPRECATED = /^\W{0,3}(deprecated|obsolete)\b|\bthis (option|setting|variable|key|keyword|directive|policy|property|field) (is|has been|was) (now )?(deprecated|obsoleted?)\b/i;
function flag(node) {
  if (Array.isArray(node)) return node.forEach(flag);
  if (!node || typeof node !== 'object') return;
  const text = node.deprecationMessage || node.markdownDeprecationMessage;
  if (typeof text === 'string' || [node.description, node.markdownDescription].some(value => typeof value === 'string' && DEPRECATED.test(value))) {
    node.deprecated = true;
  }
  for (const [key, child] of Object.entries(node)) {
    // Values, not schemas.
    if (!['default', 'examples', 'enum', 'const'].includes(key)) flag(child);
  }
}

// Where most keys are dotted, a second view nests them: `a.b.c` becomes a → b → c, each leaf naming its key in
// `x-path`. A key that is also a prefix of others keeps its own value under `_`.
function nest(schema) {
  const keys = Object.keys(schema.properties || {});
  // File and domain names have dots too, and are not paths: a map of them holds only objects.
  const named = Object.values(schema.properties || {}).every(value => value.$ref || value.type === 'object');
  if (keys.length < 2 || named || keys.filter(key => /.\../.test(key)).length < keys.length / 2) return;
  const tree = new Map();
  for (const key of keys) {
    let node = { children: tree };
    for (const part of key.split('.')) {
      if (!node.children.has(part)) node.children.set(part, { children: new Map() });
      node = node.children.get(part);
    }
    node.key = key;
  }
  // Only a closed schema without patterns can be closed at every level.
  const closed = schema.additionalProperties === false && !schema.patternProperties;
  const leaf = key => {
    const value = schema.properties[key];
    // Draft 7 ignores what stands beside `$ref`.
    return value.$ref ? { allOf: [value], 'x-path': key } : { ...value, 'x-path': key };
  };
  const object = children => ({
    type: 'object', ...(closed && { additionalProperties: false }),
    properties: Object.fromEntries([...children].map(([part, node]) => [part, !node.children.size ? leaf(node.key)
      : object(node.key ? new Map([['_', { key: node.key, children: new Map() }], ...node.children]) : node.children)])),
  });
  const { properties, patternProperties, required, additionalProperties, ...rest } = schema;
  if (!closed && additionalProperties !== undefined) rest.additionalProperties = true;
  return { ...rest, ...object(tree) };
}

function write(directory, name, documents, root = name) {
  fs.mkdirSync(directory, { recursive: true });
  for (const document of documents.values()) flag(document);
  const save = (file, schema) => { fs.writeFileSync(path.join(directory, file), JSON.stringify(schema) + '\n'); return file; };
  const full = minimize(documents, root, { docs: true });
  const lean = minimize(documents, root, { docs: false });
  const nested = nest(full);
  for (const schema of [full, lean, ...(nested ? [nested] : [])]) validate(schema);
  equivalent(full, lean);
  return [save(`${name}.schema.json`, full), save(`${name}.lean.schema.json`, lean),
    ...(nested ? [save(`${name}.nested.schema.json`, nested)] : [])];
}
function metadata(directory, fields) {
  fs.writeFileSync(path.join(directory, 'metadata.json'), JSON.stringify(fields, null, 2) + '\n');
}
const DIALECT = 'http://json-schema.org/draft-07/schema#';
// Retries rate limits and server errors, which raw file hosts return now and then.
async function request(url, options) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, options);
    if (response.ok) return response;
    if (attempt === 5 || (response.status !== 429 && response.status < 500)) throw new Error(`${response.status} ${url}`);
    await new Promise(resolve => setTimeout(resolve, 2000 * 2 ** attempt));
  }
}
const download = async url => (await request(url)).text();
const bytes = async url => Buffer.from(await (await request(url)).arrayBuffer());
// For files too large to hold in memory.
const save = async (url, file) => pipeline(Readable.fromWeb((await request(url)).body), fs.createWriteStream(file));
// The GitHub API, with GITHUB_TOKEN when there is one. The token goes nowhere else.
async function github(route) {
  const headers = process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
  return (await request(`https://api.github.com/repos/${route}`, { headers })).json();
}

// `v1.2.3` or `common/v1.2.3` as semver, or null for a tag that is no version.
const parse = tag => semver.parse(tag.replace(/^(.*\/)?v?/, ''));
// The newest tag of a GitHub repository that starts with `prefix`, pre-releases only on request.
async function release(repository, { prefix = 'v', prerelease = false } = {}) {
  const tags = (await github(`${repository}/tags?per_page=100`)).map(tag => tag.name)
    .filter(name => name.startsWith(prefix) && parse(name) && (prerelease || !parse(name).prerelease.length));
  if (!tags.length) throw new Error(`No release tag in ${repository}`);
  return tags.sort((a, b) => semver.rcompare(parse(a), parse(b)))[0];
}
module.exports = { nest, flag, DIALECT, download, bytes, save, github, release, write, metadata };
