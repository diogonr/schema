// What is published about the releases: index.json, catalog.json and each versions.json. Needs no packages.
import fs from 'node:fs';
import path from 'node:path';
import { catalog, folder, RAW } from './catalog.ts';
import { published } from './corpus.ts';
import type { Entry } from './index.ts';
import { index, order, preserved, serialize, verify as verifyIndex } from './index.ts';
import { git, load, ROOT } from './repo.ts';

// Writes an app's versions.json, every tagged version newest first, and names it in metadata.json.
function listVersions(app: string, entries: Entry[], root: string): void {
  const file = path.join(root, folder(app), 'metadata.json');
  const metadata = load(file);
  const found = new Map();
  for (const { version, prerelease, url } of entries.filter(entry => entry.app === app)) {
    found.set(version, { version, prerelease, url: url.slice(0, url.lastIndexOf('/') + 1) });
  }
  // The version the folder holds may be older than any tag.
  if (!found.has(metadata.version.replace(/^.*\//, ''))) {
    const { version, prerelease = false } = metadata;
    found.set(version, { version: version.replace(/^.*\//, ''), prerelease, url: `${RAW}main/${folder(app)}/` });
  }
  const versions = [...found.values()].sort((a, b) => order(b.version, a.version));
  const list = { $schema: `${RAW}main/versions.schema.json`, versions };
  fs.writeFileSync(path.join(root, folder(app), 'versions.json'), `${JSON.stringify(list, null, 2)}\n`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({ ...metadata, versions: `${RAW}main/${folder(app)}/versions.json` }, null, 2)}\n`,
  );
}

export function writeIndex(root = ROOT): void {
  const file = path.join(root, 'index.json');
  const entries = index(root);
  if (fs.existsSync(file)) preserved(load(file).files, entries);
  fs.writeFileSync(file, serialize(entries));
  const current = published(root).map(({ app, name }) => ({ app, name }));
  fs.writeFileSync(path.join(root, 'catalog.json'), `${JSON.stringify(catalog(current, entries), null, 2)}\n`);
  for (const app of new Set(current.map(entry => entry.app))) listVersions(app, entries, root);
  console.log(`${entries.length} files indexed, ${current.length} schemas in the catalog`);
}

// The files indexed since `rev`, or all of them, and every current URL of the catalog.
export async function verify(rev?: string, root = ROOT): Promise<void> {
  const { files }: { files: Entry[] } = load(path.join(root, 'index.json'));
  let known = new Set();
  if (rev) {
    let before = '{"files":[]}';
    try {
      before = git(['show', `${rev}:index.json`]);
    } catch {
      /* none yet: everything is new */
    }
    known = new Set(JSON.parse(before).files.map((entry: Entry) => entry.url));
  }
  // Read at this commit: a CDN serves what `main` was for some minutes after a push.
  const head = git(['rev-parse', 'HEAD']);
  const current = load(path.join(root, 'catalog.json'))
    .schemas.map(({ url }: { url: string }) => url.slice(`${RAW}main/`.length))
    .map((file: string) => ({ url: `${RAW}${head}/${file}`, size: fs.statSync(path.join(root, file)).size }));
  const fresh = files.filter(entry => !known.has(entry.url));
  await verifyIndex([...fresh, ...current]);
  console.log(`Verified ${fresh.length} release files and ${current.length} current schemas`);
}
