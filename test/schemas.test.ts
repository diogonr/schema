import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import { published } from '../lib/corpus.ts';
import { regressions } from '../lib/coverage.ts';
import { flag, metadata, nest, type Schema, write } from '../lib/emit.ts';
import { lenient } from '../lib/lenient.ts';
import { fold, minimize } from '../lib/minimize.ts';
import { strict } from '../lib/strict.ts';
import { equivalent, resolve, schemastore, validate } from '../lib/verify.ts';

const ROOT = path.join(import.meta.dirname, '..');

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
  const schema: Schema = {
    properties: {
      a: { description: 'DEPRECATED: use b.' },
      b: { description: 'This option is deprecated.' },
      c: { markdownDeprecationMessage: 'Gone' },
      d: { description: 'Removes deprecated entries.' },
    },
  };
  flag(schema);
  assert.deepEqual(
    Object.values<Schema>(schema.properties).map(p => Boolean(p.deprecated)),
    [true, true, true, false],
  );
});
test('nest: splits dotted keys and keeps a value that is also a parent under _', () => {
  const nested = nest({
    type: 'object',
    additionalProperties: false,
    properties: { 'a.b': { type: 'boolean' }, 'a.b.c': { type: 'string' } },
  });
  const b = nested?.properties.a.properties.b;
  assert.deepEqual(b.properties._, { type: 'boolean', $comment: 'a.b' });
  assert.deepEqual(b.properties.c, { type: 'string', $comment: 'a.b.c' });
});

test('nest: a closed schema with patterns is opened when they are dropped', () => {
  const nested = nest({
    type: 'object',
    additionalProperties: false,
    patternProperties: { '^a\\.x': {} },
    properties: { 'a.b': { type: 'boolean' }, 'a.c': { type: 'boolean' } },
  });
  assert.equal(nested?.additionalProperties, true);
});

test('lenient: marks the fallbacks it adds, in both variants and in their branch, and no other', () => {
  const $schema = 'http://json-schema.org/draft-07/schema#';
  const source = {
    $schema,
    type: 'object',
    properties: {
      a: { enum: ['no', 'always'] },
      b: { enum: ['x', 1] },
      c: { anyOf: [{ enum: ['x'] }, { type: 'integer' }] },
      d: { anyOf: [{ enum: ['x'] }, { type: 'string' }] },
    },
  };
  const mark = { type: 'string', $comment: 'lenient' };
  const open = new Map([['file:///x', lenient(source)]]);
  for (const docs of [true, false]) {
    const { properties: p, definitions } = strict(minimize(open, 'file:///x', { docs, prefix: 'x' }));
    assert.deepEqual(p.a.anyOf, [{ enum: ['no', 'always'] }, mark]);
    assert.deepEqual(p.b.anyOf, [{ enum: ['x', 1] }, mark, { type: 'number', $comment: 'lenient' }]);
    assert.deepEqual(p.c.anyOf.at(-1), mark);
    // A string upstream allows is not a fallback.
    assert.deepEqual(p.d.anyOf, [{ enum: ['x'] }, { type: 'string' }]);
    assert.equal(definitions, undefined);
  }
  // A schema already lenient gets no second fallback.
  assert.deepEqual(lenient(lenient(source)), lenient(source));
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
  validate(strict(out));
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
  // One schema of `allOf` beside a type, and one branch of `anyOf` holding both, accept the same.
  const a = { type: 'string' };
  equivalent(
    { $schema, properties: { x: { type: 'object', allOf: [{ properties: { a } }] } } },
    { $schema, properties: { x: { anyOf: [{ type: 'object', properties: { a } }] } } },
  );
  // `additionalProperties` judges only the names listed beside it: split from them, it refuses more.
  assert.throws(
    () =>
      equivalent(
        { $schema, properties: { x: { additionalProperties: false, allOf: [{ properties: { a } }] } } },
        { $schema, properties: { x: { additionalProperties: false, properties: { a } } } },
      ),
    /different/,
  );
});

