import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentAbove, paragraphs, unwrap } from '../lib/docs.ts';
import { matches, parse } from '../lib/source.ts';

test('docs: wrapped lines join into one paragraph, and paragraphs stay apart', () => {
  assert.equal(unwrap(['A long', 'sentence.', '', 'Another', 'one.']), 'A long sentence.\n\nAnother one.');
  assert.equal(unwrap('a\nb\n\n\n\nc\n'), 'a b\n\nc');
  assert.equal(unwrap('a\n\n\n\nb', { collapse: false }), 'a\n\n\n\nb');
});

test('docs: lists keep their lines when asked', () => {
  const text = 'Choose:\n* one\n* two\n1. first\n  indented\nmore text\ncontinues';
  assert.equal(unwrap(text, { lists: true }), 'Choose:\n* one\n* two\n1. first\n  indented more text continues');
  assert.equal(unwrap(text), 'Choose: * one * two 1. first   indented more text continues');
});

test('docs: paragraphs are trimmed, and only the first few are kept', () => {
  const text = '\n  One\n  line.  \n \nTwo.\n\n\n\nThree.\n\nFour.';
  assert.equal(paragraphs(text), 'One\n  line.\n\nTwo.\n\nThree.\n\nFour.');
  assert.equal(paragraphs(text, { max: 2 }), 'One\n  line.\n\nTwo.');
  assert.equal(paragraphs('  \n'), '');
});

test('docs: the comment above a line of a file, in its marker', () => {
  const lines = ['x', '# one', '#two', 'key = 1', '  # three', 'other = 2'];
  assert.deepEqual(commentAbove(lines, 3, '#'), ['one', 'two']);
  assert.deepEqual(commentAbove(lines, 5, '#'), ['three']);
  assert.deepEqual(commentAbove(lines, 1, '#'), []);
  assert.deepEqual(commentAbove(['// a', 'b'], 1), ['a']);
});

test('docs: the comment above a node: the lines right above it, and nothing that belongs to other code', async () => {
  const root = await parse(
    'go',
    `package p

// Stale: a gap follows.

// Doc one.
//
//	indented
var a = 1 // trailing
// Belongs to b.
var b = 2
`,
  );
  const [a, b] = matches(root, '(var_declaration) @var').map(found => found.var);
  assert.deepEqual(commentAbove(a), ['Doc one.', '', '\tindented']);
  assert.deepEqual(commentAbove(b), ['Belongs to b.']);
  const zig = await parse('zig', '/// Text.\n/// More.\nconst x = 1;\n');
  assert.deepEqual(commentAbove(matches(zig, '(variable_declaration) @var')[0].var, '///'), ['Text.', 'More.']);
});
