// `node generate/zed.cjs [VERSION]` runs Zed with a throwaway profile, in which capture.cjs saves the schemas Zed
// serves. It takes the installed Zed (ZED_BIN), which ignores VERSION and opens a window for a few seconds. On Linux
// without ZED_BIN it downloads the release, which needs `tar` and a display (`xvfb-run -a`).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { createHash } = require('node:crypto');
const { metadata, write } = require('../lib/emit.ts');
const { github, save, download } = require('../lib/upstream.ts');

// Schema URL in Zed -> published name (the file each one describes).
const PUBLISHED = {
  settings: 'settings',
  project_settings: 'project-settings',
  keymap: 'keymap',
  tasks: 'tasks',
  debug_tasks: 'debug',
};
// Enums that list what this computer has installed. Any text is a valid value elsewhere.
const LOCAL = ['FontFamilyName', 'ThemeName', 'IconThemeName'];

function prepare(value) {
  if (Array.isArray(value)) return value.map(prepare);
  if (!value || typeof value !== 'object') return value;
  // A language server's own options come from that server, when it is installed: leave them open.
  if (typeof value.$ref === 'string' && value.$ref.startsWith('zed://schemas/settings/lsp/')) {
    const { $ref, ...rest } = value;
    return prepare(rest);
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, prepare(child)]));
}

function convert(raw, out, version) {
  const files = [];
  for (const [url, name] of Object.entries(PUBLISHED)) {
    const schema = JSON.parse(
      fs.readFileSync(path.join(raw, `${encodeURIComponent(`zed://schemas/${url}`)}.json`), 'utf8'),
    );
    for (const definition of LOCAL) {
      if (schema.$defs?.[definition]) schema.$defs[definition] = { type: 'string' };
    }
    const prepared = prepare(schema);
    if (!Object.keys(prepared.properties || prepared.items || {}).length) throw new Error(`Empty Zed schema: ${url}`);
    files.push(...write(out, name, new Map([[name, prepared]])));
  }
  metadata(out, {
    version,
    platform: process.platform,
    thirdPartyExtensions: false,
    source: `https://github.com/zed-industries/zed/tree/v${version}`,
    files: files.sort(),
  });
  return files;
}

// The Linux build of a release, checked against the digest GitHub records for it.
async function fetchZed(version, work) {
  const release = await github(`zed-industries/zed/releases/${version ? `tags/v${version}` : 'latest'}`);
  const asset = release.assets.find(asset => asset.name === 'zed-linux-x86_64.tar.gz');
  const archive = path.join(work, 'zed.tar.gz');
  await save(asset.browser_download_url, archive);
  if (`sha256:${createHash('sha256').update(fs.readFileSync(archive)).digest('hex')}` !== asset.digest)
    throw new Error('Zed checksum mismatch');
  execFileSync('tar', ['-xzf', archive, '-C', work]);
  const [app] = fs.readdirSync(work).filter(name => name.endsWith('.app'));
  return { zed: path.join(work, app, 'libexec/zed-editor'), version: release.tag_name.slice(1) };
}

async function main(wanted, out = path.join(__dirname, '../zed')) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zed-schema-'));
  const at = (...names) => path.join(work, ...names);
  let child;
  try {
    let zed = [
      process.env.ZED_BIN,
      path.join(os.homedir(), 'Applications/Zed.app/Contents/MacOS/zed'),
      '/Applications/Zed.app/Contents/MacOS/zed',
    ].find(file => file && fs.existsSync(file));
    let version;
    if (zed)
      version = execFileSync(path.join(path.dirname(zed), 'cli'), ['--version'], { encoding: 'utf8' }).match(
        /\d+\.\d+\.\d+/,
      )[0];
    else if (process.platform === 'linux') ({ zed, version } = await fetchZed(wanted, work));
    else throw new Error("Set ZED_BIN to Zed's main executable");
    for (const directory of ['data/config', 'workspace', 'raw']) fs.mkdirSync(at(directory), { recursive: true });
    fs.writeFileSync(
      at('data/config/settings.json'),
      JSON.stringify({
        lsp: {
          'json-language-server': {
            binary: { path: process.execPath, arguments: [path.join(__dirname, 'zed/capture.cjs')] },
          },
        },
        session: { trust_all_worktrees: true },
        auto_update: false,
        auto_install_extensions: { html: false },
        telemetry: { metrics: false, diagnostics: false },
      }),
    );
    fs.writeFileSync(at('workspace/open.json'), '{}\n');
    child = spawn(zed, ['--user-data-dir', at('data'), at('workspace'), at('workspace/open.json')], {
      stdio: 'ignore',
      env: {
        ...process.env,
        SCHEMA_OUTPUT: at('raw'),
        // A virtual display has no GPU.
        ...(process.platform === 'linux' && {
          ZED_ALLOW_EMULATED_GPU: '1',
          WINIT_UNIX_BACKEND: 'x11',
          WAYLAND_DISPLAY: '',
        }),
      },
    });
    for (let i = 0; i < 60 && !fs.existsSync(at('raw/idle')); i++) await sleep(1000);
    if (!fs.existsSync(at('raw/idle'))) throw new Error('Zed served no schemas');
    await sleep(3000);
    const count = convert(at('raw'), out, version).length;
    fs.writeFileSync(
      path.join(out, 'UPSTREAM-LICENSE.txt'),
      await download(`https://raw.githubusercontent.com/zed-industries/zed/v${version}/LICENSE-GPL`),
    );
    console.log(`Zed ${version}: ${count} schemas`);
  } finally {
    child?.kill();
    fs.rmSync(work, { recursive: true, force: true });
  }
}
module.exports = { convert, main };
if (require.main === module) main();
