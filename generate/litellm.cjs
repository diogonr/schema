// LiteLLM publishes no schema for the proxy's config.yaml. This reads the classes and signatures the proxy loads it
// into, from the Python source, without running any of it. `enterprise/` has another licence and is never extracted.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DIALECT, bytes, github, download, emit } = require('../lib/schema.cjs');

const REPOSITORY = 'BerriAI/litellm';

// Python string literals, as regex sources.
const TRIPLE_QUOTED = String.raw`"{3}[\s\S]*?"{3}|'{3}[\s\S]*?'{3}`;
const QUOTED = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`;

// What matters when joining lines: a string (group 1), a `# comment` (2), an opening (3) or closing (4) bracket, and a
// line end, with or without a `\` continuation (5).
const NOT_STRINGS = String.raw`(#[^\n]*)|([([{])|([)\]}])|(\\\n|\n)`;
const TOKEN = new RegExp(`(${TRIPLE_QUOTED}|${QUOTED})|${NOT_STRINGS}`, 'g');

// Logical lines: comments dropped, bracketed and triple-quoted text joined.
function lines(source) {
  const found = [];
  let line = '',
    last = 0,
    depth = 0;
  const end = () => {
    const text = line.trim();
    if (text) found.push({ indent: line.length - line.trimStart().length, text });
    line = '';
  };
  for (const match of source.matchAll(TOKEN)) {
    const [all, string, comment, open, close, newline] = match;
    line += source.slice(last, match.index);
    last = match.index + all.length;
    if (comment) continue;
    if (newline) {
      if (depth) line += ' ';
      else end();
      continue;
    }
    if (open) depth++;
    if (close) depth--;
    line += string || all;
  }
  line += source.slice(last);
  end();
  return found;
}

// A string (skipped over), a bracket, or one of the separators `split` is asked for.
const SPLIT_TOKEN = /"{3}[\s\S]*?"{3}|'{3}[\s\S]*?'{3}|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[([{]|[)\]}]|[,|=:]/g;

