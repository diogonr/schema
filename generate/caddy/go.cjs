// A reader of a Go module that is enough for Caddy's generator: packages, imports, type declarations with their doc
// comments, and the bodies of functions and methods, as syntax trees. Nothing is built or run.
const { parse, matches, string } = require('../../lib/source.cjs');
const go = require('../../lib/go.cjs');

// A type node as { kind, … }: name (pkg, name), ptr, slice, array, map, struct (fields), interface, func, chan.
function type(node) {
  switch (node.type) {
    case 'pointer_type':
      return { kind: 'ptr', elem: type(node.namedChild(0)) };
    case 'slice_type':
      return { kind: 'slice', elem: type(node.childForFieldName('element')) };
    case 'array_type':
    case 'implicit_length_array_type':
      return { kind: 'array', elem: type(node.childForFieldName('element')) };
    case 'map_type':
      return { kind: 'map', key: type(node.childForFieldName('key')), value: type(node.childForFieldName('value')) };
    case 'channel_type':
      return { kind: 'chan', elem: type(node.childForFieldName('value')) };
    case 'struct_type':
      return { kind: 'struct', fields: fields(node) };
    case 'interface_type':
      return { kind: 'interface' };
    case 'function_type':
      return { kind: 'func' };
    case 'parenthesized_type':
      return type(node.namedChild(0));
    // Type arguments say nothing of the JSON.
    case 'generic_type':
      return type(node.childForFieldName('type'));
    case 'qualified_type':
      return { kind: 'name', pkg: node.childForFieldName('package').text, name: node.childForFieldName('name').text };
    case 'type_identifier':
      return { kind: 'name', name: node.text };
    default:
      throw new Error(`Not a type at line ${node.startPosition.row + 1}: ${node.text}`);
  }
}

// Struct fields: [{ names, embedded, type, tag, doc }], `names` empty for an embedded field.
const fields = struct =>
  go.fields(struct).map(field => ({
    names: field.names,
    embedded: !field.names.length,
    type: type(field.type),
    tag: field.tag,
    doc: field.doc,
  }));

// The package name a Go import path is known by, when the file gives no alias.
const alias = path =>
  path
    .split('/')
    .filter(part => !/^v\d+$/.test(part))
    .at(-1)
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
function receiverType(list) {
  let node = list.namedChildren.find(child => child.type === 'parameter_declaration')?.childForFieldName('type');
  while (node && node.type !== 'type_identifier')
    node = node.type === 'generic_type' ? node.childForFieldName('type') : node.namedChild(0);
  return node?.text;
}

// One file: package, imports, types and functions (methods with their receiver). `dir` is its directory in the module.
async function file(dir, source) {
  const root = await parse('go', source);
  const out = { dir, imports: {}, types: [], funcs: [], root };
  out.package = root.namedChildren.find(child => child.type === 'package_clause')?.namedChild(0)?.text;
  for (const { spec } of matches(root, IMPORT)) {
    const [name, path] = [spec.childForFieldName('name'), string(spec.childForFieldName('path'))];
    out.imports[name ? name.text : alias(path)] = path;
  }
  for (const { spec } of matches(root, TYPE)) {
    out.types.push({
      name: spec.childForFieldName('name').text,
      type: type(spec.childForFieldName('type')),
      doc: go.doc(spec),
    });
  }
  for (const { declaration, receiver, name, body } of matches(root, FUNCTION)) {
    out.funcs.push({ name: name.text, receiver: receiver && receiverType(receiver), body, doc: go.doc(declaration) });
  }
  return out;
}

// Every package of a module. `files` maps paths in the module to their text; `module` is its path from go.mod.
// Returns { module, packages: Map dir → { name, types: Map, funcs: Map, methods: Map type → Map name → func } }.
async function read(files, module) {
  const packages = new Map();
  for (const [path, source] of files) {
    if (!path.endsWith('.go') || path.endsWith('_test.go')) continue;
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    let parsed;
    try {
      parsed = await file(dir, source);
    } catch (error) {
      throw new Error(`${path}: ${error.message}`);
    }
    if (!packages.has(dir))
      packages.set(dir, { dir, name: parsed.package, types: new Map(), funcs: new Map(), methods: new Map(), all: [] });
    const pkg = packages.get(dir);
    // Build-tagged copies of a declaration: the first one read wins.
    for (const declared of parsed.types)
      if (!pkg.types.has(declared.name)) pkg.types.set(declared.name, { ...declared, file: parsed });
    for (const func of parsed.funcs) {
      const entry = { ...func, file: parsed };
      pkg.all.push(entry);
      if (func.receiver) {
        if (!pkg.methods.has(func.receiver)) pkg.methods.set(func.receiver, new Map());
        if (!pkg.methods.get(func.receiver).has(func.name)) pkg.methods.get(func.receiver).set(func.name, entry);
      } else if (!pkg.funcs.has(func.name)) pkg.funcs.set(func.name, entry);
    }
  }
  return { module, packages };
}

// The package directory an identifier qualifier names in a file, or the import path when it is outside the module.
function where(index, parsed, qualifier) {
  if (!qualifier) return { dir: parsed.dir };
  const path = parsed.imports[qualifier];
  if (!path) return { external: qualifier };
  if (path === index.module) return { dir: '' };
  if (path.startsWith(`${index.module}/`)) return { dir: path.slice(index.module.length + 1) };
  return { external: path };
}

module.exports = { read, where, type };
