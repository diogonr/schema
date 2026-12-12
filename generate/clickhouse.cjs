// ClickHouse publishes no schema. Its settings are declared in C++ tables, and users.d is read by UsersConfigParser.
// Both schemas describe the configuration as YAML, or XML turned into JSON: elements are keys, attributes `@name`.
const path = require('node:path');
const { DIALECT, download, github, emit } = require('../lib/schema.cjs');

const REPOSITORY = 'ClickHouse/ClickHouse';
const SOURCES = {
  server: 'src/Core/ServerSettings.cpp',
  settings: 'src/Core/Settings.cpp',
  formats: 'src/Core/FormatFactorySettings.h',
  mergeTree: 'src/Storages/MergeTree/MergeTreeSettings.cpp',
  coordination: 'src/Coordination/CoordinationSettings.cpp',
  enums: 'src/Core/SettingsEnums.cpp',
  quotas: 'src/Access/Common/QuotaDefs.cpp',
  defines: 'src/Core/Defines.h',
  s3: 'src/IO/S3Defines.h',
};

// Raw strings, strings, characters and comments are one token each, so that nothing is read inside another. A quote
// between digits is a separator (1'000), not a character. The alternatives, in order:
const TOKEN = new RegExp(
  [
    // R"sql(text)sql": the delimiter (group 1) and the text (2).
    String.raw`R"([^()\\\s]*)\(([\s\S]*?)\)\1"`,
    // "text": the text (3).
    String.raw`"((?:\\.|[^"\\\n])*)"`,
    // 'c'
    String.raw`(?<![0-9A-Za-z])'(?:\\.|[^'\\\n])+'`,
    // // or /* */ comment (4).
    String.raw`(\/\/[^\n]*|\/\*[\s\S]*?\*\/)`,
    // Brackets and the separator of arguments.
    String.raw`[([{]|[)\]}]|,`,
  ].join('|'),
  'g',
);
const unescape = text => text.replace(/\\([\s\S])/g, (_, c) => ({ n: '\n', t: '\t', '\n': '' })[c] ?? c);

// `DECLARE(`, `MAKE_OBSOLETE(` and the other macros that declare a setting.
const DECLARING_CALL =
  /\b(DECLARE|DECLARE_WITH_ALIAS|MAKE_OBSOLETE|MAKE_OBSOLETE_MERGE_TREE_SETTING|MAKE_DEPRECATED_BY_SERVER_CONFIG)\(/g;

// The arguments of the call whose `(` ends at `from`, and where it ends. Each argument is { code, text } where text
// joins its string literals.
function readArguments(source, from) {
  const args = [];
  let depth = 0,
    code = '',
    text,
    last = from;
  TOKEN.lastIndex = last;
  for (let token; (token = TOKEN.exec(source)); ) {
    const [whole, , raw, string, comment] = token;
    code += source.slice(last, token.index);
    last = TOKEN.lastIndex;
    if (comment) {
      code += ' ';
      continue;
    }
    if (raw !== undefined || string !== undefined) text = (text || '') + (raw ?? unescape(string));
    if ('([{'.includes(whole)) depth++;
    else if (')]}'.includes(whole)) depth--;
    // A comma of the call itself, or its closing parenthesis, ends an argument.
    const closed = depth < 0;
    if (closed || (!depth && whole === ',')) {
      // Backslashes continue a macro's lines.
      args.push({ code: code.replace(/\\\n/g, ' ').trim(), text });
      code = '';
      text = undefined;
      if (closed) break;
    } else code += whole;
  }
  return { args, end: last };
}

// A declaration starts with a type and a name.
function declares(args) {
  if (args.length < 3) return false;
  const [type, name] = args.map(arg => arg.code);
  return /^[A-Z]\w*$/.test(type) && /^[a-z]\w*$/.test(name) && name !== 'name';
}

// The arguments of every call of a declaring macro.
function calls(source) {
  const found = [];
  const opening = new RegExp(DECLARING_CALL);
  for (let match; (match = opening.exec(source)); ) {
    const [, macro] = match;
    const { args, end } = readArguments(source, opening.lastIndex);
    opening.lastIndex = end;
    // MAKE_ macros take the class first.
    if (macro.startsWith('MAKE_')) args.shift();
    // A macro's own definition has parameters where a declaration has a type and a name.
    if (declares(args)) found.push({ macro, args });
  }
  return found;
}

// `#if X`, `#ifdef X`, `#else`…: the word and the condition.
const CONDITIONAL = /^\s*#\s*(if|ifdef|ifndef|elif|else|endif)\b\s*(.*)/;
// `constexpr UInt64 NAME = value;` (groups 1 and 2) or `#define NAME value` (3 and 4).
const CONSTANT = /\bconstexpr\b[^=;(){}]*?\b(\w+)\s*=\s*([^;]+);|^\s*#\s*define\s+(\w+)[ \t]+([^\n\\]+)$/gm;

// The lines of the branches taken when nothing is defined: `#if X` and `#ifdef X` are false, `#if !X` and `#ifndef X`
// true.
function takenLines(source) {
  const lines = [],
    // Whether each open conditional is in a taken branch.
    taken = [];
  for (const line of source.split('\n')) {
    const directive = line.match(CONDITIONAL);
    if (!directive) {
      if (taken.every(Boolean)) lines.push(line);
      continue;
    }
    const [, word, condition] = directive;
    if (word === 'if') taken.push(condition.startsWith('!'));
    else if (word === 'ifdef' || word === 'ifndef') taken.push(word === 'ifndef');
    else if (word === 'endif') taken.pop();
    else taken.push(!taken.pop());
  }
  return lines.join('\n');
}

// Constants as if built without sanitizers, for Linux, outside ClickHouse Cloud: name to expression.
function constants(source) {
  const code = takenLines(source).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  const found = [...code.matchAll(CONSTANT)];
  return new Map(found.map(match => [match[1] || match[3], (match[2] || match[4]).trim()]));
}

const UNITS = { KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };

// One token of a constant expression: a hexadecimal number, a decimal number with a unit (`10_MiB`) or suffix (`1ULL`),
// a name (`DBMS::DEFAULT`), a shift or any other character.
const EXPRESSION_TOKEN =
  /0x[\da-f]+[ul]*|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:_[KMGT]iB|[ulf]*)|[A-Za-z_][\w:]*|<<|\S/gi;