test('published schemas: valid offline, and each lean variant accepts what its full one does', () => {
  const all = published(ROOT);
  assert.ok(all.length > 50);
  for (const { app, name, variants } of all) {
    const load = (variant: string): Schema => JSON.parse(fs.readFileSync(variants[variant], 'utf8'));
    // Both variants as `write` makes them from the full schema now, so a file published before a change of the build
    // is checked as its next build will be.
    const url = `file:///${name}`;
    const open = new Map([[url, lenient(load('full'))]]);
    const prefix = `${app}_${name}`;
    try {
      const full = strict(minimize(open, url, { docs: true, prefix }));
      const lean = strict(minimize(open, url, { docs: false, prefix }));
      for (const schema of [full, lean]) validate(schema);
      if (variants.nested) validate(strict(lenient(load('nested'))));
      equivalent(full, lean);
      if (variants.nested) {
        const loaded = load('full');
        // A root without a type is written as one branch per type, its keys in the object branch.
        const raw =
          loaded.properties || loaded.allOf
            ? loaded
            : loaded.anyOf?.find((branch: Schema) => branch.type === 'object' && (branch.properties || branch.allOf)) ||
              loaded;
        // Properties past a few hundred are split into groups under `allOf`.
        const full = {
          ...loaded,
          properties: Object.assign(
            {},
            raw.properties,
            ...(raw.allOf || []).map((branch: Schema) => branch.properties),
          ),
        };
        // Each leaf names its key in `$comment`, or in `x-path` in files built before.
        const keyOf = (node: Schema) => node.$comment ?? node['x-path'];
        // git's keys are listed a second time in lower case.
        const members = (node: Schema): Schema[] => {
          const names = Object.keys(node.properties || {});
          return Object.entries<Schema>(node.properties || {}).flatMap(([name, value]) =>
            app === 'git' && names.some(other => other !== name && other.toLowerCase() === name) ? [] : [value],
          );
        };
        const walk = (node: Schema) => {
          if (keyOf(node) !== undefined) {
            const value = resolve(
              full,
              `#/properties/${encodeURIComponent(keyOf(node).replace(/~/g, '~0').replace(/\//g, '~1'))}`,
            ) as Schema;
            const { $comment, 'x-path': path, ...rest } = node;
            assert.deepEqual(rest, value.$ref ? { allOf: [value] } : value, keyOf(node));
          } else for (const child of members(node)) walk(child);
        };
        const paths: string[] = [];
        const collect = (node: Schema) =>
          keyOf(node) !== undefined ? paths.push(keyOf(node)) : members(node).forEach(collect);
        walk(load('nested'));
        collect(load('nested'));
        assert.deepEqual(paths.sort(), Object.keys(full.properties).sort());
      }
    } catch (error) {
      if (error instanceof Error) error.message = `${app}/${name}: ${error.message}`;
      throw error;
    }
  }
});

test('nest: every key is reachable by its x-path, prefixes, `_` segments, slashes and empty segments included', () => {
  const keys = ['a', 'a._', 'a.__', 'a.b', 'c/d.e~f', 'g..h', 'i.j'];
  const nested = nest({
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(keys.map(key => [key, { const: key }])),
  });
  const found: Record<string, unknown> = {};
  const walk = (node: Schema): unknown =>
    node.$comment !== undefined
      ? (found[node.$comment] = node.const)
      : Object.values<Schema>(node.properties).forEach(walk);
  walk(nested ?? {});
  assert.deepEqual(found, Object.fromEntries(keys.map(key => [key, key])));
  assert.equal(nested?.properties.a.properties.___.$comment, 'a');
});

test('write: the same input in another order gives the same bytes, and annotations survive', () => {
  const property = {
    type: 'integer',
    description: 'd',
    default: 1,
    examples: [2],
    deprecated: true,
    minimum: 0,
    maximum: 9,
  };
  const make = (keys: string[]) =>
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
  const load = (file: string): Schema => JSON.parse(fs.readFileSync(path.join(root, 'x', file), 'utf8'));
  assert.deepEqual(load('r.schema.json').properties['a.b'], { ...property, title: 'a.b' });
  assert.deepEqual(resolve(load('r.lean.schema.json'), load('r.lean.schema.json').properties['a.b'].$ref), {
    deprecated: true,
    maximum: 9,
    minimum: 0,
    type: 'integer',
  });
  metadata(path.join(root, 'x'), { version: '1', source: 's', release: 'r', files: [] });
  const written = load('metadata.json');
  validate(JSON.parse(fs.readFileSync(path.join(ROOT, 'metadata.schema.json'), 'utf8')));
  assert.ok(
    new Ajv({ strict: false }).validate(
      JSON.parse(fs.readFileSync(path.join(ROOT, 'metadata.schema.json'), 'utf8')),
      written,
    ),
  );
  assert.deepEqual(written.details, { release: 'r' });
  assert.equal(written.coverage.r.properties, 2);
  fs.rmSync(root, { recursive: true, force: true });
});

