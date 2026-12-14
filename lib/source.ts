// Upstream source code read as syntax trees. Each language is a tree-sitter grammar compiled to WebAssembly, which
// its npm package ships; queries find the parts of a tree a generator reads (tables, cases, struct fields).
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Node } from 'web-tree-sitter';

export type { Node };

const require = createRequire(import.meta.url);
// The CommonJS build, which generate/systemd/parsers.cjs and generate/litellm.cjs load as well: the ES module build
// would be a second copy, one their `Parser.init()` never sets up.
const { CaptureQuantifier, Language, Parser, Query }: typeof import('web-tree-sitter') = require('web-tree-sitter');
type Language = import('web-tree-sitter').Language;
type Query = import('web-tree-sitter').Query;
type CaptureQuantifier = import('web-tree-sitter').CaptureQuantifier;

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
  file.startsWith('./') ? path.join(import.meta.dirname, file) : require.resolve(file);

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
