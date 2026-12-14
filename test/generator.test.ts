import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { type Context, check, defineGenerator, generate } from '../lib/generator.ts';
import type { Release } from '../lib/versions.ts';

test('generator: names everything a result lacks', () => {
  const schemas = {
    a: { properties: { x: { description: 'X' }, y: {} } },
    b: { definitions: { section: { properties: { z: {} } } } },
  };
  const { problems, counts } = check(
    {
      a: { keys: 3, has: ['x', 'w'], described: 0.75 },
      b: { at: '/definitions/section', keys: 1, has: ['z'] },
      c: { optional: true },
      d: {},
    },
    { schemas },
  );
  assert.deepEqual(problems, ['a: 2 keys, fewer than 3', 'a: no w', 'a: 1 of 2 keys described', 'd: no schema']);
  assert.deepEqual(counts, [
    { name: 'a', keys: 2, described: 1 },
    { name: 'b', keys: 1, described: 0 },
  ]);
  assert.deepEqual(check(() => ['one'], { schemas }).problems, ['one']);
});

test('generator: downloads the sources at the ref, converts, checks and writes the release', async t => {
  const fetched: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    fetched.push(url);
    return new Response(url.endsWith('/LICENSE') ? 'licence' : 'a b c');
  });
  t.mock.method(console, 'log', () => {});
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'generator-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const generator = defineGenerator({
    app: 'tmux',
    repository: 'owner/name',
    versions: async (): Promise<Release[]> => [],
    ref: release => `v${release.version}`,
    sources: (context: Context) => ({ words: 'words.txt', extra: `https://example.com/${context.release.version}` }),
    convert: ({ words }) => ({
      schemas: {
        options: {
          type: 'object',
          properties: Object.fromEntries(words.split(' ').map(word => [word, { type: 'string', description: word }])),
        },
      },
      details: { words: 3 },
    }),
    expect: { options: { keys: 3 } },
    license: 'LICENSE',
    source: 'words',
  });
  await generate(generator, '1.0', out);
  assert.deepEqual(fetched.sort(), [
    'https://example.com/1.0',
    'https://raw.githubusercontent.com/owner/name/v1.0/LICENSE',
    'https://raw.githubusercontent.com/owner/name/v1.0/words.txt',
  ]);
  const metadata = JSON.parse(fs.readFileSync(path.join(out, 'metadata.json'), 'utf8'));
  assert.equal(metadata.version, '1.0');
  assert.equal(metadata.source, 'https://raw.githubusercontent.com/owner/name/v1.0/words.txt');
  assert.deepEqual(metadata.details, { words: 3 });
  assert.equal(metadata.sources.length, 3);
  assert.equal(fs.readFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), 'utf8'), 'licence');
  assert.ok(fs.existsSync(path.join(out, 'options.schema.json')));

  await assert.rejects(
    generate({ ...generator, expect: { options: { keys: 4 } } }, '1.0', out),
    /^Error: Incomplete tmux 1\.0 parse: options: 3 keys, fewer than 4$/,
  );
});

test('generator: gives convert a folder of its own that is gone after the run, and the repository at the ref', async t => {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(url);
    if (url.includes('/git/trees/'))
      return Response.json({ truncated: false, tree: [{ path: 'a.txt', type: 'blob' }] });
    if (url.includes('/contents/')) return Response.json([{ name: 'a.txt', path: 'dir/a.txt', type: 'file' }]);
    return new Response('text');
  });
  t.mock.method(console, 'log', () => {});
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'generator-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  let work = '';
  const generator = defineGenerator({
    app: 'tmux',
    repository: 'owner/name',
    versions: async (): Promise<Release[]> => [],
    sources: { words: 'words.txt' },
    async convert(_, context) {
      work = context.work;
      assert.ok(fs.statSync(work).isDirectory());
      assert.deepEqual([...(await context.tree(/\.txt$/))], [['a.txt', 'text']]);
      assert.deepEqual(await context.listing('dir'), [{ name: 'a.txt', path: 'dir/a.txt', type: 'file' }]);
      assert.equal((await context.bytes('https://example.com/x')).toString(), 'text');
      return { schemas: { options: { type: 'object', properties: { a: {} } } } };
    },
    expect: { options: { keys: 1 } },
  });
  await generate(generator, '1.0', out);
  assert.ok(!fs.existsSync(work), 'the folder is removed');
  assert.ok(asked.includes('https://api.github.com/repos/owner/name/git/trees/1.0?recursive=1'));
  assert.ok(asked.includes('https://api.github.com/repos/owner/name/contents/dir?ref=1.0'));
  const metadata = JSON.parse(fs.readFileSync(path.join(out, 'metadata.json'), 'utf8'));
  assert.deepEqual(
    metadata.sources.map((source: { url: string }) => source.url),
    [
      'https://example.com/x',
      'https://raw.githubusercontent.com/owner/name/1.0/a.txt',
      'https://raw.githubusercontent.com/owner/name/1.0/words.txt',
    ],
  );

  await assert.rejects(
    generate({ ...generator, expect: { options: { keys: 2 } } }, '1.0', out),
    /Incomplete tmux 1\.0 parse/,
  );
  assert.ok(!fs.existsSync(work), 'and after a failed one');
});
