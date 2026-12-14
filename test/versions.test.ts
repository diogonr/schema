import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import {
  choose,
  githubReleases,
  newestTag,
  numeric,
  ordered,
  type Release,
  semverVersioning,
  tagged,
  tags,
  type Versioning,
} from '../lib/versions.ts';

const DAY = 86_400_000;

// Answers GitHub API routes from `routes`, by the part after `/repos/`.
function api(t: TestContext, routes: Record<string, unknown>) {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const route = url.replace('https://api.github.com/repos/', '');
    return route in routes ? Response.json(routes[route]) : new Response('missing', { status: 404 });
  });
}

test('choose: builds what was published since, each version once and stable first', () => {
  const now = Date.now();
  const found = choose(
    [
      { version: '2', prerelease: true, published: now },
      { version: '2', prerelease: false, published: now },
      { version: '1', prerelease: false, published: now - 40 * DAY },
    ],
    now - 31 * DAY,
    'tmux',
  );
  assert.deepEqual(found, [{ version: '2', prerelease: false, published: now }]);
});

test('choose: with nothing recent, builds the first stable release in the given order', () => {
  const list: Release[] = [
    { version: '3-rc1', prerelease: true, published: 2 },
    { version: '2', prerelease: false, published: 1 },
    { version: '1', prerelease: false },
  ];
  assert.deepEqual(choose(list, Date.now(), 'tmux'), [{ version: '2', prerelease: false, published: 1 }]);
  assert.deepEqual(choose(list, Number.POSITIVE_INFINITY, 'tmux')[0].version, '2');
  assert.throws(() => choose([{ version: '1-rc1', prerelease: true }], 0, 'tmux'), /No tmux release/);
});

test('versioning: semver reads a prefix and puts the newest first, numeric orders by number', () => {
  const parse = (tag: string) => semverVersioning.parse(tag);
  assert.equal(parse('v1.2.3')?.version, '1.2.3');
  assert.equal(parse('common/v1.2.3')?.version, '1.2.3');
  assert.equal(parse('nightly'), undefined);
  const newest = ['v1.2.3', 'v1.10.0', 'v1.10.0-rc.1'].sort((a, b) =>
    semverVersioning.compare(parse(a) as never, parse(b) as never),
  );
  assert.deepEqual(newest, ['v1.10.0', 'v1.10.0-rc.1', 'v1.2.3']);
  assert.equal(semverVersioning.prerelease(parse('v1.10.0-rc.1') as never), true);
  assert.deepEqual(['3.5', '3.10', '3.9'].sort(numeric.compare), ['3.10', '3.9', '3.5']);
  assert.equal(numeric.parse('stable'), undefined);
});

test('githubReleases: skips drafts, orders and filters by a versioning, and honours the pre-release rule', async t => {
  const release = (tag: string, extra = {}) => ({
    tag_name: tag,
    name: tag,
    draft: false,
    prerelease: false,
    published_at: '2025-01-02T00:00:00Z',
    ...extra,
  });
  api(t, {
    'o/r/releases?per_page=100&page=1': [
      release('v1.9.0'),
      release('v1.10.0'),
      release('nightly'),
      release('v2.0.0-rc.1'),
      release('v3.0.0', { draft: true }),
    ],
  });
  const plain = await githubReleases('o/r')(0);
  assert.deepEqual(
    plain.map(found => found.version),
    ['v1.9.0', 'v1.10.0', 'nightly', 'v2.0.0-rc.1'],
  );
  assert.equal(plain[0].published, Date.parse('2025-01-02T00:00:00Z'));
  const ordered = await githubReleases('o/r', { versioning: semverVersioning })(0);
  assert.deepEqual(
    ordered.map(({ version, prerelease }) => [version, prerelease]),
    [
      ['v2.0.0-rc.1', true],
      ['v1.10.0', false],
      ['v1.9.0', false],
    ],
  );
  const named = await githubReleases('o/r', { prerelease: found => found.tag_name === 'nightly' })(0);
  assert.deepEqual(
    named.filter(found => found.prerelease).map(found => found.version),
    ['nightly'],
  );
  const chosen = await githubReleases('o/r', { filter: found => found.tag_name.startsWith('v1') })(0);
  assert.equal(chosen.length, 2);
});

