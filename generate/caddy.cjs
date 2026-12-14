// Caddy publishes no schema of its JSON config or its Caddyfile. Both are read from its Go source, as text: modules from
// the IDs their CaddyModule methods return, keys from the `json:` tags of their structs and module slots from the
// `caddy:"namespace=… inline_key=…"` tags (`config`); directives, global options, matchers and subdirectives from the
// Caddyfile registrations and the `case` labels of the functions that parse them (`caddyfile`).
const path = require('node:path');
const semver = require('semver');
const JSZip = require('jszip');
const { DIALECT, emit } = require('../lib/emit.ts');
const { bytes, github } = require('../lib/upstream.ts');
const { choose } = require('../lib/versions.ts');
const go = require('./caddy/go.cjs');
const { matches, string: literal } = require('../lib/source.ts');

const REPOSITORY = 'caddyserver/caddy';
const MODULE = 'github.com/caddyserver/caddy/v2';
// Directories that are not part of a Caddy build.
const SKIP = /(^|\/)(testdata|testmocks|caddytest)(\/|$)/;

// Go doc text as plain text: paragraphs joined into lines, indented blocks kept as they are.
function text(comment) {
  const out = [];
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
const documented = (schema, comment) => {
  const description = text(comment || '');
  return {
    ...schema,
    ...(description && { description }),
    ...(DEPRECATED.test(comment || '') && { deprecated: true }),
  };
};

// The matches of a query under each of `nodes`, in order.
const within = (nodes, query) => nodes.flatMap(node => matches(node, query));
// Whether node `inner` lies inside node `outer`.
const contains = (outer, inner) => inner.startIndex >= outer.startIndex && inner.endIndex <= outer.endIndex;
// The arguments of a call, comments left out.
const argumentsOf = call => call.childForFieldName('arguments').namedChildren.filter(node => node.type !== 'comment');
const STRING = /^(interpreted|raw)_string_literal$/;
// The operands of a sum, `"a." + b` being ["a.", b], left to right.
const terms = node =>
  node.type === 'binary_expression' && node.childForFieldName('operator').text === '+'
    ? [...terms(node.childForFieldName('left')), ...terms(node.childForFieldName('right'))]
    : [node];

// `ID: "http.handlers." + "x"` in a CaddyModule method.
const MODULE_ID =
  '(keyed_element key: (literal_element (identifier) @key (#eq? @key "ID")) value: (literal_element (_) @value))';
// `new(T)` and `&T{…}`, with or without a package: the type the method creates.
const CREATED = `
  (call_expression function: (identifier) @new (#eq? @new "new") arguments: (argument_list . (_) @type)) @at
  (unary_expression operator: "&" operand: (composite_literal type: [(type_identifier) (qualified_type)] @type)) @at`;
// A type or a value named with or without a package: { qualifier, name }.
function qualified(node) {
  if (/^(type_identifier|identifier)$/.test(node.type)) return { qualifier: '', name: node.text };
  if (node.type === 'qualified_type')
    return { qualifier: node.childForFieldName('package').text, name: node.childForFieldName('name').text };
  if (node.type === 'selector_expression' && node.childForFieldName('operand').type === 'identifier')
    return { qualifier: node.childForFieldName('operand').text, name: node.childForFieldName('field').text };
}

// Every module: { id, dir, name (the Go type), doc }.
function modules(index) {
  const out = new Map();
  for (const pkg of index.packages.values()) {
    if (SKIP.test(pkg.dir)) continue;
    for (const [receiver, methods] of pkg.methods) {
      const method = methods.get('CaddyModule');
      if (!method) continue;
      const value = matches(method.body, MODULE_ID)[0]?.value;
      // The literal start of the ID; one built at run time, such as a config adapter's, has none.
      const parts = value ? terms(value) : [];
      const end = parts.findIndex(part => !STRING.test(part.type));
      const literals = end < 0 ? parts : parts.slice(0, end);
      if (!literals.length) continue;
      const id = literals.map(literal).join('');
      // The type New returns, which is the receiver's in all but a few.
      let name = receiver,
        dir = pkg.dir;
      const created = matches(method.body, CREATED).sort((a, b) => a.at.startIndex - b.at.startIndex)[0];
      const type = created && qualified(created.type);
      if (type) {
        const found = go.where(index, method.file, type.qualifier);
        if (found.dir !== undefined) {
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
const namespace = id => (id.includes('.') ? id.slice(0, id.lastIndexOf('.')) : '');
const short = id => id.slice(id.lastIndexOf('.') + 1);
const inNamespace = (all, ns) => [...all.keys()].filter(id => namespace(id) === ns);

const { tags } = require('../lib/go.ts');
const options = tag =>
  Object.fromEntries(
    tag
      .split(' ')
      .filter(Boolean)
      .map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
  );
const exported = name => /^\p{Lu}/u.test(name);

const string = { type: 'string' };
const integer = { type: 'integer' };
const DURATION = {
  anyOf: [
    {
      type: 'string',
      pattern: '^([+-]?([0-9]*\\.)?[0-9]+(ns|us|µs|μs|ms|s|m|h|d))+$|^0$',
      description: 'A duration such as "300ms", "1.5h" or "2d".',
    },
    { type: 'integer', description: 'Nanoseconds.' },
  ],
};
// Types outside the module, by import path and name. Any other is left open.
const EXTERNAL = {
  'time.Duration': { type: 'integer', description: 'Nanoseconds.' },
  'time.Time': { type: 'string', format: 'date-time' },
  'encoding/json.RawMessage': {},
  'net/http.Header': { type: 'object', additionalProperties: { type: ['array', 'null'], items: string } },
  'net/url.Values': { type: 'object', additionalProperties: { type: ['array', 'null'], items: string } },
  'net.IP': string,
  'net.IPNet': { type: 'object' },
  'net/netip.Addr': string,
  'net/netip.Prefix': string,
  'net/netip.AddrPort': string,
  'math/big.Int': integer,
  'os.FileMode': integer,
  'io/fs.FileMode': integer,
};
// Embedded types with no exported fields.
const EMPTY = /^(sync\.\w+|sync\/atomic\.\w+|context\.Context)$/;
// Repository types that decode themselves, by `dir.Name`. Others that do and are not here are left open.
const DECODERS = {
  '.Duration': DURATION,
  'modules/caddyhttp.WeakString': {
    type: ['string', 'number', 'boolean', 'null'],
    description: 'Any value, read as text.',
  },
  'modules/caddyhttp.StringArray': { anyOf: [string, { type: 'array', items: string }] },
  'modules/caddyhttp.MatchExpression': {
    anyOf: [
      string,
      {
        type: 'object',
        properties: { expr: string, name: string },
        required: ['expr', 'name'],
        additionalProperties: false,
      },
    ],
  },
  'modules/caddytls.bigInt': { type: 'string', pattern: '^[+-]?[0-9]+$' },
  'modules/caddytls.PublicKeyAlgorithm': string,
  'modules/caddypki/acmeserver.ACMEChallenge': string,
  'modules/logging.fileMode': { type: 'string', pattern: '^[0-7]{1,4}$' },
};
const ID = {
  type: ['string', 'number'],
  description: 'An ID for this object, to reach it by `/id/…` in the admin API. Caddy removes it before reading.',
};
const BASIC = {
  string,
  bool: { type: 'boolean' },
  float32: { type: 'number' },
  float64: { type: 'number' },
  any: {},
  error: {},
  ...Object.fromEntries(['int', 'int8', 'int16', 'int32', 'int64', 'rune'].map(name => [name, integer])),
  ...Object.fromEntries(
    ['uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'byte'].map(name => [name, { ...integer, minimum: 0 }]),
  ),
};

// `pkg.Unmarshal(data, &target)`, as in `return json.Unmarshal(data, &m.Field)`.
const UNMARSHAL_INTO = `(call_expression
  function: (selector_expression operand: (identifier) field: (field_identifier) @name (#eq? @name "Unmarshal"))
  arguments: (argument_list . (identifier) . (unary_expression operator: "&" operand: (_) @target))) @call`;

// The JSON config: the struct `caddy.Config` and every module reachable from it. Definitions are named for what they
// are, so that generated types read well: a module by its ID (`http.handlers.reverse_proxy`), a module slot by its
// namespace (`http.handlers`), any other type by its Go package and name (`caddyhttp.Route`). A slot that names its
// module by an inline key is a union of the modules Caddy ships, each with that key as a constant, which code generators
// turn into a discriminated union, and of one for plugins (`http.handlers.plugin`) that takes any other name. Modules by
// name, such as apps, accept ones Caddy does not ship too.
function config(index, found = modules(index)) {
  const definitions = {};
  const open = new Set();
  const pending = [];
  // Modules and slots, which come first, so that a module's name wins over its Go type's where both are one schema.
  const leading = new Set();
  const ref = key => ({ $ref: `#/definitions/${key}` });
  const define = (key, build) => {
    if (!(key in definitions)) {
      definitions[key] = {};
      Object.assign(definitions[key], build());
    }
    return ref(key);
  };
  // `modules/caddyhttp/reverseproxy` and `Handler` are `reverseproxy.Handler`, the root package's types `caddy.…`, and
  // the whole directory where two packages share a name.
  const goKeys = new Map();
  const taken = new Set();
  const goKey = (dir, name) => {
    const qualified = `${dir}.${name}`;
    if (!goKeys.has(qualified)) {
      let key = `${dir.split('/').pop() || 'caddy'}.${name}`;
      if (taken.has(key)) key = `${dir.replace(/\//g, '.')}.${name}`;
      taken.add(key);
      goKeys.set(qualified, key);
    }
    return goKeys.get(qualified);
  };
  // The root namespace holds the apps; a namespace that is also a module's ID, such as a filter encoder's, is set apart.
  const slotKey = ns => (!ns ? 'apps' : found.has(ns) ? `${ns}.modules` : ns);
  // What each module and slot was defined as, so that one used two ways is not given the other's schema.
  const forms = new Map();
  const once = (key, form) => {
    if (forms.has(key) && forms.get(key) !== form) throw new Error(`${key} is both ${forms.get(key)} and ${form}`);
    forms.set(key, form);
    leading.add(key);
  };
  const declaration = (dir, name) => index.packages.get(dir)?.types.get(name);

  // The type a name refers to in a file: { dir, name } in the module, or { external }.
  const resolve = (node, file) => {
    if (!node.pkg && BASIC[node.name]) return { basic: node.name };
    const at = go.where(index, file, node.pkg);
    return at.external ? { external: `${at.external}.${node.name}` } : { dir: at.dir, name: node.name };
  };

  function schema(node, file) {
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
        return struct(node, file);
      case 'name': {
        const target = resolve(node, file);
        if (target.basic) return BASIC[target.basic];
        if (target.external) {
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

  function named(dir, name) {
    const qualified = `${dir}.${name}`;
    return define(goKey(dir, name), () => {
      const declared = declaration(dir, name);
      if (!declared) {
        open.add(qualified);
        return {};
      }
      const methods = index.packages.get(dir).methods.get(name) || new Map();
      let out;
      if (DECODERS[qualified]) out = DECODERS[qualified];
      else if (methods.has('UnmarshalJSON')) {
        // `return json.Unmarshal(data, &m.Field)` decodes into one field, as that field.
        const call = matches(methods.get('UnmarshalJSON').body, UNMARSHAL_INTO)[0];
        const target = call?.target;
        const returned =
          call?.call.parent.type === 'expression_list' && call.call.parent.parent.type === 'return_statement';
        const named = returned && target.type === 'selector_expression' && target.childForFieldName('field').text;
        const field =
          named && declared.type.kind === 'struct'
            ? declared.type.fields.find(f => f.names.includes(named))
            : undefined;
        if (field) {
          const tag = tags(field.tag);
          out =
            tag.caddy !== undefined
              ? slot(field.type, declared.file, options(tag.caddy))
              : schema(field.type, declared.file);
        } else {
          open.add(qualified);
          out = {};
        }
      } else if (methods.has('UnmarshalText')) out = string;
      else if (declared.type.kind === 'struct') out = struct(declared.type, declared.file);
      else out = schema(declared.type, declared.file);
      return documented(out, declared.doc);
    });
  }

  // A field's key and schema, or undefined for one JSON skips.
  function member(field, file) {
    const tag = tags(field.tag);
    const [json, ...flags] = (tag.json ?? '').split(',');
    if (json === '-' && !flags.length) return;
    let value = tag.caddy !== undefined ? slot(field.type, file, options(tag.caddy)) : schema(field.type, file);
    if (flags.includes('string')) value = { type: 'string', description: 'A value written as a JSON string.' };
    return { json, schema: documented(value, field.doc) };
  }

  // Fields, those of embedded structs promoted, as JSON reads them.
  function fields(node, file, out = { properties: {}, open: false }, depth = 0) {
    const embedded = [];
    for (const field of node.fields) {
      if (field.embedded) {
        embedded.push(field);
        continue;
      }
      for (const name of field.names) {
        if (!exported(name)) continue;
        const found = member(field, file);
        if (found) {
          const json = found.json || name;
          if (!(json in out.properties)) out.properties[json] = found.schema;
        }
      }
    }
    for (const field of embedded) {
      const tag = tags(field.tag);
      const json = (tag.json ?? '').split(',')[0];
      if (json === '-') continue;
      const base = field.type.kind === 'ptr' ? field.type.elem : field.type;
      if (base.kind !== 'name') continue;
      if (json) {
        const found = member(field, file);
        if (!(json in out.properties)) out.properties[json] = found.schema;
        continue;
      }
      const target = resolve(base, file);
      if (target.external) {
        if (!EMPTY.test(target.external)) {
          open.add(target.external);
          out.open = true;
        }
        continue;
      }
      const declared = target.dir !== undefined && declaration(target.dir, target.name);
      if (declared?.type.kind === 'struct' && depth < 8) fields(declared.type, declared.file, out, depth + 1);
      else if (declared && exported(base.name) && !(base.name in out.properties))
        out.properties[base.name] = schema(base, file);
      else if (!declared) out.open = true;
    }
    return out;
  }

  function struct(node, file) {
    const { properties, open: unknown } = fields(node, file);
    return {
      type: 'object',
      properties: { ...properties, '@id': ID },
      ...(!unknown && { additionalProperties: false }),
    };
  }

  // A module slot, by the shape of its Go type: a raw message holds one module, a slice many, a map many by key.
  function slot(node, file, { namespace: ns = '', inline_key: inline }) {
    const shape = (node, file) => {
      if (node.kind === 'ptr') return shape(node.elem, file);
      if (node.kind === 'slice') return { list: shape(node.elem, file) };
      if (node.kind === 'map') return { map: shape(node.value, file) };
      if (node.kind !== 'name') throw new Error(`Unknown module slot type ${node.kind}`);
      const target = resolve(node, file);
      if (target.external === 'encoding/json.RawMessage') return 'raw';
      const declared = target.dir !== undefined && declaration(target.dir, target.name);
      if (!declared) throw new Error(`Unknown module slot type ${node.name}`);
      return shape(declared.type, declared.file);
    };
    const build = form => {
      if (form === 'raw') {
        if (!inline) throw new Error(`Module slot of ${ns} without inline_key`);
        return inlined(ns, inline);
      }
      if (form.list) return { type: 'array', items: build(form.list) };
      if (form.map === 'raw' && !inline) return moduleMap(ns);
      return { type: 'object', additionalProperties: build(form.map) };
    };
    return build(shape(node, file));
  }

  // One module named by its `inline` key: a union of those Caddy ships and one for plugins.
  function inlined(ns, inline) {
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
  function unshipped(ns, inline, names) {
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
  function value(id, inline) {
    const module = found.get(id);
    const base = named(module.dir, module.name);
    once(id, inline ? `a module by ${inline}` : 'a module by name');
    if (!(id in definitions)) {
      definitions[id] = {};
      pending.push(() => {
        const resolved = definitions[base.$ref.split('/').pop()];
        const tag = { [inline]: { const: short(id) } };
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
  function moduleMap(ns) {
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
  const top = definitions[root.$ref.split('/').pop()];
  const ordered = Object.fromEntries(
    [...Object.entries(definitions)].sort(([a], [b]) => leading.has(b) - leading.has(a)),
  );
  return {
    schema: {
      $schema: DIALECT,
      title: 'Caddy JSON config',
      ...top,
      description: `${top.description}\n\nModules Caddy does not ship are accepted unchecked.`,
      definitions: ordered,
    },
    open: [...open].sort(),
    modules: found,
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

// The name a call calls, and the package qualifier before it, if any; nothing for a call of what an expression gives.
function callee(call) {
  if (call.childForFieldName('type_arguments')) return;
  const fn = call.childForFieldName('function');
  if (fn.type === 'identifier') return { name: fn.text, qualifier: '', at: fn };
  const operand = fn.childForFieldName('operand');
  if (operand?.type !== 'identifier') return;
  const field = fn.childForFieldName('field');
  return { name: field.text, qualifier: operand.text, at: field };
}
// The names of the functions and methods called under `nodes`.
const calledNames = nodes =>
  within(nodes, CALL).map(({ function: fn }) => (fn.type === 'identifier' ? fn : fn.childForFieldName('field')).text);

// The Caddyfile parsers. A block is { subs: Map name → block, routes, doc }: `subs` are the `case` labels of the
// switch a `for d.NextBlock(…)` loop runs, and `routes` says the block holds directives (a subroute).
function parsers(index, found) {
  const SUBROUTE = new Set(['ParseSegmentAsSubroute', 'parseSegmentAsConfig']);
  const empty = () => ({ subs: new Map(), routes: false, doc: '' });
  const merge = (into, from) => {
    for (const [name, child] of from.subs) {
      if (!into.subs.has(name)) into.subs.set(name, child);
      else if (into.subs.get(name) !== child) merge(into.subs.get(name), child);
    }
    into.routes ||= from.routes;
    into.doc ||= from.doc;
    return into;
  };
  // The module IDs of caddyfile.UnmarshalModule(d, "namespace.name"), or of (d, "namespace." + name), whose name the
  // block gives. The ID may be a variable set before: modID := "namespace." + name.
  function unmarshalled(call, nodes) {
    let id = argumentsOf(call)[1];
    if (id?.type === 'identifier' && argumentsOf(call).length === 2) {
      const set = within(nodes, SET)
        .filter(({ name, at }) => name.text === id.text && at.startIndex < call.startIndex)
        .sort((a, b) => b.at.startIndex - a.at.startIndex)[0];
      if (set) id = set.value;
    }
    const [first, ...rest] = id ? terms(id) : [];
    if (!first || !STRING.test(first.type)) return;
    const dynamic = rest.length > 0;
    const value = literal(first);
    return { modules: dynamic ? inNamespace(found, value.replace(/\.$/, '')) : [value], dynamic };
  }
  // Functions `nodes` call, and the UnmarshalCaddyfile methods of the types they create when they call one, in order.
  function callees(nodes, file) {
    const out = [];
    const pkgOf = qualifier => {
      const at = go.where(index, file, qualifier);
      return at.dir !== undefined ? index.packages.get(at.dir) : undefined;
    };
    for (const { call } of within(nodes, CALL)) {
      const called = callee(call);
      if (!called) continue;
      if (called.name === 'UnmarshalModule') {
        const ids = unmarshalled(call, nodes);
        if (ids) out.push({ ...ids, at: called.at.startIndex });
        continue;
      }
      const func = (called.qualifier ? pkgOf(called.qualifier) : index.packages.get(file.dir))?.funcs.get(called.name);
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
        const named = qualified(type);
        const pkg = named && (named.qualifier ? pkgOf(named.qualifier) : index.packages.get(file.dir));
        const method = pkg?.methods.get(named.name)?.get('UnmarshalCaddyfile');
        if (method) out.push({ func: method, at: at.startIndex });
      }
    }
    return out.sort((a, b) => a.at - b.at);
  }
  const memo = new Map();
  const module = id => {
    const entry = found.get(id);
    const method = entry && index.packages.get(entry.dir)?.methods.get(entry.name)?.get('UnmarshalCaddyfile');
    return method ? func(method) : empty();
  };
  function func(entry) {
    if (memo.has(entry)) return memo.get(entry);
    const node = empty();
    memo.set(entry, node);
    merge(node, range([entry.body], entry.file, 0));
    // The comment that shows the syntax: an indented block.
    if (/^\t/m.test(entry.doc)) node.doc = entry.doc;
    return node;
  }
  // What `nodes` read: the blocks of their own loops, else those of what they call.
  function range(nodes, file, depth) {
    const node = empty();
    const loops = [];
    for (const { loop: statement } of within(nodes, '(for_statement) @loop')) {
      if (loops.some(outer => contains(outer, statement))) continue;
      const body = statement.childForFieldName('body');
      const header = statement.namedChildren.filter(child => child.id !== body.id);
      if (!within(header, NEXT_BLOCK).length) continue;
      loops.push(statement);
      merge(node, loop(statements(body), file, depth));
    }
    if (calledNames(nodes).some(name => SUBROUTE.has(name))) node.routes = true;
    if (!loops.length && depth < 4) {
      for (const callee of callees(nodes, file)) {
        if (callee.modules) callee.modules.forEach(id => merge(node, module(id)));
        else if (!SUBROUTE.has(callee.name))
          merge(node, depth ? range([callee.func.body], callee.func.file, depth + 1) : func(callee.func));
      }
    }
    return node;
  }
  // The body of a NextBlock loop: the labels of its first switch, each with what its case reads.
  function loop(nodes, file, depth) {
    const node = empty();
    const statement = nodes.find(child => /^(expression|type)_switch_statement$/.test(child.type));
    if (!statement) return range(nodes, file, depth + 1);
    for (const label of statement.namedChildren) {
      if (!/^(expression_case|type_case|default_case)$/.test(label.type)) continue;
      const values =
        label.type === 'expression_case' ? [label.childForFieldName('value')] : label.childrenForFieldName('type');
      const code = label.namedChildren.filter(child => !values.some(value => value.id === child.id));
      if (label.type === 'default_case') {
        // Modules named by the subdirective: caddyfile.UnmarshalModule(d, "namespace." + name).
        for (const callee of callees(code, file).filter(callee => callee.dynamic)) {
          for (const id of callee.modules) node.subs.set(short(id), module(id));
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
  return { func, module, range, empty };
}
// The statements of a block.
const statements = block => block.namedChildren.find(child => child.type === 'statement_list')?.namedChildren || [];

// Registered directives and global options: Map name → the parser's func, or the body of a function literal.
function registrations(index, kind) {
  const out = new Map();
  for (const pkg of index.packages.values()) {
    if (SKIP.test(pkg.dir)) continue;
    for (const entry of pkg.all) {
      for (const { call } of matches(entry.body, CALL)) {
        const called = callee(call);
        const [name, parser] = argumentsOf(call);
        if (!called || !kind.includes(called.name) || !STRING.test(name?.type)) continue;
        if (parser?.type === 'func_literal') {
          out.set(literal(name), { body: parser.childForFieldName('body'), file: entry.file, doc: '' });
          continue;
        }
        const target = parser && qualified(parser);
        if (!target) continue;
        const where = target.qualifier ? go.where(index, entry.file, target.qualifier) : { dir: pkg.dir };
        const func = index.packages.get(where.dir)?.funcs.get(target.name);
        if (func && !out.has(literal(name))) out.set(literal(name), func);
      }
    }
  }
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
}

// The Caddyfile as nested objects: { global: {option: value}, "(snippet)": block, "site address": block }. A block maps
// directives and `@matcher` definitions to values; a value is `true` (no arguments), one argument, a list of them, an
// object of subdirectives with its arguments under `args`, or a list of those for a repeated directive.
function caddyfile(index, found = modules(index)) {
  const read = parsers(index, found);
  const definitions = {};
  const ref = name => ({ $ref: `#/definitions/${name}` });
  const scalar = { type: ['string', 'number'] };
  const args = {
    description: 'Arguments on the line of the directive.',
    anyOf: [scalar, { type: 'array', items: scalar }],
  };
  definitions.any = {
    type: ['boolean', 'string', 'number', 'array', 'object'],
    description: 'A directive Caddy does not ship, from a plugin.',
  };
  const syntax = doc => {
    const lines = doc.split('\n');
    const start = lines.findIndex(line => line.startsWith('\t'));
    return start < 0 ? [] : lines.slice(start).filter(line => line.startsWith('\t'));
  };
  // Lines of a syntax block that start with the subdirective's name.
  const lineOf = (lines, name) =>
    lines
      .map(line => line.trim())
      .filter(line => line === name || line.startsWith(`${name} `))
      .join('\n');
  const describe = (schema, doc) => {
    const description = text(doc || '');
    return description ? { ...schema, description } : schema;
  };
  let count = 0;
  const seen = new Map();
  // A block's object, its subdirectives typed.
  function block(node, lines) {
    if (node.routes) return { allOf: [ref('site')], properties: { args } };
    if (seen.has(node)) return ref(seen.get(node));
    const name = `block${count++}`;
    seen.set(node, name);
    const subs = [...node.subs.keys()].sort();
    const inner = node.doc ? syntax(node.doc) : lines;
    definitions[name] = {
      type: 'object',
      properties: {
        args,
        ...Object.fromEntries(subs.map(sub => [sub, describe(value(node.subs.get(sub), inner), lineOf(lines, sub))])),
      },
      patternProperties: { '^@': {} },
    };
    return ref(name);
  }
  // A directive's value, alone or repeated.
  function value(node, lines = []) {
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
  const map = (registered, extra = {}) => {
    const properties = {};
    for (const [name, entry] of registered) {
      const node = entry.name ? read.func(entry) : read.range([entry.body], entry.file, 1);
      properties[name] = describe(value(node), node.doc || entry.doc);
    }
    return { ...extra, ...properties };
  };
  const IMPORT = {
    allOf: [ref('plain')],
    description:
      'import <pattern> [<args...>] [{ <blocks...> }]\n\nThe tokens of a snippet, or of the files matching a pattern.',
  };
  const directives = map(registrations(index, ['RegisterDirective', 'RegisterHandlerDirective']), { import: IMPORT });
  const options = map(registrations(index, ['RegisterGlobalOption']), { import: IMPORT });
  // Request matchers: the http.matchers modules, `not` holding more of them.
  const matchers = {};
  for (const id of inNamespace(found, 'http.matchers')) {
    const node = read.module(id);
    matchers[short(id)] = describe(
      short(id) === 'not' ? { anyOf: [ref('matcher'), { type: 'array', items: ref('matcher') }] } : value(node),
      node.doc || found.get(id).doc,
    );
  }
  const open = (properties, extra) => ({
    type: 'object',
    properties,
    ...(extra && { patternProperties: extra }),
    additionalProperties: ref('any'),
  });
  definitions.matcher = {
    description: 'A named request matcher: matchers by name, all of which must match, or a CEL expression.',
    anyOf: [string, open(matchers)],
  };
  definitions.site = open(directives, { '^@.': ref('matcher') });
  // A snippet may hold anything it is imported into, so it only types what it knows.
  definitions.snippet = { type: 'object', properties: directives, patternProperties: { '^@.': ref('matcher') } };
  return {
    $schema: DIALECT,
    title: 'Caddyfile',
    description:
      'A Caddyfile as nested objects: `global` holds the global options, `(name)` a snippet, `&(name)` a named route, and any other key is a site address. Directives Caddy does not ship are accepted.',
    type: 'object',
    properties: {
      global: { description: 'The global options block.', ...open(options) },
    },
    patternProperties: { '^\\(.+\\)$': ref('snippet'), '^&\\(.+\\)$': ref('site') },
    additionalProperties: ref('site'),
    definitions,
  };
}

// Both schemas from the source files: Map path → text.
async function convert(files) {
  const index = await go.read(new Map([...files].filter(([file]) => !SKIP.test(file))), MODULE);
  const found = modules(index);
  return { config: config(index, found), caddyfile: caddyfile(index, found) };
}

// Releases, newest version first.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(item => !item.draft && semver.valid(item.tag_name))
    .map(item => ({
      version: item.tag_name,
      prerelease: item.prerelease || !!semver.prerelease(item.tag_name),
      published: Date.parse(item.published_at),
    }))
    .sort((a, b) => semver.rcompare(a.version, b.version));
}
const recent = async since => choose(await releases(), since, 'Caddy');

async function main(version, out = path.join(__dirname, '../caddy')) {
  version ||= choose(await releases(), Number.POSITIVE_INFINITY, 'Caddy')[0].version;
  const source = `https://codeload.github.com/${REPOSITORY}/zip/refs/tags/${version}`;
  const zip = await JSZip.loadAsync(await bytes(source));
  const files = new Map();
  let license;
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const file = entry.name.slice(entry.name.indexOf('/') + 1);
    if (file.endsWith('.go')) files.set(file, await entry.async('string'));
    else if (file === 'LICENSE') license = await entry.async('string');
  }
  const { config: json, caddyfile: schema } = await convert(files);
  const directives = Object.keys(schema.definitions.site.properties).length;
  const options = Object.keys(schema.properties.global.properties).length;
  if (json.modules.size < 100 || directives < 40 || options < 30 || !schema.definitions.site.properties.reverse_proxy)
    throw new Error(`Incomplete parse: ${json.modules.size} modules, ${directives} directives, ${options} options`);
  emit(out, {
    schemas: { caddyfile: schema, config: json.schema },
    named: ['config'],
    license: `${REPOSITORY} ${version}\n\n${license}`,
    version,
    source,
    open: json.open,
  });
  console.log(
    `caddy ${version}: ${json.modules.size} modules, ${directives} directives, ${options} global options; open: ${json.open.join(', ')}`,
  );
}
module.exports = { config, caddyfile, convert, modules, text, main, recent };
if (require.main === module) main(process.argv[2]);
