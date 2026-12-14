// A reader of a Go module that is enough for Caddy's generator: packages, imports, type declarations with their doc
// comments, and the bodies of functions and methods, as syntax trees. Nothing is built or run.
import { doc, fields as structFields } from '../../lib/go.ts';
import { matches, type Node, parse, string } from '../../lib/source.ts';

export interface Field {
  names: string[];
  // A field without a name.
  embedded: boolean;
  type: GoType;
  tag: string;
  doc: string;
}
// A type as { kind, … }: a name (with its package, if it has one), a pointer, slice, array, map, struct or channel. An
// interface or a function says nothing of the JSON.
export type GoType =
  | { kind: 'name'; name: string; pkg?: string }
  | { kind: 'ptr' | 'slice' | 'array' | 'chan'; elem: GoType }
  | { kind: 'map'; key: GoType; value: GoType }
  | { kind: 'struct'; fields: Field[] }
  | { kind: 'interface' | 'func' };

// shared: a field of a syntax node that its grammar always gives.
export function field(node: Node, name: string): Node {
  const found = node.childForFieldName(name);
  if (!found) throw new Error(`No ${name} in ${node.type} at line ${node.startPosition.row + 1}`);
  return found;
}

function typeOf(node: Node): GoType {
  switch (node.type) {
    case 'pointer_type':
      return { kind: 'ptr', elem: typeOf(node.namedChild(0) as Node) };
    case 'slice_type':
      return { kind: 'slice', elem: typeOf(field(node, 'element')) };
    case 'array_type':
    case 'implicit_length_array_type':
      return { kind: 'array', elem: typeOf(field(node, 'element')) };
    case 'map_type':
      return { kind: 'map', key: typeOf(field(node, 'key')), value: typeOf(field(node, 'value')) };
    case 'channel_type':
      return { kind: 'chan', elem: typeOf(field(node, 'value')) };
    case 'struct_type':
      return { kind: 'struct', fields: fields(node) };
    case 'interface_type':
      return { kind: 'interface' };
    case 'function_type':
      return { kind: 'func' };
    case 'parenthesized_type':
      return typeOf(node.namedChild(0) as Node);
    // Type arguments say nothing of the JSON.
    case 'generic_type':
      return typeOf(field(node, 'type'));
    case 'qualified_type':
      return { kind: 'name', pkg: field(node, 'package').text, name: field(node, 'name').text };
    case 'type_identifier':
      return { kind: 'name', name: node.text };
    default:
      throw new Error(`Not a type at line ${node.startPosition.row + 1}: ${node.text}`);
  }
}

const fields = (struct: Node): Field[] =>
  structFields(struct).map(({ names, type, tag, doc }) => ({
    names,
    embedded: !names.length,
    type: typeOf(type),
    tag,
    doc,
  }));

// The package name a Go import path is known by, when the file gives no alias.
const alias = (path: string): string =>
  (
    path
      .split('/')
      .filter(part => !/^v\d+$/.test(part))
      .at(-1) as string
  )
    .replace(/\.v\d+$/, '')
    .replace(/^go-/, '')
    .replace(/-go$/, '')
    .replace(/-/g, '');

const IMPORT = '(import_spec) @spec';
const TYPE = '(source_file (type_declaration [(type_spec) (type_alias)] @spec))';
const FUNCTION = `
  (source_file (function_declaration name: (identifier) @name body: (block) @body) @declaration)
  (source_file (method_declaration receiver: (parameter_list) @receiver name: (field_identifier) @name body: (block) @body) @declaration)`;

// The type a receiver such as `(h *Handler[T])` is a method of.
function receiverType(list: Node): string | undefined {
  let node = list.namedChildren.find(child => child?.type === 'parameter_declaration')?.childForFieldName('type');
  while (node && node.type !== 'type_identifier')
    node = node.type === 'generic_type' ? node.childForFieldName('type') : node.namedChild(0);
  return node?.text;
}