test('githubReleases: reads on while a page reaches past `since`', async t => {
  const page = (from: number, date: string) =>
    Array.from({ length: 100 }, (_, index) => ({
      tag_name: `v${from + index}`,
      name: null,
      draft: false,
      prerelease: false,
      published_at: date,
    }));
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(url);
    return Response.json(url.endsWith('page=1') ? page(0, '2025-03-01T00:00:00Z') : page(100, '2024-01-01T00:00:00Z'));
  });
  const found = await githubReleases('o/r')(Date.parse('2025-01-01T00:00:00Z'));
  assert.equal(found.length, 200);
  assert.equal(asked.length, 2, 'the second page is already older than since, so the third is not read');
});

test('tags: dates the newest tags, stops after enough old ones, and leaves the rest undated', async t => {
  const date = (days: number) => ({
    commit: { committer: { date: new Date(Date.UTC(2025, 0, 1) + days * DAY).toISOString() } },
  });
  const names = ['v2.0.0', 'v1.9.0', 'v1.8.0', 'v1.7.0', 'nightly', 'v1.0.0-rc.1'];
  api(t, {
    'o/r/tags?per_page=100': names.map(name => ({ name })),
    'o/r/commits/v2.0.0': date(100),
    'o/r/commits/v1.9.0': date(10),
    'o/r/commits/v1.8.0': date(90),
    'o/r/commits/v1.7.0': date(5),
  });
  const since = Date.UTC(2025, 0, 1) + 50 * DAY;
  const found = await tags('o/r', semverVersioning, { stale: 2 })(since);
  assert.deepEqual(
    found.map(({ version, published, prerelease }) => [version, published !== undefined, prerelease]),
    [
      ['v2.0.0', true, false],
      ['v1.9.0', true, false],
      ['v1.8.0', true, false],
      ['v1.7.0', true, false],
      ['v1.0.0-rc.1', false, true],
    ],
  );
  // Two tags older than `since` ended the search, though a newer one came between them.
  assert.deepEqual(
    choose(found, since, 'o/r').map(release => release.version),
    ['v2.0.0', 'v1.8.0'],
  );
  const custom: Versioning<number> = {
    parse: tag => Number(tag.slice(1)) || undefined,
    prerelease: () => false,
    compare: (a, b) => b - a,
  };
  api(t, { 'o/r/tags?per_page=100': [{ name: 'v1' }, { name: 'v3' }, { name: 'v2' }] });
  const dated = await tags('o/r', custom, { datedBy: async tag => Number(tag.slice(1)), stale: 5 })(0);
  assert.deepEqual(
    dated.map(release => [release.version, release.published]),
    [
      ['v3', 3],
      ['v2', 2],
      ['v1', 1],
    ],
  );
});

test('tags: a repository with no tag that names a release is an error', async t => {
  api(t, { 'o/r/tags?per_page=100': [{ name: 'nightly' }] });
  await assert.rejects(tags('o/r', semverVersioning)(0), /No release tag in o\/r/);
});

test('newestTag: the newest stable tag with the prefix, pre-releases only on request', async t => {
  api(t, {
    'o/r/tags?per_page=100': ['common/v1.9.0', 'common/v1.10.0', 'common/v2.0.0-rc.1', 'v9.0.0', 'junk'].map(name => ({
      name,
    })),
  });
  assert.equal(await newestTag('o/r', { prefix: 'common/v' }), 'common/v1.10.0');
  assert.equal(await newestTag('o/r', { prefix: 'common/v', prerelease: true }), 'common/v2.0.0-rc.1');
  assert.equal(await newestTag('o/r'), 'v9.0.0');
  await assert.rejects(newestTag('o/r', { prefix: 'x/' }), /No release tag in o\/r/);
});

