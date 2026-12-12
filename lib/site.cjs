// What is published about the releases: index.json, catalog.json and each versions.json. Needs no packages.
const fs = require('node:fs');
const path = require('node:path');
const { published } = require('./corpus.cjs');
const { RAW, catalog, folder } = require('./catalog.cjs');
const releases_ = require('./index.cjs');
const { git } = require('./git.cjs');
const { load } = require('./json.cjs');
const ROOT = path.join(__dirname, '..');

// Writes an app's versions.json, every tagged version newest first, and names it in metadata.json.
function listVersions(app, entries, root) {
  const file = path.join(root, folder(app), 'metadata.json');
  const metadata = load(file);
  const found = new Map();
  for (const { version, revision, prerelease, url } of entries.filter(entry => entry.app === app)) {
    const base = url.slice(0, url.lastIndexOf('/') + 1);
    found.set(`${version} ${revision}`, { version, revision, prerelease, url: base });
  }
  // The version the folder holds may be older than any tag.
  if (![...found.values()].some(entry => entry.version === metadata.version.replace(/^.*\//, ''))) {
    const { version, prerelease = false } = metadata;
    found.set(version, { version: version.replace(/^.*\//, ''), prerelease, url: `${RAW}main/${folder(app)}/` });
  }
  const versions = [...found.values()].sort(
    (a, b) => releases_.order(b.version, a.version) || (b.revision ?? 0) - (a.revision ?? 0),
  );
  const list = { $schema: `${RAW}main/versions.schema.json`, versions };
  fs.writeFileSync(path.join(root, folder(app), 'versions.json'), `${JSON.stringify(list, null, 2)}\n`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({ ...metadata, versions: `${RAW}main/${folder(app)}/versions.json` }, null, 2)}\n`,
  );
}

function writeIndex(root = ROOT) {
  const file = path.join(root, 'index.json');
  const entries = releases_.index(root);
  if (fs.existsSync(file)) releases_.preserved(load(file).files, entries);
  fs.writeFileSync(file, releases_.serialize(entries));
  const current = published(root).map(({ app, name }) => ({ app, name }));
  fs.writeFileSync(path.join(root, 'catalog.json'), `${JSON.stringify(catalog(current, entries), null, 2)}\n`);
  for (const app of new Set(current.map(entry => entry.app))) listVersions(app, entries, root);
  console.log(`${entries.length} files indexed, ${current.length} schemas in the catalog`);
}

// The files indexed since `rev`, or all of them, and every current URL of the catalog.
async function verify(rev, root = ROOT) {
  const { files } = load(path.join(root, 'index.json'));
  let known = new Set();
  if (rev) {
    let before = '{"files":[]}';
    try {
      before = git(['show', `${rev}:index.json`]);
    } catch {
      /* none yet: everything is new */
    }
    known = new Set(JSON.parse(before).files.map(entry => entry.url));
  }
  // Read at this commit: a CDN serves what `main` was for some minutes after a push.
  const head = git(['rev-parse', 'HEAD']);
  const current = load(path.join(root, 'catalog.json'))
    .schemas.map(({ url }) => url.slice(`${RAW}main/`.length))
    .map(file => ({ url: `${RAW}${head}/${file}`, size: fs.statSync(path.join(root, file)).size }));
  const fresh = files.filter(entry => !known.has(entry.url));
  await releases_.verify([...fresh, ...current]);
  console.log(`Verified ${fresh.length} release files and ${current.length} current schemas`);
}

module.exports = { writeIndex, verify };
