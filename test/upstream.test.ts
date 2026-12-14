import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import JSZip from 'jszip';
import { bytes, checkout, download, github, listing, recorded, reset, save, tree } from '../lib/upstream.ts';

const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

// Answers each URL from `files`, and notes what was asked for.
function serve(t: TestContext, files: Record<string, string | Buffer | object>) {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(url);
    const body = files[url];
    if (body === undefined) return new Response('missing', { status: 404 });
    if (Buffer.isBuffer(body)) return new Response(new Uint8Array(body));
    return typeof body === 'string' ? new Response(body) : Response.json(body);
  });
  return asked;
}

test('upstream: records what it downloads, by URL, sorted, until reset', async t => {
  serve(t, { 'https://b.test/x': 'bee', 'https://a.test/x': 'ay' });
  reset();
  assert.deepEqual(recorded(), []);
  assert.equal(await download('https://b.test/x'), 'bee');
  assert.deepEqual(await bytes('https://a.test/x'), Buffer.from('ay'));
  assert.deepEqual(recorded(), [
    { url: 'https://a.test/x', sha256: sha256('ay') },
    { url: 'https://b.test/x', sha256: sha256('bee') },
  ]);
  reset();
  assert.deepEqual(recorded(), []);
});

test('upstream: reset names the app for what it starts, and a missing file is an error', async t => {
  serve(t, {});
  reset('tmux');
  assert.equal(process.env.SCHEMA_APP, 'tmux');
  await assert.rejects(download('https://a.test/none'), /^Error: 404 https:\/\/a\.test\/none$/);
  assert.deepEqual(recorded(), []);
});

test('upstream: a file that is saved to disk is recorded with its digest', async t => {
  serve(t, { 'https://a.test/big': 'a large file' });
  reset();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-')), 'big');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  await save('https://a.test/big', file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'a large file');
  assert.deepEqual(recorded(), [{ url: 'https://a.test/big', sha256: sha256('a large file') }]);
});

test('upstream: the GitHub API sends the token to GitHub only, and a directory is listed from it', async t => {
  const seen: { url: string; headers: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options?: { headers?: unknown }) => {
    seen.push({ url, headers: options?.headers });
    return Response.json([{ name: 'a.adoc', path: 'Documentation/config/a.adoc', type: 'file' }]);
  });
  reset();
  const before = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'secret';
  t.after(() => {
    if (before === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = before;
  });
  assert.deepEqual(await listing('git/git', 'v2.0.0', 'Documentation/config'), [
    { name: 'a.adoc', path: 'Documentation/config/a.adoc', type: 'file' },
  ]);
  assert.equal(seen[0].url, 'https://api.github.com/repos/git/git/contents/Documentation/config?ref=v2.0.0');
  assert.deepEqual(seen[0].headers, { authorization: 'Bearer secret' });
  assert.deepEqual(await github<unknown[]>('o/r/anything'), [
    { name: 'a.adoc', path: 'Documentation/config/a.adoc', type: 'file' },
  ]);
  assert.equal(recorded().length, 0, 'API answers are not sources');
});

test('upstream: a tree downloads and records each file that matches, and not the others', async t => {
  const asked = serve(t, {
    'https://api.github.com/repos/o/r/git/trees/v1?recursive=1': {
      truncated: false,
      tree: [
        { path: 'a.txt', type: 'blob' },
        { path: 'dir', type: 'tree' },
        { path: 'dir/b.txt', type: 'blob' },
        { path: 'dir/c.md', type: 'blob' },
      ],
    },
    'https://raw.githubusercontent.com/o/r/v1/a.txt': 'A',
    'https://raw.githubusercontent.com/o/r/v1/dir/b.txt': 'B',
  });
  reset();
  const found = await tree('o', 'v1', /\.txt$/).catch(error => error);
  assert.match(String(found), /404/, 'the repository is `owner/name`');
  const files = await tree('o/r', 'v1', file => file.endsWith('.txt'));
  assert.deepEqual(
    [...files],
    [
      ['a.txt', 'A'],
      ['dir/b.txt', 'B'],
    ],
  );
  assert.ok(!asked.some(url => url.endsWith('c.md')));
  assert.deepEqual(
    recorded().map(entry => entry.url),
    ['https://raw.githubusercontent.com/o/r/v1/a.txt', 'https://raw.githubusercontent.com/o/r/v1/dir/b.txt'],
  );
});

test('upstream: a truncated file list is refused', async t => {
  serve(t, { 'https://api.github.com/repos/o/r/git/trees/v1?recursive=1': { truncated: true, tree: [] } });
  await assert.rejects(tree('o/r', 'v1', /./), /Truncated file list of o\/r v1/);
});

test('upstream: a tar archive is read in memory without its top folder, long paths included, and recorded as one', async t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const long = path.join('deeply', 'nested', 'directory'.repeat(4), 'and'.repeat(20), 'file.txt');
  const files: Record<string, string> = {
    'src/a.txt': 'A',
    'src/b.bin': 'B',
    'README.md': 'R',
    [long]: 'L'.repeat(70_000),
  };
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, 'r-v1', file)), { recursive: true });
    fs.writeFileSync(path.join(work, 'r-v1', file), text);
  }
  // macOS's tar adds `._` files for extended attributes unless told not to.
  execFileSync('tar', ['-czf', path.join(work, 'r.tar.gz'), '-C', work, 'r-v1'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const archive = fs.readFileSync(path.join(work, 'r.tar.gz'));
  serve(t, { 'https://codeload.github.com/o/r/tar.gz/refs/tags/v1': archive });
  reset();
  const found = await tree('o/r', 'refs/tags/v1', file => file.endsWith('.txt') || file === 'README.md', {
    archive: 'tar.gz',
  });
  assert.deepEqual(Object.fromEntries(found), {
    'src/a.txt': 'A',
    'README.md': 'R',
    [long]: files[long],
  });
  assert.deepEqual(recorded(), [
    { url: 'https://codeload.github.com/o/r/tar.gz/refs/tags/v1', sha256: sha256(archive) },
  ]);
});

