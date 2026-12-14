// `node generate/vscode.cjs [VERSION]` downloads that VS Code (stable by default, `X.Y.Z-insider` too) and exports
// from it; Linux needs Xvfb. With VSCODE_BIN set to an installed VS Code's executable, exports from that instead.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { downloadAndUnzipVSCode, runTests } = require('@vscode/test-electron');
const { download } = require('../lib/upstream.ts');

async function main(version, out = path.join(__dirname, '../vscode')) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-'));
  const at = (...names) => path.join(work, ...names);
  try {
    let executable = process.env.VSCODE_BIN;
    if (executable) {
      version = execFileSync(process.env.VSCODE_CLI || 'code', ['--version'], { encoding: 'utf8' }).split('\n')[0];
    } else {
      version ||= JSON.parse(
        await download('https://update.code.visualstudio.com/api/releases/stable?released=true'),
      )[0];
      executable = await downloadAndUnzipVSCode({ version, cachePath: at('download'), timeout: 600_000 });
    }
    fs.mkdirSync(at('workspace'));
    const extension = path.join(__dirname, 'vscode/extension');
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
      extensionTestsEnv: { VSCODE_VERSION: version, SCHEMA_OUTPUT: at('out') },
    });
    if (!fs.existsSync(at('out', 'metadata.json'))) throw new Error('VS Code wrote no schemas');
    const ref = version.endsWith('-insider') ? 'main' : version;
    fs.writeFileSync(
      at('out', 'UPSTREAM-LICENSE.txt'),
      await download(`https://raw.githubusercontent.com/microsoft/vscode/${ref}/LICENSE.txt`),
    );
    fs.rmSync(out, { recursive: true, force: true });
    fs.cpSync(at('out'), out, { recursive: true });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
module.exports = { main };
if (require.main === module) main(process.argv[2]);
