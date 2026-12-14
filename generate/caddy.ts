// Caddy publishes no schema of its JSON config or its Caddyfile. Both are read from its Go source, as text: modules from
// the IDs their CaddyModule methods return, keys from the `json:` tags of their structs and module slots from the
// `caddy:"namespace=… inline_key=…"` tags (`config`); directives, global options, matchers and subdirectives from the
// Caddyfile registrations and the `case` labels of the functions that parse them (`caddyfile`).
import type { Schema } from '../lib/emit.ts';
import { check, cli, defineGenerator } from '../lib/generator.ts';
import { tags } from '../lib/go.ts';
import { deprecated, document, integer, many } from '../lib/shape.ts';
import { args, children, string as literal, matches, type Node } from '../lib/source.ts';
import { githubReleases, semverVersioning } from '../lib/versions.ts';
import * as go from './caddy/go.ts';
import {
  type Field,
  type FuncEntry,
  field,
  type GoType,
  type Index,
  type Source,
  type TypeDeclaration,
} from './caddy/go.ts';

const REPOSITORY = 'caddyserver/caddy';
const MODULE = 'github.com/caddyserver/caddy/v2';
// Directories that are not part of a Caddy build.
const SKIP = /(^|\/)(testdata|testmocks|caddytest)(\/|$)/;

