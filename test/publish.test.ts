import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import { APPS } from '../lib/build.ts';
import { APPS as CATALOG, catalog, DIRECT, describe, folder } from '../lib/catalog.ts';
import { published } from '../lib/corpus.ts';
import { diff } from '../lib/diff.ts';
import type { Schema } from '../lib/emit.ts';
import * as releases from '../lib/index.ts';
import { tag, tagName } from '../publish.ts';
import { generator } from './load.ts';

const ROOT = path.join(import.meta.dirname, '..');

test('publish: tags each new version on its own and keeps the newest stable one current', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
  const dist = path.join(root, 'dist');
  const versions: [string, boolean][] = [
    ['v1.9.0', false],
    ['v1.10.0', false],
    ['v1.11.0', true],
    ['v1.8.0', false],
  ];
  for (const [version, prerelease] of versions) {
    fs.mkdirSync(path.join(dist, 'brave', version), { recursive: true });
    fs.writeFileSync(path.join(dist, 'brave', version, 'metadata.json'), JSON.stringify({ version, prerelease }));
  }
  const commands: string[] = [];
  const run = (args: string[]) => {
    commands.push(args.join(' '));
    return args[0] === 'tag' && args[1] === '--list' ? 'brave/v1.8.0' : 'abc';
  };
  const made = tag({ dist, root, run, push: true });
  assert.deepEqual(made.sort(), ['brave/v1.10.0', 'brave/v1.11.0', 'brave/v1.9.0']);
  assert.match(commands.at(-1) ?? '', /^push origin \+refs\/tags\/brave\//);
  assert.ok(!commands.some(command => /^(commit|checkout|add) /.test(command)), 'the branch is not touched');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'brave/metadata.json'), 'utf8')).version, 'v1.10.0');
  assert.equal(tagName('containers', 'common/v0.70.0'), 'containers/v0.70.0');
  fs.rmSync(root, { recursive: true, force: true });
});
test('releases: other output moves the tag and keeps the old commit, and the index follows the tags', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'releases-'));
  const run = (args: string[], env?: NodeJS.ProcessEnv) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } }).trim();
  run(['init', '-q']);
  run(['config', 'user.name', 'test']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'commit.gpgSign', 'false']);
  const dist = path.join(root, 'dist');
  const release = (version: string, properties: Schema) => {
    const directory = path.join(dist, 'brave', version);
    fs.rmSync(dist, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'policies.schema.json'),
      `${JSON.stringify({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties })}\n`,
    );
    fs.writeFileSync(path.join(directory, 'metadata.json'), JSON.stringify({ version }));
    return tag({ dist, root, run });
  };
  assert.deepEqual(release('v1', { a: { type: 'string' }, b: {} }), ['brave/v1']);
  const first = releases.index(root);
  assert.deepEqual(release('v1', { a: { type: 'string' }, b: {} }), []);
  assert.deepEqual(release('v1', { a: { type: 'integer' } }), ['brave/v1']);
  assert.deepEqual(release('v2', { a: { type: 'integer' } }), ['brave/v2']);

  const current = JSON.parse(fs.readFileSync(path.join(root, 'brave/policies.schema.json'), 'utf8'));
  assert.equal(
    current.$id,
    'https://raw.githubusercontent.com/diogonr/schemas/refs/tags/brave/v2/policies.schema.json',
  );
  assert.equal(JSON.parse(run(['show', 'brave/v2:changes.json'])).previous, 'brave/v1');

  const entries = releases.index(root);
  releases.preserved(first, entries);
  assert.throws(() => releases.preserved(entries, []), /vanished/);
  assert.deepEqual(
    entries.map(e => e.version),
    ['v1', 'v2'],
  );
  // What was published before stays reachable from the tag.
  const before = first[0].url.split('/').at(-2) ?? '';
  run(['merge-base', '--is-ancestor', before, 'brave/v1']);
  assert.notEqual(entries[0].url, first[0].url);
  assert.ok(entries.every(e => /\/[0-9a-f]{40,64}\/policies\.schema\.json$/.test(e.url)));
  const served = (url: string) => {
    const entry = entries.find(e => e.url === url);
    const content = `${run(['show', `${url.split('/').at(-2)}:policies.schema.json`])}\n`;
    return Promise.resolve(new Response(content, { status: entry ? 200 : 404 }));
  };
  await releases.verify(entries, served);
  const listed = catalog([{ app: 'brave', name: 'policies' }], entries).schemas[0];
  assert.equal(listed.versions?.v1, entries[0].url);
  fs.rmSync(root, { recursive: true, force: true });
});

