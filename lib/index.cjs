// index.json: every file of every release tag, by immutable URL (the tag's commit) with its size and digest.
// Reads git only and needs no packages.
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { FILE } = require('./corpus.cjs');
const { RAW, describe } = require('./catalog.cjs');

const order = (a, b) => a.localeCompare(b, 'en', { numeric: true });

// `app/version` or `app/version-rN` of the tags; a suffix is a revision only when the first tag exists.
function parseTag(tag, tags) {
  const [app, ...rest] = tag.split('/');
  const name = rest.join('/');
  const revised = name.match(/^(.*)-r(\d+)$/);
  return revised && tags.has(`${app}/${revised[1]}`)
    ? { app, version: revised[1], revision: Number(revised[2]) }
    : { app, version: name, revision: 1 };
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
  const tags = new Set(lines.map(([tag]) => tag));
  const entries = [];
  const digests = new Map();
  for (const [tag, commit] of lines) {
    const release = parseTag(tag, tags);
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
        revision: release.revision,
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
      order(a.app, b.app) ||
      order(a.version, b.version) ||
      a.revision - b.revision ||
      order(a.scope, b.scope) ||
      order(a.variant, b.variant),
  );
}

const key = e => `${e.app}/${e.version} r${e.revision} ${e.scope} ${e.variant}`;

// Releases are immutable: everything indexed before must still be there, unchanged.
function preserved(before, after) {
  const now = new Map(after.map(e => [key(e), e]));
  const broken = before.filter(e => now.get(key(e))?.url !== e.url || now.get(key(e))?.sha256 !== e.sha256);
  if (broken.length)
    throw new Error(`Published releases changed or vanished:\n${broken.slice(0, 20).map(key).join('\n')}`);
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