// shared: Go doc text as plain text, paragraphs joined into lines and indented blocks kept as they are.
function text(comment: string): string {
  const out: string[] = [];
  for (const line of comment.split('\n')) {
    const last = out.at(-1);
    if (!line.trim()) out.push('');
    else if (/^[\t ]/.test(line)) out.push(line.replace(/^\t/, '    '));
    else if (last && !/^ {4}/.test(last)) out[out.length - 1] = `${last} ${line.trim()}`;
    else out.push(line.trim());
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
const DEPRECATED = /^Deprecated:/m;
function documented(schema: Schema, comment: string): Schema {
  const description = text(comment);
  const described = { ...schema, ...(description && { description }) };
  return DEPRECATED.test(comment) ? deprecated(described) : described;
}

// shared: the matches of a query under each of several nodes, in order.
const within = (nodes: Node[], query: string) => nodes.flatMap(node => matches(node, query));
// shared: whether node `inner` lies inside node `outer`.
const contains = (outer: Node, inner: Node) => inner.startIndex >= outer.startIndex && inner.endIndex <= outer.endIndex;
const STRING_NODE = /^(interpreted|raw)_string_literal$/;
// The operands of a sum, `"a." + b` being ["a.", b], left to right.
const terms = (node: Node): Node[] =>
  node.type === 'binary_expression' && field(node, 'operator').text === '+'
    ? [...terms(field(node, 'left')), ...terms(field(node, 'right'))]
    : [node];

// `ID: "http.handlers." + "x"` in a CaddyModule method.
const MODULE_ID =
  '(keyed_element key: (literal_element (identifier) @key (#eq? @key "ID")) value: (literal_element (_) @value))';
// `new(T)` and `&T{…}`, with or without a package: the type the method creates.
const CREATED = `
  (call_expression function: (identifier) @new (#eq? @new "new") arguments: (argument_list . (_) @type)) @at
  (unary_expression operator: "&" operand: (composite_literal type: [(type_identifier) (qualified_type)] @type)) @at`;
interface Created {
  new?: Node;
  type: Node;
  at: Node;
}
// A type or a value named with or without a package.
function qualified(node: Node): { qualifier: string; name: string } | undefined {
  if (/^(type_identifier|identifier)$/.test(node.type)) return { qualifier: '', name: node.text };
  if (node.type === 'qualified_type') return { qualifier: field(node, 'package').text, name: field(node, 'name').text };
  if (node.type === 'selector_expression' && field(node, 'operand').type === 'identifier')
    return { qualifier: field(node, 'operand').text, name: field(node, 'field').text };
}

interface CaddyModule {
  id: string;
  dir: string;
  // The Go type.
  name: string;
  doc: string;
}
type Modules = Map<string, CaddyModule>;

// Every module, by ID.
function modules(index: Index): Modules {
  const out: Modules = new Map();
  for (const pkg of index.packages.values()) {
    if (SKIP.test(pkg.dir)) continue;
    for (const [receiver, methods] of pkg.methods) {
      const method = methods.get('CaddyModule');
      if (!method) continue;
      const value = matches(method.body, MODULE_ID)[0]?.value;
      // The literal start of the ID; one built at run time, such as a config adapter's, has none.
      const parts = value ? terms(value) : [];
      const end = parts.findIndex(part => !STRING_NODE.test(part.type));
      const literals = end < 0 ? parts : parts.slice(0, end);
      if (!literals.length) continue;
      const id = literals.map(part => literal(part)).join('');
      // The type New returns, which is the receiver's in all but a few.
      let name = receiver,
        dir = pkg.dir;
      const created = matches<Created>(method.body, CREATED).sort((a, b) => a.at.startIndex - b.at.startIndex)[0];
      const type = created && qualified(created.type);
      if (type) {
        const found = go.where(index, method.file, type.qualifier);
        if ('dir' in found) {
          dir = found.dir;
          name = type.name;
        }
      }
      const declared = index.packages.get(dir)?.types.get(name);
      out.set(id, { id, dir, name, doc: declared?.doc || '' });
    }
  }
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
}
const namespace = (id: string) => (id.includes('.') ? id.slice(0, id.lastIndexOf('.')) : '');
const short = (id: string) => id.slice(id.lastIndexOf('.') + 1);
const inNamespace = (all: Modules, ns: string) => [...all.keys()].filter(id => namespace(id) === ns);

// The `key=value` pairs of a `caddy:"…"` tag.
const options = (tag: string): Record<string, string> =>
  Object.fromEntries(
    tag
      .split(' ')
      .filter(Boolean)
      .map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
  );
const exported = (name: string) => /^\p{Lu}/u.test(name);

const STRING: Schema = { type: 'string' };
const INTEGER: Schema = integer();
const DURATION: Schema = {
  anyOf: [
    {
      type: 'string',
      pattern: '^([+-]?([0-9]*\\.)?[0-9]+(ns|us|µs|μs|ms|s|m|h|d))+$|^0$',
      description: 'A duration such as "300ms", "1.5h" or "2d".',
    },
    { type: 'integer', description: 'Nanoseconds.' },
  ],
};
const HEADERS: Schema = { type: 'object', additionalProperties: { type: ['array', 'null'], items: STRING } };
// Types outside the module, by import path and name. Any other is left open.
const EXTERNAL: Record<string, Schema> = {
  'time.Duration': { type: 'integer', description: 'Nanoseconds.' },
  'time.Time': { type: 'string', format: 'date-time' },
  'encoding/json.RawMessage': {},
  'net/http.Header': HEADERS,
  'net/url.Values': HEADERS,
  'net.IP': STRING,
  'net.IPNet': { type: 'object' },
  'net/netip.Addr': STRING,
  'net/netip.Prefix': STRING,
  'net/netip.AddrPort': STRING,
  'math/big.Int': INTEGER,
  'os.FileMode': INTEGER,
  'io/fs.FileMode': INTEGER,
};
// Embedded types with no exported fields.
const EMPTY = /^(sync\.\w+|sync\/atomic\.\w+|context\.Context)$/;
// Repository types that decode themselves, by `dir.Name`. Others that do and are not here are left open.
const DECODERS: Record<string, Schema> = {
  '.Duration': DURATION,
  'modules/caddyhttp.WeakString': {
    type: ['string', 'number', 'boolean', 'null'],
    description: 'Any value, read as text.',
  },
  'modules/caddyhttp.StringArray': many(STRING),
  'modules/caddyhttp.MatchExpression': {
    anyOf: [
      STRING,
      {
        type: 'object',
        properties: { expr: STRING, name: STRING },
        required: ['expr', 'name'],
        additionalProperties: false,
      },
    ],
  },
  'modules/caddytls.bigInt': { type: 'string', pattern: '^[+-]?[0-9]+$' },
  'modules/caddytls.PublicKeyAlgorithm': STRING,
  'modules/caddypki/acmeserver.ACMEChallenge': STRING,
  'modules/logging.fileMode': { type: 'string', pattern: '^[0-7]{1,4}$' },
};
const ID: Schema = {
  type: ['string', 'number'],
  description: 'An ID for this object, to reach it by `/id/…` in the admin API. Caddy removes it before reading.',
};
const BASIC: Record<string, Schema> = {
  string: STRING,
  bool: { type: 'boolean' },
  float32: { type: 'number' },
  float64: { type: 'number' },
  any: {},
  error: {},
  ...Object.fromEntries(['int', 'int8', 'int16', 'int32', 'int64', 'rune'].map(name => [name, INTEGER])),
  ...Object.fromEntries(
    ['uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'byte'].map(name => [name, integer({ unsigned: true })]),
  ),
};

// `pkg.Unmarshal(data, &target)`, as in `return json.Unmarshal(data, &m.Field)`.
const UNMARSHAL_INTO = `(call_expression
  function: (selector_expression operand: (identifier) field: (field_identifier) @name (#eq? @name "Unmarshal"))
  arguments: (argument_list . (identifier) . (unary_expression operator: "&" operand: (_) @target))) @call`;

type NameType = Extract<GoType, { kind: 'name' }>;
// What a name refers to: a basic type, a type outside the module (`external`), or one in it.
type Target = { basic: string } | { external: string } | { dir: string; name: string };
// How a module slot holds its modules: one raw message, a list of them or a map of them.
type Form = 'raw' | { list: Form } | { map: Form };

// The type a name refers to in a file.
function resolve(index: Index, node: NameType, file: Source): Target {
  if (!node.pkg && BASIC[node.name]) return { basic: node.name };
  const at = go.where(index, file, node.pkg);
  return 'external' in at ? { external: `${at.external}.${node.name}` } : { dir: at.dir, name: node.name };
}

interface Config {
  schema: Schema;
  // The Go types that decode themselves or are outside the module, which the schema leaves open.
  open: string[];
}

// The JSON config: the struct `caddy.Config` and every module reachable from it. Definitions are named for what they
// are, so that generated types read well: a module by its ID (`http.handlers.reverse_proxy`), a module slot by its
// namespace (`http.handlers`), any other type by its Go package and name (`caddyhttp.Route`). A slot that names its
// module by an inline key is a union of the modules Caddy ships, each with that key as a constant, which code generators
// turn into a discriminated union, and of one for plugins (`http.handlers.plugin`) that takes any other name. Modules by
// name, such as apps, accept ones Caddy does not ship too.
export function config(index: Index, found: Modules = modules(index)): Config {
  const definitions: Record<string, Schema> = {};
  const open = new Set<string>();
  const pending: (() => void)[] = [];
  // Modules and slots, which come first, so that a module's name wins over its Go type's where both are one schema.
  const leading = new Set<string>();
  const ref = (key: string): Schema => ({ $ref: `#/definitions/${key}` });
  const define = (key: string, build: () => Schema): Schema => {
    if (!(key in definitions)) {
      definitions[key] = {};
      Object.assign(definitions[key], build());
    }
    return ref(key);
  };
  // `modules/caddyhttp/reverseproxy` and `Handler` are `reverseproxy.Handler`, the root package's types `caddy.…`, and
  // the whole directory where two packages share a name.
  const goKeys = new Map<string, string>();
  const taken = new Set<string>();
  const goKey = (dir: string, name: string): string => {
    const qualifiedName = `${dir}.${name}`;
    let key = goKeys.get(qualifiedName);
    if (!key) {
      key = `${dir.split('/').pop() || 'caddy'}.${name}`;
      if (taken.has(key)) key = `${dir.replace(/\//g, '.')}.${name}`;
      taken.add(key);
      goKeys.set(qualifiedName, key);
    }
    return key;
  };
  // The root namespace holds the apps; a namespace that is also a module's ID, such as a filter encoder's, is set apart.
  const slotKey = (ns: string) => (!ns ? 'apps' : found.has(ns) ? `${ns}.modules` : ns);
  // What each module and slot was defined as, so that one used two ways is not given the other's schema.
  const forms = new Map<string, string>();
  const once = (key: string, form: string) => {
    if (forms.has(key) && forms.get(key) !== form) throw new Error(`${key} is both ${forms.get(key)} and ${form}`);
    forms.set(key, form);
    leading.add(key);
  };
  const declaration = (dir: string, name: string) => index.packages.get(dir)?.types.get(name);

  function schema(node: GoType, file: Source): Schema {
    switch (node.kind) {
      case 'ptr':
        return schema(node.elem, file);
      case 'slice':
      case 'array':
        if (node.elem.kind === 'name' && ['byte', 'uint8'].includes(node.elem.name) && !node.elem.pkg)
          return { type: 'string', contentEncoding: 'base64' };
        // JSON's null leaves a slice or map empty.
        return { type: node.kind === 'slice' ? ['array', 'null'] : 'array', items: schema(node.elem, file) };
      case 'map': {
        const keyType = node.key.kind === 'name' && !node.key.pkg ? BASIC[node.key.name] : undefined;
        return {
          type: ['object', 'null'],
          ...(keyType?.type === 'integer' && { propertyNames: { pattern: '^-?[0-9]+$' } }),
          additionalProperties: schema(node.value, file),
        };
      }
      case 'struct':
        return struct(node.fields, file);
      case 'name': {
        const target = resolve(index, node, file);
        if ('basic' in target) return BASIC[target.basic];
        if ('external' in target) {
          if (EXTERNAL[target.external]) return EXTERNAL[target.external];
          open.add(target.external);
          return {};
        }
        return named(target.dir, target.name);
      }
      default:
        return {};
    }
  }

  // `return json.Unmarshal(data, &m.Field)` decodes into one field, as that field.
  function decodedAsField(method: FuncEntry, declared: TypeDeclaration): Schema | undefined {
    const call = matches<{ target: Node; call: Node }>(method.body, UNMARSHAL_INTO)[0];
    if (!call || declared.type.kind !== 'struct') return;
    const statement = call.call.parent;
    const returned = statement?.type === 'expression_list' && statement.parent?.type === 'return_statement';
    if (!returned || call.target.type !== 'selector_expression') return;
    const name = field(call.target, 'field').text;
    const decoded = declared.type.fields.find(candidate => candidate.names.includes(name));
    if (!decoded) return;
    const tag = tags(decoded.tag);
    return tag.caddy !== undefined
      ? slot(decoded.type, declared.file, options(tag.caddy))
      : schema(decoded.type, declared.file);
  }

  function named(dir: string, name: string): Schema {
    const qualifiedName = `${dir}.${name}`;
    return define(goKey(dir, name), () => {
      const declared = declaration(dir, name);
      if (!declared) {
        open.add(qualifiedName);
        return {};
      }
      const methods = index.packages.get(dir)?.methods.get(name) || new Map<string, FuncEntry>();
      let out: Schema;
      const unmarshalJSON = methods.get('UnmarshalJSON');
      if (DECODERS[qualifiedName]) out = DECODERS[qualifiedName];
      else if (unmarshalJSON) {
        const decoded = decodedAsField(unmarshalJSON, declared);
        if (!decoded) open.add(qualifiedName);
        out = decoded ?? {};
      } else if (methods.has('UnmarshalText')) out = STRING;
      else if (declared.type.kind === 'struct') out = struct(declared.type.fields, declared.file);
      else out = schema(declared.type, declared.file);
      return documented(out, declared.doc);
    });
  }

  // A field's key and schema, or undefined for one JSON skips.
  function member(decoded: Field, file: Source): { json: string; schema: Schema } | undefined {
    const tag = tags(decoded.tag);
    const [json, ...flags] = (tag.json ?? '').split(',');
    if (json === '-' && !flags.length) return;
    let value = tag.caddy !== undefined ? slot(decoded.type, file, options(tag.caddy)) : schema(decoded.type, file);
    if (flags.includes('string')) value = { type: 'string', description: 'A value written as a JSON string.' };
    return { json, schema: documented(value, decoded.doc) };
  }

  interface Fields {
    properties: Record<string, Schema>;
    // Whether other keys may be there: an embedded type the schema cannot see.
    open: boolean;
  }
  // Fields, those of embedded structs promoted, as JSON reads them.
  function fields(list: Field[], file: Source, out: Fields = { properties: {}, open: false }, depth = 0): Fields {
    const embedded: Field[] = [];
    for (const decoded of list) {
      if (decoded.embedded) {
        embedded.push(decoded);
        continue;
      }
      for (const name of decoded.names) {
        if (!exported(name)) continue;
        const found = member(decoded, file);
        if (found) {
          const json = found.json || name;
          if (!(json in out.properties)) out.properties[json] = found.schema;
        }
      }
    }
    for (const decoded of embedded) {
      const json = (tags(decoded.tag).json ?? '').split(',')[0];
      if (json === '-') continue;
      const base = decoded.type.kind === 'ptr' ? decoded.type.elem : decoded.type;
      if (base.kind !== 'name') continue;
      if (json) {
        const found = member(decoded, file) as { schema: Schema };
        if (!(json in out.properties)) out.properties[json] = found.schema;
        continue;
      }
      const target = resolve(index, base, file);
      if ('external' in target) {
        if (!EMPTY.test(target.external)) {
          open.add(target.external);
          out.open = true;
        }
        continue;
      }
      const declared = 'dir' in target ? declaration(target.dir, target.name) : undefined;
      if (declared?.type.kind === 'struct' && depth < 8) fields(declared.type.fields, declared.file, out, depth + 1);
      else if (declared && exported(base.name) && !(base.name in out.properties))
        out.properties[base.name] = schema(base, file);
      else if (!declared) out.open = true;
    }
    return out;
  }

  function struct(list: Field[], file: Source): Schema {
    const { properties, open: unknown } = fields(list, file);
    return {
      type: 'object',
      properties: { ...properties, '@id': ID },
      ...(!unknown && { additionalProperties: false }),
    };
  }

  // How a slot's Go type holds its modules.
  function formOf(node: GoType, file: Source): Form {
    if (node.kind === 'ptr') return formOf(node.elem, file);
    if (node.kind === 'slice') return { list: formOf(node.elem, file) };
    if (node.kind === 'map') return { map: formOf(node.value, file) };
    if (node.kind !== 'name') throw new Error(`Unknown module slot type ${node.kind}`);
    const target = resolve(index, node, file);
    if ('external' in target && target.external === 'encoding/json.RawMessage') return 'raw';
    const declared = 'dir' in target ? declaration(target.dir, target.name) : undefined;
    if (!declared) throw new Error(`Unknown module slot type ${node.name}`);
    return formOf(declared.type, declared.file);
  }

  // A module slot, by the shape of its Go type: a raw message holds one module, a slice many, a map many by key.
  function slot(node: GoType, file: Source, tag: Record<string, string>): Schema {
    const ns = tag.namespace ?? '';
    const inline = tag.inline_key;
    const build = (form: Form): Schema => {
      if (form === 'raw') {
        if (!inline) throw new Error(`Module slot of ${ns} without inline_key`);
        return inlined(ns, inline);
      }
      if ('list' in form) return { type: 'array', items: build(form.list) };
      if (form.map === 'raw' && !inline) return moduleMap(ns);
      return { type: 'object', additionalProperties: build(form.map) };
    };
    return build(formOf(node, file));
  }

  // One module named by its `inline` key: a union of those Caddy ships and one for plugins.
  function inlined(ns: string, inline: string): Schema {
    const key = slotKey(ns);
    once(key, `a slot by ${inline}`);
    return define(key, () => {
      const names = inNamespace(found, ns);
      const description = `A module of the \`${ns}\` namespace, named by \`${inline}\`.`;
      return { description, anyOf: [...names.map(id => value(id, inline)), unshipped(ns, inline, names)] };
    });
  }
  // A module Caddy does not ship, from a plugin: any object whose inline key names none it does. Code generators type
  // it as an object with only that key, which leaves the shipped modules' own fields checked.
  function unshipped(ns: string, inline: string, names: string[]): Schema {
    let key = `${ns}.plugin`;
    while (found.has(key) || key in definitions) key += '_';
    leading.add(key);
    return define(key, () => ({
      description: `A module of the \`${ns}\` namespace that Caddy does not ship, accepted unchecked.`,
      type: 'object',
      required: [inline],
      properties: {
        [inline]: {
          description: `The name of a module in the \`${ns}\` namespace.`,
          type: 'string',
          ...(names.length && { not: { enum: names.map(short) } }),
        },
      },
    }));
  }
  // A module's config: its struct, with an inline key that key's constant added and required.
  function value(id: string, inline?: string): Schema {
    const module = found.get(id) as CaddyModule;
    const base = named(module.dir, module.name);
    once(id, inline ? `a module by ${inline}` : 'a module by name');
    if (!(id in definitions)) {
      definitions[id] = {};
      pending.push(() => {
        const resolved = definitions[(base.$ref as string).split('/').pop() as string];
        const tag = { [inline as string]: { const: short(id) } };
        definitions[id] = !inline
          ? { ...resolved }
          : resolved.properties
            ? {
                ...resolved,
                properties: { ...tag, ...resolved.properties, ...tag },
                required: [inline, ...(resolved.required || [])],
              }
            : resolved.additionalProperties !== undefined
              ? // A map, such as the `vars` handler's: its entries beside the key.
                {
                  ...(resolved.description && { description: resolved.description }),
                  type: 'object',
                  properties: tag,
                  required: [inline],
                  additionalProperties: resolved.additionalProperties,
                }
              : { allOf: [base, { properties: tag, required: [inline] }] };
      });
    }
    return ref(id);
  }
  // Modules by name, the name being the key. Others are accepted unchecked.
  function moduleMap(ns: string): Schema {
    const key = slotKey(ns);
    once(key, 'a map of modules');
    return define(key, () => ({
      description: `Modules of the \`${ns}\` namespace, by name.`,
      type: 'object',
      properties: Object.fromEntries(inNamespace(found, ns).map(id => [short(id), value(id)])),
    }));
  }

  const root = named('', 'Config');
  for (const fill of pending) fill();
  const top = definitions[(root.$ref as string).split('/').pop() as string];
  const ordered = Object.fromEntries(
    [...Object.entries(definitions)].sort(([a], [b]) => Number(leading.has(b)) - Number(leading.has(a))),
  );
  return {
    schema: document({
      title: 'Caddy JSON config',
      ...top,
      description: `${top.description}\n\nModules Caddy does not ship are accepted unchecked.`,
      definitions: ordered,
    }),
    open: [...open].sort(),
  };
}

// A call of a function or method: what is called, by name or after a dot.
const CALL = '(call_expression function: [(identifier) (selector_expression)] @function) @call';
// A selector `x.NextBlock`, as in a loop over a block: `for d.NextBlock(0) {`.
const NEXT_BLOCK = '(selector_expression field: (field_identifier) @field (#eq? @field "NextBlock"))';
// `id := "namespace." + name`, `id = …` or `var id = …`: where a variable is set.
const SET = `
  (short_var_declaration left: (expression_list (identifier) @name .) right: (expression_list . (_) @value)) @at
  (assignment_statement left: (expression_list (identifier) @name .) right: (expression_list . (_) @value)) @at
  (var_spec name: (identifier) @name . value: (expression_list . (_) @value)) @at`;
// `&T{…}` or `&x`, with or without a package.
const ADDRESS = `(unary_expression operator: "&" operand: [
  (composite_literal type: [(type_identifier) (qualified_type)] @type)
  (identifier) @type
  (selector_expression) @type
])`;

// shared: the name a call calls, and the package qualifier before it, if any; nothing for a call of what an expression
// gives.
function callee(call: Node): { name: string; qualifier: string; at: Node } | undefined {
  if (call.childForFieldName('type_arguments')) return;
  const fn = field(call, 'function');
  if (fn.type === 'identifier') return { name: fn.text, qualifier: '', at: fn };
  const operand = fn.childForFieldName('operand');
  if (operand?.type !== 'identifier') return;
  const name = field(fn, 'field');
  return { name: name.text, qualifier: operand.text, at: name };
}
// The names of the functions and methods called under `nodes`.
const calledNames = (nodes: Node[]) =>
  within(nodes, CALL).map(({ function: fn }) => (fn.type === 'identifier' ? fn : field(fn, 'field')).text);
// The statements of a block.
const statements = (block: Node): Node[] => {
  const list = block.namedChildren.find(child => child?.type === 'statement_list');
  return list ? children(list) : [];
};

// What a Caddyfile directive or subdirective reads: `subs` are the `case` labels of the switch a `for d.NextBlock(…)`
// loop runs, and `routes` says the block holds directives (a subroute).
interface Block {
  subs: Map<string, Block>;
  routes: boolean;
  // The comment that shows the syntax: an indented block.
  doc: string;
}
// A parser: a function or method, or the body of a function literal.
interface CaddyfileParser {
  body: Node;
  file: Source;
  doc: string;
  name?: string;
}
// What a parser calls: the module IDs of an `UnmarshalModule` call, or another function.
type Called = { at: number } & ({ modules: string[]; dynamic: boolean } | { func: FuncEntry; name?: string });

// The Caddyfile parsers.
function parsers(index: Index, found: Modules) {
  const SUBROUTE = new Set(['ParseSegmentAsSubroute', 'parseSegmentAsConfig']);
  const empty = (): Block => ({ subs: new Map(), routes: false, doc: '' });
  const merge = (into: Block, from: Block): Block => {
    for (const [name, child] of from.subs) {
      const known = into.subs.get(name);
      if (!known) into.subs.set(name, child);
      else if (known !== child) merge(known, child);
    }
    into.routes ||= from.routes;
    into.doc ||= from.doc;
    return into;
  };
  // The module IDs of caddyfile.UnmarshalModule(d, "namespace.name"), or of (d, "namespace." + name), whose name the
  // block gives. The ID may be a variable set before: modID := "namespace." + name.
  function unmarshalled(call: Node, nodes: Node[]) {
    const given = args(call);
    let id: Node | undefined = given[1];
    if (id?.type === 'identifier' && given.length === 2) {
      const name = id.text;
      const set = within(nodes, SET)
        .filter(candidate => candidate.name.text === name && candidate.at.startIndex < call.startIndex)
        .sort((a, b) => b.at.startIndex - a.at.startIndex)[0];
      if (set) id = set.value;
    }
    const [first, ...rest] = id ? terms(id) : [];
    if (!first || !STRING_NODE.test(first.type)) return;
    const dynamic = rest.length > 0;
    const prefix = literal(first);
    return { modules: dynamic ? inNamespace(found, prefix.replace(/\.$/, '')) : [prefix], dynamic };
  }
  // Functions `nodes` call, and the UnmarshalCaddyfile methods of the types they create when they call one, in order.
  function callees(nodes: Node[], file: Source): Called[] {
    const out: Called[] = [];
    for (const { call } of within(nodes, CALL)) {
      const called = callee(call);
      if (!called) continue;
      if (called.name === 'UnmarshalModule') {
        const ids = unmarshalled(call, nodes);
        if (ids) out.push({ ...ids, at: called.at.startIndex });
        continue;
      }
      const func = go.packageOf(index, file, called.qualifier)?.funcs.get(called.name);
      if (func) out.push({ func, name: called.name, at: called.at.startIndex });
    }
    if (calledNames(nodes).includes('UnmarshalCaddyfile')) {
      // new(T), &T{…}, with or without a package.
      const created = [
        ...within(nodes, CREATED)
          .filter(({ new: isNew }) => isNew)
          .map(({ new: at, type }) => ({ at, type })),
        ...within(nodes, ADDRESS).map(({ type }) => ({ at: type, type })),
      ];
      for (const { at, type } of created) {
        const typed = qualified(type);
        const method =
          typed && go.packageOf(index, file, typed.qualifier)?.methods.get(typed.name)?.get('UnmarshalCaddyfile');
        if (method) out.push({ func: method, at: at.startIndex });
      }
    }
    return out.sort((a, b) => a.at - b.at);
  }
  const memo = new Map<CaddyfileParser, Block>();
  const module = (id: string): Block => {
    const entry = found.get(id);
    const method = entry && index.packages.get(entry.dir)?.methods.get(entry.name)?.get('UnmarshalCaddyfile');
    return method ? func(method) : empty();
  };
  function func(entry: CaddyfileParser): Block {
    const known = memo.get(entry);
    if (known) return known;
    const node = empty();
    memo.set(entry, node);
    merge(node, range([entry.body], entry.file, 0));
    if (/^\t/m.test(entry.doc)) node.doc = entry.doc;
    return node;
  }
  // What `nodes` read: the blocks of their own loops, else those of what they call.
  function range(nodes: Node[], file: Source, depth: number): Block {
    const node = empty();
    const loops: Node[] = [];
    for (const { loop: statement } of within(nodes, '(for_statement) @loop')) {
      if (loops.some(outer => contains(outer, statement))) continue;
      const body = field(statement, 'body');
      const header = children(statement).filter(child => child.id !== body.id);
      if (!within(header, NEXT_BLOCK).length) continue;
      loops.push(statement);
      merge(node, loop(statements(body), file, depth));
    }
    if (calledNames(nodes).some(name => SUBROUTE.has(name))) node.routes = true;
    if (!loops.length && depth < 4) {
      for (const called of callees(nodes, file)) {
        if ('modules' in called) called.modules.forEach(id => merge(node, module(id)));
        else if (!called.name || !SUBROUTE.has(called.name))
          merge(node, depth ? range([called.func.body], called.func.file, depth + 1) : func(called.func));
      }
    }
    return node;
  }
  // The body of a NextBlock loop: the labels of its first switch, each with what its case reads.
  function loop(nodes: Node[], file: Source, depth: number): Block {
    const node = empty();
    const statement = nodes.find(child => /^(expression|type)_switch_statement$/.test(child.type));
    if (!statement) return range(nodes, file, depth + 1);
    for (const label of children(statement)) {
      if (!/^(expression_case|type_case|default_case)$/.test(label.type)) continue;
      const values = (
        label.type === 'expression_case' ? [label.childForFieldName('value')] : label.childrenForFieldName('type')
      ).filter((value): value is Node => value !== null);
      const code = children(label).filter(child => !values.some(value => value.id === child.id));
      if (label.type === 'default_case') {
        // Modules named by the subdirective: caddyfile.UnmarshalModule(d, "namespace." + name).
        for (const called of callees(code, file)) {
          if ('modules' in called && called.dynamic)
            for (const id of called.modules) node.subs.set(short(id), module(id));
        }
        continue;
      }
      const names = within(values, '[(interpreted_string_literal) (raw_string_literal)] @name').map(({ name }) =>
        literal(name),
      );
      const child = range(code, file, depth + 1);
      for (const name of names) node.subs.set(name, child);
    }
    return node;
  }
  return { func, module, range };
}

// Registered directives and global options: Map name → the parser's func, or the body of a function literal.
function registrations(index: Index, kind: string[]): Map<string, CaddyfileParser> {
  const out = new Map<string, CaddyfileParser>();
  for (const pkg of index.packages.values()) {
    if (SKIP.test(pkg.dir)) continue;
    for (const entry of pkg.all) {
      for (const { call } of matches(entry.body, CALL)) {
        const called = callee(call);
        const [name, parser] = args(call);
        if (!called || !kind.includes(called.name) || !(name && STRING_NODE.test(name.type))) continue;
        if (parser?.type === 'func_literal') {
          out.set(literal(name), { body: field(parser, 'body'), file: entry.file, doc: '' });
          continue;
        }
        const target = parser && qualified(parser);
        if (!target) continue;
        const func = go.packageOf(index, entry.file, target.qualifier)?.funcs.get(target.name);
        if (func && !out.has(literal(name))) out.set(literal(name), func);
      }
    }
  }
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
}

// The Caddyfile as nested objects: { global: {option: value}, "(snippet)": block, "site address": block }. A block maps
// directives and `@matcher` definitions to values; a value is `true` (no arguments), one argument, a list of them, an
// object of subdirectives with its arguments under `args`, or a list of those for a repeated directive.
export function caddyfile(index: Index, found: Modules = modules(index)): Schema {
  const parsed = parsers(index, found);
  const definitions: Record<string, Schema> = {};
  const ref = (name: string): Schema => ({ $ref: `#/definitions/${name}` });
  const scalar: Schema = { type: ['string', 'number'] };
  const argsSchema: Schema = {
    description: 'Arguments on the line of the directive.',
    ...many(scalar),
  };
  definitions.any = {
    type: ['boolean', 'string', 'number', 'array', 'object'],
    description: 'A directive Caddy does not ship, from a plugin.',
  };
  const syntax = (doc: string): string[] => {
    const lines = doc.split('\n');
    const start = lines.findIndex(line => line.startsWith('\t'));
    return start < 0 ? [] : lines.slice(start).filter(line => line.startsWith('\t'));
  };
  // Lines of a syntax block that start with the subdirective's name.
  const lineOf = (lines: string[], name: string) =>
    lines
      .map(line => line.trim())
      .filter(line => line === name || line.startsWith(`${name} `))
      .join('\n');
  const describe = (schema: Schema, doc: string): Schema => {
    const description = text(doc);
    return description ? { ...schema, description } : schema;
  };
  let count = 0;
  const seen = new Map<Block, string>();
  // A block's object, its subdirectives typed.
  function block(node: Block, lines: string[]): Schema {
    if (node.routes) return { allOf: [ref('site')], properties: { args: argsSchema } };
    const known = seen.get(node);
    if (known) return ref(known);
    const name = `block${count++}`;
    seen.set(node, name);
    const subs = [...node.subs.keys()].sort();
    const inner = node.doc ? syntax(node.doc) : lines;
    definitions[name] = {
      type: 'object',
      properties: {
        args: argsSchema,
        ...Object.fromEntries(
          subs.map(sub => [sub, describe(value(node.subs.get(sub) as Block, inner), lineOf(lines, sub))]),
        ),
      },
      patternProperties: { '^@': {} },
    };
    return ref(name);
  }
  // A directive's value, alone or repeated.
  function value(node: Block, lines: string[] = []): Schema {
    const inner = node.doc ? syntax(node.doc) : lines;
    if (!node.subs.size && !node.routes) return ref('plain');
    const object = block(node, inner);
    const one = { anyOf: [{ const: true }, scalar, { type: 'array', items: scalar }, object] };
    return { anyOf: [{ const: true }, scalar, object, { type: 'array', items: one }] };
  }
  definitions.plain = {
    anyOf: [
      { const: true },
      scalar,
      {
        type: 'array',
        items: { anyOf: [{ const: true }, scalar, { type: 'array', items: scalar }, { type: 'object' }] },
      },
      { type: 'object' },
    ],
  };
  const map = (
    registered: Map<string, CaddyfileParser>,
    extra: Record<string, Schema> = {},
  ): Record<string, Schema> => {
    const properties: Record<string, Schema> = {};
    for (const [name, entry] of registered) {
      const node = entry.name ? parsed.func(entry) : parsed.range([entry.body], entry.file, 1);
      properties[name] = describe(value(node), node.doc || entry.doc);
    }
    return { ...extra, ...properties };
  };
  const IMPORT: Schema = {
    allOf: [ref('plain')],
    description:
      'import <pattern> [<args...>] [{ <blocks...> }]\n\nThe tokens of a snippet, or of the files matching a pattern.',
  };
  const directives = map(registrations(index, ['RegisterDirective', 'RegisterHandlerDirective']), { import: IMPORT });
  const options = map(registrations(index, ['RegisterGlobalOption']), { import: IMPORT });
  // Request matchers: the http.matchers modules, `not` holding more of them.
  const matchers: Record<string, Schema> = {};
  for (const id of inNamespace(found, 'http.matchers')) {
    const node = parsed.module(id);
    matchers[short(id)] = describe(
      short(id) === 'not' ? many(ref('matcher')) : value(node),
      node.doc || (found.get(id) as CaddyModule).doc,
    );
  }
  const open = (properties: Record<string, Schema>, extra?: Record<string, Schema>): Schema => ({
    type: 'object',
    properties,
    ...(extra && { patternProperties: extra }),
    additionalProperties: ref('any'),
  });
  definitions.matcher = {
    description: 'A named request matcher: matchers by name, all of which must match, or a CEL expression.',
    anyOf: [STRING, open(matchers)],
  };
  definitions.site = open(directives, { '^@.': ref('matcher') });
  // A snippet may hold anything it is imported into, so it only types what it knows.
  definitions.snippet = { type: 'object', properties: directives, patternProperties: { '^@.': ref('matcher') } };
  return document({
    title: 'Caddyfile',
    description:
      'A Caddyfile as nested objects: `global` holds the global options, `(name)` a snippet, `&(name)` a named route, and any other key is a site address. Directives Caddy does not ship are accepted.',
    properties: {
      global: { description: 'The global options block.', ...open(options) },
    },
    patternProperties: { '^\\(.+\\)$': ref('snippet'), '^&\\(.+\\)$': ref('site') },
    additionalProperties: ref('site'),
    definitions,
  });
}

// Both schemas from the source files: Map path → text.
export async function convert(files: Map<string, string>): Promise<{ config: Config; caddyfile: Schema }> {
  const index = await go.read(new Map([...files].filter(([file]) => !SKIP.test(file))), MODULE);
  const found = modules(index);
  return { config: config(index, found), caddyfile: caddyfile(index, found) };
}

const generator = defineGenerator({
  app: 'caddy',
  repository: REPOSITORY,
  versions: githubReleases(REPOSITORY, { versioning: semverVersioning }),
  // The sources are every Go file of a release, read from its archive.
  ref: release => `refs/tags/${release.version}`,
  sources: {},
  async convert(_, context) {
    const files = await context.tree(file => file.endsWith('.go') || file === 'LICENSE', { archive: 'zip' });
    const { config: json, caddyfile: schema } = await convert(files);
    return {
      schemas: { caddyfile: schema, config: json.schema },
      named: ['config'],
      details: { license: `${REPOSITORY} ${context.release.version}\n\n${files.get('LICENSE')}`, open: json.open },
    };
  },
  expect: output => [
    ...check({ caddyfile: { at: '/definitions/site', keys: 40, has: ['reverse_proxy'] } }, output).problems,
    ...check({ caddyfile: { at: '/properties/global', keys: 30 } }, output).problems,
    // Each module is a definition.
    ...(Object.keys(output.schemas.config?.definitions ?? {}).length < 100 ? ['config: fewer than 100 modules'] : []),
  ],
  source: context => `https://codeload.github.com/${REPOSITORY}/zip/${context.ref}`,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
