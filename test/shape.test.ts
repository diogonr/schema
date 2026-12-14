import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DIALECT } from '../lib/emit.ts';
import { anyCase, choice, deprecated, document, escapeRegExp, ini, integer, many, sorted } from '../lib/shape.ts';

test('shape: a document opens with its dialect, title and type, then what the caller gives', () => {
  const schema = document({ title: 'x', additionalProperties: false, properties: { a: {} } });
  assert.deepEqual(schema, {
    $schema: DIALECT,
    title: 'x',
    type: 'object',
    additionalProperties: false,
    properties: { a: {} },
  });
  assert.deepEqual(Object.keys(schema), ['$schema', 'title', 'type', 'additionalProperties', 'properties']);
});

test('shape: a value that may repeat is the value or a list of it', () => {
  assert.deepEqual(many({ type: 'string' }), {
    anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
  });
});

test('shape: case-insensitive words and escaped text', () => {
  assert.equal(anyCase('on'), '[oO][nN]');
  assert.equal(anyCase('a-1'), '[aA]-1');
  assert.equal(anyCase('on', { upperFirst: true }), '[Oo][Nn]');
  assert.equal(anyCase('a.1+', { escape: true }), '[aA]\\.1\\+');
  assert.equal(anyCase('a.1+'), '[aA].1+');
  assert.ok(new RegExp(`^${anyCase('v1.2', { escape: true })}$`).test('V1.2'));
  assert.ok(!new RegExp(`^${anyCase('v1.2', { escape: true })}$`).test('V1x2'));
  assert.equal(escapeRegExp('a.b*c(d)'), 'a\\.b\\*c\\(d\\)');
  assert.ok(new RegExp(`^${escapeRegExp('1+1=2?')}$`).test('1+1=2?'));
});

test('shape: a choice is its words, with the booleans and numbers its upstream also takes', () => {
  assert.deepEqual(choice(['a', 'b']), { type: 'string', enum: ['a', 'b'] });
  // kitty: `yes` and `no`.
  assert.deepEqual(choice(['yes', 'no', 'x'], { booleans: ['yes', 'no'] }), {
    type: ['string', 'boolean'],
    enum: ['yes', 'no', 'x', true, false],
  });
  // Either word is enough.
  assert.deepEqual(choice(['no'], { booleans: ['yes', 'no'] }).enum, ['no', true, false]);
  assert.deepEqual(choice(['a'], { booleans: ['yes', 'no'] }), { type: 'string', enum: ['a'] });
  // tmux: `on`, `off` and counts.
  assert.deepEqual(choice(['on', 'off', '0', '1', 'x'], { booleans: ['on', 'off'], digits: true }), {
    type: ['string', 'boolean', 'integer'],
    enum: ['on', 'off', '0', '1', 'x', true, false, 0, 1],
  });
  assert.deepEqual(choice(['1', 'a'], { digits: true }), { type: ['string', 'integer'], enum: ['1', 'a', 1] });
  assert.deepEqual(choice(['1', 'a']), { type: 'string', enum: ['1', 'a'] });
});

test('shape: a choice that ignores case adds a pattern for the other spellings, and a branch for booleans', () => {
  assert.deepEqual(choice(['yes', 'no'], { ignoreCase: true }), {
    anyOf: [
      { type: 'string', enum: ['yes', 'no'] },
      { type: 'string', pattern: '^([yY][eE][sS]|[nN][oO])$' },
    ],
  });
  assert.deepEqual(choice(['yes', 'no'], { ignoreCase: true, booleans: ['yes', 'no'] }).anyOf[1], { type: 'boolean' });
  const { anyOf } = choice(['yes', 'no'], { ignoreCase: true, booleans: ['yes', 'no'] });
  assert.equal(anyOf.length, 3);
  assert.ok(new RegExp(anyOf[2].pattern).test('YeS'));
});

test('shape: an integer has the range of its C type', () => {
  assert.deepEqual(integer(), { type: 'integer' });
  assert.deepEqual(integer({ unsigned: true }), { type: 'integer', minimum: 0 });
  assert.deepEqual(integer({ bits: 8, unsigned: true }), { type: 'integer', minimum: 0, maximum: 255 });
  assert.deepEqual(integer({ bits: 16 }), { type: 'integer', minimum: -32768, maximum: 32767 });
  assert.deepEqual(integer({ bits: 32 }), { type: 'integer', minimum: -2147483648, maximum: 2147483647 });
  assert.deepEqual(integer({ bits: 32, unsigned: true }), { type: 'integer', minimum: 0, maximum: 4294967295 });
  assert.deepEqual(integer({ minimum: -1, maximum: 0 }), { type: 'integer', minimum: -1, maximum: 0 });
  assert.deepEqual(integer({ bits: 8, unsigned: true, maximum: 100 }), { type: 'integer', minimum: 0, maximum: 100 });
});

test('shape: an INI group is closed, but for the X- keys systemd and freedesktop readers skip', () => {
  assert.deepEqual(ini({ properties: { A: {} } }), {
    type: 'object',
    additionalProperties: false,
    properties: { A: {} },
    patternProperties: { '^X-': {} },
  });
  assert.deepEqual(ini({ properties: {}, extension: false, required: ['A'] }), {
    type: 'object',
    additionalProperties: false,
    required: ['A'],
    properties: {},
  });
  assert.deepEqual(
    ini({ properties: {}, patterns: { '^Name\\[': { type: 'string' } }, additionalProperties: { type: 'string' } }),
    {
      type: 'object',
      additionalProperties: { type: 'string' },
      properties: {},
      patternProperties: { '^X-': {}, '^Name\\[': { type: 'string' } },
    },
  );
});

test('shape: sorted puts keys in order, by code unit or by locale', () => {
  assert.deepEqual(Object.keys(sorted({ b: 1, B: 2, a: 3 })), ['B', 'a', 'b']);
  assert.deepEqual(Object.keys(sorted({ b: 1, B: 2, a: 3 }, { locale: true })), ['a', 'b', 'B']);
});

test('shape: deprecated marks a schema, with a message when there is one', () => {
  assert.deepEqual(deprecated({ type: 'string' }), { type: 'string', deprecated: true });
  assert.deepEqual(deprecated({ type: 'string' }, 'Use x.'), {
    type: 'string',
    deprecated: true,
    deprecationMessage: 'Use x.',
  });
});
