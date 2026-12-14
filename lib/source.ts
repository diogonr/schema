// Upstream source code read as syntax trees. Each language is a tree-sitter grammar compiled to WebAssembly, which
// its npm package ships; queries find the parts of a tree a generator reads (tables, cases, struct fields).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CaptureQuantifier, Language, type Node, Parser, Query } from 'web-tree-sitter';

export type { Node };

const GRAMMARS = {
  c: 'tree-sitter-c/tree-sitter-c.wasm',
  cpp: 'tree-sitter-cpp/tree-sitter-cpp.wasm',
  go: 'tree-sitter-go/tree-sitter-go.wasm',
  python: 'tree-sitter-python/tree-sitter-python.wasm',
  rust: 'tree-sitter-rust/tree-sitter-rust.wasm',
  zig: '@tree-sitter-grammars/tree-sitter-zig/tree-sitter-zig.wasm',
  lua: '@tree-sitter-grammars/tree-sitter-lua/tree-sitter-lua.wasm',
  // No npm release ships these as WebAssembly; grammars/README.md says where each comes from and how it was built.
  erlang: './grammars/tree-sitter-erlang.wasm',
  nix: './grammars/tree-sitter-nix.wasm',
};
export type Grammar = keyof typeof GRAMMARS;
// A grammar's file: in this folder when the path is relative, otherwise in its npm package.
const located = (file: string) =>
  file.startsWith('./') ? path.join(import.meta.dirname, file) : fileURLToPath(import.meta.resolve(file));

// Loaded once per process: the runtime, then each grammar on first use.
let runtime: Promise<void> | undefined;
const languages = new Map<string, Promise<Language>>();
export async function grammar(name: Grammar): Promise<Language> {
  if (!GRAMMARS[name]) throw new Error(`No grammar for ${name}`);
  runtime ??= Parser.init();
  await runtime;
  let language = languages.get(name);
  if (!language) languages.set(name, (language = Language.load(located(GRAMMARS[name]))));
  return language;
}

// A parser of `language`, for code that parses as it reads and so cannot wait for each tree. Generators share the one
// web-tree-sitter runtime this module sets up, so they take their parsers from here.
export async function parser(language: Grammar): Promise<Parser> {
  const loaded = await grammar(language);
  const made = new Parser();
  made.setLanguage(loaded);
  return made;
}

// The root node of `text` parsed as `language`.
export async function parse(language: Grammar, text: string): Promise<Node> {
  const loaded = await grammar(language);
  const parser = new Parser();
  parser.setLanguage(loaded);
  const tree = parser.parse(text);
  parser.delete();
  if (!tree) throw new Error(`Could not parse ${language} source`);
  return tree.rootNode;
}

// Compiled queries, by language and pattern.
const queries = new Map<string, Query>();
function compiled(language: Language, pattern: string): Query {
  const key = `${language.name}\0${pattern}`;
  let query = queries.get(key);
  if (!query) queries.set(key, (query = new Query(language, pattern)));
  return query;
}

const REPEATS: CaptureQuantifier[] = [CaptureQuantifier.ZeroOrMore, CaptureQuantifier.OneOrMore];

// One match: each capture by name. The caller names the shape, since only the pattern says which captures repeat.
export type Captures = Record<string, Node>;

// The matches of a query under `node`, in source order. Each match is an object of its captures by name: one node, or
// an array of nodes for a capture with a quantifier (`@name*`, `@name+`), or undefined when an optional one is absent.
export function matches<T = Captures>(node: Node, pattern: string): T[] {
  const query = compiled(node.tree.language, pattern);
  const repeated = query.captureNames.map((_, index) =>
    query.captureQuantifiers.some(quantifiers => REPEATS.includes(quantifiers[index])),
  );
  return query.matches(node).map(({ captures }) => {
    const found: Record<string, Node | Node[]> = {};
    query.captureNames.forEach((name, index) => repeated[index] && (found[name] = []));
    for (const { name, node: captured } of captures) {
      const list = found[name];
      if (Array.isArray(list)) list.push(captured);
      else found[name] = captured;
    }
    return found as T;
  });
}

// The first match of a query under `node`, or undefined.
export const match = <T = Captures>(node: Node, pattern: string): T | undefined => matches<T>(node, pattern)[0];

