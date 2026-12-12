// index.json: every file of every release tag, by immutable URL (the tag's commit) with its size and digest.
// Reads git only and needs no packages.
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { FILE } = require('./corpus.cjs');
const { RAW, describe } = require('./catalog.cjs');

const order = (a, b) => a.localeCompare(b, 'en', { numeric: true });

// The app and version a tag `APP/VERSION` names.
function parseTag(tag) {
  const [app, ...rest] = tag.split('/');
  return { app, version: rest.join('/') };
}

// The bytes of each blob, in the order asked for.
function blobs(root, ids) {
  const out = execFileSync('git', ['cat-file', '--batch'], {
    cwd: root,
    input: `${ids.join('\n')}\n`,
    maxBuffer: 1 << 30,
  });
  let offset = 0;
  return ids.map(() => {
    const end = out.indexOf('\n', offset);
    const size = Number(out.toString('utf8', offset, end).split(' ')[2]);
    const content = out.subarray(end + 1, end + 1 + size);
    offset = end + size + 2;
    return content;
  });
}

function index(root) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();
  const lines = git(['for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/tags'])
    .split('\n')
    .filter(Boolean)
    .map(line => line.split(' '));
  const entries = [];
  const digests = new Map();
  for (const [tag, commit] of lines) {
    const release = parseTag(tag);
    const files = git(['ls-tree', commit])
      .split('\n')
      .map(line => line.split(/\s+/))
      .map(([, , id, file]) => ({ id, file }));
    const missing = [...new Set(files.map(f => f.id))].filter(id => !digests.has(id));
    blobs(root, missing).forEach((content, i) =>
      digests.set(missing[i], { size: content.length, sha256: createHash('sha256').update(content).digest('hex') }),
    );
    const meta = files.find(f => f.file === 'metadata.json');
    const metadata = meta ? JSON.parse(blobs(root, [meta.id])[0]) : {};
    for (const { id, file } of files) {
      const [, scope, variant = 'full'] = file.match(FILE) || [];
      if (!scope) continue;
      entries.push({
        app: release.app,
        version: release.version,
        prerelease: Boolean(metadata.prerelease),
        platform: metadata.platform ?? null,
        scope,
        variant,
        format: describe(release.app, scope).format,
        url: `${RAW}${commit}/${file}`,
        ...digests.get(id),
      });
    }
  }
  return entries.sort(
    (a, b) =>
      order(a.app, b.app) || order(a.version, b.version) || order(a.scope, b.scope) || order(a.variant, b.variant),
  );
}

const key = e => `${e.app}/${e.version} ${e.scope} ${e.variant}`;

// Nothing published goes away. A version generated again replaces its entry, and the commit the old one named stays
// an ancestor of the tag, so its URL still serves it.
function preserved(before, after) {
  const now = new Set(after.map(key));
  const gone = before.filter(e => !now.has(key(e)));
  if (gone.length) throw new Error(`Published releases vanished:\n${gone.slice(0, 20).map(key).join('\n')}`);
}

const serialize = entries => `{"version":1,"files":[\n${entries.map(e => JSON.stringify(e)).join(',\n')}\n]}\n`;

// Downloads each entry and compares what is served with what the index says.
async function verify(entries, get = url => fetch(url)) {
  const failed = [];
  for (let start = 0; start < entries.length; start += 8) {
    await Promise.all(
      entries.slice(start, start + 8).map(async entry => {
        for (let attempt = 1; ; attempt++) {
          try {
            const response = await get(entry.url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const content = Buffer.from(await response.arrayBuffer());
            if (content.length !== entry.size) throw new Error(`size ${content.length}, not ${entry.size}`);
            if (entry.sha256 && createHash('sha256').update(content).digest('hex') !== entry.sha256)
              throw new Error('wrong digest');
            JSON.parse(content);
            return;
          } catch (error) {
            if (attempt === 3) return failed.push(`${entry.url}: ${error.message}`);
            await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
          }
        }
      }),
    );
  }
  if (failed.length) throw new Error(`Published files do not match the index:\n${failed.join('\n')}`);
}

module.exports = { index, parseTag, preserved, serialize, verify, order };