// The digits and the unit of a decimal number.
const DECIMAL = /^([\d.]+(?:e[+-]?\d+)?)(?:_([KMGT]iB)|[ulf]*)$/i;
// The quote of 1'000.
const DIGIT_SEPARATOR = /(?<=\d)'(?=\d)/g;

// The value of a constant arithmetic expression, or undefined. A recursive descent over `<<`, `+ -`, `* /` and signs.
function evaluate(expression, names, seen = new Set()) {
  const tokens = expression.replace(DIGIT_SEPARATOR, '').match(EXPRESSION_TOKEN) || [];
  let index = 0,
    failed = false;

  // The value of a named constant; a constant defined by itself has none.
  const named = token => {
    const name = token.split('::').pop();
    if (names.has(name) && !seen.has(name)) {
      const value = evaluate(names.get(name), names, new Set([...seen, name]));
      if (value !== undefined) return value;
    }
    failed = true;
  };
  const primary = () => {
    const token = tokens[index++] ?? '';
    if (token === '(') {
      const value = shift();
      if (tokens[index++] !== ')') failed = true;
      return value;
    }
    if (token === '-') return -primary();
    if (/^0x/i.test(token)) return Number(token.replace(/[ul]+$/i, ''));
    const number = token.match(DECIMAL);
    if (number) return Number(number[1]) * (UNITS[number[2]] || 1);
    return named(token);
  };
  const product = () => {
    let value = primary();
    while (tokens[index] === '*' || tokens[index] === '/') {
      const operator = tokens[index++];
      if (operator === '*') value = value * primary();
      else value = value / primary();
    }
    return value;
  };
  const sum = () => {
    let value = product();
    while (tokens[index] === '+' || tokens[index] === '-') {
      const operator = tokens[index++];
      if (operator === '+') value = value + product();
      else value = value - product();
    }
    return value;
  };
  const shift = () => {
    let value = sum();
    while (tokens[index] === '<<') {
      index++;
      value *= 2 ** sum();
    }
    return value;
  };

  const value = shift();
  // Larger integers would be rounded.
  const exact = Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  return failed || index < tokens.length || !exact ? undefined : value;
}

