// `node publish.cjs build [APP…]` generates the schemas of every upstream release of the last month, pre-releases
// included, that has no `APP/VERSION` tag yet, into dist/APP/VERSION.
// `--rebuild` generates the versions the app folders hold again, whether they are tagged or not.
// `node publish.cjs tag [--push]` tags each one as a commit of its own holding only those files, and copies the newest
// stable one to the app's folder. A tag is never moved: a version generated differently gets `APP/VERSION-r2`, then `-r3`.
// `node publish.cjs index` writes index.json and catalog.json; `verify [REV]` downloads what was indexed since REV.
// It runs nothing that was downloaded and needs no packages.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { published } = require('./lib/corpus.cjs');
const { APPS: CATALOG, RAW, describe, catalog, folder } = require('./lib/catalog.cjs');
const releases_ = require('./lib/index.cjs');
const { diff } = require('./lib/diff.cjs');

const DIST = path.join(__dirname, 'dist');
const DAYS = 31;
const APPS = [
  'vscode',
  'chromium',
  'brave',
  'ghostty',
  'topgrade',
  'containers',
  'goland',
  'idea',
  'zed',
  'systemd',
  'quadlet',
  'sysctl',
  'openssh',
  'tmux',
  'git',
  'readline',
  'sanoid',
  'kde',
  'mimir',
  'apple',
  'macos',
  'kitty',
  'rabbitmq',
  'neovim',
  'firefox',
  'nats',
  'postgres',
  'temporal',
  'valkey',
  'freedesktop',
  'litellm',
  'clickhouse',
  'grafana',
  'jetstream',
];

const git = (args, env) =>
  execFileSync('git', args, {
    cwd: __dirname,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    env: { ...process.env, ...env },
  }).trim();
const tagName = (app, version) => `${app}/${version.replace(/^.*\//, '')}`;
const newer = (a, b) => a.localeCompare(b, undefined, { numeric: true }) > 0;

// GitHub releases published since `since`, newest first.
async function releases(repository, since) {
  const { github } = require('./lib/schema.cjs');
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await github(`${repository}/releases?per_page=100&page=${page}`);
    out.push(...batch.filter(r => !r.draft && Date.parse(r.published_at) >= since));
    if (batch.length < 100 || Date.parse(batch.at(-1).published_at) < since) break;
  }
  return out;
}

// [{ version, prerelease }] of one app. An app with nothing this month offers its newest release.
async function versions(app, since) {
  const { download, github, release } = require('./lib/schema.cjs');
  const fromGithub = async (repository, prerelease = r => r.prerelease) =>
    (await releases(repository, since))
      .filter(r => r.tag_name !== 'tip')
      .map(r => ({ version: r.tag_name, prerelease: prerelease(r) }));
  const list = await (
    {
      vscode: async () => {
        const insider = JSON.parse(
          await download('https://update.code.visualstudio.com/api/releases/insider?released=true'),
        )[0];
        return [...(await fromGithub('microsoft/vscode')), { version: insider, prerelease: true }];
      },
      chromium: async () => {
        const found = [];
        for (const channel of ['stable', 'beta', 'dev']) {
          const url = `https://versionhistory.googleapis.com/v1/chrome/platforms/linux/channels/${channel}/versions/all/releases?pageSize=200&order_by=starttime%20desc`;
          for (const { version, serving } of JSON.parse(await download(url)).releases) {
            if (Date.parse(serving.startTime) >= since) found.push({ version, prerelease: channel !== 'stable' });
          }
        }
        return found;
      },
      // Nightly and Beta builds are releases whose name says so; the flag is not reliable.
      brave: () => fromGithub('brave/brave-browser', r => !r.name.startsWith('Release')),
      ghostty: () => fromGithub('ghostty-org/ghostty'),
      topgrade: () => fromGithub('topgrade-rs/topgrade'),
      containers: async () => [
        {
          version: await release('containers/container-libs', { prefix: 'common/v', prerelease: true }),
          prerelease: false,
        },
      ],
      goland: () => require('./generate/jetbrains.cjs').recent('GO', since),
      idea: () => require('./generate/jetbrains.cjs').recent('IIU', since),
      // Elsewhere than Linux, Zed exports from the installed app, whatever its version.
      zed: async () =>
        process.platform !== 'linux'
          ? [{ version: undefined, prerelease: false }]
          : (await fromGithub('zed-industries/zed')).map(({ version, prerelease }) => ({
              version: version.replace(/^v/, ''),
              prerelease,
            })),
      // The other apps' generators list their own versions.
    }[app] ?? (() => require(`./generate/${folder(app)}.cjs`).recent(since))
  )();
  if (!list.length) {
    const repository = { ghostty: 'ghostty-org/ghostty', topgrade: 'topgrade-rs/topgrade' }[app];
    if (repository) return [{ version: await release(repository), prerelease: false }];
    if (app === 'brave')
      return [{ version: (await github('brave/brave-browser/releases/latest')).tag_name, prerelease: false }];
  }
  // One channel may repeat another's version; the stable entry wins.
  const unique = new Map();
  for (const entry of list) if (!unique.has(entry.version) || !entry.prerelease) unique.set(entry.version, entry);
  return [...unique.values()];
}

