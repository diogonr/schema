// Upstream source code read as syntax trees. Each language is a tree-sitter grammar compiled to WebAssembly, which
// its npm package ships; queries find the parts of a tree a generator reads (tables, cases, struct fields).
const { Parser, Language, Query, CaptureQuantifier } = require('web-tree-sitter');

const GRAMMARS = {
  c: 'tree-sitter-c/tree-sitter-c.wasm',
  cpp: 'tree-sitter-cpp/tree-sitter-cpp.wasm',
  go: 'tree-sitter-go/tree-sitter-go.wasm',
  python: 'tree-sitter-python/tree-sitter-python.wasm',
  rust: 'tree-sitter-rust/tree-sitter-rust.wasm',
  zig: '@tree-sitter-grammars/tree-sitter-zig/tree-sitter-zig.wasm',
  lua: '@tree-sitter-grammars/tree-sitter-lua/tree-sitter-lua.wasm',
};

// Loaded once per process: the runtime, then each grammar on first use.
let runtime;
const languages = new Map();
async function grammar(name) {
  if (!GRAMMARS[name]) throw new Error(`No grammar for ${name}`);
  runtime ??= Parser.init();
  await runtime;
  if (!languages.has(name)) languages.set(name, Language.load(require.resolve(GRAMMARS[name])));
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
// Python and Lua literals, whose grammars all name the text `string_content` (or `string_fragment`).
const ESCAPES = { n: '\n', t: '\t', r: '\r', 0: '\0', '\\': '\\', '"': '"', "'": "'" };
function string(node) {
  if (!node) return undefined;
  if (/^(string_content|string_fragment|raw_string_content)$/.test(node.type)) return node.text;
  if (node.type === 'escape_sequence') return ESCAPES[node.text[1]] ?? node.text.slice(1);
  if (!node.childCount) return '';
  return node.namedChildren.map(string).join('');
}

module.exports = { grammar, parse, matches, match, string };
