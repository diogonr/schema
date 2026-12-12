const { test } = require('node:test');
const assert = require('node:assert/strict');
const { minimize, fold } = require('../lib/minimize.cjs');
const { flag } = require('../lib/schema.cjs');
const { validate, equivalent, resolve } = require('../lib/verify.cjs');
const { published } = require('../lib/corpus.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Ajv = require('ajv');

const ROOT = path.join(__dirname, '..');

const long = {
  type: 'object',
  properties: { alpha: { type: 'string', description: 'a fairly long description of alpha' } },
};
const documents = new Map([
  [
    'root.json',
    {
      type: 'object',
      properties: {
        b: { $ref: 'dep.json#/definitions/long', section: 'x', markdownDescription: '**b**', description: 'b' },
        a: long,
        scope: { type: 'object', default: { section: 'data, not a keyword' } },
      },
    },
  ],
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
  assert.deepEqual(
    [out.enum, out.enumDescriptions],
    [
      ['a', 'b'],
      ['1', '2'],
    ],
  );
});
test('minimize: writes an empty enum as matching nothing', () => {
  const out = minimize(new Map([['r.json', { items: { enum: [] } }]]), 'r.json');
  assert.deepEqual(out.items, { not: {} });
});
test('minimize: keeps cycles as references', () => {
  const out = minimize(new Map([['r.json', { properties: { self: { $ref: 'r.json' } } }]]), 'r.json');
  assert.deepEqual(out.properties.self, { $ref: '#' });
  const inner = minimize(
    new Map([
      [
        'r.json',
        { properties: { n: { $ref: '#/definitions/n' } }, definitions: { n: { items: { $ref: '#/definitions/n' } } } },
      ],
    ]),
    'r.json',
  );
  assert.equal(inner.definitions[inner.properties.n.$ref.split('/').pop()].items.$ref, inner.properties.n.$ref);
});
test('minimize: keeps the names of definitions on request', () => {
  const root = {
    properties: { a: { $ref: '#/definitions/x.one' }, b: { $ref: '#/definitions/doc' } },
    definitions: { 'x.one': { type: 'string' }, doc: { description: 'only text' }, unused: { type: 'null' } },
  };
  const out = minimize(new Map([['r.json', root]]), 'r.json', { names: true });
  assert.deepEqual(out.properties.a, { $ref: '#/definitions/x.one' });
  assert.deepEqual(out.properties.b, { description: 'only text' });
  assert.deepEqual(Object.keys(out.definitions), ['x.one']);
});
test('minimize: folds value-only branches, but not overlapping oneOf ones', () => {
  assert.deepEqual(fold([{ const: 'a' }, { enum: ['b'] }], false), [{ enum: ['a', 'b'] }]);
  assert.equal(fold([{ enum: [1, 2] }, { enum: [2] }], true).length, 2);
  assert.equal(fold([{ const: 'a', description: 'x' }, { const: 'b' }], false).length, 2);
});

test('write helpers: flag deprecation stated in upstream text', () => {
  const schema = {
    properties: {
      a: { description: 'DEPRECATED: use b.' },
      b: { description: 'This option is deprecated.' },
      c: { markdownDeprecationMessage: 'Gone' },
      d: { description: 'Removes deprecated entries.' },
    },
  };
  flag(schema);
  assert.deepEqual(
    Object.values(schema.properties).map(p => Boolean(p.deprecated)),
    [true, true, true, false],
  );
});
test('nest: splits dotted keys and keeps a value that is also a parent under _', () => {
  const nested = require('../lib/schema.cjs').nest({
    type: 'object',
    additionalProperties: false,
    properties: { 'a.b': { type: 'boolean' }, 'a.b.c': { type: 'string' } },
  });
  const b = nested.properties.a.properties.b;
  assert.deepEqual(b.properties._, { type: 'boolean', 'x-path': 'a.b' });
  assert.deepEqual(b.properties.c, { type: 'string', 'x-path': 'a.b.c' });
});

test('nest: a closed schema with patterns is opened when they are dropped', () => {
  const nested = require('../lib/schema.cjs').nest({
    type: 'object',
    additionalProperties: false,
    patternProperties: { '^a\\.x': {} },
    properties: { 'a.b': { type: 'boolean' }, 'a.c': { type: 'boolean' } },
  });
  assert.equal(nested.additionalProperties, true);
});

test('minimize: inlines the metaschema, and refuses other references out of the file', () => {
  const out = minimize(
    new Map([
      [
        'r',
        {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          properties: { schema: { $ref: 'http://json-schema.org/draft-07/schema#' } },
        },
      ],
    ]),
    'r',
  );
  validate(out);
  const accepts = new Ajv({ strict: false }).compile(out);
  assert.equal(accepts({ schema: { type: 'string' } }), true);
  assert.equal(accepts({ schema: { type: 'nothing' } }), false);
  for (const $ref of ['https://example.com/a.json', 'missing.json#/a', 'r#anchor']) {
    assert.throws(() => minimize(new Map([['r', { properties: { a: { $ref } } }]]), 'r'), /reference/i);
  }
});

test('verify: rejects invalid schemas, dangling references and variants that disagree', () => {
  const $schema = 'http://json-schema.org/draft-07/schema#';
  assert.throws(() => validate({ $schema, type: 'text' }), /Invalid schema/);
  assert.throws(() => validate({ $schema, properties: { a: { $ref: '#/definitions/a' } } }), /Unresolved/);
  assert.throws(() => validate({ $schema, $ref: 'b.json' }), /local/);
  assert.throws(() => validate({ type: 'string' }), /dialect/);
  const full = { $schema, properties: { a: { anyOf: [{ enum: ['x'], description: 'x' }, { enum: ['y'] }] } } };
  equivalent(full, { $schema, properties: { a: { anyOf: [{ enum: ['x', 'y'] }] } } });
  assert.throws(
    () => equivalent(full, { $schema, properties: { a: { anyOf: [{ enum: ['x'] }] } } }),
    /differ|different/,
  );
  assert.throws(() => equivalent(full, { $schema, properties: {} }), /different/);
});

test('published schemas: valid offline, and each lean variant accepts what its full one does', () => {
  const all = published(ROOT);
  assert.ok(all.length > 50);
  for (const { app, name, variants } of all) {
    const load = variant => JSON.parse(fs.readFileSync(variants[variant], 'utf8'));
    try {
      for (const variant of Object.keys(variants)) validate(load(variant));
      equivalent(load('full'), load('lean'));
      if (variants.nested) {
        const full = load('full');
        // git's keys are listed a second time in lower case.
        const members = node => {
          const names = Object.keys(node.properties || {});
          return Object.entries(node.properties || {}).flatMap(([name, value]) =>
            app === 'git' && names.some(other => other !== name && other.toLowerCase() === name) ? [] : [value],
          );
        };
        const walk = node => {
          if (node['x-path'] !== undefined) {
            const value = resolve(
              full,
              `#/properties/${encodeURIComponent(node['x-path'].replace(/~/g, '~0').replace(/\//g, '~1'))}`,
            );
            const { 'x-path': key, ...rest } = node;
            assert.deepEqual(rest, value.$ref ? { allOf: [value] } : value, key);
          } else for (const child of members(node)) walk(child);
        };
        const paths = [];
        const collect = node =>
          node['x-path'] !== undefined ? paths.push(node['x-path']) : members(node).forEach(collect);
        walk(load('nested'));
        collect(load('nested'));
        assert.deepEqual(paths.sort(), Object.keys(full.properties).sort());
      }
    } catch (error) {
      error.message = `${app}/${name}: ${error.message}`;
      throw error;
    }
  }
});

test('nest: every key is reachable by its x-path, prefixes, `_` segments, slashes and empty segments included', () => {
  const keys = ['a', 'a._', 'a.__', 'a.b', 'c/d.e~f', 'g..h', 'i.j'];
  const nested = require('../lib/schema.cjs').nest({
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(keys.map(key => [key, { const: key }])),
  });
  const found = {};
  const walk = node =>
    node['x-path'] !== undefined ? (found[node['x-path']] = node.const) : Object.values(node.properties).forEach(walk);
  walk(nested);
  assert.deepEqual(found, Object.fromEntries(keys.map(key => [key, key])));
  assert.equal(nested.properties.a.properties.___['x-path'], 'a');
});

test('write: the same input in another order gives the same bytes, and annotations survive', () => {
  const { write, metadata } = require('../lib/schema.cjs');
  const property = {
    type: 'integer',
    description: 'd',
    default: 1,
    examples: [2],
    deprecated: true,
    minimum: 0,
    maximum: 9,
  };
  const make = keys =>
    new Map([
      [
        'r',
        {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          properties: Object.fromEntries(keys.map(key => [key, { ...property, title: key }])),
        },
      ],
    ]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'write-'));
  write(path.join(root, 'x'), 'r', make(['a.b', 'a.c']));
  write(path.join(root, 'y'), 'r', make(['a.c', 'a.b']));
  for (const file of fs.readdirSync(path.join(root, 'x'))) {
    assert.equal(
      fs.readFileSync(path.join(root, 'x', file), 'utf8'),
      fs.readFileSync(path.join(root, 'y', file), 'utf8'),
      file,
    );
  }
  const load = file => JSON.parse(fs.readFileSync(path.join(root, 'x', file)));
  assert.deepEqual(load('r.schema.json').properties['a.b'], { ...property, title: 'a.b' });
  assert.deepEqual(resolve(load('r.lean.schema.json'), load('r.lean.schema.json').properties['a.b'].$ref), {
    deprecated: true,
    maximum: 9,
    minimum: 0,
    type: 'integer',
  });
  metadata(path.join(root, 'x'), { version: '1', source: 's', release: 'r', files: [] });
  const written = load('metadata.json');
  validate(JSON.parse(fs.readFileSync(path.join(ROOT, 'metadata.schema.json'))));
  assert.ok(
    new Ajv({ strict: false }).validate(JSON.parse(fs.readFileSync(path.join(ROOT, 'metadata.schema.json'))), written),
  );
  assert.deepEqual(written.details, { release: 'r' });
  assert.equal(written.coverage.r.properties, 2);
  fs.rmSync(root, { recursive: true, force: true });
});

test('minimize: definitions of two schemas have different names', () => {
  const shared = { type: 'object', properties: { key: { type: 'string', description: 'x'.repeat(100) } } };
  const names = prefix => {
    const documents = new Map([['a', { properties: { one: shared, two: shared } }]]);
    const { definitions, properties } = minimize(documents, 'a', { prefix });
    const found = Object.keys(definitions);
    assert.ok(found.length);
    assert.equal(properties.one.$ref, `#/definitions/${found[0]}`);
    return found;
  };
  assert.deepEqual(names('kde_dolphinrc'), ['kde_dolphinrc_0']);
  assert.deepEqual(names('kde_kwalletrc'), ['kde_kwalletrc_0']);
});
