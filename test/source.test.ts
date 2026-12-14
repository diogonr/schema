import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  args,
  children,
  contains,
  defines,
  evaluate,
  field,
  literal,
  match,
  matches,
  type Node,
  parse,
  type Scope,
  table,
  within,
} from '../lib/source.ts';

// The expression an initializer holds, as a macro's body is read.
async function expression(text: string) {
  return match(await parse('c', `int value = ${text};`), '(init_declarator value: (_) @value)')?.value;
}

const C = `
#define SIZE 4
#define TWICE (SIZE * 2)
#define SHIFTED (1 << TWICE)
#define FLAG
#define LOOP LOOP
#define BIG 10ULL
#define MULTI 1 + \\
  2

static const char *names[] = { "a", /* skipped */ "b", NULL };
const struct entry table[] = {
  { "one", 1 },
  // A comment between rows.
  { "two", TWICE },
};
int call = f(1, /* c */ "x" "y", z);
`;

test('source: children leave comments out', async () => {
  const root = await parse('c', C);
  const list = table(root, 'names');
  assert.ok(list);
  assert.equal(list.namedChildren.length, 4, 'a comment is a named child');
  assert.deepEqual(
    children(list).map(node => node.text),
    ['"a"', '"b"', 'NULL'],
  );
});

test('source: a table is the list of an array declaration, found by its name', async () => {
  const root = await parse('c', C);
  assert.deepEqual(
    children(table(root, 'table') as never).map(row => row.text),
    ['{ "one", 1 }', '{ "two", TWICE }'],
  );
  assert.equal(table(root, 'missing'), undefined);
});

test('source: defines lists each macro without parameters, and what its body says', async () => {
  const root = await parse('c', C);
  assert.deepEqual(
    defines(root).map(({ name, body }) => [name, body?.trim()]),
    [
      ['SIZE', '4'],
      ['TWICE', '(SIZE * 2)'],
      ['SHIFTED', '(1 << TWICE)'],
      ['FLAG', undefined],
      ['LOOP', 'LOOP'],
      ['BIG', '10ULL'],
      ['MULTI', '1 + \\\n  2'],
    ],
  );
});

test('source: a string literal, or adjacent ones; nothing for anything else', async () => {
  const root = await parse('c', C);
  const [call] = matches(root, '(init_declarator value: (call_expression) @call)');
  const [one, two, three] = args(call.call);
  assert.equal(literal(one), undefined);
  assert.equal(literal(two), 'xy');
  assert.equal(literal(two, { concatenated: false }), undefined);
  assert.equal(literal(three), undefined);
  assert.equal(literal(undefined), undefined);
  assert.equal(literal(match(root, '(string_literal) @s')?.s), 'a');
});

test('source: the arguments of a call leave out comments, and an argument list reads as its own', async () => {
  const root = await parse('c', C);
  const [{ call }] = matches(root, '(init_declarator value: (call_expression) @call)');
  assert.deepEqual(
    args(call).map(node => node.text),
    ['1', '"x" "y"', 'z'],
  );
  assert.deepEqual(args(call.childForFieldName('arguments') as never).length, 3);
});

test('source: an integer expression of literals, limits, macros, products and shifts', async () => {
  const root = await parse('c', C);
  const macros = new Map<string, Node | undefined>();
  for (const { name, body } of defines(root))
    if (body !== undefined) macros.set(name, (await expression(body.replace(/\\\n/g, ' '))) as Node | undefined);
  const named = async (text: string, scope: Scope = { macros }) => evaluate(await expression(text), scope);
  assert.equal(await named('4'), 4);
  assert.equal(await named('SIZE'), 4);
  assert.equal(await named('TWICE'), 8);
  assert.equal(await named('SHIFTED'), 256);
  assert.equal(await named('BIG'), 10);
  assert.equal(await named('INT_MAX'), 2147483647);
  assert.equal(await named('(3 * UINT_MAX)'), 3 * 4294967295);
  assert.equal(await named('LOOP'), undefined, 'a macro that stands for itself ends after five steps');
  assert.equal(await named('UNKNOWN'), undefined);
  assert.equal(await named('1 + 2'), undefined);
  assert.equal(await named('"text"'), undefined);
  assert.equal(await named('FLAG'), undefined);
  assert.equal(await named('LIMIT * 2', { constants: { LIMIT: 7 } }), 14);
  assert.equal(evaluate(undefined), undefined);
});

test('source: a field the grammar always gives, or an error with the line', async () => {
  const root = await parse('c', C);
  const declaration = match(root, '(init_declarator declarator: (_) value: (_)) @all')?.all as Node;
  assert.equal(field(declaration, 'declarator').text, declaration.childForFieldName('declarator')?.text);
  assert.throws(() => field(declaration, 'nothing'), /^Error: No nothing in init_declarator at line \d+$/);
});

test('source: queries under several nodes, and whether one node lies inside another', async () => {
  const root = await parse('c', C);
  const tables = matches(root, '(init_declarator value: (initializer_list) @rows)').map(found => found.rows);
  assert.equal(
    within(tables, '(string_literal) @s').length,
    tables.reduce((sum, rows) => sum + matches(rows, '(string_literal) @s').length, 0),
  );
  assert.ok(within(tables, '(string_literal) @s').length > tables.length);
  assert.deepEqual(within([], '(string_literal) @s'), []);
  const [outer, inner] = [tables[0], children(tables[0])[0]];
  assert.ok(contains(outer, inner));
  assert.ok(contains(outer, outer));
  assert.ok(!contains(inner, outer));
});

test('source: a partial literal keeps the strings of a concatenation that holds a macro', async () => {
  const root = await parse('c', 'char *x = "a" MACRO "b";');
  const value = match(root, '(init_declarator value: (_) @value)')?.value;
  assert.equal(literal(value), undefined);
  assert.equal(literal(value, { partial: true }), 'ab');
  assert.equal(literal(value, { concatenated: false, partial: true }), undefined);
});
