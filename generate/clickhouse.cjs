// ClickHouse publishes no schema. Its settings are declared in C++ tables, and users.d is read by UsersConfigParser.
// Both schemas describe the configuration as YAML, or XML turned into JSON: elements are keys, attributes `@name`.
const path = require('node:path');
const { DIALECT, emit } = require('../lib/emit.ts');
const { download, github } = require('../lib/upstream.ts');
const { parse, matches, match } = require('../lib/source.ts');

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

// A macro's body is text to the grammar, which ends it at the first line without a backslash. C++ ends it at the first
// line end outside a token: the descriptions are raw strings over many lines. Such a body is found again from the
// tokens of the code it starts, and blanked out of the file so that what follows it parses as written.

// `#define NAME …` and `#define NAME(…) …`.
const DEFINE = `[
  (preproc_def name: (identifier) @name value: (preproc_arg) @body)
  (preproc_function_def name: (identifier) @name value: (preproc_arg) @body)]`;
// The tokens that may hold a line end.
const LONG_TOKEN = '[(raw_string_literal) (string_literal) (char_literal) (comment)] @token';

// Where the directive whose body starts at `start` ends: the first line end that is neither inside a token nor
// escaped by a backslash.
async function directiveEnd(source, start) {
  const rest = source.slice(start);
  const tokens = matches(await parse('cpp', rest), LONG_TOKEN)
    .map(({ token }) => token)
    .filter(token => token.text.includes('\n'));
  let next = 0;
  for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n', at + 1)) {
    while (tokens[next] && tokens[next].endIndex <= at) next++;
    const inside = tokens[next] && tokens[next].startIndex < at;
    const escaped = rest[at - 1] === '\\' || (rest[at - 1] === '\r' && rest[at - 2] === '\\');
    if (!inside && !escaped) return start + at;
  }
  return source.length;
}

// Blanks [start, end) of `text`, keeping its line ends and so every position.
const blank = (text, start, end) =>
  text.slice(0, start) + text.slice(start, end).replace(/[^\n]/g, ' ') + text.slice(end);

// The file without its macros' bodies, parsed, and each body parsed on its own: { root, macros: [{ name, at, body }] },
// `at` being where the name is.
async function preprocess(source) {
  let masked = source;
  const found = new Map();
  for (let cut = true; cut; ) {
    cut = false;
    for (const { name, body } of matches(await parse('cpp', masked), DEFINE)) {
      if (found.has(body.startIndex)) continue;
      // A body that parses cleanly ends where the grammar ends it.
      const ends = (await parse('cpp', body.text)).hasError
        ? await directiveEnd(source, body.startIndex)
        : body.endIndex;
      found.set(body.startIndex, { name: name.text, at: name.startIndex, start: body.startIndex, end: ends });
      if (ends > body.endIndex) {
        masked = blank(masked, body.startIndex, ends);
        cut = true;
        break;
      }
    }
  }
  const macros = [...found.values()].sort((a, b) => a.start - b.start);
  for (const { start, end } of macros) masked = blank(masked, start, end);
  for (const macro of macros) macro.body = await parse('cpp', source.slice(macro.start, macro.end));
  return { root: await parse('cpp', masked), macros };
}

// The arguments of a call by position, each a node or undefined when empty. Comments are left out.
function callArguments(list) {
  const found = [[]];
  for (const child of list.children) {
    if (child.type === ',') found.push([]);
    else if (child.isNamed && child.type !== 'comment') found.at(-1).push(child);
  }
  return found.map(([node]) => node);
}

// Escapes as C++ reads them, as far as the descriptions use them.
const unescape = text => text.replace(/\\([\s\S])/g, (_, c) => ({ n: '\n', t: '\t', '\n': '' })[c] ?? c);
// The text of one string literal; a raw string is as written.
function stringText(node) {
  if (node.type === 'raw_string_literal')
    return node.namedChildren.find(child => child.type === 'raw_string_content')?.text ?? '';
  return node.namedChildren
    .map(child =>
      child.type === 'escape_sequence' ? unescape(child.text) : child.type === 'string_content' ? child.text : '',
    )
    .join('');
}
const STRING_TYPES = ['string_literal', 'raw_string_literal'];
// The string literals of an argument joined, or undefined when it has none.
function literalText(node) {
  if (!node) return undefined;
  if (STRING_TYPES.includes(node.type)) return stringText(node);
  const parts = node.namedChildren.map(literalText).filter(part => part !== undefined);
  return parts.length ? parts.join('') : undefined;
}

// The macros that declare a setting.
const DECLARING = [
  'DECLARE',
  'DECLARE_WITH_ALIAS',
  'MAKE_OBSOLETE',
  'MAKE_OBSOLETE_MERGE_TREE_SETTING',
  'MAKE_DEPRECATED_BY_SERVER_CONFIG',
];
const CALL = '(call_expression function: (identifier) @macro arguments: (argument_list) @arguments)';