test('coverage: a share that rises fails, unless the property count explains it', () => {
  const of = (properties: number, untyped: number, undescribed: number) => ({
    config: { properties, untyped, undescribed, open: 0 },
  });
  const before = of(200, 20, 40);
  assert.deepEqual(regressions(before, of(200, 23, 43)), [
    'config: untyped rose from 20 of 200 (10.0%) to 23 of 200 (11.5%)',
    'config: undescribed rose from 40 of 200 (20.0%) to 43 of 200 (21.5%)',
  ]);
  assert.deepEqual(regressions(before, of(200, 22, 42)), [], 'within the tolerance');
  assert.deepEqual(regressions(before, of(200, 0, 10)), [], 'a drop');
  assert.deepEqual(regressions(before, of(250, 70, 90)), [], 'all that was added may lack both');
  assert.deepEqual(regressions(before, of(150, 20, 40)), [], 'all that was removed may have had both');
  assert.equal(regressions(before, of(210, 20, 80)).length, 1, 'more than the added properties');
  assert.equal(regressions(before, of(190, 20, 60)).length, 1, 'more, though properties were removed');
  assert.deepEqual(regressions(before, { added: of(10, 10, 10).config }), [], 'a new schema');
  assert.deepEqual(regressions(undefined, before), [], 'a new app');
});

test('minimize: definitions of two schemas have different names', () => {
  const shared = { type: 'object', properties: { key: { type: 'string', description: 'x'.repeat(100) } } };
  const names = (prefix: string) => {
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

test('strict: keeps `$schema` on the root only, and a property of that name', () => {
  const $schema = 'http://json-schema.org/draft-07/schema#';
  const out = strict({
    $schema,
    type: 'object',
    properties: {
      launch: { $schema, type: 'object', properties: { $schema: { type: 'string' } } },
      list: { type: 'array', items: { $schema, anyOf: [{ $schema, type: 'string' }] } },
    },
    definitions: { d: { $schema, type: 'string' } },
  });
  assert.equal(out.$schema, $schema);
  const nested: string[] = [];
  const walk = (node: unknown, at: string, map = false): void => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (!map && key === '$schema' && at) nested.push(at);
      walk(value, `${at}/${key}`, !map && ['properties', 'definitions'].includes(key));
    }
  };
  walk(out, '');
  assert.deepEqual(nested, []);
  assert.deepEqual(out.properties.launch.properties.$schema, { type: 'string' });
});

test('strict: what SchemaStore refuses is rewritten, and SchemaStore validates the result', () => {
  const $schema = 'http://json-schema.org/draft-07/schema#';
  const many = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`k${i}`, { type: 'string' }]));
  const out = strict({
    $schema,
    type: 'object',
    required: ['k7'],
    allowComments: true,
    properties: {
      ...many,
      union: { type: ['string', 'integer'], minLength: 1 },
      old: { type: 'string', description: 'The old way.', deprecationMessage: 'Use new.' },
      colour: { type: 'string', format: 'color' },
      when: { type: 'string', format: 'date-time' },
      mine: { type: 'string', 'x-origin': 'source', caseSensitive: false },
    },
  });
  assert.equal(out.allowComments, undefined);
  // The required name stays beside `required`; the rest go in groups of 500.
  assert.deepEqual(Object.keys(out.properties), ['k7']);
  assert.deepEqual(
    out.allOf.map((group: Schema) => Object.keys(group.properties).length),
    [500, 500, 204],
  );
  const property = (name: string) => out.allOf.find((group: Schema) => group.properties[name]).properties[name];
  assert.deepEqual(property('union'), { anyOf: [{ type: 'string', minLength: 1 }, { type: 'integer' }] });
  assert.deepEqual(property('old'), {
    type: 'string',
    deprecated: true,
    description: 'DEPRECATED. Use new. The old way.',
  });
  assert.deepEqual(property('colour'), { type: 'string' });
  assert.deepEqual(property('when'), { type: 'string', format: 'date-time' });
  assert.deepEqual(property('mine'), { type: 'string' });
  const accepts = schemastore().compile(out);
  assert.equal(accepts({ k7: 'a', union: 3, when: '2026-12-14T00:00:00Z', unknown: 1 }), true);
  assert.equal(accepts({ union: '' }), false);
  assert.equal(accepts({ k900: 1 }), false);
  // Where a schema checks the names not listed, every name stays listed.
  const map = strict({ type: 'object', properties: many, additionalProperties: { type: 'integer' } });
  assert.equal(
    Object.values(map.properties).every(value => value === true),
    true,
  );
  const checks = schemastore().compile(map);
  assert.deepEqual([checks({ k1: 'a', other: 1 }), checks({ k1: 1 }), checks({ other: 'a' })], [true, false, false]);
});