async function build(apps, { rebuild = false } = {}) {
  const since = Date.now() - DAYS * 86_400_000;
  const tagged = new Set(git(['tag', '--list']).split('\n'));
  const failed = [];
  for (const app of apps.length ? apps : APPS.filter(app => app !== 'zed' || process.platform === 'linux')) {
    if (!APPS.includes(app)) throw new Error(`Unknown app: ${app}`);
    let found;
    try {
      const file = path.join(__dirname, folder(app), 'metadata.json');
      if (rebuild) {
        if (!fs.existsSync(file)) continue;
        const { version, prerelease = false } = JSON.parse(fs.readFileSync(file, 'utf8'));
        found = [{ version, prerelease }];
      } else found = await versions(app, since);
    } catch (error) {
      failed.push(`${app}: ${error.message}`);
      continue;
    }
    for (const { version, prerelease } of found) {
      if (!rebuild && version && tagged.has(tagName(app, version))) continue;
      const staging = path.join(DIST, app, '.staging');
      fs.rmSync(staging, { recursive: true, force: true });
      try {
        require('./lib/schema.cjs').reset();
        await require(`./generate/${folder(app)}.cjs`).main(version, staging);
        const file = path.join(staging, 'metadata.json');
        const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, `${JSON.stringify({ ...metadata, prerelease }, null, 2)}\n`);
        const target = path.join(DIST, tagName(app, metadata.version));
        fs.rmSync(target, { recursive: true, force: true });
        fs.renameSync(staging, target);
      } catch (error) {
        failed.push(`${app} ${version}: ${error.message}`);
        fs.rmSync(staging, { recursive: true, force: true });
      }
    }
  }
  if (failed.length) {
    console.error(`Failed:\n${failed.join('\n')}`);
    process.exitCode = 1;
  }
}

const SCHEMA = /\.schema\.json$/;
const load = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const unnamed = ({ $id, ...schema }) => schema;
const schemaFiles = directory =>
  fs
    .readdirSync(directory)
    .filter(file => SCHEMA.test(file))
    .sort();

// Whether a tag holds the schemas of `directory`, their `$id` aside.
function holds(tag, directory, run) {
  const files = schemaFiles(directory);
  const tagged = run(['ls-tree', '--name-only', tag])
    .split('\n')
    .filter(file => SCHEMA.test(file))
    .sort();
  return (
    files.join() === tagged.join() &&
    files.every(file =>
      isDeepStrictEqual(
        unnamed(JSON.parse(run(['show', `${tag}:${file}`]))),
        unnamed(load(path.join(directory, file))),
      ),
    )
  );
}