// `IMPLEMENT_SETTING_ENUM(Mode, ErrorCodes::X, {{"fast", Mode::FAST}, …})`: MULTI_, the type and the braced list.
const ENUMERATION = /IMPLEMENT_SETTING_(MULTI_)?ENUM\(\s*(\w+)\s*,[^{]*(\{[\s\S]*?\})\s*\)/g;
// `{"fast", Mode::FAST}`
const ENUM_PAIR = /\{\s*"([^"]*)"\s*,\s*([\w:]+)\s*\}/g;

// The accepted names of each enumeration that lists them, and the name of each member.
function enumerations(source) {
  const found = new Map();
  for (const [, multi, type, body] of source.matchAll(ENUMERATION)) {
    const pairs = [...body.matchAll(ENUM_PAIR)];
    const names = [...new Set(pairs.map(pair => pair[1]))];
    // Reversed, so that the first name of a member is the one the Map keeps.
    const members = new Map(pairs.reverse().map(([, name, member]) => [member.split('::').pop(), name]));
    found.set(type, { multi: !!multi, names, members });
  }
  return found;
}

// An element may carry attributes instead of, or beside, its text: `{"@from_env": "PORT"}`.
const ATTRIBUTES = { '^(@|#text$)': { type: ['string', 'boolean', 'number', 'null'] } };
const scalar = (type, rest) => ({
  type: [...[type].flat(), 'object'],
  ...rest,
  patternProperties: ATTRIBUTES,
  additionalProperties: false,
});
// Numbers in text may have a size suffix, such as `10G` or `64Mi`.
const INTEGER = '^\\s*[+-]?[0-9]+(\\.[0-9]*)?([eE]\\+?[0-9]+)?([KMGTPE]i?)?\\s*$';
const FLOAT = '^\\s*[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?\\s*$';
const BOOLEAN = '^([01]|[Tt][Rr][Uu][Ee]|[Ff][Aa][Ll][Ss][Ee])$';
const orAuto = pattern => `${pattern.slice(0, -1)}|^[Aa][Uu][Tt][Oo]`;

function typed(type, enums) {
  const known = enums.get(type);
  if (known && !known.multi && known.names.length) {
    return { anyOf: [{ type: 'string', enum: known.names }, scalar([])] };
  }
  if (type === 'Bool' || type === 'BoolForce')
    return scalar(['boolean', 'integer', 'string'], { minimum: 0, maximum: 1, pattern: BOOLEAN });
  if (type === 'BoolAuto') return scalar(['boolean', 'integer', 'string'], { pattern: `${orAuto(BOOLEAN)}$` });
  if (/^(Float|Double)$/.test(type)) return scalar(['number', 'string'], { pattern: FLOAT });
  if (/^(Float|Double)Auto$/.test(type)) return scalar(['number', 'string'], { pattern: `${orAuto(FLOAT)}$` });
  if (type === 'MaxThreads' || /^U?Int\d+Auto$/.test(type))
    return scalar(['integer', 'string'], { pattern: `${orAuto(INTEGER)}(\\(\\d+\\))?$` });
  if (/^(NonZero)?(UInt|Int)\d+$|^(Seconds|Milliseconds)$/.test(type)) {
    return scalar(['integer', 'string'], {
      ...(!type.startsWith('Int') && { minimum: type.startsWith('NonZero') ? 1 : 0 }),
      pattern: INTEGER,
    });
  }
  // Every other type is read from text.
  return scalar(['string', 'null']);
}

// A type whose default is a number or boolean.
const NUMERIC_TYPE = /^(Bool|U?Int|NonZero|Float|Double|Seconds|Milliseconds|MaxThreads)/;

