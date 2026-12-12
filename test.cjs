const { test } = require('node:test');
const assert = require('node:assert/strict');
const { minimize, fold } = require('./lib/minimize.cjs');
const { bundle, openInstalled, roots } = require('./vscode/extension/index.cjs');
const ghostty = require('./ghostty/generate.cjs');
const topgrade = require('./topgrade/generate.cjs');
const containers = require('./containers/generate.cjs');
const chromium = require('./chromium/generate.cjs');
const { tag, tagName } = require('./publish.cjs');
const jetbrains = require('./jetbrains/generate.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Ajv = require('ajv');
const Ajv2019 = require('ajv/dist/2019');

const long = { type: 'object', properties: { alpha: { type: 'string', description: 'a fairly long description of alpha' } } };
const documents = new Map([
  ['root.json', { type: 'object', properties: {
    b: { $ref: 'dep.json#/definitions/long', section: 'x', markdownDescription: '**b**', description: 'b' },
    a: long,
    scope: { type: 'string', default: { section: 'data, not a keyword' } },
  } }],
  ['dep.json', { definitions: { long, unused: { type: 'null' } } }],
]);

test('minimize: shares repeated subschemas in one self-contained document', () => {
  const out = minimize(documents, 'root.json');
  assert.deepEqual(Object.keys(out.properties), ['a', 'b', 'scope']);
  assert.deepEqual(Object.keys(out.definitions), ['0']);
  assert.deepEqual(out.properties.a, { $ref: '#/definitions/0' });
  assert.deepEqual(out.properties.b, { allOf: [{ $ref: '#/definitions/0' }], description: '**b**' });
  assert.deepEqual(out.properties.scope.default, { section: 'data, not a keyword' });
});
test('minimize: leaves documentation out on request', () => {
  assert.doesNotMatch(JSON.stringify(minimize(documents, 'root.json', { docs: false })), /description|default/);
});
test('minimize: drops repeated enum values with their descriptions', () => {
  const out = minimize(new Map([['r.json', { enum: ['a', 'b', 'a'], enumDescriptions: ['1', '2', '3'] }]]), 'r.json');
  assert.deepEqual([out.enum, out.enumDescriptions], [['a', 'b'], ['1', '2']]);
});
test('minimize: writes an empty enum as matching nothing', () => {
  const out = minimize(new Map([['r.json', { items: { enum: [] } }]]), 'r.json');
  assert.deepEqual(out.items, { not: {} });
});
test('minimize: keeps cycles as references', () => {
  const out = minimize(new Map([['r.json', { properties: { self: { $ref: 'r.json' } } }]]), 'r.json');
  assert.deepEqual(out.properties.self, { $ref: '#' });
  const inner = minimize(new Map([['r.json', { properties: { n: { $ref: '#/definitions/n' } }, definitions: { n: { items: { $ref: '#/definitions/n' } } } }]]), 'r.json');
  assert.equal(inner.definitions[inner.properties.n.$ref.split('/').pop()].items.$ref, inner.properties.n.$ref);
});
test('minimize: folds value-only branches, but not overlapping oneOf ones', () => {
  assert.deepEqual(fold([{ const: 'a' }, { enum: ['b'] }], false), [{ enum: ['a', 'b'] }]);
  assert.equal(fold([{ enum: [1, 2] }, { enum: [2] }], true).length, 2);
  assert.equal(fold([{ const: 'a', description: 'x' }, { const: 'b' }], false).length, 2);
});

const internal = 'vscode://schemas/settings/resourceLanguage';
const data = Object.fromEntries(Array.from({ length: 105 }, (_, i) => [`setting.${i}`, { type: 'string' }]));
test('vscode: bundles every scope, rewrites references, and preserves default data', async () => {
  const files = await bundle(async uri => JSON.stringify(roots.has(uri) ? {
    type: 'object', $id: uri, properties: { ...data, '[javascript]': { $ref: internal + '#/definitions/example' }, example: { default: { $ref: internal } } }
  } : { definitions: { example: { type: 'object', properties: { cycle: { $ref: 'vscode://schemas/settings/user' } } } } }));
  assert.equal(files.size, 7);
  const user = files.get('user.schema.json');
  assert.equal(user.$id, undefined);
  assert.equal(user.properties.example.default.$ref, internal);
  const [name, fragment] = user.properties['[javascript]'].$ref.split('#');
  assert.equal(fragment, '/definitions/example');
  assert.equal(files.get(name).definitions.example.properties.cycle.$ref, 'user.schema.json');
});
test('vscode: rejects incomplete schemas and unresolvable dependencies', async () => {
  await assert.rejects(bundle(async () => '{}'), /Incomplete/);
  await assert.rejects(bundle(async uri => {
    if (uri === internal) throw new Error('missing');
    return JSON.stringify({ properties: { ...data, example: { $ref: internal } } });
  }), /missing/);
});
test('vscode: lets installed-extension enums take other values', () => {
  const files = openInstalled(new Map([['user.schema.json', { properties: { 'editor.defaultFormatter': { $ref: '#/$defs/f' } },
    $defs: { f: { type: ['string', 'null'], enum: [null, 'a'] } } }]]));
  assert.deepEqual(files.get('user.schema.json').$defs.f, { anyOf: [{ enum: [null, 'a'] }, { type: ['string', 'null'] }] });
});

test('ghostty: reads options, enums and renamed keys from Config.zig', () => {
  const { properties } = ghostty.convert(`/// Size.
/// In points.
@"font-size": f32 = 13,
style: Style = .block,
limit: ?u32 = null,
pub const Style = enum {
    block,
    @"two-words",
};
    .{ "old-size", cli.compatibilityRenamed(Config, "font-size") },
`);
  assert.deepEqual(properties['font-size'], { type: 'number', description: 'Size.\nIn points.', default: 13 });
  assert.deepEqual(properties.style, { type: 'string', enum: ['block', 'two-words'], default: 'block' });
  assert.equal(properties.limit.type, 'integer');
  assert.equal(properties['old-size'].deprecated, true);
});
test('topgrade: reads tables from serde structs', () => {
  const { definitions } = topgrade.convert(`#[derive(Deserialize)]
pub struct ConfigFile {
    misc: Option<Misc>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Misc {
    /// Which to skip.
    disable: Option<Vec<Step>>,
}
`, `#[serde(rename_all = "snake_case")]
pub enum Step {
    AM,
    AndroidStudio,
}
`);
  assert.deepEqual(definitions.Step.enum, ['a_m', 'android_studio']);
  assert.equal(definitions.Misc.additionalProperties, false);
  assert.equal(definitions.Misc.properties.disable.description, 'Which to skip.');
});
test('containers: reads commented options from an annotated TOML file', () => {
  const { properties } = containers.convert(`[engine]
# Capabilities.
#
#caps = [
#  "CHOWN",
#]
#retry = 3

#[engine.runtimes]
#crun = ["/usr/bin/crun"]
`, 'x');
  assert.deepEqual(properties.engine.properties.caps, { type: 'array', items: { type: 'string' }, description: 'Capabilities.' });
  assert.equal(properties.engine.properties.retry.type, 'integer');
  assert.equal(properties.engine.properties.runtimes.properties.crun.type, 'array');
});
test('chromium: keeps desktop policies, resolves named schemas and strips placeholders', () => {
  const on = { supported_on: ['chrome.*:8-'], caption: 'C', desc: '<ph name="PRODUCT_NAME">$1<ex>Google Chrome</ex></ph> opens.' };
  const { properties, definitions } = chromium.convert({
    Mode: { ...on, schema: { type: 'integer', enum: [1] }, items: [{ value: 1, caption: 'One' }] },
    List: { ...on, schema: { type: 'array', items: { $ref: 'Url' } } },
    Gone: { ...on, supported_on: ['chrome.*:8-90'], schema: { type: 'string' } },
    Phone: { ...on, supported_on: ['android:8-'], schema: { type: 'string' } },
  }, { Url: { type: 'string' } }, 't');
  assert.deepEqual(Object.keys(properties), ['List', 'Mode', '3rdparty']);
  assert.equal(properties.Mode.description, 'opens.');
  assert.deepEqual(properties.Mode.enumDescriptions, ['One']);
  assert.deepEqual(definitions.Url, { type: 'string' });
});
test('publish: tags each new version on its own and keeps the newest stable one current', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
  const dist = path.join(root, 'dist');
  for (const [version, prerelease] of [['v1.9.0', false], ['v1.10.0', false], ['v1.11.0', true], ['v1.8.0', false]]) {
    fs.mkdirSync(path.join(dist, 'brave', version), { recursive: true });
    fs.writeFileSync(path.join(dist, 'brave', version, 'metadata.json'), JSON.stringify({ version, prerelease }));
  }
  const commands = [];
  const run = args => { commands.push(args.join(' ')); return args[0] === 'tag' && args[1] === '--list' ? 'brave/v1.8.0' : 'abc'; };
  const made = tag({ dist, root, run, push: true });
  assert.deepEqual(made.sort(), ['brave/v1.10.0', 'brave/v1.11.0', 'brave/v1.9.0']);
  assert.match(commands.at(-1), /^push origin refs\/tags\/brave\//);
  assert.ok(!commands.some(command => /^(commit|checkout|add) /.test(command)), 'the branch is not touched');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'brave/schemas/metadata.json'))).version, 'v1.10.0');
  assert.equal(tagName('containers', 'common/v0.70.0'), 'containers/v0.70.0');
  fs.rmSync(root, { recursive: true, force: true });
});
test('every published schema is valid against its metaschema', () => {
  const files = fs.globSync('*/schemas/*.schema.json', { cwd: __dirname });
  assert.ok(files.length >= 20);
  for (const file of files) {
    const schema = JSON.parse(fs.readFileSync(path.join(__dirname, file), 'utf8'));
    const ajv = new (schema.$schema.includes('2019-09') ? Ajv2019 : Ajv)({ strict: false });
    assert.ok(ajv.validateSchema(schema), `${file}: ${ajv.errorsText()}`);
  }
});
test('jetbrains: types registry keys and settings from their defaults', () => {
  const out = jetbrains.convert({
    registry: new Map([['a.limit', '100'], ['a.limit.description', 'Max'], ['a.mode', '[x|y*]']]),
    keys: [{ key: 'b.on', defaultValue: 'false' }],
    settings: [{ id: 's', default: 'ONE', enumClass: 'E' }],
    messages: new Map([['advanced.setting.s', 'Label']]),
  });
  assert.deepEqual(out.registry.properties['a.limit'], { type: 'integer', default: 100, description: 'Max' });
  assert.deepEqual(out.registry.properties['a.mode'], { type: 'string', enum: ['x', 'y'], default: 'y' });
  assert.equal(out.registry.properties['b.on'].type, 'boolean');
  assert.deepEqual(out['advanced-settings'].properties.s, { type: 'string', default: 'ONE', title: 'Label' });
});
