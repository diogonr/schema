// LiteLLM publishes no schema for the proxy's config.yaml. This reads the classes and signatures the proxy loads it
// into, from the Python source, without running any of it. `enterprise/` has another licence and is never extracted.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DIALECT, download, bytes, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'BerriAI/litellm';

// Logical lines: comments dropped, bracketed and triple-quoted text joined.
const TOKEN =
  /("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(#[^\n]*)|([([{])|([)\]}])|(\\\n|\n)/g;
function lines(source) {
  const found = [];
  let line = '',
    last = 0,
    depth = 0;
  const end = () => {
    if (line.trim()) found.push({ indent: line.length - line.trimStart().length, text: line.trim() });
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

// `text` cut at the separator where it stands outside brackets and strings.
function split(text, separator) {
  const parts = [];
  let depth = 0,
    start = 0;
  for (const match of text.matchAll(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[([{]|[)\]}]|[,|=:]/g)) {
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
// The value of adjacent string literals, possibly in parentheses, or nothing when an expression takes part.
function literal(text = '') {
  const bare = text.trim().replace(/^\(([\s\S]*)\)$/, '$1');
  const pattern = /[rbu]?("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g;
  const found = [...bare.matchAll(pattern)].map(([, s]) =>
    s.startsWith('"""') || s.startsWith("'''") ? s.slice(3, -3) : unescape(s.slice(1, -1)),
  );
  if (found.length && !bare.replace(pattern, '').trim()) return found.join('');
}
const clean = text => text?.replace(/[ \t]*\n[ \t]*/g, '\n').trim() || undefined;

function parseModule(source) {
  const module = { classes: new Map(), functions: new Map(), values: new Map(), imports: new Map() };
  const all = lines(source);
  let owner;
  for (let i = 0; i < all.length; i++) {
    const { indent, text } = all[i];
    const imported = text.match(/^from\s+([\w.]+)\s+import\s+\(?([^)]*)\)?$/);
    if (imported) {
      for (const item of split(imported[2], ',')) {
        const [name, alias = name] = item.split(/\s+as\s+/);
        module.imports.set(alias, { from: imported[1], name });
      }
      continue;
    }
    const block = text.match(/^(class|def|async def)\s+(\w+)\s*(?:\(([\s\S]*?)\))?\s*(?:->[\s\S]*?)?:$/);
    if (block) {
      const [, kind, name, args = ''] = block;
      const body = [];
      for (let j = i + 1; j < all.length && all[j].indent > indent; j++) body.push(all[j]);
      const inner = body.filter(line => line.indent === body[0].indent).map(line => line.text);
      if (!indent) owner = kind === 'class' ? name : undefined;
      if (kind === 'class') {
        if (!module.classes.has(name)) module.classes.set(name, { bases: split(args, ','), body: inner });
      } else {
        const found = { params: split(args, ','), doc: inner[0]?.startsWith('"""') ? literal(inner[0]) : undefined };
        // Methods by their top-level class, so that two `__init__`s stay apart.
        const key = indent && owner ? `${owner}.${name}` : name;
        if (!module.functions.has(key)) module.functions.set(key, found);
      }
      continue;
    }
    if (indent) continue;
    const [left, right] = split(text, '=');
    const name = left?.match(/^(\w+)\s*(?::|$)/)?.[1];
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
    let base = imported.from.replace(/\./g, '/');
    if (imported.from.startsWith('.')) {
      const dots = imported.from.match(/^\.+/)[0].length;
      base = path.posix.join(
        path.posix.dirname(file),
        '../'.repeat(dots - 1),
        imported.from.slice(dots).replace(/\./g, '/'),
      );
    } else if (!base.startsWith('litellm')) return;
    return find(`${base}.py`, imported.name, seen) || find(`${base}/__init__.py`, imported.name, seen);
  }

  const active = new Set();
  // A type annotation as a schema; `{}` for what is not certain.
  function type(file, text) {
    if (!text) return {};
    text = text.trim();
    if (/^["']/.test(text) && literal(text) !== undefined) text = literal(text);
    const members = split(text, '|');
    if (members.length > 1) {
      const kept = members.filter(member => !OPAQUE.test(member.replace(/["']/g, '')));
      return kept.length ? union(kept.map(member => type(file, member))) : {};
    }
    const [, name, inner] = text.match(/^([\w.]+)\s*(?:\[([\s\S]*)\])?$/) || [];
    if (!name) return {};
    const args = inner === undefined ? [] : split(inner, ',');
    const short = name.replace(/^(typing|typing_extensions)\./, '');
    if (SIMPLE[short]) return { type: SIMPLE[short] };
    if (short === 'Optional') return union([type(file, args[0]), { type: 'null' }]);
    if (short === 'Union') return type(file, args.join(' | '));
    if (['Annotated', 'Required', 'NotRequired', 'ReadOnly', 'Final', 'ClassVar'].includes(short))
      return type(file, args[0]);
    if (short === 'Literal') {
      const values = args.map(
        arg => literal(arg) ?? (/^-?\d+$/.test(arg) ? Number(arg) : { True: true, False: false }[arg]),
      );
      return values.some(value => value === undefined) ? {} : { enum: values };
    }
    if (/^(list|List|Sequence|set|Set|frozenset|tuple|Tuple)$/.test(short)) {
      // A fixed-length tuple is a list too.
      const items = args.length === 1 || args[1] === '...' ? env(type(file, args[0])) : {};
      return { type: 'array', ...(Object.keys(items).length && { items }) };
    }
    if (/^(dict|Dict|Mapping|MutableMapping)$/.test(short)) {
      const values = env(type(file, args[1]));
      return { type: 'object', ...(Object.keys(values).length && { additionalProperties: values }) };
    }
    const found = find(file, short);
    if (!found) return {};
    const key = `${found.file}:${found.name}`;
    if (active.has(key)) return {};
    active.add(key);
    try {
      if (found.module.classes.has(found.name)) return classType(found.file, found.name);
      const { annotation, value } = found.module.values.get(found.name);
      if (!value || (annotation && !/TypeAlias/.test(annotation))) return {};
      return type(found.file, value);
    } finally {
      active.delete(key);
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
    if (body[0]?.startsWith('"""')) result.doc = clean(literal(body[0]));
    for (let i = 0; i < body.length; i++) {
      const config = body[i].match(/^model_config\s*=[\s\S]*?extra\s*=\s*["'](\w+)["']/);
      if (config) result.extra = config[1];
      const [left, right] = split(body[i], '=');
      const [attribute, annotation] = split(left || '', ':');
      if (!/^[a-zA-Z]\w*$/.test(attribute || '') || attribute === 'model_config') continue;
      if (!annotation) {
        const value = literal(right);
        if (value !== undefined) result.enum.push(value);
        continue;
      }
      if (/^ClassVar\b/.test(annotation)) continue;
      let description,
        fallback = right,
        constraints = {};
      const call = right?.match(/^Field\(([\s\S]*)\)$/);
      if (call) {
        fallback = undefined;
        for (const argument of split(call[1], ',')) {
          const [, keyword, value] = argument.match(/^(\w+)\s*=(?!=)\s*([\s\S]*)$/) || [, 'default', argument];
          if (keyword === 'default') fallback = value;
          if (keyword === 'description') description = literal(value);
          if (keyword === 'pattern' && literal(value)) constraints.pattern = literal(value);
          const bound = { ge: 'minimum', le: 'maximum', gt: 'exclusiveMinimum', lt: 'exclusiveMaximum' }[keyword];
          if (bound && /^-?[\d.]+$/.test(value)) constraints[bound] = Number(value);
        }
      }
      if (body[i + 1]?.startsWith('"""')) description ||= literal(body[i + 1]);
      let schema = type(found.file, annotation);
      // Bounds and patterns belong to the one member that is not null.
      if (Object.keys(constraints).length) {
        schema = schema.anyOf
          ? { anyOf: schema.anyOf.map(member => (member.type === 'null' ? member : { ...member, ...constraints })) }
          : { ...schema, ...constraints };
      }
      const value =
        fallback &&
        (literal(fallback) ??
          (/^-?\d+(\.\d+)?$/.test(fallback) ? Number(fallback) : { True: true, False: false }[fallback]));
      result.properties.set(attribute, property(schema, clean(description), value));
    }
    for (const base of bases) {
      const short = base
        .replace(/\[[\s\S]*$/, '')
        .split('.')
        .pop();
      if (/^(Enum|StrEnum|TypedDict)$/.test(short)) result.kind ||= short.replace('StrEnum', 'Enum');
      if (short === 'str') result.text = true;
      if (!find(found.file, short)?.module.classes.has(short)) continue;
      const parent = fields(found.file, short, seen);
      for (const [attribute, schema] of parent.properties)
        if (!result.properties.has(attribute)) result.properties.set(attribute, schema);
      result.kind ||= parent.kind;
      result.extra ||= parent.extra;
    }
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

// `name (type): text` entries of a docstring's Args section.
function documented(doc = '') {
  const section = doc.split(/^\s*Args:\s*$/m)[1]?.split(/^\s*Returns:/m)[0] || '';
  const found = new Map();
  let name, indent;
  for (const line of section.split('\n')) {
    const entry = line.match(/^(\s*)(\w+)\s*(?:\(.*?\))?:\s*(?:\(.*?\):\s*)?(.*)$/);
    if (entry && (indent === undefined || entry[1].length <= indent)) {
      [name, indent] = [entry[2], entry[1].length];
      found.set(name, entry[3]);
    } else if (name && line.trim()) found.set(name, `${found.get(name)} ${line.trim()}`);
  }
  return found;
}

// `read(path)` gives a source file of the repository, or undefined. `others` are further files that look up settings.
function convert(read, others = []) {
  const { load, need, find, type, fields } = reader(read);
  const object = (properties, extra = {}) => ({ type: 'object', properties, ...extra });
  const add = (target, source) => {
    for (const [key, value] of source) target[key] ??= value;
    return target;
  };
  const model = (file, name) => fields(file, name).properties;
  const text = { type: 'string' };
  const strings = { type: 'array', items: text };

  const PROXY = 'litellm/proxy/proxy_server.py';
  const proxy = read(PROXY);
  if (!proxy) throw new Error(`Missing ${PROXY}`);
  // Keys the proxy looks up by name, untyped unless something else declares them.
  const lookups = (name, files = [proxy]) =>
    files.flatMap(source =>
      [...(source || '').matchAll(new RegExp(`\\b${name}(?:\\.get\\(|\\[)\\s*["']([a-z]\\w*)["']`, 'g'))].map(match => [
        match[1],
        {},
      ]),
    );

  const params = add(
    Object.fromEntries(model('litellm/types/router.py', 'LiteLLM_Params')),
    model('litellm/types/router.py', 'LiteLLMParamsTypedDict'),
  );
  const info = Object.fromEntries(model('litellm/types/router.py', 'ModelInfo'));
  info.id = property({ type: ['string', 'integer', 'null'] });
  // Cost map keys. Nothing validates them, so their value lists stay open.
  for (const [key, schema] of model('litellm/types/utils.py', 'ModelInfo')) {
    const open = JSON.parse(JSON.stringify(schema, (k, v) => (k === 'enum' ? undefined : v)));
    info[key] ??= open;
  }
  const deployment = object(
    {
      model_name: { ...text, description: 'The name clients ask for.' },
      litellm_params: object(params, { required: ['model'] }),
      model_info: object(info),
    },
    { required: ['model_name', 'litellm_params'] },
  );

  // router_settings are Router's arguments; what a program passes and YAML cannot is left out.
  // The signature has moved as the router was split up.
  const ROUTER = 'litellm/router.py';
  const [router_file, init] =
    [
      [ROUTER, '_router_init'],
      ['litellm/router_python_core.py', 'PythonCore.__init__'],
      [ROUTER, 'Router.__init__'],
    ]
      .map(([file, name]) => [file, load(file)?.functions.get(name)])
      .find(([, found]) => found && !found.params.some(parameter => parameter.startsWith('*args'))) || [];
  if (!init) throw new Error('No Router signature');
  const docs = documented(init.doc);
  const router = {};
  for (const parameter of init.params) {
    const [left, value] = split(parameter, '=');
    const [name, annotation] = split(left, ':');
    if (
      !/^\w+$/.test(name) ||
      ['self', 'model_list'].includes(name) ||
      /^(Fallback\w+Check|AutoRouterCapabilityLimit)\b/.test(annotation)
    )
      continue;
    const fallback =
      value &&
      (literal(value) ?? (/^-?\d+(\.\d+)?$/.test(value) ? Number(value) : { True: true, False: false }[value]));
    router[name] = property(type(router_file, annotation), clean(docs.get(name)), fallback);
  }
  add(router, model('litellm/types/router.py', 'UpdateRouterConfig'));
  // The proxy imports plugins from their dotted paths.
  router.plugins = { ...strings, description: 'Routing plugins, as `module.instance` paths.' };

  const general = add(
    Object.fromEntries(model('litellm/proxy/_types.py', 'ConfigGeneralSettings')),
    lookups('general_settings', [proxy, ...others.map(read)]),
  );

  // litellm_settings are set as attributes of the `litellm` module.
  const INIT = 'litellm/__init__.py';
  const settings = {};
  for (const [name, { annotation, value }] of need(INIT).values) {
    if (!/^[a-z]\w*$/.test(name) || value === undefined) continue;
    settings[name] = property(type(INIT, annotation));
  }
  const literals = find(INIT, '_custom_logger_compatible_callbacks_literal');
  const known = literals ? type(INIT, literals.name).enum : undefined;
  const callbacks = { type: 'array', items: { ...text, ...(known && { examples: known }) } };
  for (const key of ['success_callback', 'failure_callback', 'service_callback', 'audit_log_callbacks'])
    settings[key] = callbacks;
  settings.callbacks = {
    anyOf: [callbacks, text],
    description: 'Logging integrations, or `module.instance` paths of custom loggers.',
  };
  settings.cache = property({ type: 'boolean' }, 'Turns on response caching, set up by cache_params.');
  settings.drop_params = property(
    { type: ['boolean', 'string'] },
    'Drop the parameters a model does not take instead of failing.',
  );
  const cache = {};
  const CACHE = 'litellm/caching/caching.py';
  const constructor =
    need(CACHE).classes.has('Cache') &&
    read(CACHE).match(/^class Cache\b[\s\S]*?^ {4}def __init__\(([\s\S]*?)\n {4}\)(?: -> None)?:/m)?.[1];
  if (!constructor) throw new Error('No Cache signature');
  for (const parameter of split(lines(`(${constructor})`)[0].text.slice(1, -1), ',')) {
    const [name, annotation] = split(split(parameter, '=')[0], ':');
    if (/^\w+$/.test(name) && name !== 'self') cache[name] = property(type(CACHE, annotation));
  }
  settings.cache_params = object(cache);
  add(settings, lookups('litellm_settings'));
  add(
    settings,
    [...proxy.matchAll(/\bkey == "([a-z]\w*)"/g)].map(match => [match[1], {}]),
  );

  const GUARDRAILS = 'litellm/types/guardrails.py';
  const guardrail = Object.fromEntries(model(GUARDRAILS, 'LitellmParams'));
  guardrail.guardrail = {
    ...text,
    description: guardrail.guardrail?.description,
    examples: fields(GUARDRAILS, 'SupportedGuardrailIntegrations').enum,
  };

  const search = Object.fromEntries(model('litellm/types/router.py', 'SearchToolLiteLLMParams'));
  // Providers are also registered at run time.
  search.search_provider = text;

  const scalar = { type: ['string', 'number', 'boolean', 'null'] };
  const list = items => ({ type: ['array', 'null'], items });
  const map = properties => ({ type: ['object', 'null'], properties });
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
    guardrails: list(
      object(
        {
          guardrail_name: text,
          litellm_params: object(guardrail, { required: ['guardrail', 'mode'] }),
          guardrail_info: { type: ['object', 'null'] },
        },
        { required: ['guardrail_name', 'litellm_params'] },
      ),
    ),
    credential_list: list(
      object(
        { credential_name: text, credential_values: { type: 'object' }, credential_info: { type: 'object' } },
        { required: ['credential_name', 'credential_values'] },
      ),
    ),
    search_tools: list(
      object(
        { search_tool_name: text, litellm_params: object(search, { required: ['search_provider'] }) },
        { required: ['search_tool_name', 'litellm_params'] },
      ),
    ),
    include: { ...list(text), description: 'Other config files to merge in, relative to this one.' },
  };
  add(properties, lookups('config'));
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

async function main(version, out = path.join(__dirname, '../litellm')) {
  version ||= (await releases())[0]?.version;
  if (!version) throw new Error('No LiteLLM release');
  const source = `https://codeload.github.com/${REPOSITORY}/tar.gz/refs/tags/${version}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'litellm-'));
  let schema, licence;
  try {
    const archive = path.join(directory, 'source.tar.gz');
    fs.writeFileSync(archive, await bytes(source));
    // The package alone, which leaves `enterprise/` in the archive.
    const root = `litellm-${version.replace(/^v/, '')}`;
    execFileSync('tar', ['-xzf', archive, '-C', directory, `${root}/litellm`]);
    const others = fs
      .readdirSync(path.join(directory, root, 'litellm/proxy'), { recursive: true })
      .filter(file => file.endsWith('.py'))
      .sort()
      .map(file => `litellm/proxy/${file}`);
    schema = convert(file => {
      const found = path.join(directory, root, file);
      return fs.existsSync(found) ? fs.readFileSync(found, 'utf8') : undefined;
    }, others);
    licence = await download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/LICENSE`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  const { properties } = schema;
  const count = value => Object.keys(value.properties).length;
  const counts = {
    litellm_params: count(properties.model_list.items.properties.litellm_params),
    model_info: count(properties.model_list.items.properties.model_info),
    router_settings: count(properties.router_settings),
    general_settings: count(properties.general_settings),
    litellm_settings: count(properties.litellm_settings),
    guardrail: count(properties.guardrails.items.properties.litellm_params),
  };
  const least = {
    litellm_params: 150,
    model_info: 150,
    router_settings: 50,
    general_settings: 120,
    litellm_settings: 250,
    guardrail: 100,
  };
  if (Object.keys(least).some(key => counts[key] < least[key]))
    throw new Error(`Incomplete LiteLLM parse: ${JSON.stringify(counts)}`);
  fs.rmSync(out, { recursive: true, force: true });
  const files = write(out, 'config', new Map([['config', schema]]));
  fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), licence);
  metadata(out, { version, source, files });
  console.log(
    `LiteLLM ${version}: ${Object.entries(counts)
      .map(([key, n]) => `${n} ${key}`)
      .join(', ')}`,
  );
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
