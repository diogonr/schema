// Go source read as syntax trees: what the generators that read Go share. The trees come from `source.ts`.
import { commentAbove } from './docs.ts';
import { children, matches, type Node, string } from './source.ts';

// Whether a `type`, `const` or `var` declaration is a group in parentheses, whose specs carry their own comments. The
// specs of a `var` group sit in a list of their own.
const grouped = (declaration: Node | null | undefined) =>
  declaration?.type === 'var_spec_list' || declaration?.child(1)?.type === '(';

// The doc comment of a declaration or field: the `//` lines right above it, each without `//` and one space. A comment
// that ends a line of code belongs to that code.
function doc(node: Node): string {
  let target = node;
  if (/^(type_spec|type_alias|const_spec|var_spec)$/.test(node.type) && !grouped(node.parent))
    target = node.parent as Node;
  return commentAbove(target).join('\n');
}

// A struct tag's keys and values: `json:"a,omitempty" caddy:"namespace=x"` is { json: 'a,omitempty', caddy: … }.
const tags = (tag: string | undefined): Record<string, string> =>
  Object.fromEntries([...(tag || '').matchAll(/(\w+):"((?:[^"\\]|\\.)*)"/g)].map(([, key, value]) => [key, value]));

// The fields of a `struct_type` node, in order: { names, type, tag, doc, node }. `names` is empty for an embedded field,
// and `type` is the type's node.
function fields(struct: Node) {
  return children(children(struct).find(child => child.type === 'field_declaration_list') as Node)
    .filter(child => child.type === 'field_declaration')
    .map(node => ({
      names: node.childrenForFieldName('name').map(name => (name as Node).text),
      type: node.childForFieldName('type') as Node,
      tag: string(node.childForFieldName('tag')) ?? '',
      doc: doc(node),
      node,
    }));
}

// Each type a file declares at its top level, grouped or not: name to its `type_spec` (or `type_alias`) node. The first declaration of a
// name wins, as build-tagged copies of a file declare it again.
function types(root: Node): Map<string, Node> {
  const out = new Map<string, Node>();
  for (const { spec } of matches(root, '(source_file (type_declaration [(type_spec) (type_alias)] @spec))')) {
    const name = (spec as Node).childForFieldName('name')?.text as string;
    if (!out.has(name)) out.set(name, spec as Node);
  }
  return out;
}

export { doc, fields, tags, types };
