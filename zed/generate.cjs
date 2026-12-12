// `node zed/generate.cjs` runs the installed Zed (ZED_BIN) with a throwaway profile, in which capture.cjs
// saves the schemas Zed serves. A window opens for a few seconds.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { write, metadata } = require('../lib/schema.cjs');

// Schema URL in Zed -> published name (the file each one describes).
const PUBLISHED = { settings: 'settings', project_settings: 'project-settings', keymap: 'keymap', tasks: 'tasks', debug_tasks: 'debug' };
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
    const schema = JSON.parse(fs.readFileSync(path.join(raw, encodeURIComponent(`zed://schemas/${url}`) + '.json'), 'utf8'));
    for (const definition of LOCAL) {
      if (schema.$defs?.[definition]) schema.$defs[definition] = { type: 'string' };
    }
    const prepared = prepare(schema);
    if (!Object.keys(prepared.properties || prepared.items || {}).length) throw new Error(`Empty Zed schema: ${url}`);
    files.push(...write(out, name, new Map([[name, prepared]])));
  }
  metadata(out, { version, platform: process.platform, thirdPartyExtensions: false, source: `https://github.com/zed-industries/zed/tree/v${version}`, files: files.sort() });
  return files;
}
async function main(_, out = path.join(__dirname, 'schemas')) {
  const zed = [process.env.ZED_BIN, path.join(os.homedir(), 'Applications/Zed.app/Contents/MacOS/zed'), '/Applications/Zed.app/Contents/MacOS/zed']
    .find(file => file && fs.existsSync(file));
  if (!zed) throw new Error("Set ZED_BIN to Zed's main executable");
  const version = execFileSync(path.join(path.dirname(zed), 'cli'), ['--version'], { encoding: 'utf8' }).match(/\d+\.\d+\.\d+/)[0];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zed-schema-'));
  const at = (...names) => path.join(work, ...names);
  let child;
  try {
    for (const directory of ['data/config', 'workspace', 'raw']) fs.mkdirSync(at(directory), { recursive: true });
    fs.writeFileSync(at('data/config/settings.json'), JSON.stringify({
      lsp: { 'json-language-server': { binary: { path: process.execPath, arguments: [path.join(__dirname, 'capture.cjs')] } } },
      session: { trust_all_worktrees: true }, auto_update: false, auto_install_extensions: { html: false },
      telemetry: { metrics: false, diagnostics: false },
    }));
    fs.writeFileSync(at('workspace/open.json'), '{}\n');
    child = spawn(zed, ['--user-data-dir', at('data'), at('workspace'), at('workspace/open.json')],
      { stdio: 'ignore', env: { ...process.env, SCHEMA_OUTPUT: at('raw') } });
    for (let i = 0; i < 60 && !fs.existsSync(at('raw/idle')); i++) await sleep(1000);
    if (!fs.existsSync(at('raw/idle'))) throw new Error('Zed served no schemas');
    await sleep(3000);
    console.log(`Zed ${version}: ${convert(at('raw'), out, version).length} schemas`);
  } finally {
    child?.kill();
    fs.rmSync(work, { recursive: true, force: true });
  }
}
module.exports = { convert, main };
if (require.main === module) main();
