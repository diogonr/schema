// What every generator shares: writing schemas (compact, with and without editor documentation) and fetching sources.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const semver = require('semver');
const { minimize } = require('./minimize.cjs');
const { validate, equivalent } = require('./verify.cjs');
const { coverage } = require('./coverage.cjs');
const { lenient } = require('./lenient.cjs');
const { strict } = require('./strict.cjs');
const { RAW } = require('./catalog.cjs');
const { formatDocument, verifyFormat } = require('./format.cjs');

// What this run downloaded and wrote, for metadata.json.
const sources = new Map();
const measured = new Map();
// `app` is set in the environment, so that the VS Code process an export starts has it too.
const reset = app => {
  if (app) process.env.SCHEMA_APP = app;
  sources.clear();
  measured.clear();
};
const record = (url, content) => sources.set(url, createHash('sha256').update(content).digest('hex'));

// Upstream texts often say a key is deprecated without flagging it. This reads the plain ways of saying so: a text
// that opens with it, or a sentence about "this option".
const DEPRECATED =
  /^\W{0,3}(deprecated|obsolete)\b|\bthis (option|setting|variable|key|keyword|directive|policy|property|field) (is|has been|was) (now )?(deprecated|obsoleted?)\b/i;
function flag(node) {
  if (Array.isArray(node)) return node.forEach(flag);
  if (!node || typeof node !== 'object') return;
  const text = node.deprecationMessage || node.markdownDeprecationMessage;
  if (
    typeof text === 'string' ||
    [node.description, node.markdownDescription].some(value => typeof value === 'string' && DEPRECATED.test(value))
  ) {
    node.deprecated = true;
    for (const key of ['description', 'markdownDescription'])
      if (typeof node[key] === 'string' && !/^\W{0,3}deprecated\b/i.test(node[key]))
        node[key] = `DEPRECATED. ${node[key]}`;
  }
  for (const [key, child] of Object.entries(node)) {
    // Values, not schemas.
    if (!['default', 'examples', 'enum', 'const'].includes(key)) flag(child);
  }
}

// Where most keys are dotted, a second view nests them: `a.b.c` becomes a → b → c, each leaf naming its key in
// `$comment` (the only free keyword SchemaStore's validator allows). A key that is also a prefix of others keeps its own value under `_`. `sections` gives a section the schema
// of the names a user chooses under it; `ignoreCase` is for a format whose keys are written in any case.
function nest(schema, { sections = {}, ignoreCase = false } = {}) {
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
    return value.$ref ? { allOf: [value], $comment: key } : { ...value, $comment: key };
  };
  // The value of a key that is also a prefix sits under `_`, or `__` and so on where a segment has that name.
  const holder = children => {
    let name = '_';
    while (children.has(name)) name += '_';
    return name;
  };
  const object = children => ({
    type: 'object',
    ...(closed && { additionalProperties: false }),
    properties: Object.fromEntries(
      [...children].map(([part, node]) => [
        part,
        !node.children.size
          ? leaf(node.key)
          : object(
              node.key
                ? new Map([[holder(node.children), { key: node.key, children: new Map() }], ...node.children])
                : node.children,
            ),
      ]),
    ),
  });
  const { properties, patternProperties, required, additionalProperties, ...rest } = schema;
  if (!closed && additionalProperties !== undefined) rest.additionalProperties = true;
  const nested = { ...rest, ...object(tree) };
  for (const [name, named] of Object.entries(sections))
    nested.properties[name] = { type: 'object', ...nested.properties[name], additionalProperties: named };
  return ignoreCase ? lowercased(nested) : nested;
}

// Lists each key in lower case as well, as `git config --list` and many files spell it. A schema cannot match names
// without case, and listing every other spelling is impossible. The second spelling goes without the documentation.
function lowercased(node) {
  const { properties, additionalProperties } = node;
  const out = { ...node };
  if (typeof additionalProperties === 'object') out.additionalProperties = lowercased(additionalProperties);
  if (!properties) return out;
  out.properties = Object.fromEntries(Object.entries(properties).map(([name, value]) => [name, lowercased(value)]));
  for (const [name, value] of Object.entries(out.properties)) {
    const lower = name.toLowerCase();
    if (Object.hasOwn(out.properties, lower)) continue;
    const { description, ...bare } = value;
    out.properties[lower] = value.properties ? value : bare;
  }
  return out;
}