// changes.json against the newest tag of an older version, with sizes that grew by a quarter and more than 4 KB.
function changes(app, version, tags, directory, run) {
  const older = [...tags]
    .filter(tag => tag.startsWith(`${app}/`))
    .map(tag => ({ tag, ...releases_.parseTag(tag, tags) }))
    .filter(release => releases_.order(release.version, version) < 0)
    .sort((a, b) => releases_.order(a.version, b.version) || a.revision - b.revision)
    .at(-1);
  if (!older) return;
  const before = new Set(
    run(['ls-tree', '--name-only', older.tag])
      .split('\n')
      .filter(file => SCHEMA.test(file)),
  );
  const out = { previous: older.tag, schemas: {}, grown: [] };
  for (const file of schemaFiles(directory)) {
    if (!before.delete(file)) continue;
    const text = run(['show', `${older.tag}:${file}`]);
    const size = fs.statSync(path.join(directory, file)).size;
    if (size - text.length > Math.max(4096, text.length / 4))
      out.grown.push({ file, before: text.length, after: size });
    if (/^[^.]+\.schema\.json$/.test(file))
      out.schemas[file] = diff(JSON.parse(text), load(path.join(directory, file)));
  }
  out.removedSchemas = [...before].sort();
  for (const { file, before, after } of out.grown)
    console.warn(`${app} ${version}: ${file} grew from ${before} to ${after} bytes`);
  return out;
}

// Names the release in each schema and in metadata.json.
function stamp(app, tag, directory) {
  for (const file of schemaFiles(directory)) {
    const { $id, ...schema } = load(path.join(directory, file));
    fs.writeFileSync(
      path.join(directory, file),
      `${JSON.stringify({ $id: `${RAW}refs/tags/${tag}/${file}`, ...schema })}\n`,
    );
  }
  const names = [...new Set(schemaFiles(directory).map(file => file.split('.')[0]))];
  const file = path.join(directory, 'metadata.json');
  const read = load(file);
  const metadata = {
    ...read,
    app,
    generator: { ...read.generator, method: CATALOG[app].method },
    ...(names.length && { schemas: Object.fromEntries(names.map(name => [name, describe(app, name)])) }),
  };
  fs.writeFileSync(file, `${JSON.stringify(metadata, null, 2)}\n`);
}

// `run` is git, replaceable in tests.
function tag({ push = false, dist = DIST, root = __dirname, run = git } = {}) {
  const tagged = new Set(run(['tag', '--list']).split('\n'));
  const made = [];
  const index = path.join(os.tmpdir(), `schema-index-${process.pid}`);
  for (const app of fs.existsSync(dist) ? fs.readdirSync(dist) : []) {
    let latest;
    for (const version of fs.readdirSync(path.join(dist, app)).filter(name => !name.startsWith('.'))) {
      const directory = path.join(dist, app, version);
      const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'metadata.json'), 'utf8'));
      let name = `${app}/${version}`;
      let same = false;
      for (let revision = 2; tagged.has(name) && !(same = holds(name, directory, run)); revision++)
        name = `${app}/${version}-r${revision}`;
      if (!metadata.prerelease && (!latest || newer(metadata.version, latest.version)))
        latest = { version: metadata.version, directory, same };
      if (same) continue;
      stamp(app, name, directory);
      const report = changes(app, version, tagged, directory, run);
      if (report) fs.writeFileSync(path.join(directory, 'changes.json'), `${JSON.stringify(report)}\n`);
      // An index of its own, so the checkout and its branch are left alone.
      const env = { GIT_INDEX_FILE: index };
      run(['read-tree', '--empty'], env);
      run([`--work-tree=${directory}`, 'add', '--all', '--force'], env);
      const commit = run(['commit-tree', run(['write-tree'], env), '-m', `${app} ${metadata.version}`]);
      run(['tag', '--no-sign', name, commit]); // generated tags match CI's, whatever tag.gpgSign says
      made.push(name);
    }
    // What a tag already holds is left as main has it.
    if (!latest || latest.same) continue;
    const current = path.join(root, folder(app));
    const file = path.join(current, 'metadata.json');
    if (fs.existsSync(file) && newer(JSON.parse(fs.readFileSync(file, 'utf8')).version, latest.version)) continue;
    fs.rmSync(current, { recursive: true, force: true });
    fs.cpSync(latest.directory, current, { recursive: true });
  }
  fs.rmSync(index, { force: true });
  if (push && made.length) run(['push', 'origin', ...made.map(name => `refs/tags/${name}`)]);
  console.log(`${made.length} new tags`);
  return made;
}

