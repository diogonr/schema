// Runs inside VS Code: reads the settings registry's schemas and writes one file per scope.
// `vscode` is required inside `run`, so tests can load the rest without it.
const { createHash } = require('node:crypto');
const { write, metadata } = require('../../../lib/schema.cjs');

const PREFIX = 'vscode://schemas/';
const scopes = ['user', 'workspace', 'folder', 'default', 'profile', 'machine'];
const roots = new Map(scopes.map(scope => [`${PREFIX}settings/${scope}`, `${scope}.schema.json`]));
function filename(uri) {
  return roots.get(uri) || `dependency-${createHash('sha256').update(uri).digest('hex')}.schema.json`;
}
// Do not traverse example/default/enum data as if it were a schema. Only
// visit locations defined to hold schemas (plus VS Code's defaultSnippets is data).
function visit(schema, callback) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return;
  callback(schema);
  for (const key of ['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas', 'dependencies']) {
    for (const value of Object.values(schema[key] || {})) visit(value, callback);
  }
  for (const key of [
    'items',
    'additionalItems',
    'additionalProperties',
    'unevaluatedItems',
    'unevaluatedProperties',
    'contains',
    'propertyNames',
    'not',
    'if',
    'then',
    'else',
    'allOf',
    'anyOf',
    'oneOf',
    'prefixItems',
  ]) {
    const value = schema[key];
    if (Array.isArray(value)) value.forEach(x => visit(x, callback));
    else visit(value, callback);
  }
}
async function bundle(read) {
  const pending = new Set(roots.keys());
  const files = new Map();
  for (const uri of pending) {
    const schema = JSON.parse(await read(uri));
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error(`Not an object schema: ${uri}`);
    visit(schema, node => {
      for (const key of ['$ref', '$recursiveRef', '$dynamicRef']) {
        if (typeof node[key] !== 'string' || !node[key].startsWith('vscode:')) continue;
        const [target, ...fragment] = node[key].split('#');
        if (!target.startsWith(PREFIX)) throw new Error(`Unsupported internal reference: ${target}`);
        pending.add(target);
        node[key] = filename(target) + (fragment.length ? `#${fragment.join('#')}` : '');
      }
      for (const key of ['id', '$id']) {
        if (typeof node[key] === 'string' && node[key].startsWith('vscode:')) {
          if (node !== schema || node[key] !== uri)
            throw new Error(`Unsupported nested internal schema ID: ${node[key]}`);
          delete node[key]; // Relative refs now resolve against the published URL.
        }
      }
    });
    if (roots.has(uri)) {
      const count = Object.keys(schema.properties || {}).length;
      if (count < 100) throw new Error(`Incomplete ${uri}: ${count} settings`);
      if (schema.$id || schema.id) throw new Error(`Unexpected root ID in ${uri}; inspect base URI before publication`);
    }
    // VS Code generally uses draft-07-style schemas. Preserve any explicit dialect.
    schema.$schema ||= 'http://json-schema.org/draft-07/schema#';
    files.set(filename(uri), schema);
  }
  return files;
}

// These enums list what is installed in the exporting VS Code. An extension may add any other value,
// so the known ones stay as completions beside free text.
const INSTALLED =
  /^(editor\.defaultFormatter|workbench\.(colorTheme|preferred\w*ColorTheme|iconTheme|productIconTheme))$/;
function openInstalled(files) {
  for (const root of files.values()) {
    visit(root, node => {
      for (const [key, property] of Object.entries(node.properties || {})) {
        if (!INSTALLED.test(key)) continue;
        let target = property;
        if (typeof property.$ref === 'string') {
          const [name, pointer = ''] = property.$ref.split('#');
          target = pointer
            .split('/')
            .slice(1)
            .reduce((at, part) => at[part], name ? files.get(name) : root);
        }
        if (!target.enum) continue;
        const { type, enum: values, enumDescriptions, markdownEnumDescriptions, enumItemLabels } = target;
        const known = {
          enum: values,
          ...(enumDescriptions && { enumDescriptions }),
          ...(markdownEnumDescriptions && { markdownEnumDescriptions }),
          ...(enumItemLabels && { enumItemLabels }),
        };
        for (const keyword of Object.keys(known)) delete target[keyword];
        delete target.type;
        target.anyOf = [known, { type: type || (values.includes(null) ? ['string', 'null'] : 'string') }];
      }
    });
  }
  return files;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function run() {
  const vscode = require('vscode');
  const read = async uri => Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.parse(uri))).toString('utf8');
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
      if (serialized === previous) {
        result = candidate;
        break;
      }
      previous = serialized;
    } catch (error) {
      previous = undefined;
      lastError = error;
    }
    await sleep(2000);
  }
  if (!result) throw new Error('Schemas did not stabilize', { cause: lastError });
  openInstalled(result);
  // `default` repeats `user`, and `folder` repeats `workspace`.
  const files = ['user', 'workspace', 'profile', 'machine'].flatMap(scope =>
    write(output, scope, result, `${scope}.schema.json`),
  );
  metadata(output, {
    version: vscode.version,
    platform: process.platform,
    arch: process.arch,
    thirdPartyExtensions: false,
    source: `https://github.com/microsoft/vscode/tree/${vscode.version}`,
    files: files.sort(),
  });
  console.log(`Exported ${files.length} schemas for ${vscode.version}`);
}
module.exports = { activate() {}, run, bundle, openInstalled, roots, visit };