// The text of a string literal: concatenated parts joined, the common escapes read. Works for C, C++, Go, Rust, Zig,
// Python and Lua literals, whose grammars name the text `string_content` or a variant of it.
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', 0: '\0', '\\': '\\', '"': '"', "'": "'" };
// `\x41`, `é` and `\U0001F600`: a code point in hexadecimal.
const HEX_ESCAPE = /^\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))$/;
const TEXT = /^(string_content|string_fragment|raw_string_content|(interpreted|raw)_string_literal_content)$/;
export function string(node: Node): string;
export function string(node: Node | null | undefined): string | undefined;
export function string(node: Node | null | undefined): string | undefined {
  if (!node) return undefined;
  if (TEXT.test(node.type)) {
    // Lua's grammar nests the escapes inside the text: each is read in place.
    let text = '',
      at = node.startIndex;
    for (const escape of node.namedChildren) {
      if (!escape) continue;
      text += node.text.slice(at - node.startIndex, escape.startIndex - node.startIndex) + string(escape);
      at = escape.endIndex;
    }
    return text + node.text.slice(at - node.startIndex);
  }
  if (node.type === 'escape_sequence') {
    const hex = node.text.match(HEX_ESCAPE)?.slice(1).find(Boolean);
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    return ESCAPES[node.text[1]] ?? node.text.slice(1);
  }
  if (!node.childCount) return '';
  return node.namedChildren.map(child => string(child) ?? '').join('');
}