// With `names`, definitions keep the names the generator gave them (see `minimize`).
function write(directory, name, documents, root = name, nesting, { names = false } = {}) {
  fs.mkdirSync(directory, { recursive: true });
  for (const document of documents.values()) flag(document);
  const save = (file, schema) => {
    fs.writeFileSync(path.join(directory, file), `${JSON.stringify(schema)}\n`);
    return file;
  };
  // Definitions are named for the app and the schema, or for the schema alone when an app folder is not being built.
  const prefix = [process.env.SCHEMA_APP, name].filter(Boolean).join('_');
  // Loosened before the variants part: the lean one moves values to shared definitions, and loosening each variant on
  // its own shape gave the two different meanings.
  const open = new Map([...documents].map(([url, document]) => [url, lenient(document)]));
  const wide = minimize(open, root, { docs: true, prefix, names });
  const full = strict(wide);
  const lean = strict(minimize(open, root, { docs: false, prefix, names }));
  // Nesting and coverage read `properties`, which `strict` may split into groups.
  const view = nest(wide, nesting);
  const nested = view && strict(view);
  for (const schema of [full, lean, ...(nested ? [nested] : [])]) validate(schema);
  equivalent(full, lean);
  measured.set(name, coverage(wide));
  return [
    save(`${name}.schema.json`, full),
    save(`${name}.lean.schema.json`, lean),
    ...(nested ? [save(`${name}.nested.schema.json`, nested)] : []),
  ];
}
function revision() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: __dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}
const sorted = entries => [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
// metadata.schema.json: the shared fields, and whatever else an app knows under `details`.
function describe({ version, prerelease, platform, arch, source, files, generator, sources, coverage, ...details }) {
  return {
    $schema: `${RAW}main/metadata.schema.json`,
    version,
    prerelease,
    platform,
    arch,
    source,
    ...(Object.keys(details).length && { details }),
    generator,
    sources,
    coverage,
    files,
  };
}
function metadata(directory, fields) {
  const out = describe({
    ...fields,
    generator: { revision: revision() },
    ...(sources.size && { sources: sorted(sources).map(([url, sha256]) => ({ url, sha256 })) }),
    ...(measured.size && { coverage: Object.fromEntries(sorted(measured)) }),
  });
  fs.writeFileSync(path.join(directory, 'metadata.json'), `${JSON.stringify(out, null, 2)}\n`);
}
// Replaces `out` with one release: each schema under its name, its format file where `formats` has one, the upstream
// licence and metadata.json. The schemas listed in `named` keep their definitions' names.
/**
 * @param {string} out
 * @param {{ schemas: Record<string, object>, formats?: Record<string, object>, license?: string,
 *   nesting?: Record<string, any>, named?: string[], [field: string]: unknown }} release
 */
function emit(out, { schemas, formats = {}, license, nesting = {}, named = [], ...fields }) {
  fs.rmSync(out, { recursive: true, force: true });
  const files = Object.entries(schemas).flatMap(([name, schema]) =>
    write(out, name, new Map([[name, schema]]), name, nesting[name], { names: named.includes(name) }),
  );
  for (const [name, format] of Object.entries(formats)) {
    if (!schemas[name]) throw new Error(`A format file without a schema: ${name}`);
    const document = formatDocument(format);
    verifyFormat(document, schemas[name], `${name}.format.json`);
    fs.writeFileSync(path.join(out, `${name}.format.json`), `${JSON.stringify(document, null, 2)}\n`);
    files.push(`${name}.format.json`);
  }
  if (license) {
    fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), license);
    files.push('UPSTREAM-LICENSE.txt');
  }
  metadata(out, { ...fields, files: files.sort() });
}
// The newest release that is no pre-release, of a list ordered newest first.
function newestStable(releases, name) {
  const found = releases.find(release => !release.prerelease);
  if (!found) throw new Error(`No ${name} release`);
  return found.version;
}
// The releases to build: those published since `since`, else the newest stable one.
function releasedSince(releases, since, name) {
  const found = releases.filter(release => release.published >= since);
  if (!found.length) return [{ version: newestStable(releases, name), prerelease: false }];
  return found.map(({ version, prerelease }) => ({ version, prerelease }));
}
const DIALECT = 'http://json-schema.org/draft-07/schema#';
// Retries rate limits and server errors, which raw file hosts return now and then.
async function request(url, options) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, options);
    if (response.ok) return response;
    if (attempt === 5 || (response.status !== 429 && response.status < 500))
      throw new Error(`${response.status} ${url}`);
    await new Promise(resolve => setTimeout(resolve, 2000 * 2 ** attempt));
  }
}
const bytes = async url => {
  const content = Buffer.from(await (await request(url)).arrayBuffer());
  record(url, content);
  return content;
};
const download = async url => new TextDecoder().decode(await bytes(url));
// For files too large to hold in memory.
const save = async (url, file) => {
  const hash = createHash('sha256');
  await pipeline(
    Readable.fromWeb((await request(url)).body),
    async function* (chunks) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    },
    fs.createWriteStream(file),
  );
  sources.set(url, hash.digest('hex'));
};
// The GitHub API, with GITHUB_TOKEN when there is one. The token goes nowhere else.
async function github(route) {
  const headers = process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
  return (await request(`https://api.github.com/repos/${route}`, { headers })).json();
}

// `v1.2.3` or `common/v1.2.3` as semver, or null for a tag that is no version.
const parse = tag => semver.parse(tag.replace(/^(.*\/)?v?/, ''));
// The newest tag of a GitHub repository that starts with `prefix`, pre-releases only on request.
async function release(repository, { prefix = 'v', prerelease = false } = {}) {
  const tags = (await github(`${repository}/tags?per_page=100`))
    .map(tag => tag.name)
    .filter(name => name.startsWith(prefix) && parse(name) && (prerelease || !parse(name).prerelease.length));
  if (!tags.length) throw new Error(`No release tag in ${repository}`);
  return tags.sort((a, b) => semver.rcompare(parse(a), parse(b)))[0];
}
module.exports = {
  reset,
  record,
  describe,
  nest,
  flag,
  DIALECT,
  download,
  bytes,
  save,
  github,
  release,
  write,
  metadata,
  emit,
  newestStable,
  releasedSince,
};