// The default of a setting as written in C++, or undefined when it is not certain. `literal` is the text of its string
// literals, `all` the constants.
function defaultValue(type, fallback, literal, enums, all) {
  const member = fallback.match(/^[\w:]+::(\w+)$/)?.[1];
  // A string literal; an empty `fallback` is what is left of one.
  if (literal !== undefined && /^R?"/.test(fallback || '"')) return literal;
  if (fallback === 'true' || fallback === 'false') {
    const flag = fallback === 'true';
    // C++ converts a default to the setting's type, so an integer may be declared with `true`.
    return /^(NonZero)?U?Int/.test(type) ? Number(flag) : flag;
  }
  // A character: 'x' or '\n'.
  if (/^'\\?.'$/.test(fallback)) return unescape(fallback.slice(1, -1));
  if (type === 'String') return all.get(fallback)?.match(/^"([^"\\]*)"$/)?.[1];
  if (enums.has(type)) return enums.get(type).members.get(member);
  if (NUMERIC_TYPE.test(type)) {
    const value = evaluate(fallback, all);
    if (value === undefined) return value;
    if (/^Bool/.test(type)) return !!value;
    // C++ converts a default to the setting's type, so an integer may be declared with `true` or a fraction.
    return /^(Float|Double)/.test(type) ? value : Math.trunc(value);
  }
  return member || undefined;
}

// The description of a declaration, or what an obsolete macro stands for.
function describeSetting(macro, args) {
  if (!macro.startsWith('MAKE_')) return args[3]?.text?.trim() || undefined;
  const effect = macro.startsWith('MAKE_OBSOLETE') ? 'does nothing' : 'belongs in the server configuration';
  return `Obsolete setting, ${effect}.`;
}

// One declaration as { name, path, aliases, schema }.
function setting({ macro, args }, enums, all) {
  const [type, name, fallback] = args.map(arg => arg.code);
  const made = macro.startsWith('MAKE_');
  // Some are declared with their own text and only marked by the tier.
  const obsolete = made || /\bOBSOLETE\b/.test(args[4]?.code);
  const description = describeSetting(macro, args);
  const value = defaultValue(type, fallback, args[2].text, enums, all);
  // Server settings follow their flags with the path of a nested element; the others with an alias.
  const nestedPath = macro === 'DECLARE' ? args[5]?.text : undefined;
  const alias = macro === 'DECLARE_WITH_ALIAS' ? args[5]?.code : undefined;
  return {
    name,
    path: nestedPath,
    aliases: alias && /^\w+$/.test(alias) ? [alias] : [],
    schema: {
      ...typed(type, enums),
      ...(description && { description }),
      ...(value !== undefined && { default: value }),
      ...(obsolete && { deprecated: true, deprecationMessage: made ? description : 'Obsolete setting.' }),
    },
  };
}

// The settings of one source file.
function settings(source, enums, names) {
  const all = new Map([...names, ...constants(source)]);
  return calls(source).map(call => setting(call, enums, all));
}

const object = (properties, rest) => ({ type: 'object', properties, ...rest });
// An empty element is `null` in YAML and an empty text in XML.
const section = rest => ({ type: ['object', 'null', 'string'], maxLength: 0, ...rest });
const map = (name, items = { $ref: `#/definitions/${name}` }) => section({ additionalProperties: items });
const byName = list =>
  Object.fromEntries(list.flatMap(({ name, aliases, schema }) => [name, ...aliases].map(key => [key, schema])));
// A list in XML is a repeated element, in YAML an array or one value.
const list = () => ({ anyOf: [scalar('string'), { type: 'array', items: scalar('string') }] });

function server(sources, enums, names) {
  const properties = {};
  for (const setting of settings(sources.server, enums, names)) {
    const keys = setting.path ? setting.path.split('.') : [setting.name];
    if (setting.path === 'config-file') continue;
    let node = properties;
    for (const key of keys.slice(0, -1)) node = (node[key] ||= object({})).properties;
    for (const key of [keys.at(-1), ...(setting.path ? [] : setting.aliases)]) node[key] = setting.schema;
  }
  const mergeTree = byName(settings(sources.mergeTree, enums, names));
  if (Object.keys(mergeTree).length) {
    for (const key of ['merge_tree', 'replicated_merge_tree']) properties[key] = { $ref: '#/definitions/mergeTree' };
  }
  const coordination = byName(settings(sources.coordination, enums, names));
  if (Object.keys(coordination).length) {
    (properties.keeper_server ||= object({})).properties.coordination_settings = object(coordination);
  }
  return {
    $schema: DIALECT,
    title: 'ClickHouse server configuration',
    ...object(properties),
    definitions: { mergeTree: object(mergeTree) },
  };
}

