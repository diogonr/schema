// LiteLLM publishes no schema for the proxy's config.yaml. This reads the classes and signatures the proxy loads it
// into, from the Python source, without running any of it. `enterprise/` has another licence and is never extracted.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Parser } = require('web-tree-sitter');
const { DIALECT, bytes, github, download, emit } = require('../lib/schema.cjs');
const { grammar, matches, match } = require('../lib/source.cjs');

const REPOSITORY = 'BerriAI/litellm';

// Python source as syntax trees. The grammar loads once, asynchronously; parsing is synchronous after that, as types
// are read recursively and a quoted forward reference is parsed where it is met.
let parser;
async function loadGrammar() {
  if (parser) return;
  const language = await grammar('python');
  parser = new Parser();
  parser.setLanguage(language);
}
function parse(text) {
  if (!parser) throw new Error('The Python grammar is not loaded');
  return parser.parse(text);
}

const unescape = text => text.replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t' })[c] ?? c);

// The text of one string literal with no prefix or an `r`, `b` or `u` one; triple-quoted text is kept as written.
// Undefined for an f-string and any other prefix.
function stringValue(node) {
  const start = node.namedChildren.find(child => child.type === 'string_start');
  const end = node.namedChildren.find(child => child.type === 'string_end');
  if (!start || !end) return undefined;
  const quote = start.text.match(/["']+$/)[0];
  if (!['', 'r', 'b', 'u'].includes(start.text.slice(0, -quote.length))) return undefined;
  const inner = node.text.slice(start.text.length, node.text.length - end.text.length);
  return quote.length === 3 ? inner : unescape(inner);
}

// The value of adjacent string literals, possibly in parentheses, or nothing for any other expression.
function literal(node) {
  if (node?.type === 'parenthesized_expression' && node.namedChildCount === 1) node = node.namedChild(0);
  if (node?.type === 'string') return stringValue(node);
  if (node?.type !== 'concatenated_string') return undefined;
  const parts = node.namedChildren.filter(part => part.type === 'string').map(stringValue);
  return parts.includes(undefined) ? undefined : parts.join('');
}

// A whole or decimal number, as written.
const NUMBER = /^-?\d+(\.\d+)?$/;
const BOOLEANS = { True: true, False: false };
const NUMERIC = ['integer', 'float', 'unary_operator'];

// A default written as a string, number or boolean literal; undefined for anything else.
function constant(node) {
  const string = literal(node);
  if (string !== undefined) return string;
  if (NUMERIC.includes(node.type)) return NUMBER.test(node.text) ? Number(node.text) : undefined;
  return node.type === 'true' || node.type === 'false' ? BOOLEANS[node.text] : undefined;
}

const clean = text => text?.replace(/[ \t]*\n[ \t]*/g, '\n').trim() || undefined;

// The statements of a block, without comments.
const statements = block => (block ? block.namedChildren.filter(child => child.type !== 'comment') : []);

// The text of a `"""docstring"""` statement, or undefined for any other statement.
function docstring(statement) {
  const [expression] = statement?.type === 'expression_statement' ? statement.namedChildren : [];
  const string = ['string', 'concatenated_string'].includes(expression?.type) && expression.text.startsWith('"""');
  return string && statement.namedChildCount === 1 ? literal(expression) : undefined;
}

// The assignment or annotation a statement is: `name: annotation = value`. A chained `a = b = c` assigns `b`.
function assignment(statement) {
  const [node] = statement?.type === 'expression_statement' ? statement.namedChildren : [];
  if (node?.type !== 'assignment') return undefined;
  let value = node.childForFieldName('right') ?? undefined;
  if (value?.type === 'assignment') value = value.childForFieldName('left');
  return { name: node.childForFieldName('left'), annotation: node.childForFieldName('type') ?? undefined, value };
}

// A parameter of a signature: { name, annotation, value, text }. The name of `*args` and `**kwargs` keeps its stars.
function parameter(node) {
  if (node.type === 'identifier') return { name: node.text, text: node.text };
  const name = node.childForFieldName('name') ?? node.namedChildren.find(child => child.type === 'identifier');
  return {
    name: ['identifier', 'typed_parameter', 'default_parameter', 'typed_default_parameter'].includes(node.type)
      ? name?.text
      : node.text,
    annotation: node.childForFieldName('type') ?? undefined,
    value: node.childForFieldName('value') ?? undefined,
    text: node.text,
  };
}

const CLASS = '(class_definition name: (identifier) @name body: (block) @body) @definition';
const FUNCTION =
  '(function_definition name: (identifier) @name parameters: (parameters) @parameters body: (block) @body)';
const IMPORT = '(import_from_statement module_name: (_) @from) @statement';

// The top-level class a definition is in, at any depth, or undefined.
function topLevelClass(node) {
  let owner;
  for (let parent = node.parent; parent; parent = parent.parent) {
    const outer = parent.parent?.type === 'decorated_definition' ? parent.parent.parent : parent.parent;
    if (parent.type === 'class_definition' && outer?.type === 'module') owner = parent.childForFieldName('name').text;
  }
  return owner;
}

// What a module declares: { classes, functions, values, imports }, each a Map by name. Classes and functions are read
// at any depth, the first of a name kept; values only at the top.
function parseModule(source) {
  const root = parse(source).rootNode;
  const module = { classes: new Map(), functions: new Map(), values: new Map(), imports: new Map() };
  for (const { from, statement } of matches(root, IMPORT)) {
    for (const name of statement.childrenForFieldName('name')) {
      const aliased = name.type === 'aliased_import';
      const imported = aliased ? name.childForFieldName('name').text : name.text;
      module.imports.set(aliased ? name.childForFieldName('alias').text : imported, {
        from: from.text,
        name: imported,
      });
    }
  }
  for (const { name, body, definition } of matches(root, CLASS)) {
    if (module.classes.has(name.text)) continue;
    const bases = definition.childForFieldName('superclasses');
    module.classes.set(name.text, {
      bases: bases ? bases.namedChildren.filter(base => !['comment', 'keyword_argument'].includes(base.type)) : [],
      body: statements(body),
    });
  }
  for (const { name, parameters, body } of matches(root, FUNCTION)) {
    // Methods by their top-level class, so that two `__init__`s stay apart.
    const owner = topLevelClass(name.parent);
    const key = owner ? `${owner}.${name.text}` : name.text;
    if (module.functions.has(key)) continue;
    const params = parameters.namedChildren.filter(child => child.type !== 'comment').map(parameter);
    module.functions.set(key, { params, doc: docstring(statements(body)[0]) });
  }
  for (const statement of statements(root)) {
    const found = assignment(statement);
    if (found?.name.type === 'identifier' && !module.values.has(found.name.text))
      module.values.set(found.name.text, { annotation: found.annotation, value: found.value });
  }
  return module;
}

// Types that no YAML document can hold: dropped from unions.
const OPAQUE = /^(httpx\.\w+|SDKTimeout|ModelResponse|Exception|Callable|CustomLogger|BaseModel)$/;
const SIMPLE = {
  str: 'string',
  bool: 'boolean',
  int: 'integer',
  StrictInt: 'integer',
  float: 'number',
  None: 'null',
  datetime: 'string',
  'datetime.datetime': 'string',
  'datetime.time': 'string',
  SecretStr: 'string',
};
const ENV = '^os\\.environ/';
// Every scalar may instead name an environment variable.
function env(schema) {
  const types = [schema.type].flat();
  const narrow =
    schema.enum ||
    schema.pattern ||
    (schema.type && !types.includes('string') && types.some(type => ['boolean', 'integer', 'number'].includes(type)));
  return narrow ? { anyOf: [schema, { type: 'string', pattern: ENV }] } : schema;
}
function union(members) {
  if (members.some(member => !Object.keys(member).length)) return {};
  if (members.length === 1) return members[0];
  if (members.every(member => member.type && Object.keys(member).length === 1)) {
    const types = [...new Set(members.flatMap(member => member.type))];
    return { type: types.length > 1 ? types : types[0] };
  }
  return { anyOf: members };
}

// Where `from <from> import …` written in `file` points, without its extension; undefined outside litellm.
function importedPath(file, from) {
  if (!from.startsWith('.')) return from.startsWith('litellm') ? from.replace(/\./g, '/') : undefined;
  // One dot is the file's own package, each further dot one level up.
  const dots = from.match(/^\.+/)[0].length;
  const below = from.slice(dots).replace(/\./g, '/');
  return path.posix.join(path.posix.dirname(file), '../'.repeat(dots - 1), below);
}

// Wrappers whose first argument is the type.
const WRAPPERS = ['Annotated', 'Required', 'NotRequired', 'ReadOnly', 'Final', 'ClassVar'];
const LIST_TYPES = /^(list|List|Sequence|set|Set|frozenset|tuple|Tuple)$/;
const DICT_TYPES = /^(dict|Dict|Mapping|MutableMapping)$/;

// An annotation without the grammar's `type` wrapper.
function bare(node) {
  while (node?.type === 'type' && node.namedChildCount === 1) node = node.namedChild(0);
  return node;
}

// The dotted name of `a.b.c`, or undefined for any other expression.
function dotted(node) {
  if (node?.type === 'identifier') return node.text;
  if (node?.type !== 'attribute') return undefined;
  const object = dotted(node.childForFieldName('object'));
  return object && `${object}.${node.childForFieldName('attribute').text}`;
}

// A type's name and what its brackets hold: `Optional[str]` is { name: 'Optional', args: [str] }. Undefined for what
// is not a name.
function generic(node) {
  node = bare(node);
  if (['none', 'true', 'false'].includes(node?.type)) return { name: node.text, args: [] };
  if (node?.type === 'generic_type') {
    const [name, parameters] = node.namedChildren;
    const found = dotted(name);
    return found && { name: found, args: parameters?.namedChildren.filter(arg => arg.type !== 'comment') ?? [] };
  }
  if (node?.type === 'subscript') {
    const found = dotted(node.childForFieldName('value'));
    return found && { name: found, args: node.childrenForFieldName('subscript') };
  }
  const found = dotted(node);
  return found && { name: found, args: [] };
}

// The members of `a | b | c`.
function members(node) {
  node = bare(node);
  if (node?.type === 'binary_operator' && node.childForFieldName('operator').text === '|')
    return [...members(node.childForFieldName('left')), ...members(node.childForFieldName('right'))];
  if (node?.type === 'union_type') return node.namedChildren.flatMap(members);
  return [node];
}

// The expression a forward reference such as `"Optional[Foo]"` quotes, or undefined.
function unquoted(node) {
  const text = literal(node);
  if (text === undefined) return undefined;
  const root = parse(text).rootNode;
  const [statement] = root.namedChildren;
  if (root.hasError || root.namedChildCount !== 1 || statement.type !== 'expression_statement') return undefined;
  return statement.namedChildCount === 1 ? statement.namedChild(0) : undefined;
}
const isString = node => ['string', 'concatenated_string'].includes(bare(node)?.type);

// One value of a `Literal[…]`.
function literalValue(arg) {
  arg = bare(arg);
  const text = literal(arg);
  if (text !== undefined) return text;
  if (NUMERIC.includes(arg.type)) return /^-?\d+$/.test(arg.text) ? Number(arg.text) : undefined;
  return arg.type === 'true' || arg.type === 'false' ? BOOLEANS[arg.text] : undefined;
}

// `model_config = ConfigDict(extra="forbid")`: the value of `extra`.
const EXTRA = '(keyword_argument name: (identifier) @name (#eq? @name "extra") value: (string) @value)';
// `Field(default, description=…, ge=…)`
const isField = node => node?.type === 'call' && node.childForFieldName('function').text === 'Field';
// Pydantic's bounds and the JSON Schema keywords for them.
const BOUNDS = { ge: 'minimum', le: 'maximum', gt: 'exclusiveMinimum', lt: 'exclusiveMaximum' };

// What `Field(default, description=…, ge=…)` says.
function fieldCall(call) {
  let fallback, description;
  const constraints = {};
  for (const argument of call.childForFieldName('arguments').namedChildren) {
    if (argument.type === 'comment') continue;
    // A positional argument is the default.
    const named = argument.type === 'keyword_argument';
    const keyword = named ? argument.childForFieldName('name').text : 'default';
    const value = named ? argument.childForFieldName('value') : argument;
    if (keyword === 'default') fallback = value;
    if (keyword === 'description') description = literal(value);
    if (keyword === 'pattern' && literal(value)) constraints.pattern = literal(value);
    const bound = BOUNDS[keyword];
    if (bound && NUMERIC.includes(value.type) && /^-?[\d.]+$/.test(value.text)) constraints[bound] = Number(value.text);
  }
  return { fallback, description, constraints };
}

// Bounds and patterns belong to the one member that is not null.
function constrained(schema, constraints) {
  if (!Object.keys(constraints).length) return schema;
  if (!schema.anyOf) return { ...schema, ...constraints };
  return { anyOf: schema.anyOf.map(member => (member.type === 'null' ? member : { ...member, ...constraints })) };
}

// The last part of a base class name, without type arguments: `typing.Generic[T]` is Generic.
function baseName(base) {
  const name = dotted(base.type === 'subscript' ? base.childForFieldName('value') : base);
  return name?.split('.').pop();
}

function reader(read) {
  const cache = new Map();
  function load(file) {
    if (!cache.has(file)) {
      const source = read(file);
      cache.set(file, source === undefined ? undefined : parseModule(source));
    }
    return cache.get(file);
  }
  function need(file) {
    const found = load(file);
    if (!found) throw new Error(`Missing ${file}`);
    return found;
  }
  // The file that defines `name`, as seen from `file`.
  function find(file, name, seen = new Set()) {
    const module = load(file);
    if (!module || seen.has(`${file}:${name}`)) return;
    seen.add(`${file}:${name}`);
    if (module.classes.has(name) || module.values.has(name)) return { file, name, module };
    const imported = module.imports.get(name);
    if (!imported) return;
    const base = importedPath(file, imported.from);
    if (base === undefined) return;
    return find(`${base}.py`, imported.name, seen) || find(`${base}/__init__.py`, imported.name, seen);
  }

  // The names being resolved, so that a type that refers to itself ends.
  const active = new Set();

  // `a | b`, the members no YAML document can hold left out.
  function unionType(file, all) {
    const kept = all.filter(member => !OPAQUE.test(generic(isString(member) ? unquoted(bare(member)) : member)?.name));
    return kept.length ? union(kept.map(member => type(file, member))) : {};
  }

  // A class or type alias of the repository.
  function namedType(file, name) {
    const found = find(file, name);
    if (!found) return {};
    const key = `${found.file}:${found.name}`;
    if (active.has(key)) return {};
    active.add(key);
    try {
      if (found.module.classes.has(found.name)) return classType(found.file, found.name);
      const { annotation, value } = found.module.values.get(found.name);
      // A module value is a type only when it is not annotated as something else.
      const alias = annotation && match(annotation, '((identifier) @name (#eq? @name "TypeAlias"))');
      if (!value || (annotation && !alias)) return {};
      return type(found.file, value);
    } finally {
      active.delete(key);
    }
  }

  // A type annotation as a schema; `{}` for what is not certain. A forward reference is the annotation in quotes.
  function type(file, node) {
    node = bare(node);
    if (!node) return {};
    if (isString(node)) {
      const quoted = unquoted(node);
      return quoted ? annotationType(file, quoted) : {};
    }
    return annotationType(file, node);
  }
  function annotationType(file, node) {
    const all = members(node);
    if (all.length > 1) return unionType(file, all);
    const { name, args } = generic(node) || {};
    if (!name) return {};
    const short = name.replace(/^(typing|typing_extensions)\./, '');
    if (SIMPLE[short]) return { type: SIMPLE[short] };
    if (short === 'Optional') return union([type(file, args[0]), { type: 'null' }]);
    if (short === 'Union') {
      const flat = args.flatMap(members);
      return flat.length > 1 ? unionType(file, flat) : type(file, flat[0]);
    }
    if (WRAPPERS.includes(short)) return type(file, args[0]);
    if (short === 'Literal') {
      const values = args.map(literalValue);
      return values.some(value => value === undefined) ? {} : { enum: values };
    }
    if (LIST_TYPES.test(short)) {
      // A fixed-length tuple is a list too.
      const items = args.length === 1 || bare(args[1])?.type === 'ellipsis' ? env(type(file, args[0])) : {};
      return { type: 'array', ...(Object.keys(items).length && { items }) };
    }
    if (DICT_TYPES.test(short)) {
      const values = env(type(file, args[1]));
      return { type: 'object', ...(Object.keys(values).length && { additionalProperties: values }) };
    }
    return namedType(file, short);
  }

  // One annotated attribute of a class body as a property. `next` is the statement after it, which may be its
  // docstring.
  function field(file, annotation, right, next) {
    let description,
      fallback = right,
      constraints = {};
    if (isField(right)) ({ fallback, description, constraints } = fieldCall(right));
    description ||= docstring(next);
    const schema = constrained(type(file, annotation), constraints);
    const value = fallback ? constant(fallback) : undefined;
    return property(schema, clean(description), value);
  }

  // Adds what a class declares in its own body to `result`.
  function ownFields(file, body, result) {
    const doc = docstring(body[0]);
    if (doc !== undefined) result.doc = clean(doc);
    for (let i = 0; i < body.length; i++) {
      const found = assignment(body[i]);
      if (found?.name.type !== 'identifier') continue;
      const { name, annotation, value } = found;
      const extra = name.text === 'model_config' && !annotation && value && match(value, EXTRA)?.value;
      if (extra && /^\w+$/.test(stringValue(extra))) result.extra = stringValue(extra);
      if (!/^[a-zA-Z]\w*$/.test(name.text) || name.text === 'model_config') continue;
      if (!annotation) {
        // The member of an enum.
        const member = value && literal(value);
        if (member !== undefined) result.enum.push(member);
        continue;
      }
      if (generic(annotation)?.name === 'ClassVar') continue;
      result.properties.set(name.text, field(file, annotation, value, body[i + 1]));
    }
  }

  // Adds what a class inherits from its bases to `result`.
  function inheritedFields(file, bases, result, seen) {
    for (const base of bases) {
      const short = baseName(base);
      if (!short) continue;
      if (/^(Enum|StrEnum|TypedDict)$/.test(short)) result.kind ||= short.replace('StrEnum', 'Enum');
      if (short === 'str') result.text = true;
      if (!find(file, short)?.module.classes.has(short)) continue;
      const parent = fields(file, short, seen);
      for (const [attribute, schema] of parent.properties)
        if (!result.properties.has(attribute)) result.properties.set(attribute, schema);
      result.kind ||= parent.kind;
      result.extra ||= parent.extra;
    }
  }

  // The fields of a class, its bases included, nearest first.
  function fields(file, name, seen = new Set()) {
    const found = find(file, name);
    if (!found?.module.classes.has(found.name)) throw new Error(`Unknown class ${name} in ${file}`);
    const key = `${found.file}:${found.name}`;
    const result = { properties: new Map(), enum: [], kind: undefined, doc: undefined, extra: undefined };
    if (seen.has(key)) return result;
    seen.add(key);
    const { bases, body } = found.module.classes.get(found.name);
    ownFields(found.file, body, result);
    inheritedFields(found.file, bases, result, seen);
    return result;
  }
  function classType(file, name) {
    const found = fields(file, name);
    if (found.kind === 'Enum') return found.enum.length ? { enum: found.enum } : {};
    if (!found.properties.size && found.text) return { type: 'string' };
    // Anything else without fields is not certain to be a mapping.
    if (!found.properties.size) return {};
    return {
      type: 'object',
      ...(found.doc && { description: found.doc }),
      properties: Object.fromEntries(found.properties),
      ...(found.extra === 'forbid' && { additionalProperties: false }),
    };
  }
  return { load, need, find, type, namedType, fields };
}

function property(schema, description, value) {
  const deprecation = description?.match(/(?:^|\. )(\[?deprecated\b[^.]*)/i)?.[1];
  return {
    ...env(schema),
    ...(description && { description }),
    ...(deprecation && { deprecationMessage: deprecation }),
    ...(value !== undefined && { default: value }),
  };
}

// `name (type): text` or `name: (type): text`: indentation, name and text.
const DOCUMENTED_ARGUMENT = /^(\s*)(\w+)\s*(?:\(.*?\))?:\s*(?:\(.*?\):\s*)?(.*)$/;

// `name (type): text` entries of a docstring's Args section.
function documented(doc = '') {
  const section = doc.split(/^\s*Args:\s*$/m)[1]?.split(/^\s*Returns:/m)[0] || '';
  const found = new Map();
  // The entry being read, and the indentation of the entries.
  let name, indent;
  for (const line of section.split('\n')) {
    const entry = line.match(DOCUMENTED_ARGUMENT);
    // A deeper `word:` belongs to the text of the entry above.
    if (entry && (indent === undefined || entry[1].length <= indent)) {
      [name, indent] = [entry[2], entry[1].length];
      found.set(name, entry[3]);
    } else if (name && line.trim()) found.set(name, `${found.get(name)} ${line.trim()}`);
  }
  return found;
}

const object = (properties, extra = {}) => ({ type: 'object', properties, ...extra });
// Adds the keys of `source`, a list of [key, schema], that `target` lacks.
const add = (target, source) => {
  for (const [key, value] of source) target[key] ??= value;
  return target;
};

const text = { type: 'string' };
const strings = { type: 'array', items: text };
const scalar = { type: ['string', 'number', 'boolean', 'null'] };
const list = items => ({ type: ['array', 'null'], items });
const map = properties => ({ type: ['object', 'null'], properties });

const PROXY = 'litellm/proxy/proxy_server.py';
const ROUTER = 'litellm/router.py';
const ROUTER_TYPES = 'litellm/types/router.py';
const INIT = 'litellm/__init__.py';
const CACHE = 'litellm/caching/caching.py';
const GUARDRAILS = 'litellm/types/guardrails.py';

// `name.get("key")` and `name["key"]`, where name may be an attribute such as `self.name`.
const LOOKUP = `
  (call
    function: (attribute object: (_) @object attribute: (identifier) @method (#eq? @method "get"))
    arguments: (argument_list . (string) @key))
  (subscript value: (_) @object subscript: (string) @key)`;
const KEY = /^[a-z]\w*$/;

// The keys the `sources` look up in the dictionary `name`, as `name.get("key")` or `name["key"]`. They are untyped
// unless something else declares them. A source is read only if it names the dictionary at all.
function lookups(name, sources) {
  const named = node =>
    node.text === name || (node.type === 'attribute' && node.childForFieldName('attribute').text === name);
  const found = [];
  for (const source of sources) {
    if (!source?.includes(name)) continue;
    const tree = parse(source);
    for (const { object, key } of matches(tree.rootNode, LOOKUP)) {
      const text = stringValue(key);
      if ((object.type === 'identifier' || object.type === 'attribute') && named(object) && KEY.test(text ?? ''))
        found.push([text, {}]);
    }
    tree.delete();
  }
  return found;
}

// An entry of model_list.
function deploymentSchema({ fields }) {
  const model = (file, name) => fields(file, name).properties;
  const params = add(
    Object.fromEntries(model(ROUTER_TYPES, 'LiteLLM_Params')),
    model(ROUTER_TYPES, 'LiteLLMParamsTypedDict'),
  );
  const info = Object.fromEntries(model(ROUTER_TYPES, 'ModelInfo'));
  info.id = property({ type: ['string', 'integer', 'null'] });
  // Cost map keys. Nothing validates them, so their value lists stay open.
  for (const [key, schema] of model('litellm/types/utils.py', 'ModelInfo')) {
    const open = JSON.parse(JSON.stringify(schema, (k, v) => (k === 'enum' ? undefined : v)));
    info[key] ??= open;
  }
  return object(
    {
      model_name: { ...text, description: 'The name clients ask for.' },
      litellm_params: object(params, { required: ['model'] }),
      model_info: object(info),
    },
    { required: ['model_name', 'litellm_params'] },
  );
}

// Where the Router's signature has been, as the router was split up.
const ROUTER_SIGNATURES = [
  [ROUTER, '_router_init'],
  ['litellm/router_python_core.py', 'PythonCore.__init__'],
  [ROUTER, 'Router.__init__'],
];

// The file and declaration of the first signature that names its parameters.
function routerSignature(load) {
  for (const [file, name] of ROUTER_SIGNATURES) {
    const found = load(file)?.functions.get(name);
    if (found && !found.params.some(parameter => parameter.text.startsWith('*args'))) return [file, found];
  }
  throw new Error('No Router signature');
}

// Arguments a program passes and YAML cannot.
const PROGRAM_ONLY = /^(Fallback\w+Check|AutoRouterCapabilityLimit)\b/;

// router_settings are Router's arguments; what a program passes and YAML cannot is left out.
function routerSettings({ load, type, fields }) {
  const [file, init] = routerSignature(load);
  const docs = documented(init.doc);
  const router = {};
  for (const { name, annotation, value } of init.params) {
    if (!/^\w+$/.test(name) || ['self', 'model_list'].includes(name) || PROGRAM_ONLY.test(annotation?.text)) continue;
    const fallback = value ? constant(value) : undefined;
    router[name] = property(type(file, annotation), clean(docs.get(name)), fallback);
  }
  add(router, fields(ROUTER_TYPES, 'UpdateRouterConfig').properties);
  // The proxy imports plugins from their dotted paths.
  router.plugins = { ...strings, description: 'Routing plugins, as `module.instance` paths.' };
  return router;
}

// The callback settings, which take the names of the built-in loggers as examples.
function callbackSettings({ find, namedType }) {
  const literals = find(INIT, '_custom_logger_compatible_callbacks_literal');
  const known = literals ? namedType(INIT, literals.name).enum : undefined;
  const callbacks = { type: 'array', items: { ...text, ...(known && { examples: known }) } };
  return {
    success_callback: callbacks,
    failure_callback: callbacks,
    service_callback: callbacks,
    audit_log_callbacks: callbacks,
    callbacks: {
      anyOf: [callbacks, text],
      description: 'Logging integrations, or `module.instance` paths of custom loggers.',
    },
  };
}

// cache_params are the arguments of Cache.
function cacheParams({ need, type }) {
  const module = need(CACHE);
  const constructor = module.classes.has('Cache') && module.functions.get('Cache.__init__');
  if (!constructor) throw new Error('No Cache signature');
  const cache = {};
  for (const { name, annotation } of constructor.params) {
    if (/^\w+$/.test(name) && name !== 'self') cache[name] = property(type(CACHE, annotation));
  }
  return cache;
}

// `key == "name"`
const COMPARED = `(comparison_operator
  (identifier) @subject (#eq? @subject "key")
  (string) @value)`;

// litellm_settings are set as attributes of the `litellm` module. `proxy` is the text of proxy_server.py.
function moduleSettings(source, proxy) {
  const settings = {};
  for (const [name, { annotation, value }] of source.need(INIT).values) {
    if (!/^[a-z]\w*$/.test(name) || value === undefined) continue;
    settings[name] = property(source.type(INIT, annotation));
  }
  Object.assign(settings, callbackSettings(source));
  settings.cache = property({ type: 'boolean' }, 'Turns on response caching, set up by cache_params.');
  settings.drop_params = property(
    { type: ['boolean', 'string'] },
    'Drop the parameters a model does not take instead of failing.',
  );
  settings.cache_params = object(cacheParams(source));
  add(settings, lookups('litellm_settings', [proxy]));
  const tree = parse(proxy);
  const compared = matches(tree.rootNode, COMPARED)
    .filter(({ subject }) => subject.nextSibling?.text === '==')
    .map(({ value }) => stringValue(value))
    .filter(name => KEY.test(name ?? ''))
    .map(name => [name, {}]);
  tree.delete();
  add(settings, compared);
  return settings;
}

function guardrailSchema({ fields }) {
  const params = Object.fromEntries(fields(GUARDRAILS, 'LitellmParams').properties);
  params.guardrail = {
    ...text,
    description: params.guardrail?.description,
    examples: fields(GUARDRAILS, 'SupportedGuardrailIntegrations').enum,
  };
  return object(
    {
      guardrail_name: text,
      litellm_params: object(params, { required: ['guardrail', 'mode'] }),
      guardrail_info: { type: ['object', 'null'] },
    },
    { required: ['guardrail_name', 'litellm_params'] },
  );
}

function searchToolSchema({ fields }) {
  const params = Object.fromEntries(fields(ROUTER_TYPES, 'SearchToolLiteLLMParams').properties);
  // Providers are also registered at run time.
  params.search_provider = text;
  return object(
    { search_tool_name: text, litellm_params: object(params, { required: ['search_provider'] }) },
    { required: ['search_tool_name', 'litellm_params'] },
  );
}

const CREDENTIAL = object(
  { credential_name: text, credential_values: { type: 'object' }, credential_info: { type: 'object' } },
  { required: ['credential_name', 'credential_values'] },
);

// `read(path)` gives a source file of the repository, or undefined. `others` are further files that look up settings.
async function convert(read, others = []) {
  await loadGrammar();
  const source = reader(read);
  const proxy = read(PROXY);
  if (!proxy) throw new Error(`Missing ${PROXY}`);

  const deployment = deploymentSchema(source);
  const router = routerSettings(source);
  const general = add(
    Object.fromEntries(source.fields('litellm/proxy/_types.py', 'ConfigGeneralSettings').properties),
    lookups('general_settings', [proxy, ...others.map(read)]),
  );
  const settings = moduleSettings(source, proxy);
  const guardrail = guardrailSchema(source);
  const searchTool = searchToolSchema(source);

  const properties = {
    model_list: { ...list(deployment), description: 'The models the proxy serves.' },
    litellm_settings: { ...map(settings), description: 'Settings of the litellm module.' },
    router_settings: { ...map(router), description: "The Router's arguments." },
    general_settings: { ...map(general), description: "The proxy server's settings." },
    environment_variables: {
      type: ['object', 'null'],
      additionalProperties: scalar,
      description: 'Environment variables to set.',
    },
    guardrails: list(guardrail),
    credential_list: list(CREDENTIAL),
    search_tools: list(searchTool),
    include: { ...list(text), description: 'Other config files to merge in, relative to this one.' },
  };
  add(properties, lookups('config', [proxy]));
  return { $schema: DIALECT, title: 'LiteLLM proxy config.yaml', type: 'object', properties };
}

// Stable releases. Nightlies, release candidates and dev builds carry a suffix.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(release => !release.draft && !release.prerelease && /^v\d+\.\d+\.\d+$/.test(release.tag_name))
    .map(release => ({ version: release.tag_name, published: Date.parse(release.published_at) }))
    .sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
}
// Several minor lines are patched every few days: only the newest patch of each.
async function recent(since) {
  const all = await releases();
  const lines = new Map();
  for (const { version, published } of all) {
    const line = version.replace(/\.\d+$/, '');
    if (published >= since && !lines.has(line)) lines.set(line, version);
  }
  const found = lines.size ? [...lines.values()] : all.slice(0, 1).map(release => release.version);
  if (!found.length) throw new Error('No LiteLLM release');
  return found.map(version => ({ version, prerelease: false }));
}

// The fewest keys each part of a complete parse has.
const LEAST = {
  litellm_params: 150,
  model_info: 150,
  router_settings: 50,
  general_settings: 120,
  litellm_settings: 250,
  guardrail: 100,
};

// How many keys each part of the schema has.
function keyCounts({ properties }) {
  const count = value => Object.keys(value.properties).length;
  return {
    litellm_params: count(properties.model_list.items.properties.litellm_params),
    model_info: count(properties.model_list.items.properties.model_info),
    router_settings: count(properties.router_settings),
    general_settings: count(properties.general_settings),
    litellm_settings: count(properties.litellm_settings),
    guardrail: count(properties.guardrails.items.properties.litellm_params),
  };
}

// The schema of the package in `archive`, a tarball of the repository unpacked under `directory`.
async function convertArchive(archive, directory, version) {
  // The package alone, which leaves `enterprise/` in the archive.
  const root = `litellm-${version.replace(/^v/, '')}`;
  execFileSync('tar', ['-xzf', archive, '-C', directory, `${root}/litellm`]);
  const others = fs
    .readdirSync(path.join(directory, root, 'litellm/proxy'), { recursive: true })
    .filter(file => file.endsWith('.py'))
    .sort()
    .map(file => `litellm/proxy/${file}`);
  return convert(file => {
    const found = path.join(directory, root, file);
    return fs.existsSync(found) ? fs.readFileSync(found, 'utf8') : undefined;
  }, others);
}

async function main(version, out = path.join(__dirname, '../litellm')) {
  version ||= (await releases())[0]?.version;
  if (!version) throw new Error('No LiteLLM release');
  const source = `https://codeload.github.com/${REPOSITORY}/tar.gz/refs/tags/${version}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'litellm-'));
  let schema, licence;
  try {
    const archive = path.join(directory, 'source.tar.gz');
    fs.writeFileSync(archive, await bytes(source));
    schema = await convertArchive(archive, directory, version);
    licence = await download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/LICENSE`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  const counts = keyCounts(schema);
  if (Object.keys(LEAST).some(key => counts[key] < LEAST[key]))
    throw new Error(`Incomplete LiteLLM parse: ${JSON.stringify(counts)}`);
  emit(out, { schemas: { config: schema }, license: licence, version, source });
  const summary = Object.entries(counts).map(([key, n]) => `${n} ${key}`);
  console.log(`LiteLLM ${version}: ${summary.join(', ')}`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
