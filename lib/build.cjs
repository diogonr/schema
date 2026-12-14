// Generates the schemas of every upstream release that has no tag yet, into dist/APP/VERSION.
const fs = require('node:fs');
const path = require('node:path');
const { folder } = require('./catalog.cjs');
const { regressions } = require('./coverage.cjs');
const { git } = require('./git.cjs');
const { tagName } = require('./tag.cjs');
const ROOT = path.join(__dirname, '..');

const DIST = path.join(ROOT, 'dist');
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
  'pgbouncer',
  'temporal',
  'valkey',
  'freedesktop',
  'litellm',
  'clickhouse',
  'grafana',
  'caddy',
  '1password',
  '1password-secrets-injector',
  '1password-scim-bridge',
  '1password-operator',
];

// These download a whole IDE or editor, so only naming them builds them: CI downloads VS Code at most.
const MANUAL = ['goland', 'idea', 'zed'];

// GitHub releases published since `since`, newest first.
async function releases(repository, since) {
  const { github } = require('./schema.cjs');
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await github(`${repository}/releases?per_page=100&page=${page}`);
    out.push(...batch.filter(r => !r.draft && Date.parse(r.published_at) >= since));
    if (batch.length < 100 || Date.parse(batch.at(-1).published_at) < since) break;
  }
  return out;
}

// The declared generator of an app, from generate/APP.ts (see generator.ts), or undefined for one that is still a
// generate/APP.cjs `main` and `recent`.
function declared(app) {
  const file = path.join(ROOT, 'generate', `${folder(app)}.ts`);
  return fs.existsSync(file) ? require(file).default : undefined;
}

// [{ version, prerelease }] of one app. An app with nothing this month offers its newest release.
async function versions(app, since) {
  const generator = declared(app);
  if (generator) return require('./generator.ts').choose(generator, since);
  const { download, github, release } = require('./schema.cjs');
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
      goland: () => require('../generate/jetbrains.cjs').recent('GO', since),
      idea: () => require('../generate/jetbrains.cjs').recent('IIU', since),
      // Elsewhere than Linux, Zed exports from the installed app, whatever its version.
      zed: async () =>
        process.platform !== 'linux'
          ? [{ version: undefined, prerelease: false }]
          : (await fromGithub('zed-industries/zed')).map(({ version, prerelease }) => ({
              version: version.replace(/^v/, ''),
              prerelease,
            })),
      // The other apps' generators list their own versions.
    }[app] ?? (() => require(`../generate/${folder(app)}.cjs`).recent(since))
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
  for (const app of apps.length ? apps : APPS.filter(app => !MANUAL.includes(app))) {
    if (!APPS.includes(app)) throw new Error(`Unknown app: ${app}`);
    let found;
    let published;
    try {
      const file = path.join(ROOT, folder(app), 'metadata.json');
      published = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
      if (rebuild) {
        if (!published) continue;
        const { version, prerelease = false } = published;
        found = [{ version, prerelease }];
      } else found = await versions(app, since);
    } catch (error) {
      failed.push(`${app}: ${error.message}`);
      continue;
    }
    const generator = declared(app);
    for (const release of found) {
      const { version, prerelease } = release;
      if (!rebuild && version && tagged.has(tagName(app, version))) continue;
      const staging = path.join(DIST, app, '.staging');
      fs.rmSync(staging, { recursive: true, force: true });
      try {
        require('./schema.cjs').reset(app);
        if (generator) await require('./generator.ts').generate(generator, rebuild ? version : release, staging);
        else await require(`../generate/${folder(app)}.cjs`).main(version, staging);
        const file = path.join(staging, 'metadata.json');
        const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
        const worse = regressions(published?.coverage, metadata.coverage);
        if (worse.length) throw new Error(`Coverage fell: ${worse.join('; ')}`);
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

module.exports = { APPS, DIST, versions, build };
