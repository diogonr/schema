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

// [{ version, prerelease }] of one app: those released this month, else its newest stable release.
export async function versions(app: string, since: number): Promise<Release[]> {
  const generator = await generatorOf(app);
  const { choose } = await versioning();
  if ('declared' in generator) return choose(await generator.declared.versions(since), since, generator.declared.app);
  // A legacy generator's `recent` already chose.
  return (await generator.legacy.recent?.(since)) ?? [];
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
