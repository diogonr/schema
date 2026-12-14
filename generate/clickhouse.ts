// ClickHouse publishes no schema. Its settings are declared in C++ tables, and users.d is read by UsersConfigParser.
// Both schemas describe the configuration as YAML, or XML turned into JSON: elements are keys, attributes `@name`.
import type { Schema } from '../lib/emit.ts';
import { check, cli, defineGenerator } from '../lib/generator.ts';
import { deprecated, document, many } from '../lib/shape.ts';
import { match, matches, type Node, parse } from '../lib/source.ts';
import { githubReleases, numeric, type Release } from '../lib/versions.ts';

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
type Sources = Partial<Record<keyof typeof SOURCES, string>>;

// shared: a field of a syntax node that its grammar always gives.
function field(node: Node, name: string): Node {
  const found = node.childForFieldName(name);
  if (!found) throw new Error(`No ${name} in ${node.type} at line ${node.startPosition.row + 1}`);
  return found;
}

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
async function directiveEnd(source: string, start: number): Promise<number> {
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
const blank = (text: string, start: number, end: number): string =>
  text.slice(0, start) + text.slice(start, end).replace(/[^\n]/g, ' ') + text.slice(end);

interface Macro {
  name: string;
  // Where the name is.
  at: number;
  start: number;
  end: number;
  body: Node;
}
// A file with its macros' bodies parsed on their own.
interface Preprocessed {
  // The file without its macros' bodies.
  root: Node;
  macros: Macro[];
}

async function preprocess(source: string): Promise<Preprocessed> {
  let masked = source;
  const found = new Map<number, Omit<Macro, 'body'>>();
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
  const ordered = [...found.values()].sort((a, b) => a.start - b.start);
  for (const { start, end } of ordered) masked = blank(masked, start, end);
  const macros: Macro[] = [];
  for (const macro of ordered)
    macros.push({ ...macro, body: await parse('cpp', source.slice(macro.start, macro.end)) });
  return { root: await parse('cpp', masked), macros };
}

// The arguments of a call by position, each a node or undefined when empty. Comments are left out.
function callArguments(list: Node): (Node | undefined)[] {
  const found: Node[][] = [[]];
  for (const child of list.children) {
    if (child.type === ',') found.push([]);
    else if (child.isNamed && child.type !== 'comment') found[found.length - 1].push(child);
  }
  return found.map(([node]) => node);
}

// shared: a C++ string literal's text, with the escapes the descriptions use (`\n`, `\t`, a line continuation).
const unescape = (text: string): string =>
  text.replace(/\\([\s\S])/g, (_, c: string) => ({ n: '\n', t: '\t', '\n': '' })[c] ?? c);
// The text of one string literal; a raw string is as written.
function stringText(node: Node): string {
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
function literalText(node: Node | undefined): string | undefined {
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
function declares(args: (Node | undefined)[]): boolean {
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

interface Declaration {
  macro: string;
  // The macro's arguments: type, name, default, description and so on.
  args: (Node | undefined)[];
  at: number;
}
// The arguments of every call of a declaring macro, in the order of the file.
function calls({ root, macros }: Preprocessed): Declaration[] {
  const found: Declaration[] = [];
  const trees: [Node, number][] = [[root, 0], ...macros.map((macro): [Node, number] => [macro.body, macro.start])];
  for (const [tree, offset] of trees) {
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
function constant(node: Node): { name: string; value: Node } | undefined {
  const constexpr = node.namedChildren.some(child => child.type === 'type_qualifier' && child.text === 'constexpr');
  const declarator = node.childForFieldName('declarator');
  if (!constexpr || !declarator) return;
  if (node.type === 'field_declaration') {
    const value = node.childForFieldName('default_value');
    return value ? { name: declarator.text, value } : undefined;
  }
  const name = declarator.childForFieldName('declarator');
  const value = declarator.childForFieldName('value');
  if (declarator.type === 'init_declarator' && name?.type === 'identifier' && value) return { name: name.text, value };
}

// Calls `visit` with each node of the branches taken when nothing is defined: `#if X` and `#ifdef X` are false,
// `#if !X` and `#ifndef X` true, and each `#elif` or `#else` the opposite of the branch before it.
function taken(node: { namedChildren: Node[] }, visit: (node: Node) => void): void {
  for (const child of node.namedChildren) {
    if (child.type === 'preproc_if' || child.type === 'preproc_ifdef') {
      const negated =
        child.type === 'preproc_if'
          ? field(child, 'condition').text.startsWith('!')
          : child.child(0)?.text === '#ifndef';
      branch(child, negated, visit);
    } else {
      visit(child);
      taken(child, visit);
    }
  }
}
function branch(node: Node, on: boolean, visit: (node: Node) => void): void {
  const skip = ['condition', 'name', 'alternative'].map(name => node.childForFieldName(name)?.id);
  if (on) taken({ namedChildren: node.namedChildren.filter(child => !skip.includes(child.id)) }, visit);
  const alternative = node.childForFieldName('alternative');
  if (alternative) branch(alternative, !on, visit);
}

// Constants as if built without sanitizers, for Linux, outside ClickHouse Cloud: name to expression node.
function constants({ root, macros }: Preprocessed): Map<string, Node> {
  const found = new Map<string, Node>();
  const bodies = new Map(macros.map(macro => [macro.at, macro.body]));
  taken(root, node => {
    if (node.type === 'preproc_def') {
      const name = field(node, 'name');
      // A body of one expression, which the grammar reads as a statement.
      const body = bodies.get(name.startIndex)?.namedChildren;
      if (body?.length === 1 && body[0].type === 'expression_statement' && body[0].namedChildCount === 1)
        found.set(name.text, body[0].namedChild(0) as Node);
    } else if (node.type === 'declaration' || node.type === 'field_declaration') {
      const declared = constant(node);
      if (declared) found.set(declared.name, declared.value);
    }
  });
  return found;
}

const UNITS: Record<string, number> = { KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };
// The spelling of a number: hexadecimal, or the digits of a decimal and its suffix (`1ULL`, `0.5l`).
const HEXADECIMAL = /^0x[\da-f]+[ul]*$/i;
const DECIMAL = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?[ulf]*$/i;

// The value of a number as written, or undefined. The grammar reads a sign into the literal, and the quote of 1'000
// separates digits.
function numberValue(written: string): number | undefined {
  if (written.startsWith('-')) {
    const value = numberValue(written.slice(1));
    return value === undefined ? value : -value;
  }
  const text = written.replaceAll("'", '');
  if (HEXADECIMAL.test(text)) return Number(text.replace(/[ul]+$/i, ''));
  const decimal = text.match(DECIMAL);
  return decimal ? Number(decimal[1] + (decimal[2] || '')) : undefined;
}

// The value of a number literal, with a unit such as `10_MiB`, or undefined.
function number(node: Node): number | undefined {
  if (node.type !== 'user_defined_literal') return numberValue(node.text);
  const [digits, suffix] = node.namedChildren;
  const unit = UNITS[suffix?.text.slice(1)];
  if (digits?.type !== 'number_literal' || !suffix?.text.startsWith('_') || !unit) return undefined;
  const value = numberValue(digits.text);
  return value === undefined ? undefined : value * unit;
}

// The last name of `A::B::c`, or undefined for anything else.
function member(node: Node | null | undefined): string | undefined {
  if (node?.type !== 'qualified_identifier') return undefined;
  const scope = node.childForFieldName('scope');
  if (scope && scope.type !== 'namespace_identifier') return undefined;
  const name = node.childForFieldName('name');
  return name?.type === 'identifier' ? name.text : member(name);
}

// shared: the value of a C++ constant arithmetic expression of `<<`, `+ -`, `* /` and signs, or undefined.
function evaluate(node: Node, names: Map<string, Node>, seen = new Set<string>()): number | undefined {
  const value = compute(node, names, seen);
  // Larger integers would be rounded.
  return value === undefined || Number.isNaN(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER ? undefined : value;
}
function compute(node: Node | null, names: Map<string, Node>, seen: Set<string>): number | undefined {
  if (!node) return undefined;
  const operand = (side: string) => compute(node.childForFieldName(side), names, seen);
  switch (node.type) {
    case 'number_literal':
    case 'user_defined_literal':
      return number(node);
    case 'parenthesized_expression':
      return node.namedChildCount === 1 ? compute(node.namedChild(0), names, seen) : undefined;
    case 'unary_expression': {
      const value = operand('argument');
      return field(node, 'operator').text === '-' && value !== undefined ? -value : undefined;
    }
    case 'binary_expression': {
      const [left, right] = [operand('left'), operand('right')];
      if (left === undefined || right === undefined) return undefined;
      const operator = field(node, 'operator').text;
      if (operator === '<<') return left * 2 ** right;
      return ({ '+': left + right, '-': left - right, '*': left * right, '/': left / right } as Record<string, number>)[
        operator
      ];
    }
    case 'identifier':
    case 'qualified_identifier': {
      // A named constant; one defined by itself has none.
      const name = node.type === 'identifier' ? node.text : member(node);
      const named = name === undefined ? undefined : names.get(name);
      if (!name || !named || seen.has(name)) return undefined;
      return evaluate(named, names, new Set([...seen, name]));
    }
    default:
      return undefined;
  }
}

// `IMPLEMENT_SETTING_ENUM(Mode, ErrorCodes::X, {{"fast", Mode::FAST}, …})` and IMPLEMENT_SETTING_MULTI_ENUM.
const ENUMERATION = `(call_expression
  function: (identifier) @macro (#match? @macro "^IMPLEMENT_SETTING_(MULTI_)?ENUM$")
  arguments: (argument_list . (identifier) @type (initializer_list) @list))`;

interface Enumeration {
  // A setting that holds several of the names.
  multi: boolean;
  names: string[];
  // The name of each member.
  members: Map<string | undefined, string>;
}
// The accepted names of each enumeration that lists them, and the name of each member.
function enumerations(root: Node): Map<string, Enumeration> {
  const found = new Map<string, Enumeration>();
  for (const { macro, type, list } of matches(root, ENUMERATION)) {
    // `{"fast", Mode::FAST}`
    const pairs = list.namedChildren
      .filter(pair => pair.type === 'initializer_list' && pair.namedChildCount === 2)
      .map(pair => pair.namedChildren)
      .filter(
        ([name, value]) =>
          name.type === 'string_literal' && ['identifier', 'qualified_identifier'].includes(value.type),
      )
      .map(([name, value]): [string, string | undefined] => [
        stringText(name),
        value.type === 'identifier' ? value.text : member(value),
      ]);
    const names = [...new Set(pairs.map(([name]) => name))];
    // Reversed, so that the first name of a member is the one the Map keeps.
    const members = new Map(pairs.reverse().map(([name, value]) => [value, name]));
    found.set(type.text, { multi: macro.text.includes('MULTI_'), names, members });
  }
  return found;
}

// An element may carry attributes instead of, or beside, its text: `{"@from_env": "PORT"}`.
const ATTRIBUTES: Schema = { '^(@|#text$)': { type: ['string', 'boolean', 'number', 'null'] } };
const scalar = (type: string | string[], rest?: Schema): Schema => ({
  type: [...[type].flat(), 'object'],
  ...rest,
  patternProperties: ATTRIBUTES,
  additionalProperties: false,
});
// Numbers in text may have a size suffix, such as `10G` or `64Mi`.
const INTEGER = '^\\s*[+-]?[0-9]+(\\.[0-9]*)?([eE]\\+?[0-9]+)?([KMGTPE]i?)?\\s*$';
const FLOAT = '^\\s*[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?\\s*$';
const BOOLEAN = '^([01]|[Tt][Rr][Uu][Ee]|[Ff][Aa][Ll][Ss][Ee])$';
const orAuto = (pattern: string): string => `${pattern.slice(0, -1)}|^[Aa][Uu][Tt][Oo]`;

function typed(type: string, enums: Map<string, Enumeration>): Schema {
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
function defaultValue(
  type: string,
  fallback: Node | undefined,
  enums: Map<string, Enumeration>,
  all: Map<string, Node>,
): string | number | boolean | undefined {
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
    const named = fallback.type === 'identifier' ? all.get(fallback.text) : undefined;
    const plain = named?.type === 'string_literal' && named.namedChildren.every(part => part.type === 'string_content');
    return plain ? stringText(named) : undefined;
  }
  const known = enums.get(type);
  if (known) return known.members.get(member(fallback));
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
function describeSetting(macro: string, args: (Node | undefined)[]): string | undefined {
  if (!macro.startsWith('MAKE_')) return literalText(args[3])?.trim() || undefined;
  const effect = macro.startsWith('MAKE_OBSOLETE') ? 'does nothing' : 'belongs in the server configuration';
  return `Obsolete setting, ${effect}.`;
}

// A name `OBSOLETE` in the flags, as in `SettingsTierType::OBSOLETE`.
const OBSOLETE_FLAG = '((identifier) @flag (#eq? @flag "OBSOLETE"))';

interface Setting {
  name: string;
  // Where a server setting sits in the nested configuration.
  path?: string;
  aliases: string[];
  schema: Schema;
}

function setting({ macro, args }: Declaration, enums: Map<string, Enumeration>, all: Map<string, Node>): Setting {
  const [type, name, fallback] = args as Node[];
  const made = macro.startsWith('MAKE_');
  // Some are declared with their own text and only marked by the tier.
  const obsolete = made || (args[4] && !!match(args[4], OBSOLETE_FLAG));
  const description = describeSetting(macro, args);
  const value = defaultValue(type.text, fallback, enums, all);
  // Server settings follow their flags with the path of a nested element; the others with an alias.
  const nestedPath = macro === 'DECLARE' ? literalText(args[5]) : undefined;
  const alias = macro === 'DECLARE_WITH_ALIAS' && args[5]?.type === 'identifier' ? args[5].text : undefined;
  const schema: Schema = {
    ...typed(type.text, enums),
    ...(description && { description }),
    ...(value !== undefined && { default: value }),
  };
  return {
    name: name.text,
    path: nestedPath,
    aliases: alias ? [alias] : [],
    schema: obsolete ? deprecated(schema, made ? description : 'Obsolete setting.') : schema,
  };
}

// The settings of one source file.
async function settings(source: string, enums: Map<string, Enumeration>, names: Map<string, Node>): Promise<Setting[]> {
  const file = await preprocess(source);
  const all = new Map([...names, ...constants(file)]);
  return calls(file).map(call => setting(call, enums, all));
}

const object = (properties: Record<string, Schema>, rest?: Schema): Schema => ({ type: 'object', properties, ...rest });
// An empty element is `null` in YAML and an empty text in XML.
const section = (rest: Schema): Schema => ({ type: ['object', 'null', 'string'], maxLength: 0, ...rest });
const map = (name: string | null, items: Schema = { $ref: `#/definitions/${name}` }): Schema =>
  section({ additionalProperties: items });
const byName = (list: Setting[]): Record<string, Schema> =>
  Object.fromEntries(list.flatMap(({ name, aliases, schema }) => [name, ...aliases].map(key => [key, schema])));
// A list in XML is a repeated element, in YAML an array or one value.
const list = (): Schema => many(scalar('string'));

type Declared = Record<'server' | 'mergeTree' | 'coordination' | 'settings' | 'formats', Setting[]>;

function server(declared: Declared): Schema {
  const properties: Record<string, Schema> = {};
  for (const setting of declared.server) {
    const keys = setting.path ? setting.path.split('.') : [setting.name];
    if (setting.path === 'config-file') continue;
    let node = properties;
    for (const key of keys.slice(0, -1)) node = (node[key] ||= object({})).properties;
    for (const key of [keys.at(-1) as string, ...(setting.path ? [] : setting.aliases)]) node[key] = setting.schema;
  }
  const mergeTree = byName(declared.mergeTree);
  if (Object.keys(mergeTree).length) {
    for (const key of ['merge_tree', 'replicated_merge_tree']) properties[key] = { $ref: '#/definitions/mergeTree' };
  }
  const coordination = byName(declared.coordination);
  if (Object.keys(coordination).length) {
    (properties.keeper_server ||= object({})).properties.coordination_settings = object(coordination);
  }
  return document({
    title: 'ClickHouse server configuration',
    properties,
    definitions: { mergeTree: object(mergeTree) },
  });
}

// An XML attribute of a section.
const ATTRIBUTE_KEYS: Schema = { '^@': ATTRIBUTES['^(@|#text$)'] };
const described = (schema: Schema, description: string): Schema => ({ ...schema, description });
const anyScalar = (): Schema => scalar(['string', 'number', 'boolean', 'null']);
// Sections whose keys are the user's own and hold one value or a list.
const lists = (): Schema => section({ additionalProperties: list() });

// A settings profile: every query setting, and the constraints on them.
function profileSchema(settingProperties: Record<string, Schema>): Schema {
  const value = anyScalar();
  const constraint = object(
    {
      min: value,
      max: value,
      disallowed: many(value),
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

// The schemas of a boolean, an integer and a text.
interface Scalars {
  bool: Schema;
  integer: Schema;
  text: Schema;
}

function userSchema({ bool, integer, text }: Scalars): Schema {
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
function quotaSchema(quotaTypes: string[], { bool, integer }: Scalars): Schema {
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
      interval: many(interval),
    },
    patternProperties: { '^interval.': interval },
  });
}

// `make_info("READ_ROWS", …)`
const QUOTA_TYPE = `(call_expression
  function: (identifier) @function (#eq? @function "make_info")
  arguments: (argument_list . (string_literal) @name))`;

// `quotas` is the syntax tree of QuotaDefs.cpp.
function users(declared: Declared, quotas: Node, enums: Map<string, Enumeration>): Schema {
  const quotaTypes = matches(quotas, QUOTA_TYPE)
    .map(({ name }) => stringText(name))
    .filter(name => /^[A-Z_0-9]+$/.test(name))
    .map(name => name.toLowerCase());
  const types = {
    bool: typed('Bool', enums),
    integer: typed('UInt64', enums),
    text: typed('String', enums),
  };
  return document({
    title: 'ClickHouse users configuration',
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
  });
}

// `sources` holds the text of each file of SOURCES; one left out is empty.
export async function convert(sources: Sources): Promise<{ server: Schema; users: Schema }> {
  const all = { ...(Object.fromEntries(Object.keys(SOURCES).map(key => [key, ''])) as Sources), ...sources };
  const enums = enumerations(await parse('cpp', all.enums as string));
  const names = constants(await preprocess(`${all.defines}\n${all.s3}`));
  const declared = {} as Declared;
  for (const key of ['server', 'mergeTree', 'coordination', 'settings', 'formats'] as const)
    declared[key] = await settings(all[key] as string, enums, names);
  return { server: server(declared), users: users(declared, await parse('cpp', all.quotas as string), enums) };
}

const TAG = /^v\d+\.\d+\.\d+\.\d+-(stable|lts)$/;
const releases = githubReleases(REPOSITORY, {
  versioning: numeric,
  filter: release => TAG.test(release.tag_name),
  prerelease: () => false,
  pages: 5,
});

// The newest release of each line, such as `v25.8`, among the month's. Several branches release every day, so a
// release older than a month counts only when nothing newer exists.
async function versions(since: number): Promise<Release[]> {
  const cutoff = Math.max(since, Date.now() - 31 * 86_400_000);
  const all = await releases(cutoff);
  const recent = all.filter(release => (release.published ?? 0) >= cutoff);
  const lines = new Map<string, Release>();
  // Each release line gets many patches: only the newest of each.
  for (const release of recent.length ? recent : all.slice(0, 1)) {
    const line = (release.version.match(/^v\d+\.\d+/) as RegExpMatchArray)[0];
    if (!lines.has(line)) lines.set(line, release);
  }
  return [...lines.values()];
}

const generator = defineGenerator({
  app: 'clickhouse',
  repository: REPOSITORY,
  versions,
  sources: SOURCES,
  convert: async files => ({ schemas: await convert(files) }),
  expect: output => [
    ...check({ server: { keys: 300, has: ['max_server_memory_usage', 'logger'] } }, output).problems,
    ...check({ server: { at: '/definitions/mergeTree', keys: 250 } }, output).problems,
    ...check(
      { users: { at: '/definitions/profile', keys: 1500, has: ['max_threads', 'input_format_parallel_parsing'] } },
      output,
    ).problems,
    ...check({ users: { at: '/definitions/quota/properties/interval/anyOf/0', has: ['read_rows'] } }, output).problems,
  ],
  license: 'LICENSE',
  source: context => context.raw('src'),
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
