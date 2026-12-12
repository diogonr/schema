const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bundle, roots } = require('../extractor/bundle.cjs');
const internal = 'vscode://schemas/settings/resourceLanguage';
const data = Object.fromEntries(Array.from({ length: 105 }, (_, i) => [`setting.${i}`, { type: 'string' }]));
test('exports every scope, rewrites references recursively, and preserves default data', async () => {
  const files = await bundle(async uri => JSON.stringify(roots.has(uri) ? {
    type: 'object', $id: uri, properties: { ...data, '[javascript]': { $ref: internal + '#/definitions/example' }, example: { default: { $ref: internal } } }
  } : { definitions: { example: { type: 'object', properties: { cycle: { $ref: 'vscode://schemas/settings/user' } } } } }));
  assert.equal(files.size, 7);
  const user = files.get('user.schema.json');
  assert.equal(user.$id, undefined);
  assert.equal(user.properties.example.default.$ref, internal);
  const ref = user.properties['[javascript]'].$ref;
  const [name, fragment] = ref.split('#');
  assert.equal(fragment, '/definitions/example');
  assert.equal(files.get(name).definitions.example.properties.cycle.$ref, 'user.schema.json');
});
test('rejects incomplete schemas', async () => {
  await assert.rejects(bundle(async () => '{}'), /Incomplete/);
});
test('fails on unresolvable internal dependencies', async () => {
  await assert.rejects(bundle(async uri => {
    if (uri === internal) throw new Error('missing');
    return JSON.stringify({ properties: { ...data, example: { $ref: internal } } });
  }), /missing/);
});