// A declaration starts with a type and a name.
function declares(args) {
  if (args.length < 3) return false;
  const [type, name] = args;
  return (
    type?.type === 'identifier' &&
    /^[A-Z]/.test(type.text) &&
    name?.type === 'identifier' &&
    /^[a-z]/.test(name.text) &&
    name.text !== 'name'
  );
}

// The arguments of every call of a declaring macro, in the order of the file.
function calls({ root, macros }) {
  const found = [];
  for (const [tree, offset] of [[root, 0], ...macros.map(macro => [macro.body, macro.start])]) {
    for (const { macro, arguments: list } of matches(tree, CALL)) {
      if (!DECLARING.includes(macro.text)) continue;
      const args = callArguments(list);
      // MAKE_ macros take the class first.
      if (macro.text.startsWith('MAKE_')) args.shift();
      if (declares(args)) found.push({ macro: macro.text, args, at: offset + macro.startIndex });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

// `constexpr Type NAME = value;` in a namespace or a function, or `static constexpr …` in a class: the name and value.
function constant(node) {
  const constexpr = node.namedChildren.some(child => child.type === 'type_qualifier' && child.text === 'constexpr');
  const declarator = node.childForFieldName('declarator');
  if (!constexpr || !declarator) return;
  if (node.type === 'field_declaration') {
    const value = node.childForFieldName('default_value');
    return value && { name: declarator.text, value };
  }
  const name = declarator.childForFieldName('declarator');
  const value = declarator.childForFieldName('value');
  return declarator.type === 'init_declarator' && name?.type === 'identifier' && value && { name: name.text, value };
}

// Calls `visit` with each node of the branches taken when nothing is defined: `#if X` and `#ifdef X` are false,
// `#if !X` and `#ifndef X` true, and each `#elif` or `#else` the opposite of the branch before it.
function taken(node, visit) {
  for (const child of node.namedChildren) {
    if (child.type === 'preproc_if' || child.type === 'preproc_ifdef') {
      const condition = child.childForFieldName('condition');
      const negated = child.type === 'preproc_if' ? condition.text.startsWith('!') : child.child(0).text === '#ifndef';
      branch(child, negated, visit);
    } else {
      visit(child);
      taken(child, visit);
    }
  }
}
function branch(node, on, visit) {
  const skip = ['condition', 'name', 'alternative'].map(field => node.childForFieldName(field)?.id);
  if (on) taken({ namedChildren: node.namedChildren.filter(child => !skip.includes(child.id)) }, visit);
  const alternative = node.childForFieldName('alternative');
  if (alternative) branch(alternative, !on, visit);
}

// Constants as if built without sanitizers, for Linux, outside ClickHouse Cloud: name to expression node.
function constants({ root, macros }) {
  const found = new Map();
  const bodies = new Map(macros.map(macro => [macro.at, macro.body]));
  taken(root, node => {
    if (node.type === 'preproc_def') {
      // A body of one expression, which the grammar reads as a statement.
      const body = bodies.get(node.childForFieldName('name').startIndex)?.namedChildren;
      if (body?.length === 1 && body[0].type === 'expression_statement' && body[0].namedChildCount === 1)
        found.set(node.childForFieldName('name').text, body[0].namedChild(0));
    } else if (node.type === 'declaration' || node.type === 'field_declaration') {
      const declared = constant(node);
      if (declared) found.set(declared.name, declared.value);
    }
  });
  return found;
}

const UNITS = { KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };
// The spelling of a number: hexadecimal, or the digits of a decimal and its suffix (`1ULL`, `0.5l`).
const HEXADECIMAL = /^0x[\da-f]+[ul]*$/i;
const DECIMAL = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?[ulf]*$/i;

// The value of a number literal, with a unit such as `10_MiB`, or undefined.
function number(node) {
  if (node.type === 'user_defined_literal') {
    const [digits, suffix] = node.namedChildren;
    const unit = UNITS[suffix?.text.slice(1)];
    const value = digits?.type === 'number_literal' && suffix?.text.startsWith('_') && unit && number(digits);
    return value === undefined || value === false ? undefined : value * unit;
  }
  // The grammar reads a sign into the literal. The quote of 1'000 separates digits.
  if (node.text.startsWith('-')) {
    const value = number({ text: node.text.slice(1) });
    return value === undefined ? value : -value;
  }
  const text = node.text.replaceAll("'", '');
  if (HEXADECIMAL.test(text)) return Number(text.replace(/[ul]+$/i, ''));
  const decimal = text.match(DECIMAL);
  return decimal ? Number(decimal[1] + (decimal[2] || '')) : undefined;
}

// The last name of `A::B::c`, or undefined for anything else.
function member(node) {
  if (node?.type !== 'qualified_identifier') return undefined;
  const scope = node.childForFieldName('scope');
  if (scope && scope.type !== 'namespace_identifier') return undefined;
  const name = node.childForFieldName('name');
  return name?.type === 'identifier' ? name.text : member(name);
}

// The value of a constant arithmetic expression of `<<`, `+ -`, `* /` and signs, or undefined.
function evaluate(node, names, seen = new Set()) {
  const value = compute(node, names, seen);
  // Larger integers would be rounded.
  return value === undefined || Number.isNaN(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER ? undefined : value;
}
function compute(node, names, seen) {
  if (!node) return undefined;
  const operand = field => compute(node.childForFieldName(field), names, seen);
  switch (node.type) {
    case 'number_literal':
    case 'user_defined_literal':
      return number(node);
    case 'parenthesized_expression':
      return node.namedChildCount === 1 ? compute(node.namedChild(0), names, seen) : undefined;
    case 'unary_expression': {
      const value = operand('argument');
      return node.childForFieldName('operator').text === '-' && value !== undefined ? -value : undefined;
    }
    case 'binary_expression': {
      const [left, right] = [operand('left'), operand('right')];
      if (left === undefined || right === undefined) return undefined;
      const operator = node.childForFieldName('operator').text;
      if (operator === '<<') return left * 2 ** right;
      return { '+': left + right, '-': left - right, '*': left * right, '/': left / right }[operator];
    }
    case 'identifier':
    case 'qualified_identifier': {
      // A named constant; one defined by itself has none.
      const name = node.type === 'identifier' ? node.text : member(node);
      if (!names.has(name) || seen.has(name)) return undefined;
      return evaluate(names.get(name), names, new Set([...seen, name]));
    }
    default:
      return undefined;
  }
}

// `IMPLEMENT_SETTING_ENUM(Mode, ErrorCodes::X, {{"fast", Mode::FAST}, …})` and IMPLEMENT_SETTING_MULTI_ENUM.
const ENUMERATION = `(call_expression
  function: (identifier) @macro (#match? @macro "^IMPLEMENT_SETTING_(MULTI_)?ENUM$")
  arguments: (argument_list . (identifier) @type (initializer_list) @list))`;

// The accepted names of each enumeration that lists them, and the name of each member.
function enumerations(root) {
  const found = new Map();
  for (const { macro, type, list } of matches(root, ENUMERATION)) {
    // `{"fast", Mode::FAST}`
    const pairs = list.namedChildren
      .filter(pair => pair.type === 'initializer_list' && pair.namedChildCount === 2)
      .map(pair => pair.namedChildren)
      .filter(
        ([name, value]) =>
          name.type === 'string_literal' && ['identifier', 'qualified_identifier'].includes(value.type),
      )
      .map(([name, value]) => [stringText(name), value.type === 'identifier' ? value.text : member(value)]);
    const names = [...new Set(pairs.map(([name]) => name))];
    // Reversed, so that the first name of a member is the one the Map keeps.
    const members = new Map(pairs.reverse().map(([name, value]) => [value, name]));
    found.set(type.text, { multi: macro.text.includes('MULTI_'), names, members });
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

// The default of a setting as written in C++, or undefined when it is not certain. `all` are the constants.
function defaultValue(type, fallback, enums, all) {
  if (!fallback) return undefined;
  if ([...STRING_TYPES, 'concatenated_string'].includes(fallback.type)) return literalText(fallback);
  if (fallback.type === 'true' || fallback.type === 'false') {
    const flag = fallback.type === 'true';
    // C++ converts a default to the setting's type, so an integer may be declared with `true`.
    return /^(NonZero)?U?Int/.test(type) ? Number(flag) : flag;
  }
  // A character: 'x' or '\n'.
  if (fallback.type === 'char_literal') {
    const [character] = fallback.namedChildren;
    const single = fallback.namedChildCount === 1 && (character.type === 'character' || character.text.length === 2);
    return single ? unescape(character.text) : undefined;
  }
  if (type === 'String') {
    // A named constant that is a plain string literal.
    const constant = fallback.type === 'identifier' && all.get(fallback.text);
    const plain =
      constant?.type === 'string_literal' && constant.namedChildren.every(part => part.type === 'string_content');
    return plain ? stringText(constant) : undefined;
  }
  if (enums.has(type)) return enums.get(type).members.get(member(fallback));
  if (NUMERIC_TYPE.test(type)) {
    const value = evaluate(fallback, all);
    if (value === undefined) return value;
    if (/^Bool/.test(type)) return !!value;
    // C++ converts a default to the setting's type, so an integer may be declared with `true` or a fraction.
    return /^(Float|Double)/.test(type) ? value : Math.trunc(value);
  }
  return member(fallback);
}

// The description of a declaration, or what an obsolete macro stands for.
function describeSetting(macro, args) {
  if (!macro.startsWith('MAKE_')) return literalText(args[3])?.trim() || undefined;
  const effect = macro.startsWith('MAKE_OBSOLETE') ? 'does nothing' : 'belongs in the server configuration';
  return `Obsolete setting, ${effect}.`;
}

// A name `OBSOLETE` in the flags, as in `SettingsTierType::OBSOLETE`.
const OBSOLETE_FLAG = '((identifier) @flag (#eq? @flag "OBSOLETE"))';

// One declaration as { name, path, aliases, schema }.
function setting({ macro, args }, enums, all) {
  const [type, name, fallback] = args;
  const made = macro.startsWith('MAKE_');
  // Some are declared with their own text and only marked by the tier.
  const obsolete = made || (args[4] && !!match(args[4], OBSOLETE_FLAG));
  const description = describeSetting(macro, args);
  const value = defaultValue(type.text, fallback, enums, all);
  // Server settings follow their flags with the path of a nested element; the others with an alias.
  const nestedPath = macro === 'DECLARE' ? literalText(args[5]) : undefined;
  const alias = macro === 'DECLARE_WITH_ALIAS' && args[5]?.type === 'identifier' ? args[5].text : undefined;
  return {
    name: name.text,
    path: nestedPath,
    aliases: alias ? [alias] : [],
    schema: {
      ...typed(type.text, enums),
      ...(description && { description }),
      ...(value !== undefined && { default: value }),
      ...(obsolete && { deprecated: true, deprecationMessage: made ? description : 'Obsolete setting.' }),
    },
  };
}

// The settings of one source file.
async function settings(source, enums, names) {
  const file = await preprocess(source);
  const all = new Map([...names, ...constants(file)]);
  return calls(file).map(call => setting(call, enums, all));
}

const object = (properties, rest) => ({ type: 'object', properties, ...rest });
// An empty element is `null` in YAML and an empty text in XML.
const section = rest => ({ type: ['object', 'null', 'string'], maxLength: 0, ...rest });
const map = (name, items = { $ref: `#/definitions/${name}` }) => section({ additionalProperties: items });
const byName = list =>
  Object.fromEntries(list.flatMap(({ name, aliases, schema }) => [name, ...aliases].map(key => [key, schema])));
// A list in XML is a repeated element, in YAML an array or one value.
const list = () => ({ anyOf: [scalar('string'), { type: 'array', items: scalar('string') }] });

// `declared` holds the settings of each source file.
function server(declared) {
  const properties = {};
  for (const setting of declared.server) {
    const keys = setting.path ? setting.path.split('.') : [setting.name];
    if (setting.path === 'config-file') continue;
    let node = properties;
    for (const key of keys.slice(0, -1)) node = (node[key] ||= object({})).properties;
    for (const key of [keys.at(-1), ...(setting.path ? [] : setting.aliases)]) node[key] = setting.schema;
  }
  const mergeTree = byName(declared.mergeTree);
  if (Object.keys(mergeTree).length) {
    for (const key of ['merge_tree', 'replicated_merge_tree']) properties[key] = { $ref: '#/definitions/mergeTree' };
  }
  const coordination = byName(declared.coordination);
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

// `make_info("READ_ROWS", …)`
const QUOTA_TYPE = `(call_expression
  function: (identifier) @function (#eq? @function "make_info")
  arguments: (argument_list . (string_literal) @name))`;

// `quotas` is the syntax tree of QuotaDefs.cpp.
function users(declared, quotas, enums) {
  const quotaTypes = matches(quotas, QUOTA_TYPE)
    .map(({ name }) => stringText(name))
    .filter(name => /^[A-Z_0-9]+$/.test(name))
    .map(name => name.toLowerCase());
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
      profile: profileSchema(byName([...declared.settings, ...declared.formats])),
      user: userSchema(types),
      quota: quotaSchema(quotaTypes, types),
    },
  };
}

// `sources` holds the text of each file of SOURCES.
async function convert(sources) {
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
  const enums = enumerations(await parse('cpp', all.enums));
  const names = constants(await preprocess(`${all.defines}\n${all.s3}`));
  const declared = {};
  for (const key of ['server', 'mergeTree', 'coordination', 'settings', 'formats'])
    declared[key] = await settings(all[key], enums, names);
  return { server: server(declared), users: users(declared, await parse('cpp', all.quotas), enums) };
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
  const schemas = await convert(sources);
  const counts = checkComplete(schemas);
  emit(out, { schemas, license, version, source: `${base}/src` });
  console.log(
    `clickhouse ${version}: ${counts.server} server keys, ${counts.mergeTree} MergeTree settings, ${counts.profile} profile keys`,
  );
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
