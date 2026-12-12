const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { bundle } = require('./bundle.cjs');
const read = async uri => Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.parse(uri))).toString('utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
exports.run = async function () {
  const output = process.env.SCHEMA_OUTPUT;
  if (!output) throw new Error('SCHEMA_OUTPUT is required');
  if (vscode.version !== process.env.VSCODE_VERSION) throw new Error(`Unexpected VS Code version: ${vscode.version}`);
  // Wait for core and built-in extension settings to register. Require the
  // complete exported schema set to stabilize across consecutive reads.
  let previous, result, lastError;
  for (let i = 0; i < 30; i++) {
    try {
      const candidate = await bundle(read);
      const user = candidate.get('user.schema.json').properties;
      for (const key of ['editor.fontSize', 'files.autoSave', 'git.enabled']) {
        if (!(key in user)) throw new Error(`Missing expected setting: ${key}`);
      }
      const serialized = JSON.stringify([...candidate]);
      if (serialized === previous) { result = candidate; break; }
      previous = serialized;
    } catch (error) { previous = undefined; lastError = error; }
    await sleep(2000);
  }
  if (!result) throw new Error('Schemas did not stabilize', { cause: lastError });
  await fs.mkdir(output, { recursive: true });
  for (const [name, schema] of result) {
    await fs.writeFile(path.join(output, name), JSON.stringify(schema, null, 2) + '\n');
  }
  await fs.writeFile(path.join(output, 'metadata.json'), JSON.stringify({ version: vscode.version, platform: process.platform, arch: process.arch, thirdPartyExtensions: false, source: `https://github.com/microsoft/vscode/tree/${vscode.version}`, files: [...result.keys()].sort() }, null, 2) + '\n');
  console.log(`Exported ${result.size} schemas for ${vscode.version}`);
};
