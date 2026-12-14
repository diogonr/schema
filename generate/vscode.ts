// `node generate/vscode.ts [VERSION]` downloads that VS Code (the newest stable by default, `X.Y.Z-insider` too) and
// exports from it; Linux needs Xvfb. With VSCODE_BIN set to an installed VS Code's executable, exports from that
// instead. An extension runs inside VS Code and saves the schemas of its settings registry (see vscode/registry.ts).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';
import { cli, defineGenerator } from '../lib/generator.ts';
import { download } from '../lib/upstream.ts';
import { githubReleases, type Release } from '../lib/versions.ts';
import { PUBLISHED } from './vscode/registry.ts';

const REPOSITORY = 'microsoft/vscode';
const INSIDER = 'https://update.code.visualstudio.com/api/releases/insider?released=true';

// The installed VS Code that VSCODE_BIN names, whatever version it is.
function installed(): Release | undefined {
  if (!process.env.VSCODE_BIN) return;
  const version = execFileSync(process.env.VSCODE_CLI || 'code', ['--version'], { encoding: 'utf8' }).split('\n')[0];
  return { version, prerelease: false };
}

const generator = defineGenerator({
  app: 'vscode',
  repository: REPOSITORY,
  // The stable releases, and the newest Insiders build, which GitHub does not list.
  async versions(since) {
    const own = installed();
    if (own) return [own];
    const releases = await githubReleases(REPOSITORY, { filter: release => release.tag_name !== 'tip' })(since);
    const [insider] = JSON.parse(await download(INSIDER));
    return [...releases, { version: insider, prerelease: true, published: Date.now() }];
  },
  release: async version => installed() ?? { version, prerelease: false },
  // The Insiders build is of the tip of main.
  ref: release => (release.version.endsWith('-insider') ? 'main' : release.version),
  sources: {},
  async convert(_, { release, work }) {
    const at = (...names: string[]) => path.join(work, ...names);
    const executable =
      process.env.VSCODE_BIN ||
      (await downloadAndUnzipVSCode({ version: release.version, cachePath: at('download'), timeout: 600_000 }));
    fs.mkdirSync(at('workspace'));
    const extension = path.join(import.meta.dirname, 'vscode/extension');
    await runTests({
      vscodeExecutablePath: executable,
      extensionDevelopmentPath: extension,
      extensionTestsPath: path.join(extension, 'index.cjs'),
      launchArgs: [
        at('workspace'),
        `--user-data-dir=${at('user-data')}`,
        `--extensions-dir=${at('extensions')}`,
        '--disable-gpu',
      ],
      extensionTestsEnv: { VSCODE_VERSION: release.version, SCHEMA_OUTPUT: at('out') },
    });
    const read = (scope: string) => JSON.parse(fs.readFileSync(at('out', `${scope}.json`), 'utf8'));
    return {
      schemas: Object.fromEntries(PUBLISHED.map(scope => [scope, read(scope)])),
      details: { platform: process.platform, arch: process.arch, thirdPartyExtensions: false },
    };
  },
  expect: Object.fromEntries(PUBLISHED.map(scope => [scope, { keys: 100 }])),
  license: 'LICENSE.txt',
  source: ({ release }) => `https://github.com/${REPOSITORY}/tree/${release.version}`,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