test('ordered: the tags that name a release, newest first', () => {
  assert.deepEqual(
    ordered(['v1.2.0', 'nightly', 'v1.10.0', 'v1.9.0'], semverVersioning).map(({ tag }) => tag),
    ['v1.10.0', 'v1.9.0', 'v1.2.0'],
  );
  assert.deepEqual(ordered([], numeric), []);
});

test('githubReleases: untilStable reads past `since` until a page has a stable release', async t => {
  const page = (kind: string, date: string) =>
    Array.from({ length: 100 }, (_, index) => ({
      tag_name: kind === 'tool' ? `tool-${index}` : `v1.${index}.0`,
      name: null,
      draft: false,
      prerelease: false,
      published_at: date,
    }));
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(url);
    return Response.json(
      url.endsWith('page=3') ? page('v', '2020-01-01T00:00:00Z') : page('tool', '2020-01-01T00:00:00Z'),
    );
  });
  const options = { versioning: semverVersioning, filter: (found: { tag_name: string }) => /^v/.test(found.tag_name) };
  const since = Date.parse('2025-01-01T00:00:00Z');
  assert.equal((await githubReleases('o/r', options)(since)).length, 0, 'stops at the first page, which is old');
  asked.length = 0;
  const found = await githubReleases('o/r', { ...options, untilStable: true })(since);
  assert.equal(found.length, 100);
  assert.equal(asked.length, 3, 'a page with a stable release is the last');
});

test('githubReleases: with nothing published since, the newest tag stands for a release', async t => {
  const release = (tag: string, date: string) => ({
    tag_name: tag,
    name: null,
    draft: false,
    prerelease: false,
    published_at: date,
  });
  api(t, {
    'o/r/releases?per_page=100&page=1': [release('v1', '2020-01-01T00:00:00Z')],
    'o/r/tags?per_page=100': [{ name: 'v2.1.0' }, { name: 'v2.0.0' }, { name: 'v3.0.0-rc.1' }],
  });
  const since = Date.parse('2025-01-01T00:00:00Z');
  assert.deepEqual(await githubReleases('o/r', { newestTag: {} })(since), [{ version: 'v2.1.0', prerelease: false }]);
  assert.equal((await githubReleases('o/r', { newestTag: {} })(0))[0].version, 'v1', 'a recent release is kept');
  assert.equal((await githubReleases('o/r')(since))[0].version, 'v1');
});

test('tagged: a repository of several things, told apart by the start of the tag', async t => {
  const release = (tag: string, date: string) => ({
    tag_name: tag,
    name: null,
    draft: false,
    prerelease: false,
    published_at: date,
  });
  api(t, {
    'o/r/releases?per_page=100&page=1': [
      release('chart-1.0.0', '2025-01-01T00:00:00Z'),
      release('tool-9.0.0', '2025-03-01T00:00:00Z'),
      release('chart-1.1.0', '2025-02-01T00:00:00Z'),
      release('chart-0.9.1', '2025-03-05T00:00:00Z'),
    ],
  });
  const { versions, release: named } = tagged('o/r', 'chart-');
  assert.deepEqual(
    (await versions(0)).map(({ version, ref }) => [version, ref]),
    [
      ['0.9.1', 'chart-0.9.1'],
      ['1.1.0', 'chart-1.1.0'],
      ['1.0.0', 'chart-1.0.0'],
    ],
    'by date, not by number',
  );
  assert.deepEqual(await named('chart-1.1.0'), { version: '1.1.0', prerelease: false, ref: 'chart-1.1.0' });
  assert.deepEqual(await named('1.1.0'), { version: '1.1.0', prerelease: false, ref: 'chart-1.1.0' });
});
