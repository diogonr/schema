// index.json: every file of every release tag, by immutable URL (the tag's commit) with its size and digest.
// Reads git only and needs no packages.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { describe, RAW } from './catalog.ts';
import { FILE } from './corpus.ts';

export const order = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });

// The app and version a tag `APP/VERSION` names.
export function parseTag(tag: string): { app: string; version: string } {
  const [app, ...rest] = tag.split('/');
  return { app, version: rest.join('/') };
}

// The bytes of each blob, in the order asked for.
function blobs(root: string, ids: string[]): Buffer[] {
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

// A file of a release, as index.json lists it.
export interface Entry {
  app: string;
  version: string;
  prerelease: boolean;
  platform: string | null;
  scope: string;
  variant: string;
  format: string;
  url: string;
  size: number;
  sha256: string;
}

export function index(root: string): Entry[] {
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();
  const lines = git(['for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/tags'])
    .split('\n')
    .filter(Boolean)
    .map(line => line.split(' '));
  const entries: Entry[] = [];
  const digests = new Map<string, { size: number; sha256: string }>();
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
    const metadata = meta ? JSON.parse(blobs(root, [meta.id])[0].toString()) : {};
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
        ...(digests.get(id) as { size: number; sha256: string }),
      });
    }
  }
  return entries.sort(
    (a, b) =>
      order(a.app, b.app) || order(a.version, b.version) || order(a.scope, b.scope) || order(a.variant, b.variant),
  );
}

const key = (e: Entry) => `${e.app}/${e.version} ${e.scope} ${e.variant}`;

// Nothing published goes away. A version generated again replaces its entry, and the commit the old one named stays
// an ancestor of the tag, so its URL still serves it.
export function preserved(before: Entry[], after: Entry[]): void {
  const now = new Set(after.map(key));
  const gone = before.filter(e => !now.has(key(e)));
  if (gone.length) throw new Error(`Published releases vanished:\n${gone.slice(0, 20).map(key).join('\n')}`);
}

export const serialize = (entries: Entry[]) =>
  `{"version":1,"files":[\n${entries.map(e => JSON.stringify(e)).join(',\n')}\n]}\n`;

// Downloads each entry and compares what is served with what the index says.
export async function verify(
  entries: { url: string; size: number; sha256?: string }[],
  get: (url: string) => Promise<Response> = url => fetch(url),
): Promise<void> {
  const failed: string[] = [];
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
            JSON.parse(content.toString());
            return;
          } catch (error) {
            if (attempt === 3) return failed.push(`${entry.url}: ${error instanceof Error ? error.message : error}`);
            await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
          }
        }
      }),
    );
  }
  if (failed.length) throw new Error(`Published files do not match the index:\n${failed.join('\n')}`);
}