test('upstream: a tar archive gives the files a link leads to a second path, if the link points inside it', async t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const root = path.join(work, 'r-v1');
  for (const [file, text] of [
    ['pkg/real/a.py', 'A'],
    ['pkg/real/deep/b.py', 'B'],
    ['pkg/one.py', '1'],
    ['outside/c.py', 'C'],
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  // `zlink` sorts last, so that it comes after what it leads to; `alink` before.
  fs.mkdirSync(path.join(root, 'pkg/sub'));
  fs.symlinkSync('../real', path.join(root, 'pkg/sub/zlink'));
  fs.symlinkSync('../real', path.join(root, 'pkg/sub/alink'));
  fs.symlinkSync('one.py', path.join(root, 'pkg/ones.py'));
  fs.symlinkSync('../../elsewhere', path.join(root, 'pkg/sub/out'));
  execFileSync('tar', ['-czf', path.join(work, 'r.tar.gz'), '-C', work, 'r-v1'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  serve(t, { 'https://codeload.github.com/o/r/tar.gz/v1': fs.readFileSync(path.join(work, 'r.tar.gz')) });
  reset();
  const found = await tree('o/r', 'v1', /^pkg\/.*\.py$/, { archive: 'tar.gz' });
  assert.deepEqual(Object.fromEntries(found), {
    'pkg/real/a.py': 'A',
    'pkg/real/deep/b.py': 'B',
    'pkg/one.py': '1',
    'pkg/sub/alink/a.py': 'A',
    'pkg/sub/alink/deep/b.py': 'B',
    'pkg/sub/zlink/a.py': 'A',
    'pkg/sub/zlink/deep/b.py': 'B',
    'pkg/ones.py': '1',
  });
  const narrow = await tree('o/r', 'v1', /^pkg\/sub\//, { archive: 'tar.gz' });
  assert.deepEqual([...narrow], [], 'a file is found through a link only where `include` accepts what it is read as');
});

test('upstream: a zip archive is read the same way', async t => {
  const zip = new JSZip();
  zip.file('r-v1/main.go', 'package main');
  zip.file('r-v1/sub/skip.txt', 'no');
  zip.file('r-v1/LICENSE', 'MIT');
  const archive = await zip.generateAsync({ type: 'nodebuffer' });
  serve(t, { 'https://codeload.github.com/o/r/zip/refs/tags/v1': archive });
  reset();
  const found = await tree('o/r', 'refs/tags/v1', file => file.endsWith('.go') || file === 'LICENSE', {
    archive: 'zip',
  });
  assert.deepEqual(Object.fromEntries(found), { 'main.go': 'package main', LICENSE: 'MIT' });
  assert.deepEqual(recorded(), [{ url: 'https://codeload.github.com/o/r/zip/refs/tags/v1', sha256: sha256(archive) }]);
});

test('upstream: a checkout takes the paths asked for, lists what it reads and records what is used', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-work-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'tag.gpgSign=false', '-c', 'commit.gpgSign=false', ...args],
      { cwd, encoding: 'utf8' },
    );
  // The repository `o/r` lives in a folder that stands for github.com.
  const source = path.join(base, 'o/r.git');
  fs.mkdirSync(source, { recursive: true });
  git(source, 'init', '-q');
  git(source, 'config', 'uploadpack.allowFilter', 'true');
  for (const [file, text] of [
    ['src/b.h', 'B'],
    ['src/a.c', 'A'],
    ['t/test.c', 'T'],
    ['README', 'R'],
  ]) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), text);
  }
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'one');
  git(source, 'tag', 'v1');
  const was = {
    count: process.env.GIT_CONFIG_COUNT,
    key: process.env.GIT_CONFIG_KEY_0,
    value: process.env.GIT_CONFIG_VALUE_0,
  };
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${base}/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  });
  t.after(() => {
    for (const [name, value] of [
      ['GIT_CONFIG_COUNT', was.count],
      ['GIT_CONFIG_KEY_0', was.key],
      ['GIT_CONFIG_VALUE_0', was.value],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  reset();
  const checked = checkout('o/r', 'v1', ['/*', '!/t/'], work);
  assert.equal(checked.commit, git(source, 'rev-parse', 'HEAD').trim());
  assert.throws(() => checked.record('src/a.c'), /was not read/);
  assert.deepEqual(
    [...checked.files(/\.[ch]$/)],
    [
      ['src/a.c', 'A'],
      ['src/b.h', 'B'],
    ],
    'in path order, without what the patterns leave out',
  );
  assert.deepEqual([...checked.files(file => file === 'README')], [['README', 'R']]);
  assert.deepEqual(recorded(), [], 'reading is no use');
  checked.record('src/a.c');
  assert.deepEqual(recorded(), [{ url: 'https://raw.githubusercontent.com/o/r/v1/src/a.c', sha256: sha256('A') }]);
});
