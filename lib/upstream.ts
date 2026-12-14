// Everything a generator reads from upstream goes through here, so metadata.json can list each source with its hash.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebBody } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import JSZip from 'jszip';

// What this run downloaded, by URL.
const sources = new Map<string, string>();
const digest = (content: Buffer | string) => createHash('sha256').update(content).digest('hex');

// `app` is set in the environment, so that the VS Code process an export starts has it too.
export function reset(app?: string): void {
  if (app) process.env.SCHEMA_APP = app;
  sources.clear();
}

// For a source that is read some other way, such as a file of a git checkout.
export const record = (url: string, content: Buffer | string): void => {
  sources.set(url, digest(content));
};

// The sources of this run, as metadata.json lists them.
export const recorded = (): { url: string; sha256: string }[] =>
  [...sources].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([url, sha256]) => ({ url, sha256 }));

// Retries rate limits and server errors, which raw file hosts return now and then.
async function request(url: string, options?: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, options);
    if (response.ok) return response;
    if (attempt === 5 || (response.status !== 429 && response.status < 500))
      throw new Error(`${response.status} ${url}`);
    await new Promise(resolve => setTimeout(resolve, 2000 * 2 ** attempt));
  }
}

export async function bytes(url: string): Promise<Buffer> {
  const content = Buffer.from(await (await request(url)).arrayBuffer());
  record(url, content);
  return content;
}

export const download = async (url: string): Promise<string> => new TextDecoder().decode(await bytes(url));

// Hashes what passes through, so a file too large to hold in memory still gets its digest.
const hashing = (hash: ReturnType<typeof createHash>) =>
  async function* (chunks: AsyncIterable<Buffer>) {
    for await (const chunk of chunks) {
      hash.update(chunk);
      yield chunk;
    }
  };

// For files too large to hold in memory.
export async function save(url: string, file: string): Promise<void> {
  const hash = createHash('sha256');
  const body = (await request(url)).body;
  if (!body) throw new Error(`No body: ${url}`);
  await pipeline(Readable.fromWeb(body as WebBody), hashing(hash), fs.createWriteStream(file));
  sources.set(url, hash.digest('hex'));
}

// The GitHub API, with GITHUB_TOKEN when there is one. The token goes nowhere else.
export async function github<T = unknown>(route: string): Promise<T> {
  const headers: Record<string, string> = process.env.GITHUB_TOKEN
    ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
    : {};
  return (await request(`https://api.github.com/repos/${route}`, { headers })).json() as Promise<T>;
}

export interface Entry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'submodule';
}

// The entries of one directory of a repository, as the contents API lists them. Nothing is downloaded.
export const listing = (repository: string, ref: string, dir: string): Promise<Entry[]> =>
  github<Entry[]>(`${repository}/contents/${dir}?ref=${ref}`);

// Which files: a pattern for their path, or a test of it.
export type Include = RegExp | ((file: string) => boolean);
const wanted = (include: Include, file: string) => (include instanceof RegExp ? include.test(file) : include(file));

// A tar stream's regular files, as [path, content]: the first folder of each path is left out, as GitHub's archives
// wrap everything in one. Only the files `include` accepts are read into memory.
async function untar(source: AsyncIterable<Buffer>, include: Include): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const queue: Buffer[] = [];
  let queued = 0;
  const take = (size: number): Buffer | undefined => {
    if (queued < size) return;
    const joined = Buffer.concat(queue);
    queue.length = 0;
    queue.push(joined.subarray(size));
    queued -= size;
    return joined.subarray(0, size);
  };
  const text = (block: Buffer, from: number, length: number) =>
    block.toString('utf8', from, from + length).replace(/\0.*$/s, '');
  // The header being read: what it says of the body that follows.
  let header: { name: string; size: number; padded: number; kind: string } | undefined;
  // A name that a pax or GNU long-name header gives the next entry.
  let named: string | undefined;
  for await (const chunk of source) {
    queue.push(chunk);
    queued += chunk.length;
    for (;;) {
      if (!header) {
        const block = take(512);
        if (!block) break;
        // The end of the archive is two empty blocks.
        if (block.every(byte => byte === 0)) continue;
        const prefix = text(block, 345, 155);
        const size = Number.parseInt(text(block, 124, 12).trim() || '0', 8);
        header = {
          name: named ?? (prefix ? `${prefix}/${text(block, 0, 100)}` : text(block, 0, 100)),
          size,
          padded: Math.ceil(size / 512) * 512,
          kind: String.fromCharCode(block[156]),
        };
        named = undefined;
      }
      const body = take(header.padded);
      if (!body) break;
      const { name, size, kind } = header;
      header = undefined;
      if (kind === 'L') named = text(body, 0, size);
      else if (kind === 'x') {
        // `27 path=a/b\n`: length, key and value.
        const path = body.toString('utf8', 0, size).match(/^\d+ path=(.*)$/m)?.[1];
        if (path) named = path;
      } else if (kind === '0' || kind === '\0') {
        const file = name.slice(name.indexOf('/') + 1);
        if (wanted(include, file)) found.set(file, body.toString('utf8', 0, size));
      }
    }
  }
  return found;
}

export interface TreeOptions {
  // Downloads the repository as one archive, which is then the one source recorded, in place of each file.
  archive?: 'tar.gz' | 'zip';
}

// The text of the files of a repository at a ref whose path `include` accepts, by path. By default each file is
// downloaded from raw.githubusercontent.com and recorded; an `archive` is for many files, or large ones. `ref` is
// what the archive URL takes: `refs/tags/v1.2`, a branch or a commit.
export async function tree(
  repository: string,
  ref: string,
  include: Include,
  { archive }: TreeOptions = {},
): Promise<Map<string, string>> {
  if (archive === 'zip') {
    const zip = await JSZip.loadAsync(await bytes(`https://codeload.github.com/${repository}/zip/${ref}`));
    const found = new Map<string, string>();
    for (const entry of Object.values(zip.files)) {
      const file = entry.name.slice(entry.name.indexOf('/') + 1);
      if (!entry.dir && wanted(include, file)) found.set(file, await entry.async('string'));
    }
    return found;
  }
  if (archive) {
    const url = `https://codeload.github.com/${repository}/tar.gz/${ref}`;
    const hash = createHash('sha256');
    const body = (await request(url)).body;
    if (!body) throw new Error(`No body: ${url}`);
    let found = new Map<string, string>();
    await pipeline(Readable.fromWeb(body as WebBody), hashing(hash), createGunzip(), async source => {
      found = await untar(source, include);
    });
    sources.set(url, hash.digest('hex'));
    return found;
  }
  const listed = await github<{ tree: { path: string; type: string }[]; truncated: boolean }>(
    `${repository}/git/trees/${ref}?recursive=1`,
  );
  if (listed.truncated) throw new Error(`Truncated file list of ${repository} ${ref}`);
  const files = listed.tree
    .filter(entry => entry.type === 'blob' && wanted(include, entry.path))
    .map(entry => entry.path);
  const found = new Map<string, string>();
  // Eight downloads at a time.
  for (let from = 0; from < files.length; from += 8)
    await Promise.all(
      files.slice(from, from + 8).map(async file => {
        found.set(file, await download(`https://raw.githubusercontent.com/${repository}/${ref}/${file}`));
      }),
    );
  return new Map(files.map(file => [file, found.get(file) as string]));
}