// An XML attribute of a section.
const ATTRIBUTE_KEYS = { '^@': ATTRIBUTES['^(@|#text$)'] };
const described = (schema, description) => ({ ...schema, description });
const anyScalar = () => scalar(['string', 'number', 'boolean', 'null']);
// Sections whose keys are the user's own and hold one value or a list.
const lists = () => section({ additionalProperties: list() });

// A settings profile: every query setting, and the constraints on them.
function profileSchema(settingProperties) {
  const value = anyScalar();
  const constraint = object(
    {
      min: value,
      max: value,
      disallowed: { anyOf: [value, { type: 'array', items: value }] },
      readonly: {},
      const: {},
      changeable_in_readonly: {},
    },
    { patternProperties: { ...ATTRIBUTE_KEYS, '^disallowed\\[': value }, additionalProperties: false },
  );
  return section({
    properties: {
      profile: described(list(), 'Parent settings profile.'),
      constraints: described(map(null, constraint), 'Limits on what users of this profile may change.'),
      ...settingProperties,
    },
    patternProperties: {
      ...ATTRIBUTE_KEYS,
      '^(profile|constraints)\\[': {},
      '^SQL_': { description: 'A custom setting, under the default `custom_settings_prefixes`.' },
      '^merge_tree_': { description: 'A MergeTree setting.' },
    },
    additionalProperties: false,
  });
}

function userSchema({ bool, integer, text }) {
  const auth = {
    no_password: scalar(['string', 'null']),
    password: described(text, 'Password in plain text.'),
    password_sha256_hex: described(text, 'SHA-256 of the password, in hex.'),
    password_scram_sha256_hex: described(text, 'SCRAM SHA-256 of the password, in hex.'),
    password_double_sha1_hex: described(text, 'Double SHA-1 of the password, in hex.'),
    ldap: object({ server: text }),
    kerberos: { type: ['object', 'string', 'null'], properties: { realm: text } },
    ssl_certificates: { type: 'object' },
    ssh_keys: { type: 'object' },
    http_authentication: object({ server: text, scheme: text }),
  };
  return section({
    properties: {
      ...auth,
      auth_methods: map(null, object(auth)),
      time_based_one_time_password: object({ secret: text, period: integer, digits: integer, algorithm: text }),
      profile: described(text, 'Settings profile of the user.'),
      quota: described(text, 'Quota of the user.'),
      default_database: text,
      networks: section({
        description: 'Where the user may connect from.',
        properties: { ip: list(), host: list(), host_regexp: list() },
        // Repeated elements: `ip_2` or `ip[1]`.
        patternProperties: { ...ATTRIBUTE_KEYS, '^(ip|host|host_regexp)([_\\[0-9]|$)': list() },
        additionalProperties: false,
      }),
      allow_databases: lists(),
      allow_dictionaries: lists(),
      grants: described(lists(), 'GRANT statements. Excludes the other access settings.'),
      access_management: described(bool, 'The user may manage users, roles and grants with SQL.'),
      named_collection_control: described(bool, 'The user may manage named collections.'),
      named_collection_admin: described(bool, 'Another name of `named_collection_control`.'),
      show_named_collections_secrets: described(bool, 'The user may see the values of named collections.'),
    },
  });
}

// `quotaTypes` are the resources a quota limits.
function quotaSchema(quotaTypes, { bool, integer }) {
  const limit = () => scalar(['number', 'string']);
  const interval = object(
    {
      duration: described(integer, 'Length of the interval, in seconds.'),
      randomize: bool,
      ...Object.fromEntries(quotaTypes.map(type => [type, limit()])),
    },
    {
      additionalProperties: scalar(['number', 'string'], { description: 'A limit on the profile event of this name.' }),
    },
  );
  return section({
    properties: {
      keyed: {},
      keyed_by_ip: {},
      keyed_by_forwarded_ip: {},
      keyed_by_normalized_query_hash: {},
      ipv4_prefix_bits: integer,
      ipv6_prefix_bits: integer,
      interval: { anyOf: [interval, { type: 'array', items: interval }] },
    },
    patternProperties: { '^interval.': interval },
  });
}