test('catalog: describes every published schema and every app publishing runs', () => {
  for (const { app, name } of published(ROOT)) assert.ok(describe(app, name).format);
  for (const app of fs.readdirSync(ROOT).filter(app => fs.existsSync(path.join(ROOT, app, 'metadata.json'))))
    assert.ok(CATALOG[app], app);
  const patterns: string[] = [];
  for (const entry of catalog(published(ROOT), []).schemas) {
    if (entry.fileMatch) assert.ok(entry.description.endsWith(' file'), entry.name);
    // SchemaStore's catalog rules.
    for (const text of [entry.name, entry.description]) assert.ok(!/schema|\n|^[,. \t-]|[,. \t-]$/i.test(text), text);
    for (const pattern of entry.fileMatch ?? []) {
      assert.ok(!pattern.includes('/') || pattern.startsWith('**/'), pattern);
      patterns.push(pattern);
    }
  }
  assert.deepEqual(patterns, [...new Set(patterns)]);
  assert.ok(!DIRECT.has(describe('git', 'config').format));
});

test('diff: reports changes and flags those that reject what was valid', () => {
  const schema = (properties: Schema, extra?: Schema) => ({
    type: 'object',
    properties,
    ...extra,
    definitions: { x: { type: 'string' } },
  });
  const out = diff(
    schema({
      a: { type: ['string', 'number'] },
      b: { enum: ['x', 'y'] },
      c: {},
      d: { maximum: 9 },
      e: { type: 'integer' },
      f: { $ref: '#/definitions/x' },
    }),
    schema(
      {
        a: { type: 'string' },
        b: { enum: ['x'] },
        d: { maximum: 5 },
        e: { type: 'number' },
        f: { type: 'string' },
        g: { deprecated: true },
      },
      { required: ['b'] },
    ),
  );
  assert.deepEqual(out.added, ['/g']);
  assert.deepEqual(out.removed, ['/c']);
  assert.deepEqual(out.breaking.map(b => `${b.path} ${b.reason}`).sort(), [
    '/ new required property',
    '/a narrowed type',
    '/b removed enum value',
    '/d stricter maximum',
  ]);
  assert.ok(!out.modified.includes('/f'), 'a moved definition is not a change');
});

test('metadata: every committed metadata.json follows metadata.schema.json', () => {
  const ajv = new Ajv({ strict: false });
  const check = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'metadata.schema.json'), 'utf8')));
  for (const file of fs.globSync(['*/metadata.json', '*/*/metadata.json'], {
    cwd: ROOT,
    exclude: ['node_modules/**'],
  })) {
    assert.ok(
      check(JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'))),
      `${file}: ${ajv.errorsText(check.errors)}`,
    );
  }
});

test('versions: every versions.json follows versions.schema.json and its metadata names it', () => {
  const ajv = new Ajv({ strict: false });
  const check = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'versions.schema.json'), 'utf8')));
  const files = fs.globSync('{*,*/*}/versions.json', { cwd: ROOT, exclude: ['node_modules/**'] });
  assert.ok(files.length > 20);
  for (const file of files) {
    assert.ok(
      check(JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'))),
      `${file}: ${ajv.errorsText(check.errors)}`,
    );
    const metadata = JSON.parse(fs.readFileSync(path.join(ROOT, path.dirname(file), 'metadata.json'), 'utf8'));
    assert.equal(
      metadata.versions,
      `https://raw.githubusercontent.com/diogonr/schemas/main/${path.dirname(file)}/versions.json`,
    );
  }
});

test('publish: every app it runs has a generator where the build looks for one', async () => {
  for (const app of APPS) {
    // A declared generator (generate/APP.ts), or one still written as `main` and `recent`.
    const declared = path.join(ROOT, 'generate', `${folder(app)}.ts`);
    if (fs.existsSync(declared)) {
      const { default: found } = await generator(app);
      assert.equal(found.app, app, `${declared} declares ${found.app}`);
      assert.equal(typeof found.versions, 'function', `${app}: no versions`);
      continue;
    }
    const file = path.join(ROOT, 'generate', `${folder(app)}.cjs`);
    assert.ok(fs.existsSync(file), `${app}: no ${file}`);
    assert.equal(typeof (await generator(app)).main, 'function', `${app}: no main`);
  }
});
