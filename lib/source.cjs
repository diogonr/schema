// Upstream source code read as syntax trees. Each language is a tree-sitter grammar compiled to WebAssembly, which
// its npm package ships; queries find the parts of a tree a generator reads (tables, cases, struct fields).
const path = require('node:path');
const { Parser, Language, Query, CaptureQuantifier } = require('web-tree-sitter');

const GRAMMARS = {
  c: 'tree-sitter-c/tree-sitter-c.wasm',
  cpp: 'tree-sitter-cpp/tree-sitter-cpp.wasm',
  go: 'tree-sitter-go/tree-sitter-go.wasm',
  python: 'tree-sitter-python/tree-sitter-python.wasm',
  rust: 'tree-sitter-rust/tree-sitter-rust.wasm',
  zig: '@tree-sitter-grammars/tree-sitter-zig/tree-sitter-zig.wasm',
  lua: '@tree-sitter-grammars/tree-sitter-lua/tree-sitter-lua.wasm',
  // No npm package ships Erlang (`tree-sitter-erlang` on npm is a taken-down placeholder), so the WebAssembly is
  // built from https://github.com/WhatsApp/tree-sitter-erlang tag 0.23.0 (commit 050f27b277519c217b370b25e1977f1fa5da3027,
  // Apache-2.0, licence beside it) the way `tree-sitter build --wasm` 0.25 does, in emscripten/emsdk:4.0.15-arm64:
  //   emcc -o tree-sitter-erlang.wasm -Os -s WASM=1 -s SIDE_MODULE=2 -s TOTAL_MEMORY=33554432 -s NODEJS_CATCH_EXIT=0
  //     -s 'EXPORTED_FUNCTIONS=["_tree_sitter_erlang"]' -fno-exceptions -fvisibility=hidden -I . parser.c scanner.c
  // run in the grammar's src/.
  erlang: './grammars/tree-sitter-erlang.wasm',
};
// A grammar's file: in this folder when the path is relative, otherwise in its npm package.
const located = file => (file.startsWith('./') ? path.join(__dirname, file) : require.resolve(file));

// Loaded once per process: the runtime, then each grammar on first use.
let runtime;
const languages = new Map();
async function grammar(name) {
  if (!GRAMMARS[name]) throw new Error(`No grammar for ${name}`);
  runtime ??= Parser.init();
  await runtime;
  if (!languages.has(name)) languages.set(name, Language.load(located(GRAMMARS[name])));
  return languages.get(name);
}

// The root node of `text` parsed as `language`.
async function parse(language, text) {
  const loaded = await grammar(language);
  const parser = new Parser();
  parser.setLanguage(loaded);
  const tree = parser.parse(text);
  parser.delete();
  if (!tree) throw new Error(`Could not parse ${language} source`);
  return tree.rootNode;
}

// Compiled queries, by language and pattern.
const queries = new Map();
function compiled(language, pattern) {
  const key = `${language.name}\0${pattern}`;
  if (!queries.has(key)) queries.set(key, new Query(language, pattern));
  return queries.get(key);
}

// The matches of a query under `node`, in source order. Each match is an object of its captures by name: one node, or
// an array of nodes for a capture with a quantifier (`@name*`, `@name+`), or undefined when an optional one is absent.
function matches(node, pattern) {
  const query = compiled(node.tree.language, pattern);
  const repeated = query.captureNames.map((_, index) =>
    query.captureQuantifiers.some(quantifiers =>
      [CaptureQuantifier.ZeroOrMore, CaptureQuantifier.OneOrMore].includes(quantifiers[index]),
    ),
  );
  return query.matches(node).map(({ captures }) => {
    const found = {};
    query.captureNames.forEach((name, index) => repeated[index] && (found[name] = []));
    for (const { name, node: captured } of captures) {
      if (Array.isArray(found[name])) found[name].push(captured);
      else found[name] = captured;
    }
    return found;
  });
}

// The first match of a query under `node`, or undefined.
const match = (node, pattern) => matches(node, pattern)[0];

// The text of a string literal: concatenated parts joined, the common escapes read. Works for C, C++, Go, Rust, Zig,
// Python and Lua literals, whose grammars name the text `string_content` or a variant of it.
const ESCAPES = { n: '\n', t: '\t', r: '\r', 0: '\0', '\\': '\\', '"': '"', "'": "'" };
// `\x41`, `\u00e9` and `\U0001F600`: a code point in hexadecimal.
const HEX_ESCAPE = /^\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))$/;
const TEXT = /^(string_content|string_fragment|raw_string_content|(interpreted|raw)_string_literal_content)$/;
function string(node) {
  if (!node) return undefined;
  if (TEXT.test(node.type)) {
    // Lua's grammar nests the escapes inside the text: each is read in place.
    let text = '',
      at = node.startIndex;
    for (const escape of node.namedChildren) {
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
  return node.namedChildren.map(string).join('');
}

// Preprocessor conditionals that split a statement leave the grammar with ERROR nodes, as it reads every branch at
// once. This keeps the first branch of each `#if` (the `#else` of `#if 0`), as a build with every option on compiles
// it: the directives and the other branches become blank lines, so rows and columns stay those of the file. The
// preprocessor is a line reader, and so is this.
const CONDITIONAL = /^[ \t]*#[ \t]*(if|ifdef|ifndef|elif|elifdef|elifndef|else|endif)\b(.*)$/;
function firstBranches(text) {
  const lines = text.split('\n');
  // For each open conditional: whether its current branch is kept, and whether one already was.
  const open = [];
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
      else if (open.length) {
        const level = open.at(-1);
        level.keeping = !level.taken;
        level.taken = true;
      }
    }
    if (directive || !kept()) for (let j = i; j <= end; j++) lines[j] = '';
    i = end;
  }
  return lines.join('\n');
}

// The name a declarator declares, through pointers, arrays, parentheses and function declarators.
function declared(node) {
  while (node && node.type !== 'identifier' && node.type !== 'field_identifier') {
    node = node.childForFieldName('declarator') ?? node.namedChildren.find(child => /declarator$/.test(child.type));
  }
  return node?.text;
}

// The C functions defined under `node`, in source order: { name, parameters (their names; undefined for one without),
// body }.
function functions(node) {
  return matches(node, '(function_definition declarator: (_) @declarator body: (compound_statement) @body)').map(
    ({ declarator, body }) => {
      let inner = declarator;
      while (inner && inner.type !== 'function_declarator') inner = inner.childForFieldName('declarator');
      const list = inner?.childForFieldName('parameters');
      const parameters = (list?.namedChildren ?? [])
        .filter(parameter => /parameter_declaration|variadic_parameter/.test(parameter.type))
        .map(parameter => declared(parameter.childForFieldName('declarator')));
      return { name: declared(inner), parameters, body };
    },
  );
}

module.exports = { grammar, parse, matches, match, string, firstBranches, declared, functions };