// Writes an app's versions.json, every tagged version newest first, and names it in metadata.json.
function listVersions(app, entries, root) {
  const file = path.join(root, folder(app), 'metadata.json');
  const metadata = load(file);
  const found = new Map();
  for (const { version, revision, prerelease, url } of entries.filter(entry => entry.app === app)) {
    const base = url.slice(0, url.lastIndexOf('/') + 1);
    found.set(`${version} ${revision}`, { version, revision, prerelease, url: base });
  }
  // The version the folder holds may be older than any tag.
  if (![...found.values()].some(entry => entry.version === metadata.version.replace(/^.*\//, ''))) {
    const { version, prerelease = false } = metadata;
    found.set(version, { version: version.replace(/^.*\//, ''), prerelease, url: `${RAW}main/${folder(app)}/` });
  }
  const versions = [...found.values()].sort(
    (a, b) => releases_.order(b.version, a.version) || (b.revision ?? 0) - (a.revision ?? 0),
  );
  const list = { $schema: `${RAW}main/versions.schema.json`, versions };
  fs.writeFileSync(path.join(root, folder(app), 'versions.json'), `${JSON.stringify(list, null, 2)}\n`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({ ...metadata, versions: `${RAW}main/${folder(app)}/versions.json` }, null, 2)}\n`,
  );
}

function writeIndex(root = __dirname) {
  const file = path.join(root, 'index.json');
  const entries = releases_.index(root);
  if (fs.existsSync(file)) releases_.preserved(load(file).files, entries);
  fs.writeFileSync(file, releases_.serialize(entries));
  const current = published(root).map(({ app, name }) => ({ app, name }));
  fs.writeFileSync(path.join(root, 'catalog.json'), `${JSON.stringify(catalog(current, entries), null, 2)}\n`);
  for (const app of new Set(current.map(entry => entry.app))) listVersions(app, entries, root);
  console.log(`${entries.length} files indexed, ${current.length} schemas in the catalog`);
}

// The files indexed since `rev`, or all of them, and every current URL of the catalog.
async function verify(rev, root = __dirname) {
  const { files } = load(path.join(root, 'index.json'));
  let known = new Set();
  if (rev) {
    let before = '{"files":[]}';
    try {
      before = git(['show', `${rev}:index.json`]);
    } catch {
      /* none yet: everything is new */
    }
    known = new Set(JSON.parse(before).files.map(entry => entry.url));
  }
  // Read at this commit: a CDN serves what `main` was for some minutes after a push.
  const head = git(['rev-parse', 'HEAD']);
  const current = load(path.join(root, 'catalog.json'))
    .schemas.map(({ url }) => url.slice(`${RAW}main/`.length))
    .map(file => ({ url: `${RAW}${head}/${file}`, size: fs.statSync(path.join(root, file)).size }));
  const fresh = files.filter(entry => !known.has(entry.url));
  await releases_.verify([...fresh, ...current]);
  console.log(`Verified ${fresh.length} release files and ${current.length} current schemas`);
}

module.exports = { tag, tagName, versions, writeIndex, verify, changes, holds, stamp };
if (require.main === module) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'build')
    build(
      rest.filter(arg => arg !== '--rebuild'),
      { rebuild: rest.includes('--rebuild') },
    );
  else if (command === 'index') writeIndex();
  else if (command === 'verify') verify(rest[0]);
  else if (command === 'tag') tag({ push: rest.includes('--push') });
  else {
    console.error('Usage: node publish.cjs build [--rebuild] [APP…] | tag [--push] | index | verify [REV]');
    process.exitCode = 2;
  }
}