export interface Func {
  name: string;
  // The type it is a method of; none for a function.
  receiver?: string;
  body: Node;
  doc: string;
}
interface Declared {
  name: string;
  type: GoType;
  doc: string;
}
// One file: package, imports, types and functions (methods with their receiver). `dir` is its directory in the module.
export interface Source {
  dir: string;
  package?: string;
  // Import paths, by the name the file uses them as.
  imports: Record<string, string>;
  types: Declared[];
  funcs: Func[];
  root: Node;
}

async function parseFile(dir: string, text: string): Promise<Source> {
  const root = await parse('go', text);
  const out: Source = {
    dir,
    package: root.namedChildren.find(child => child?.type === 'package_clause')?.namedChild(0)?.text,
    imports: {},
    types: [],
    funcs: [],
    root,
  };
  for (const { spec } of matches(root, IMPORT)) {
    const name = spec.childForFieldName('name');
    const path = string(field(spec, 'path'));
    out.imports[name ? name.text : alias(path)] = path;
  }
  for (const { spec } of matches(root, TYPE)) {
    out.types.push({ name: field(spec, 'name').text, type: typeOf(field(spec, 'type')), doc: doc(spec) });
  }
  for (const { declaration, receiver, name, body } of matches(root, FUNCTION)) {
    out.funcs.push({ name: name.text, receiver: receiver && receiverType(receiver), body, doc: doc(declaration) });
  }
  return out;
}

export type TypeDeclaration = Declared & { file: Source };
export type FuncEntry = Func & { file: Source };
export interface Package {
  dir: string;
  name?: string;
  types: Map<string, TypeDeclaration>;
  funcs: Map<string, FuncEntry>;
  // Methods by the type they belong to, then by name.
  methods: Map<string, Map<string, FuncEntry>>;
  // Functions and methods, in the order of the files.
  all: FuncEntry[];
}
export interface Index {
  // The module's path from go.mod.
  module: string;
  packages: Map<string, Package>;
}

// Every package of a module. `files` maps paths in the module to their text.
export async function read(files: Map<string, string>, module: string): Promise<Index> {
  const packages = new Map<string, Package>();
  for (const [path, text] of files) {
    if (!path.endsWith('.go') || path.endsWith('_test.go')) continue;
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    let parsed: Source;
    try {
      parsed = await parseFile(dir, text);
    } catch (error) {
      throw new Error(`${path}: ${(error as Error).message}`);
    }
    let pkg = packages.get(dir);
    if (!pkg) {
      pkg = { dir, name: parsed.package, types: new Map(), funcs: new Map(), methods: new Map(), all: [] };
      packages.set(dir, pkg);
    }
    // Build-tagged copies of a declaration: the first one read wins.
    for (const declared of parsed.types)
      if (!pkg.types.has(declared.name)) pkg.types.set(declared.name, { ...declared, file: parsed });
    for (const func of parsed.funcs) {
      const entry = { ...func, file: parsed };
      pkg.all.push(entry);
      if (func.receiver) {
        const methods = pkg.methods.get(func.receiver) ?? new Map<string, FuncEntry>();
        pkg.methods.set(func.receiver, methods);
        if (!methods.has(func.name)) methods.set(func.name, entry);
      } else if (!pkg.funcs.has(func.name)) pkg.funcs.set(func.name, entry);
    }
  }
  return { module, packages };
}

// The package directory an identifier qualifier names in a file, or the import path when it is outside the module.
export function where(
  index: Index,
  parsed: Source,
  qualifier: string | undefined,
): { dir: string } | { external: string } {
  if (!qualifier) return { dir: parsed.dir };
  const path = parsed.imports[qualifier];
  if (!path) return { external: qualifier };
  if (path === index.module) return { dir: '' };
  if (path.startsWith(`${index.module}/`)) return { dir: path.slice(index.module.length + 1) };
  return { external: path };
}

// The package an identifier qualifier names in a file (the file's own for none), if it is in the module.
export function packageOf(index: Index, parsed: Source, qualifier: string | undefined): Package | undefined {
  const at = where(index, parsed, qualifier);
  return 'dir' in at ? index.packages.get(at.dir) : undefined;
}
