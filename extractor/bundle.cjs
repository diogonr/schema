const { createHash } = require('node:crypto');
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
  for (const key of ['items', 'additionalItems', 'additionalProperties', 'unevaluatedItems', 'unevaluatedProperties', 'contains', 'propertyNames', 'not', 'if', 'then', 'else', 'allOf', 'anyOf', 'oneOf', 'prefixItems']) {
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
        node[key] = filename(target) + (fragment.length ? '#' + fragment.join('#') : '');
      }
      for (const key of ['id', '$id']) {
        if (typeof node[key] === 'string' && node[key].startsWith('vscode:')) {
          if (node !== schema || node[key] !== uri) throw new Error(`Unsupported nested internal schema ID: ${node[key]}`);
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
module.exports = { bundle, roots, visit };
