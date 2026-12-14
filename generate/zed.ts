// `node generate/zed.ts [VERSION]` runs Zed with a throwaway profile, in which capture.ts saves the schemas Zed
// serves. It takes the installed Zed (ZED_BIN), whatever its version, and opens a window for a few seconds. On Linux
// without ZED_BIN it downloads the release, which needs `tar` and a display (`xvfb-run -a`).

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Schema } from '../lib/emit.ts';
import { type Context, cli, defineGenerator, type Output } from '../lib/generator.ts';
import { githubReleases } from '../lib/versions.ts';

const REPOSITORY = 'zed-industries/zed';
// Schema URL in Zed -> published name (the file each one describes).
const PUBLISHED: Record<string, string> = {
  settings: 'settings',
  project_settings: 'project-settings',
  keymap: 'keymap',
  tasks: 'tasks',
  debug_tasks: 'debug',
};
// Enums that list what this computer has installed. Any text is a valid value elsewhere.
const LOCAL = ['FontFamilyName', 'ThemeName', 'IconThemeName'];

// The schema without the references to language servers, whose options come from the server when it is installed:
// they stay open.
function prepare<T>(value: T): T {
  if (Array.isArray(value)) return value.map(prepare) as T;
  if (!value || typeof value !== 'object') return value;
  const object = value as Schema;
  if (typeof object.$ref === 'string' && object.$ref.startsWith('zed://schemas/settings/lsp/')) {
    const { $ref, ...rest } = object;
    return prepare(rest) as T;
  }
  return Object.fromEntries(Object.entries(object).map(([key, child]) => [key, prepare(child)])) as T;
}

// The schemas Zed served, which capture.ts saved in `raw`, by published name.
export function convert(raw: string): Record<string, Schema> {
  const schemas: Record<string, Schema> = {};
  for (const [url, name] of Object.entries(PUBLISHED)) {
    const schema = JSON.parse(
      fs.readFileSync(path.join(raw, `${encodeURIComponent(`zed://schemas/${url}`)}.json`), 'utf8'),
    );
    for (const definition of LOCAL) if (schema.$defs?.[definition]) schema.$defs[definition] = { type: 'string' };
    schemas[name] = prepare(schema);
  }
  return schemas;
}

const NEEDS_BINARY = "Set ZED_BIN to Zed's main executable";

// The installed Zed's executable: ZED_BIN, else the app of macOS.
const installed = (): string | undefined =>
  [
    process.env.ZED_BIN,
    path.join(os.homedir(), 'Applications/Zed.app/Contents/MacOS/zed'),
    '/Applications/Zed.app/Contents/MacOS/zed',
  ].find(file => file && fs.existsSync(file));

// The version of an installed Zed, as its command line tool says it.
const versionOf = (zed: string): string =>
  execFileSync(path.join(path.dirname(zed), 'cli'), ['--version'], { encoding: 'utf8' }).match(/\d+\.\d+\.\d+/)?.[0] ??
  '';

// The Linux build of a release, checked against the digest GitHub records for it.
async function fetchZed(version: string, { github, save, work }: Context): Promise<string> {
  const release = await github<{ assets: { name: string; browser_download_url: string; digest: string }[] }>(
    `${REPOSITORY}/releases/tags/v${version}`,
  );
  const asset = release.assets.find(asset => asset.name === 'zed-linux-x86_64.tar.gz');
  if (!asset) throw new Error(`No Linux build of Zed ${version}`);
  const archive = path.join(work, 'zed.tar.gz');
  await save(asset.browser_download_url, archive);
  if (`sha256:${createHash('sha256').update(fs.readFileSync(archive)).digest('hex')}` !== asset.digest)
    throw new Error('Zed checksum mismatch');
  execFileSync('tar', ['-xzf', archive, '-C', work]);
  const [app] = fs.readdirSync(work).filter(name => name.endsWith('.app'));
  return path.join(work, app, 'libexec/zed-editor');
}

// Runs `zed` until it has served its schemas, which capture.ts saves to `raw`.
async function serve(zed: string, work: string, raw: string): Promise<void> {
  const at = (...names: string[]) => path.join(work, ...names);
  for (const directory of ['data/config', 'workspace', 'raw']) fs.mkdirSync(at(directory), { recursive: true });
  fs.writeFileSync(
    at('data/config/settings.json'),
    JSON.stringify({
      lsp: {
        'json-language-server': {
          binary: { path: process.execPath, arguments: [path.join(import.meta.dirname, 'zed/capture.ts')] },
        },
      },
      session: { trust_all_worktrees: true },
      auto_update: false,
      auto_install_extensions: { html: false },
      telemetry: { metrics: false, diagnostics: false },
    }),
  );
  fs.writeFileSync(at('workspace/open.json'), '{}\n');
  const child = spawn(zed, ['--user-data-dir', at('data'), at('workspace'), at('workspace/open.json')], {
    stdio: 'ignore',
    env: {
      ...process.env,
      SCHEMA_OUTPUT: raw,
      // A virtual display has no GPU.
      ...(process.platform === 'linux' && {
        ZED_ALLOW_EMULATED_GPU: '1',
        WINIT_UNIX_BACKEND: 'x11',
        WAYLAND_DISPLAY: '',
      }),
    },
  });
  try {
    for (let i = 0; i < 60 && !fs.existsSync(path.join(raw, 'idle')); i++) await sleep(1000);
    if (!fs.existsSync(path.join(raw, 'idle'))) throw new Error('Zed served no schemas');
    await sleep(3000);
  } finally {
    child.kill();
  }
}

// A schema with nothing in it was not served.
const empty = ({ schemas }: Output): string[] =>
  Object.entries(schemas)
    .filter(([, schema]) => !Object.keys(schema.properties || schema.items || {}).length)
    .map(([name]) => `${name}: empty`);

const generator = defineGenerator({
  app: 'zed',
  repository: REPOSITORY,
  // An installed Zed is exported as it is, so its version is the release. Otherwise the releases on GitHub.
  async versions(since) {
    const zed = installed();
    if (zed) return [{ version: versionOf(zed), prerelease: false }];
    if (process.platform !== 'linux') throw new Error(NEEDS_BINARY);
    const releases = await githubReleases(REPOSITORY, { filter: release => release.tag_name !== 'tip' })(since);
    return releases.map(release => ({ ...release, version: release.version.replace(/^v/, '') }));
  },
  release: async version => {
    const zed = installed();
    return { version: zed ? versionOf(zed) : version, prerelease: false };
  },
  ref: release => `v${release.version}`,
  sources: {},
  async convert(_, context) {
    const zed = installed() ?? (await fetchZed(context.release.version, context));
    const raw = path.join(context.work, 'raw');
    await serve(zed, context.work, raw);
    return { schemas: convert(raw), details: { platform: process.platform, thirdPartyExtensions: false } };
  },
  expect: empty,
  license: 'LICENSE-GPL',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
