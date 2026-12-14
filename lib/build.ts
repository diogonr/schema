// Generates the schemas of every upstream release that has no tag yet, into dist/APP/VERSION.
import fs from 'node:fs';
import path from 'node:path';
import { folder } from './catalog.ts';
import { regressions } from './coverage.ts';
import type { Generator } from './generator.ts';
import { git, load, ROOT } from './repo.ts';
import { tagName } from './tag.ts';
import type { Release } from './versions.ts';

export const DIST = path.join(ROOT, 'dist');
const DAYS = 31;
export const APPS = [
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

// The modules that need packages load when a build runs, so `publish.ts tag`, `index` and `verify` need none.
const upstream = () => import('./upstream.ts');
const versioning = () => import('./versions.ts');
const runner = () => import('./generator.ts');

// A generator still written as generate/APP.cjs.
interface Legacy {
  main(version: string | undefined, out: string): Promise<void>;
  recent?(since: number): Promise<Release[]>;
}

// An app's generator: declared in generate/APP.ts (see generator.ts), or a generate/APP.cjs `main` and `recent`.
async function generatorOf(app: string): Promise<{ declared: Generator } | { legacy: Legacy }> {
  const file = path.join(ROOT, 'generate', `${folder(app)}.ts`);
  if (fs.existsSync(file)) return { declared: (await import(file)).default };
  // `default` is `module.exports`: Node finds named exports only where they are assigned one by one, not for `module.exports = chart(...)`.
  return { legacy: (await import(path.join(ROOT, 'generate', `${folder(app)}.cjs`))).default };
}

// [{ version, prerelease }] of one app. An app with nothing this month offers its newest release.
export async function versions(app: string, since: number): Promise<Release[]> {
  const generator = await generatorOf(app);
  const { choose, githubReleases, newestTag } = await versioning();
  if ('declared' in generator) return choose(await generator.declared.versions(since), since, generator.declared.app);
  const { download, github } = await upstream();
  const fromGithub = async (
    repository: string,
    prerelease?: (r: { name: string | null; prerelease: boolean }) => boolean,
  ) =>
    (await githubReleases(repository, { filter: r => r.tag_name !== 'tip', prerelease })(since))
      .filter(r => (r.published ?? 0) >= since)
      .map(({ version, prerelease }) => ({ version, prerelease }));
  const jetbrains = async (code: string) => (await import('../generate/jetbrains.cjs')).default.recent(code, since);
  const special: Record<string, () => Promise<Release[]>> = {
    vscode: async () => {
      const insider = JSON.parse(
        await download('https://update.code.visualstudio.com/api/releases/insider?released=true'),
      )[0];
      return [...(await fromGithub('microsoft/vscode')), { version: insider, prerelease: true }];
    },
    chromium: async () => {
      const found: Release[] = [];
      for (const channel of ['stable', 'beta', 'dev']) {
        const url = `https://versionhistory.googleapis.com/v1/chrome/platforms/linux/channels/${channel}/versions/all/releases?pageSize=200&order_by=starttime%20desc`;
        const { releases } = JSON.parse(await download(url)) as {
          releases: { version: string; serving: { startTime: string } }[];
        };
        for (const { version, serving } of releases) {
          if (Date.parse(serving.startTime) >= since) found.push({ version, prerelease: channel !== 'stable' });
        }
      }
      return found;
    },
    // Nightly and Beta builds are releases whose name says so; the flag is not reliable.
    brave: () => fromGithub('brave/brave-browser', r => !r.name?.startsWith('Release')),
    ghostty: () => fromGithub('ghostty-org/ghostty'),
    topgrade: () => fromGithub('topgrade-rs/topgrade'),
    containers: async () => [
      {
        version: await newestTag('containers/container-libs', { prefix: 'common/v', prerelease: true }),
        prerelease: false,
      },
    ],
    goland: () => jetbrains('GO'),
    idea: () => jetbrains('IIU'),
    // Elsewhere than Linux, Zed exports from the installed app, whatever its version: none is asked for, and the export
    // says which it was.
    zed: async () =>
      process.platform !== 'linux'
        ? [{ version: '', prerelease: false }]
        : (await fromGithub('zed-industries/zed')).map(({ version, prerelease }) => ({
            version: version.replace(/^v/, ''),
            prerelease,
          })),
  };
  // The other apps' generators list their own versions.
  const recent = generator.legacy.recent;
  const list = await (special[app]?.() ?? recent?.(since) ?? []);
  if (!list.length) {
    const repository = ({ ghostty: 'ghostty-org/ghostty', topgrade: 'topgrade-rs/topgrade' } as Record<string, string>)[
      app
    ];
    if (repository) return [{ version: await newestTag(repository), prerelease: false }];
    if (app === 'brave')
      return [
        {
          version: (await github<{ tag_name: string }>('brave/brave-browser/releases/latest')).tag_name,
          prerelease: false,
        },
      ];
  }
  // One channel may repeat another's version; the stable entry wins.
  const unique = new Map<string, Release>();
  for (const entry of list) if (!unique.has(entry.version) || !entry.prerelease) unique.set(entry.version, entry);
  return [...unique.values()];
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function build(apps: string[], { rebuild = false } = {}): Promise<void> {
  const since = Date.now() - DAYS * 86_400_000;
  const tagged = new Set(git(['tag', '--list']).split('\n'));
  const failed: string[] = [];
  for (const app of apps.length ? apps : APPS.filter(app => !MANUAL.includes(app))) {
    if (!APPS.includes(app)) throw new Error(`Unknown app: ${app}`);
    let found: Release[];
    let published: { version: string; prerelease?: boolean; coverage?: Record<string, never> } | undefined;
    try {
      const file = path.join(ROOT, folder(app), 'metadata.json');
      published = fs.existsSync(file) ? load(file) : undefined;
      if (rebuild) {
        if (!published) continue;
        const { version, prerelease = false } = published;
        found = [{ version, prerelease }];
      } else found = await versions(app, since);
    } catch (error) {
      failed.push(`${app}: ${message(error)}`);
      continue;
    }
    const generator = await generatorOf(app);
    for (const release of found) {
      const { version, prerelease } = release;
      if (!rebuild && version && tagged.has(tagName(app, version))) continue;
      const staging = path.join(DIST, app, '.staging');
      fs.rmSync(staging, { recursive: true, force: true });
      try {
        (await upstream()).reset(app);
        if ('declared' in generator)
          await (await runner()).generate(generator.declared, rebuild ? version : release, staging);
        else await generator.legacy.main(version, staging);
        const file = path.join(staging, 'metadata.json');
        const metadata = load(file);
        const worse = regressions(published?.coverage, metadata.coverage);
        if (worse.length) throw new Error(`Coverage fell: ${worse.join('; ')}`);
        fs.writeFileSync(file, `${JSON.stringify({ ...metadata, prerelease }, null, 2)}\n`);
        const target = path.join(DIST, tagName(app, metadata.version));
        fs.rmSync(target, { recursive: true, force: true });
        fs.renameSync(staging, target);
      } catch (error) {
        failed.push(`${app} ${version}: ${message(error)}`);
        fs.rmSync(staging, { recursive: true, force: true });
      }
    }
  }
  if (failed.length) {
    console.error(`Failed:\n${failed.join('\n')}`);
    process.exitCode = 1;
  }
}
