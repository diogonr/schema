import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { type Context, check, choose, defineGenerator, generate, type Release } from '../lib/generator.ts';

const DAY = 86_400_000;
const listing = (releases: Release[]) =>
  defineGenerator({
    app: 'tmux',
    versions: async () => releases,
    sources: {},
    convert: () => ({ schemas: {} }),
    expect: {},
  });

test('generator: builds what was published since, each version once and stable first', async () => {
  const now = Date.now();
  const found = await choose(
    listing([
      { version: '2', prerelease: true, published: now },
      { version: '2', prerelease: false, published: now },
      { version: '1', prerelease: false, published: now - 40 * DAY },
    ]),
    now - 31 * DAY,
  );
  assert.deepEqual(found, [{ version: '2', prerelease: false, published: now }]);
});

test('generator: with nothing recent, builds the first stable release in the generator’s order', async () => {
  const found = await choose(
    listing([
      { version: '3-rc1', prerelease: true, published: 2 },
      { version: '2', prerelease: false, published: 1 },
      { version: '1', prerelease: false },
    ]),
    Date.now(),
  );
  assert.deepEqual(found, [{ version: '2', prerelease: false, published: 1 }]);
  await assert.rejects(choose(listing([{ version: '1-rc1', prerelease: true }]), 0), /No tmux release/);
});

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
