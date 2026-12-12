// `node publish.cjs build [APP…]` generates the schemas of every upstream release of the last month, pre-releases
// included, that has no `APP/VERSION` tag yet, into dist/APP/VERSION.
// `node publish.cjs tag [--push]` tags each one as a commit of its own holding only those files, and copies the newest
// stable one to APP/schemas. It runs nothing that was downloaded and needs no packages.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DIST = path.join(__dirname, 'dist');
const DAYS = 31;
const APPS = ['vscode', 'chromium', 'brave', 'ghostty', 'topgrade', 'containers', 'goland', 'idea', 'zed',
  'systemd', 'quadlet', 'sysctl', 'openssh', 'tmux', 'git', 'readline', 'sanoid', 'kde', 'mimir', 'apple',
  'macos', 'kitty', 'rabbitmq', 'neovim', 'firefox',
  'nats', 'postgres', 'temporal', 'valkey', 'freedesktop',
  'litellm', 'clickhouse', 'grafana'];

const git = (args, env) => execFileSync('git', args, { cwd: __dirname, encoding: 'utf8', env: { ...process.env, ...env } }).trim();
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
    (await releases(repository, since)).filter(r => r.tag_name !== 'tip').map(r => ({ version: r.tag_name, prerelease: prerelease(r) }));
  const list = await ({
    vscode: async () => {
      const insider = JSON.parse(await download('https://update.code.visualstudio.com/api/releases/insider?released=true'))[0];
      return [...await fromGithub('microsoft/vscode'), { version: insider, prerelease: true }];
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
    containers: async () => [{ version: await release('containers/container-libs', { prefix: 'common/v', prerelease: true }), prerelease: false }],
    goland: () => require('./jetbrains/generate.cjs').recent('GO', since),
    idea: () => require('./jetbrains/generate.cjs').recent('IIU', since),
    // Elsewhere than Linux, Zed exports from the installed app, whatever its version.
    zed: async () => process.platform !== 'linux' ? [{ version: undefined, prerelease: false }]
      : (await fromGithub('zed-industries/zed')).map(({ version, prerelease }) => ({ version: version.replace(/^v/, ''), prerelease })),
    // The other apps' generators list their own versions.
  }[app] ?? (() => require(`./${app}/generate.cjs`).recent(since)))();
  if (!list.length) {
    const repository = { ghostty: 'ghostty-org/ghostty', topgrade: 'topgrade-rs/topgrade' }[app];
    if (repository) return [{ version: await release(repository), prerelease: false }];
    if (app === 'brave') return [{ version: (await github('brave/brave-browser/releases/latest')).tag_name, prerelease: false }];
  }
  // One channel may repeat another's version; the stable entry wins.
  const unique = new Map();
  for (const entry of list) if (!unique.has(entry.version) || !entry.prerelease) unique.set(entry.version, entry);
  return [...unique.values()];
}

async function build(apps) {
  const since = Date.now() - DAYS * 86_400_000;
  const tagged = new Set(git(['tag', '--list']).split('\n'));
  const failed = [];
  for (const app of apps.length ? apps : APPS.filter(app => app !== 'zed' || process.platform === 'linux')) {
    if (!APPS.includes(app)) throw new Error(`Unknown app: ${app}`);
    let found;
    try { found = await versions(app, since); } catch (error) { failed.push(`${app}: ${error.message}`); continue; }
    for (const { version, prerelease } of found) {
      if (version && tagged.has(tagName(app, version))) continue;
      const staging = path.join(DIST, app, '.staging');
      fs.rmSync(staging, { recursive: true, force: true });
      try {
        await require(`./${app}/generate.cjs`).main(version, staging);
        const file = path.join(staging, 'metadata.json');
        const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, JSON.stringify({ ...metadata, prerelease }, null, 2) + '\n');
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
      if (!metadata.prerelease && (!latest || newer(metadata.version, latest.version))) latest = { version: metadata.version, directory };
      const name = `${app}/${version}`;
      if (tagged.has(name)) continue;
      // An index of its own, so the checkout and its branch are left alone.
      const env = { GIT_INDEX_FILE: index };
      run(['read-tree', '--empty'], env);
      run([`--work-tree=${directory}`, 'add', '--all', '--force'], env);
      const commit = run(['commit-tree', run(['write-tree'], env), '-m', `${app} ${metadata.version}`]);
      run(['tag', '--no-sign', name, commit]); // generated tags match CI's, whatever tag.gpgSign says
      made.push(name);
    }
    if (!latest) continue;
    const current = path.join(root, app, 'schemas');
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

module.exports = { tag, tagName, versions };
if (require.main === module) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'build') build(rest);
  else if (command === 'tag') tag({ push: rest.includes('--push') });
  else { console.error('Usage: node publish.cjs build [APP…] | tag [--push]'); process.exitCode = 2; }
}