// `make_info("READ_ROWS"`
const QUOTA_TYPE = /make_info\(\s*"([A-Z_0-9]+)"/g;

function users(sources, enums, names) {
  const declared = [...settings(sources.settings, enums, names), ...settings(sources.formats, enums, names)];
  const quotaTypes = [...sources.quotas.matchAll(QUOTA_TYPE)].map(match => match[1].toLowerCase());
  const types = {
    bool: typed('Bool', enums),
    integer: typed('UInt64', enums),
    text: typed('String', enums),
  };
  return {
    $schema: DIALECT,
    title: 'ClickHouse users configuration',
    type: 'object',
    properties: {
      profiles: map('profile'),
      users: map('user'),
      quotas: map('quota'),
      roles: map(null, object({ grants: lists() })),
    },
    definitions: {
      profile: profileSchema(byName(declared)),
      user: userSchema(types),
      quota: quotaSchema(quotaTypes, types),
    },
  };
}

// `sources` holds the text of each file of SOURCES.
function convert(sources) {
  const all = {
    server: '',
    settings: '',
    formats: '',
    mergeTree: '',
    coordination: '',
    enums: '',
    quotas: '',
    defines: '',
    s3: '',
    ...sources,
  };
  const enums = enumerations(all.enums);
  const names = constants(`${all.defines}\n${all.s3}`);
  return { server: server(all, enums, names), users: users(all, enums, names) };
}

const TAG = /^v\d+\.\d+\.\d+\.\d+-(stable|lts)$/;
const newestFirst = (a, b) => b.localeCompare(a, undefined, { numeric: true });
async function releases(since) {
  const found = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await github(`${REPOSITORY}/releases?per_page=100&page=${page}`);
    found.push(...batch.filter(release => !release.draft && TAG.test(release.tag_name)));
    if (batch.length < 100 || Date.parse(batch.at(-1).published_at) < since) break;
  }
  return found;
}
async function recent(since) {
  // Several branches release every day, so never look back further than a month.
  since = Math.max(since, Date.now() - 31 * 86_400_000);
  const all = await releases(since);
  const found = all.filter(release => Date.parse(release.published_at) >= since).map(release => release.tag_name);
  const list = found.length
    ? found
    : all
        .map(release => release.tag_name)
        .sort(newestFirst)
        .slice(0, 1);
  if (!list.length) throw new Error('No ClickHouse release');
  // Each release line gets many patches: only the newest of each.
  const lines = new Map();
  for (const version of list.sort(newestFirst)) {
    const line = version.match(/^v\d+\.\d+/)[0];
    if (!lines.has(line)) lines.set(line, version);
  }
  return [...lines.values()].map(version => ({ version, prerelease: false }));
}

// Throws when the schemas are evidently incomplete; returns the counts.
function checkComplete(schemas) {
  const count = schema => Object.keys(schema.properties).length;
  const {
    definitions: { profile, quota },
  } = schemas.users;
  const mergeTree = schemas.server.definitions.mergeTree;
  const counts = { server: count(schemas.server), mergeTree: count(mergeTree), profile: count(profile) };
  const expected = [
    schemas.server.properties.max_server_memory_usage,
    schemas.server.properties.logger,
    profile.properties.max_threads,
    profile.properties.input_format_parallel_parsing,
    quota.properties.interval.anyOf[0].properties.read_rows,
  ];
  if (counts.server < 300 || counts.profile < 1500 || counts.mergeTree < 250 || !expected.every(Boolean)) {
    throw new Error(
      `Incomplete parse: ${counts.server} server keys, ${counts.profile} profile keys, ${counts.mergeTree} MergeTree settings`,
    );
  }
  return counts;
}

async function main(version, out = path.join(__dirname, '../clickhouse')) {
  // The newest by number: patches of older branches are released later.
  version ||= (await releases(Date.now() - 31 * 86_400_000)).map(release => release.tag_name).sort(newestFirst)[0];
  if (!version) throw new Error('No ClickHouse release');
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const sources = Object.fromEntries(
    await Promise.all(Object.entries(SOURCES).map(async ([key, file]) => [key, await download(`${base}/${file}`)])),
  );
  const license = await download(`${base}/LICENSE`);
  const schemas = convert(sources);
  const counts = checkComplete(schemas);
  emit(out, { schemas, license, version, source: `${base}/src` });
  console.log(
    `clickhouse ${version}: ${counts.server} server keys, ${counts.mergeTree} MergeTree settings, ${counts.profile} profile keys`,
  );
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