// Preprocessor conditionals that split a statement leave the grammar with ERROR nodes, as it reads every branch at
// once. This keeps the first branch of each `#if` (the `#else` of `#if 0`), as a build with every option on compiles
// it: the directives and the other branches become blank lines, so rows and columns stay those of the file. The
// preprocessor is a line reader, and so is this.
const CONDITIONAL = /^[ \t]*#[ \t]*(if|ifdef|ifndef|elif|elifdef|elifndef|else|endif)\b(.*)$/;
export function firstBranches(text: string): string {
  const lines = text.split('\n');
  // For each open conditional: whether its current branch is kept, and whether one already was.
  const open: { keeping: boolean; taken: boolean }[] = [];
  const kept = () => open.every(level => level.keeping);
  for (let i = 0; i < lines.length; i++) {
    const directive = lines[i].match(CONDITIONAL);
    let end = i;
    while (lines[end].endsWith('\\') && end + 1 < lines.length) end++;
    if (directive) {
      const [, kind, rest] = directive;
      if (kind.startsWith('if')) {
        const never = kind === 'if' && /^\s*0\s*(\/[/*].*)?$/.test(rest);
        open.push({ keeping: !never, taken: !never });
      } else if (kind === 'endif') open.pop();
      else {
        const level = open.at(-1);
        if (level) {
          level.keeping = !level.taken;
          level.taken = true;
        }
      }
    }
    if (directive || !kept()) for (let j = i; j <= end; j++) lines[j] = '';
    i = end;
  }
  return lines.join('\n');
}

// The name a declarator declares, through pointers, arrays, parentheses and function declarators.
export function declared(node: Node | null | undefined): string | undefined {
  while (node && node.type !== 'identifier' && node.type !== 'field_identifier') {
    node =
      node.childForFieldName('declarator') ?? node.namedChildren.find(child => child && /declarator$/.test(child.type));
  }
  return node?.text;
}

// The C functions defined under `node`, in source order: { name, parameters (their names; undefined for one without),
// body }.
export function functions(node: Node): { name: string | undefined; parameters: (string | undefined)[]; body: Node }[] {
  return matches(node, '(function_definition declarator: (_) @declarator body: (compound_statement) @body)').map(
    ({ declarator, body }) => {
      let inner: Node | null = declarator;
      while (inner && inner.type !== 'function_declarator') inner = inner.childForFieldName('declarator');
      const list = inner?.childForFieldName('parameters');
      const parameters = (list?.namedChildren ?? [])
        .filter(parameter => parameter && /parameter_declaration|variadic_parameter/.test(parameter.type))
        .map(parameter => declared(parameter?.childForFieldName('declarator')));
      return { name: declared(inner), parameters, body };
    },
  );
}

// The named children of a node, comments left out: the members of a list as the code means them.
export const children = (node: Node): Node[] =>
  node.namedChildren.filter((child): child is Node => child !== null && child.type !== 'comment');

// The matches of a query under each of several nodes, in order.
export const within = <T = Captures>(nodes: Node[], query: string): T[] =>
  nodes.flatMap(node => matches<T>(node, query));

// Whether `inner` lies inside `outer`.
export const contains = (outer: Node, inner: Node): boolean =>
  inner.startIndex >= outer.startIndex && inner.endIndex <= outer.endIndex;

// A field of a node that its grammar always gives: throws, with the line, where it is not there.
export function field(node: Node, name: string): Node {
  const found = node.childForFieldName(name);
  if (!found) throw new Error(`No ${name} in ${node.type} at line ${node.startPosition.row + 1}`);
  return found;
}

// The arguments of a call, comments left out. Takes the call, or the argument list itself.
export const args = (call: Node): Node[] => children(call.childForFieldName('arguments') ?? call);

// The `{ … }` of `name[] = { … }`, or of `*name[]`: the table of a C file, or undefined where there is none. Its rows
// are its children.
export const table = (root: Node, name: string): Node | undefined =>
  match(
    root,
    `(init_declarator
      declarator: [
        (array_declarator declarator: (identifier) @name)
        (pointer_declarator declarator: (array_declarator declarator: (identifier) @name))]
      value: (initializer_list) @rows
      (#eq? @name "${name}"))`,
  )?.rows;

// Each `#define` of a C file without parameters, whatever `#if` branch it is in: its name and the text of its body.
// A macro's body is text to the grammar, so an expression is read by parsing it on its own.
export function defines(root: Node): { name: string; body?: string; node: Node }[] {
  return matches<{ name: Node; body?: Node; define: Node }>(
    root,
    '(preproc_def name: (identifier) @name value: (preproc_arg)? @body) @define',
  ).map(({ name, body, define }) => ({ name: name.text, body: body?.text, node: define }));
}

// The text of a string literal, or of adjacent ones that C joins (`"a" "b"`). Nothing when a macro or an expression
// takes part, or the node is no string. With `concatenated: false`, a single literal only; with `partial: true`, the
// literals of a concatenation whatever else is in it (`"a" MACRO "b"`).
export function literal(
  node: Node | null | undefined,
  { concatenated = true, partial = false } = {},
): string | undefined {
  if (node?.type === 'string_literal') return string(node);
  if (!concatenated || node?.type !== 'concatenated_string') return;
  if (partial) return string(node);
  const parts = children(node);
  return parts.every(part => part.type === 'string_literal') ? parts.map(part => string(part)).join('') : undefined;
}

// What `<limits.h>` defines that code compares and shifts with. Those of 64 bits are left out: a number cannot hold them.
const LIMITS: Record<string, number> = { INT_MIN: -2147483648, INT_MAX: 2147483647, UINT_MAX: 4294967295 };
// `100` or `10ULL`.
const INTEGER_LITERAL = /^-?\d+(u?ll?)?$/i;

export interface Scope {
  // What each macro stands for, as an expression.
  macros?: Map<string, Node | undefined>;
  // Names with a value of their own, which win over a macro.
  constants?: Record<string, number>;
}

// The value of an integer expression of literals, constants, macros, `*` and `<<`, or undefined for anything else. A
// macro may stand for another, five deep at most.
export function evaluate(
  node: Node | null | undefined,
  { macros = new Map(), constants = LIMITS }: Scope = {},
  depth = 0,
): number | undefined {
  if (!node) return;
  if (node.type === 'number_literal')
    return INTEGER_LITERAL.test(node.text) ? Number.parseInt(node.text, 10) : undefined;
  if (node.type === 'identifier') {
    if (Object.hasOwn(constants, node.text)) return constants[node.text];
    return depth < 5 ? evaluate(macros.get(node.text), { macros, constants }, depth + 1) : undefined;
  }
  if (node.type === 'parenthesized_expression') return evaluate(children(node)[0], { macros, constants }, depth);
  if (node.type !== 'binary_expression') return;
  const operator = node.childForFieldName('operator')?.type;
  const [a, b] = ['left', 'right'].map(side => evaluate(node.childForFieldName(side), { macros, constants }, depth));
  if (a === undefined || b === undefined) return;
  if (operator === '*') return a * b;
  if (operator === '<<') return a * 2 ** b;
}