// `text` cut at the separator where it stands outside brackets and strings.
function split(text, separator) {
  const parts = [];
  let depth = 0,
    start = 0;
  for (const match of text.matchAll(SPLIT_TOKEN)) {
    const [token] = match;
    if ('([{'.includes(token)) depth++;
    else if (')]}'.includes(token)) depth--;
    else if (!depth && token === separator) {
      parts.push(text.slice(start, match.index).trim());
      start = match.index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

const unescape = text => text.replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t' })[c] ?? c);

// One literal with an optional `r`, `b` or `u` prefix; group 1 is the literal with its quotes.
const LITERAL = new RegExp(`[rbu]?(${TRIPLE_QUOTED}|${QUOTED})`, 'g');
const TRIPLE_START = /^("{3}|'{3})/;

// The text inside the quotes. Triple-quoted text is kept as written.
const contents = quoted => (TRIPLE_START.test(quoted) ? quoted.slice(3, -3) : unescape(quoted.slice(1, -1)));

// The value of adjacent string literals, possibly in parentheses, or nothing when an expression takes part.
function literal(text = '') {
  const bare = text.trim().replace(/^\(([\s\S]*)\)$/, '$1');
  const found = [...bare.matchAll(LITERAL)].map(([, quoted]) => contents(quoted));
  const onlyLiterals = !bare.replace(LITERAL, '').trim();
  if (found.length && onlyLiterals) return found.join('');
}

// A whole or decimal number.
const NUMBER = /^-?\d+(\.\d+)?$/;
const BOOLEANS = { True: true, False: false };

// A default written as a string, number or boolean literal; undefined for anything else.
function constant(text) {
  const string = literal(text);
  if (string !== undefined) return string;
  return NUMBER.test(text) ? Number(text) : BOOLEANS[text];
}

const clean = text => text?.replace(/[ \t]*\n[ \t]*/g, '\n').trim() || undefined;

// `from a.b import (c, d as e)`
const IMPORT = /^from\s+([\w.]+)\s+import\s+\(?([^)]*)\)?$/;
// `class Name(Base):` or `def name(args) -> Type:`. Groups: keyword, name and what the parentheses hold.
const BLOCK = /^(class|def|async def)\s+(\w+)\s*(?:\(([\s\S]*?)\))?\s*(?:->[\s\S]*?)?:$/;
// The name a module-level assignment or annotation starts with.
const ASSIGNED_NAME = /^(\w+)\s*(?::|$)/;

// The names an import line brings in, by the name they have here.
function addImports(imports, from, list) {
  for (const item of split(list, ',')) {
    const [name, alias = name] = item.split(/\s+as\s+/);
    imports.set(alias, { from, name });
  }
}

// The lines indented under line `at`, and of those the direct children.
function blockBody(all, at) {
  const body = [];
  for (let j = at + 1; j < all.length && all[j].indent > all[at].indent; j++) body.push(all[j]);
  return body.filter(line => line.indent === body[0].indent).map(line => line.text);
}

// What a module declares: { classes, functions, values, imports }, each a Map by name.
function parseModule(source) {
  const module = { classes: new Map(), functions: new Map(), values: new Map(), imports: new Map() };
  const all = lines(source);
  // The top-level class the current line is under.
  let owner;
  for (let i = 0; i < all.length; i++) {
    const { indent, text } = all[i];
    const imported = text.match(IMPORT);
    if (imported) {
      addImports(module.imports, imported[1], imported[2]);
      continue;
    }
    const block = text.match(BLOCK);
    if (block) {
      const [, kind, name, args = ''] = block;
      const inner = blockBody(all, i);
      if (!indent) owner = kind === 'class' ? name : undefined;
      if (kind === 'class') {
        if (!module.classes.has(name)) module.classes.set(name, { bases: split(args, ','), body: inner });
      } else {
        const doc = inner[0]?.startsWith('"""') ? literal(inner[0]) : undefined;
        const found = { params: split(args, ','), doc };
        // Methods by their top-level class, so that two `__init__`s stay apart.
        const key = indent && owner ? `${owner}.${name}` : name;
        if (!module.functions.has(key)) module.functions.set(key, found);
      }
      continue;
    }
    if (indent) continue;
    const [left, right] = split(text, '=');
    const name = left?.match(ASSIGNED_NAME)?.[1];
    if (name && !module.values.has(name)) module.values.set(name, { annotation: split(left, ':')[1], value: right });
  }
  return module;
}

// Types that no YAML document can hold: dropped from unions.
const OPAQUE = /^(httpx\.\w+|SDKTimeout|ModelResponse|Exception|Callable|CustomLogger|BaseModel)(\[|$)/;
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

// A type annotation such as `Optional[str]` or `typing.Dict[str, int]`: the name and what the brackets hold.
const GENERIC = /^([\w.]+)\s*(?:\[([\s\S]*)\])?$/;
// Wrappers whose first argument is the type.
const WRAPPERS = ['Annotated', 'Required', 'NotRequired', 'ReadOnly', 'Final', 'ClassVar'];
const LIST_TYPES = /^(list|List|Sequence|set|Set|frozenset|tuple|Tuple)$/;
const DICT_TYPES = /^(dict|Dict|Mapping|MutableMapping)$/;

// One value of a `Literal[…]`.
function literalValue(arg) {
  return literal(arg) ?? (/^-?\d+$/.test(arg) ? Number(arg) : BOOLEANS[arg]);
}

// `model_config = ConfigDict(extra="forbid")`
const MODEL_CONFIG_EXTRA = /^model_config\s*=[\s\S]*?extra\s*=\s*["'](\w+)["']/;
const FIELD_CALL = /^Field\(([\s\S]*)\)$/;
// `keyword=value`, but not `a == b`.
const KEYWORD_ARGUMENT = /^(\w+)\s*=(?!=)\s*([\s\S]*)$/;
// Pydantic's bounds and the JSON Schema keywords for them.
const BOUNDS = { ge: 'minimum', le: 'maximum', gt: 'exclusiveMinimum', lt: 'exclusiveMaximum' };

// What `Field(default, description=…, ge=…)` says.
function fieldCall(args) {
  let fallback, description;
  const constraints = {};
  for (const argument of split(args, ',')) {
    // A positional argument is the default.
    const [, keyword, value] = argument.match(KEYWORD_ARGUMENT) || [, 'default', argument];
    if (keyword === 'default') fallback = value;
    if (keyword === 'description') description = literal(value);
    if (keyword === 'pattern' && literal(value)) constraints.pattern = literal(value);
    const bound = BOUNDS[keyword];
    if (bound && /^-?[\d.]+$/.test(value)) constraints[bound] = Number(value);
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
const baseName = base =>
  base
    .replace(/\[[\s\S]*$/, '')
    .split('.')
    .pop();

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
  function unionType(file, members) {
    const kept = members.filter(member => !OPAQUE.test(member.replace(/["']/g, '')));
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
      if (!value || (annotation && !/TypeAlias/.test(annotation))) return {};
      return type(found.file, value);
    } finally {
      active.delete(key);
    }
  }

  // A type annotation as a schema; `{}` for what is not certain.
  function type(file, text) {
    if (!text) return {};
    text = text.trim();
    // A forward reference is the annotation in quotes.
    if (/^["']/.test(text) && literal(text) !== undefined) text = literal(text);
    const members = split(text, '|');
    if (members.length > 1) return unionType(file, members);
    const [, name, inner] = text.match(GENERIC) || [];
    if (!name) return {};
    const args = inner === undefined ? [] : split(inner, ',');
    const short = name.replace(/^(typing|typing_extensions)\./, '');
    if (SIMPLE[short]) return { type: SIMPLE[short] };
    if (short === 'Optional') return union([type(file, args[0]), { type: 'null' }]);
    if (short === 'Union') return type(file, args.join(' | '));
    if (WRAPPERS.includes(short)) return type(file, args[0]);
    if (short === 'Literal') {
      const values = args.map(literalValue);
      return values.some(value => value === undefined) ? {} : { enum: values };
    }
    if (LIST_TYPES.test(short)) {
      // A fixed-length tuple is a list too.
      const items = args.length === 1 || args[1] === '...' ? env(type(file, args[0])) : {};
      return { type: 'array', ...(Object.keys(items).length && { items }) };
    }
    if (DICT_TYPES.test(short)) {
      const values = env(type(file, args[1]));
      return { type: 'object', ...(Object.keys(values).length && { additionalProperties: values }) };
    }
    return namedType(file, short);
  }

  // One annotated attribute of a class body as a property. `next` is the line after it, which may be its docstring.
  function field(file, annotation, right, next) {
    let description,
      fallback = right,
      constraints = {};
    const call = right?.match(FIELD_CALL);
    if (call) ({ fallback, description, constraints } = fieldCall(call[1]));
    if (next?.startsWith('"""')) description ||= literal(next);
    const schema = constrained(type(file, annotation), constraints);
    const value = fallback && constant(fallback);
    return property(schema, clean(description), value);
  }

  // Adds what a class declares in its own body to `result`.
  function ownFields(file, body, result) {
    if (body[0]?.startsWith('"""')) result.doc = clean(literal(body[0]));
    for (let i = 0; i < body.length; i++) {
      const config = body[i].match(MODEL_CONFIG_EXTRA);
      if (config) result.extra = config[1];
      // `attribute: annotation = right`
      const [left, right] = split(body[i], '=');
      const [attribute, annotation] = split(left || '', ':');
      if (!/^[a-zA-Z]\w*$/.test(attribute || '') || attribute === 'model_config') continue;
      if (!annotation) {
        // The member of an enum.
        const value = literal(right);
        if (value !== undefined) result.enum.push(value);
        continue;
      }
      if (/^ClassVar\b/.test(annotation)) continue;
      result.properties.set(attribute, field(file, annotation, right, body[i + 1]));
    }
  }

  // Adds what a class inherits from its bases to `result`.
  function inheritedFields(file, bases, result, seen) {
    for (const base of bases) {
      const short = baseName(base);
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
  return { load, need, find, type, fields };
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

// The keys the `sources` look up in the dictionary `name`, as `name.get("key")` or `name["key"]`. They are untyped
// unless something else declares them.
function lookups(name, sources) {
  const lookup = new RegExp(`\\b${name}(?:\\.get\\(|\\[)\\s*["']([a-z]\\w*)["']`, 'g');
  return sources.flatMap(source => [...(source || '').matchAll(lookup)].map(match => [match[1], {}]));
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
    if (found && !found.params.some(parameter => parameter.startsWith('*args'))) return [file, found];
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
  for (const parameter of init.params) {
    // `name: annotation = value`
    const [left, value] = split(parameter, '=');
    const [name, annotation] = split(left, ':');
    if (!/^\w+$/.test(name) || ['self', 'model_list'].includes(name) || PROGRAM_ONLY.test(annotation)) continue;
    const fallback = value && constant(value);
    router[name] = property(type(file, annotation), clean(docs.get(name)), fallback);
  }
  add(router, fields(ROUTER_TYPES, 'UpdateRouterConfig').properties);
  // The proxy imports plugins from their dotted paths.
  router.plugins = { ...strings, description: 'Routing plugins, as `module.instance` paths.' };
  return router;
}

// The callback settings, which take the names of the built-in loggers as examples.
function callbackSettings({ find, type }) {
  const literals = find(INIT, '_custom_logger_compatible_callbacks_literal');
  const known = literals ? type(INIT, literals.name).enum : undefined;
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

// The body of the parentheses of `Cache.__init__`.
const CACHE_CONSTRUCTOR = /^class Cache\b[\s\S]*?^ {4}def __init__\(([\s\S]*?)\n {4}\)(?: -> None)?:/m;

// cache_params are the arguments of Cache.
function cacheParams({ need, type }, read) {
  const constructor = need(CACHE).classes.has('Cache') && read(CACHE).match(CACHE_CONSTRUCTOR)?.[1];
  if (!constructor) throw new Error('No Cache signature');
  // Comments and line breaks are dropped by joining the signature into one logical line.
  const signature = lines(`(${constructor})`)[0].text.slice(1, -1);
  const cache = {};
  for (const parameter of split(signature, ',')) {
    const [name, annotation] = split(split(parameter, '=')[0], ':');
    if (/^\w+$/.test(name) && name !== 'self') cache[name] = property(type(CACHE, annotation));
  }
  return cache;
}

// litellm_settings are set as attributes of the `litellm` module.
function moduleSettings(source, read, proxy) {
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
  settings.cache_params = object(cacheParams(source, read));
  add(settings, lookups('litellm_settings', [proxy]));
  const compared = [...proxy.matchAll(/\bkey == "([a-z]\w*)"/g)].map(match => [match[1], {}]);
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
function convert(read, others = []) {
  const source = reader(read);
  const proxy = read(PROXY);
  if (!proxy) throw new Error(`Missing ${PROXY}`);

  const deployment = deploymentSchema(source);
  const router = routerSettings(source);
  const general = add(
    Object.fromEntries(source.fields('litellm/proxy/_types.py', 'ConfigGeneralSettings').properties),
    lookups('general_settings', [proxy, ...others.map(read)]),
  );
  const settings = moduleSettings(source, read, proxy);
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
function convertArchive(archive, directory, version) {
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
    schema = convertArchive(archive, directory, version);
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
