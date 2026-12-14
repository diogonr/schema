// PostgreSQL publishes no schema. Its GUC tables are: guc_parameters.dat from 19, guc_tables.c before. The sources are
// read, never built, so whatever depends on the build is left out or taken at its loosest.
import { DIALECT, type Schema } from '../lib/emit.ts';
import { cli, defineGenerator, type Output } from '../lib/generator.ts';
import { anyCase } from '../lib/shape.ts';
import {
  children,
  declared,
  defines as definitions,
  firstBranches,
  match,
  matches,
  type Node,
  parse,
  string,
} from '../lib/source.ts';
import { github } from '../lib/upstream.ts';
import { type Release, tags, type Versioning } from '../lib/versions.ts';
import { anyCaseEscaped, convert as convertFiles, SOURCES } from './postgres/files.ts';

const REPOSITORY = 'postgres/postgres';

// `REL_19_BETA2`, `REL_19_RC1`, `REL_19_0`, `REL_18_7`: major, stage, number. Releases before 10 are not read.
const RELEASE_TAG = /^REL_(\d{2,})_(BETA|RC)?(\d+)$/;
// How the stages of a major sort: betas, then candidates, then releases.
const STAGES: Record<string, number> = { BETA: 0, RC: 1 };
const RELEASED = 2;

type Order = [major: number, stage: number, number: number];
const versioning: Versioning<Order> = {
  parse(tag) {
    const found = tag.match(RELEASE_TAG);
    if (!found) return;
    const [, major, stage, number] = found;
    return [+major, stage ? STAGES[stage] : RELEASED, +number];
  },
  prerelease: ([, stage]) => stage !== RELEASED,
  // Newest first.
  compare: (a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2],
};

// The string a C expression stands for: adjacent literals as one, also inside gettext_noop(); nothing for another
// expression.
// shared: a literal reader that drops the macros inside concatenated literals, as lib/source's `literal` does not
function literal(node: Node | null | undefined): string | undefined {
  if (node?.type === 'call_expression' && node.childForFieldName('function')?.text === 'gettext_noop') {
    const list = node.childForFieldName('arguments');
    node = list && children(list)[0];
  }
  return node?.type === 'string_literal' || node?.type === 'concatenated_string' ? string(node) : undefined;
}

// A C expression: its text, and its syntax when it parses.
interface Expression {
  text: string;
  node?: Node;
}

// A C expression read on its own, as the initializer of a declaration. Results are kept: the same text recurs.
const VALUE = '(translation_unit . (declaration declarator: (init_declarator value: (_) @value)) .)';
const expressions = new Map<string, Expression>();
async function expression(text: string | undefined): Promise<Expression | undefined> {
  if (text === undefined) return;
  let found = expressions.get(text);
  if (!found) {
    const root = await parse('c', `int _ = ${text};`);
    found = { text: text.trim(), node: match(root, VALUE)?.value };
    expressions.set(text, found);
  }
  return found;
}

// A macro's definitions by their text, as expressions. A name with several depends on the platform or the build.
type Defines = Map<string, Map<string, Expression | undefined>>;

// `#define NAME body` that an enum's list holds the grammar sees as a directive of its own, whose argument is the whole
// line after `#define`.
const DEFINE_LINE = `(preproc_call
  directive: (preproc_directive) @directive (#eq? @directive "#define")
  argument: (preproc_arg) @line)`;

// Every definition of every object-like macro in `root`, added to `found`.
async function addMacros(root: Node, found: Defines): Promise<void> {
  const list = definitions(root);
  for (const { line } of matches(root, DEFINE_LINE))
    list.push(...definitions(await parse('c', `#define ${line.text}\n`)));
  for (const { name, body } of list) {
    // Lines continued with a backslash are one definition.
    const text = body?.replace(/\\\r?\n/g, ' ').trim();
    if (!text) continue;
    if (!found.has(name)) found.set(name, new Map());
    if (!found.get(name)?.has(text)) found.get(name)?.set(text, await expression(text));
  }
}

const LIMITS: Record<string, number[]> = { INT_MAX: [2147483647], INT_MIN: [-2147483648] };
// An integer or a real number, in decimal, octal or hex, with the C suffixes of an integer: `10U`, `0xFFL`, `1e3`. The
// grammar reads a sign as part of a number.
const NUMBER_LITERAL = /^[-+]?(?:0x[\da-f]+|0[0-7]*|[1-9]\d*|\d+\.\d*(?:e[-+]?\d+)?|\d+e[-+]?\d+)(?:u|l)*$/i;

// The values a name can stand for; NaN among them when one is unknown.
function valuesOf(name: string, defines: Defines, depth: number): number[] {
  if (LIMITS[name]) return LIMITS[name];
  return [...(defines.get(name)?.values() ?? [])].flatMap(body => {
    const found = numbers(body, defines, depth + 1);
    return found.length ? found : [Number.NaN];
  });
}

// The names an expression uses, in order.
const names = (node: Node): string[] => [...new Set(matches(node, '(identifier) @name').map(found => found.name.text))];

// The result of arithmetic, and whether C computes it as a real number.
interface Value {
  value: number;
  real?: boolean;
}

// The value of an expression with each name given, or NaN for what is not arithmetic.
// shared: a C evaluator of real numbers and of several definitions of a macro, which lib/source's `evaluate` is not
function calculate(node: Node | null | undefined, given: Map<string, number>): Value {
  const unknown = { value: Number.NaN };
  switch (node?.type) {
    case 'number_literal': {
      if (!NUMBER_LITERAL.test(node.text)) return unknown;
      const [, sign, digits] = node.text.replace(/[ul]+$/i, '').match(/^([-+]?)(.*)$/) as RegExpMatchArray;
      const magnitude = /^0[0-7]+$/.test(digits) ? Number.parseInt(digits, 8) : Number(digits);
      return { value: sign === '-' ? -magnitude : magnitude, real: !/^0x/i.test(digits) && /[.e]/i.test(digits) };
    }
    case 'identifier': {
      const value = given.get(node.text) ?? Number.NaN;
      return { value, real: !Number.isInteger(value) };
    }
    case 'parenthesized_expression':
      return calculate(children(node)[0], given);
    case 'unary_expression': {
      const operator = node.childForFieldName('operator')?.text;
      const { value, real } = calculate(node.childForFieldName('argument'), given);
      if (operator === '-') return { value: -value, real };
      return operator === '+' ? { value, real } : unknown;
    }
    case 'binary_expression': {
      const a = calculate(node.childForFieldName('left'), given),
        b = calculate(node.childForFieldName('right'), given);
      const real = a.real || b.real;
      switch (node.childForFieldName('operator')?.text) {
        case '+':
          return { value: a.value + b.value, real };
        case '-':
          return { value: a.value - b.value, real };
        case '*':
          return { value: a.value * b.value, real };
        // C divides integers to integers.
        case '/':
          return { value: real ? a.value / b.value : Math.trunc(a.value / b.value), real };
      }
    }
  }
  return unknown;
}

// The values a constant expression can have; none when any part of it is unknown.
function numbers(expression: Expression | undefined, defines: Defines, depth = 0): number[] {
  const node = expression?.node;
  if (!node || depth > 8) return [];
  // One evaluation for each combination of the definitions of its names.
  let variants = [new Map<string, number>()];
  for (const name of names(node)) {
    const values = valuesOf(name, defines, depth);
    if (!values.length || values.some(Number.isNaN) || variants.length * values.length > 16) return [];
    variants = variants.flatMap(variant => values.map(value => new Map([...variant, [name, value]])));
  }
  return [...new Set(variants.map(given => calculate(node, given).value))].filter(Number.isFinite);
}

// Comments also follow values: a quoted string (group 1) or `# …`.
const STRING_OR_HASH_COMMENT = /('(?:\\.|[^'\\])*')|#.*/g;
// `{ name => '…', type => '…', … }`; group 1 is what is between the braces.
const RECORD = /\{\s*((?:\w+\s*=>\s*'(?:\\.|[^'\\])*'\s*,?\s*)+)\}/g;
// `key => 'value'`
const PAIR = /(\w+)\s*=>\s*'((?:\\.|[^'\\])*)'/g;

// One parameter, from either table.
interface Entry {
  name: string;
  type: string;
  context?: string;
  flags?: string;
  short?: string;
  long?: string;
  boot?: Expression;
  min?: Expression;
  max?: Expression;
  options?: Expression;
}

// guc_parameters.dat: a Perl list of hashes of quoted strings, of which the values are C expressions.
async function fromData(text: string): Promise<Entry[]> {
  const source = text.replace(STRING_OR_HASH_COMMENT, (_, literal) => literal || '');
  const found = [...source.matchAll(RECORD)].map(([, body]) => {
    const pairs = [...body.matchAll(PAIR)].map(([, key, value]) => [key, value.replace(/\\(['\\])/g, '$1')]);
    return Object.fromEntries(pairs) as Record<string, string>;
  });
  // A record the pattern cannot read would otherwise be dropped in silence.
  const records = source.match(/\bname\s*=>/g)?.length;
  if (found.length !== records) throw new Error(`Read ${found.length} of ${records} records of guc_parameters.dat`);
  const entries: Entry[] = [];
  for (const field of found) {
    entries.push({
      name: field.name,
      type: field.type,
      context: field.context,
      flags: field.flags,
      short: field.short_desc,
      long: field.long_desc,
      boot: await expression(field.boot_val),
      min: await expression(field.min),
      max: await expression(field.max),
      options: await expression(field.options),
    });
  }
  return entries;
}

// `struct config_int ConfigureNamesInt[] = { … };`: the type and the entries.
const C_TABLE = `(declaration
  type: (struct_specifier name: (type_identifier) @type (#match? @type "^config_(bool|int|real|string|enum)$"))
  declarator: (init_declarator
    declarator: (array_declarator declarator: (identifier) @name (#match? @name "^ConfigureNames"))
    value: (initializer_list) @table))`;
// A line that starts another branch of a conditional.
const ELSE_DIRECTIVE = /^[ \t]*#[ \t]*(else|elif)/;

// The fields that only some types have, from those after the boot value.
function typeFields(type: string, rest: (Expression | undefined)[]): Partial<Entry> {
  if (type === 'int' || type === 'real') return { min: rest[0], max: rest[1] };
  if (type === 'enum') return { options: rest[0] };
  return {};
}

const asExpression = (node: Node | undefined): Expression | undefined => node && { text: node.text, node };

// One `{{name, context, group, short, long, flags}, variable, boot, ...}` entry, or undefined. `conditional` tells
// whether the entry has other branches, of which only the first is read.
function tableEntry(type: string, row: Node, conditional: boolean): Entry | undefined {
  if (row.type !== 'initializer_list') return;
  const [head, , boot, ...rest] = children(row);
  if (head?.type !== 'initializer_list') return;
  const [name, context, , short, long, flags] = children(head);
  // The list ends with a nameless entry.
  const entryName = literal(name);
  if (entryName === undefined) return;
  return {
    name: entryName,
    type,
    context: context?.text,
    flags: flags?.text,
    short: literal(short),
    long: literal(long),
    // The first of several alternatives is no certain default.
    boot: conditional ? undefined : asExpression(boot),
    ...typeFields(type, rest.map(asExpression)),
  };
}

// guc_tables.c (guc.c before 15): arrays of entries, one array for each type, read with the first branch of each `#if`.
async function fromC(text: string): Promise<Entry[]> {
  const lines = text.split('\n');
  const conditional = (node: Node) =>
    lines.slice(node.startPosition.row, node.endPosition.row + 1).some(line => ELSE_DIRECTIVE.test(line));
  const root = await parse('c', firstBranches(text));
  return matches(root, C_TABLE).flatMap(({ type, table }) =>
    children(table).flatMap(row => tableEntry(type.text.slice('config_'.length), row, conditional(row)) ?? []),
  );
}

// `config_enum_entry wal_level_options[] = { … }`: the name and the entries.
const ENUM_TABLE = `(declaration
  type: (struct_specifier name: (type_identifier) @type (#eq? @type "config_enum_entry"))
  declarator: (init_declarator
    declarator: (array_declarator declarator: (identifier) @name)
    value: (initializer_list) @table))`;

// `{"name", SYMBOL, false}`: an option of an enum setting.
interface Choice {
  name: string;
  symbol: string;
  hidden: boolean;
}
type Tables = Map<string, Choice[]>;

// The arrays of enum options in `root`, added to `found` unless one of the name is there, every conditional entry
// included.
function addChoices(root: Node, found: Tables): void {
  for (const { name, table } of matches(root, ENUM_TABLE)) {
    if (found.has(name.text)) continue;
    const entries = children(table)
      .filter(row => row.type === 'initializer_list')
      .map(children)
      .filter(([option, symbol]) => option?.type === 'string_literal' && symbol)
      .map(([option, symbol, hidden]) => ({
        name: string(option),
        symbol: symbol.text,
        hidden: hidden?.text === 'true',
      }));
    found.set(name.text, entries);
  }
}

// The entries of the enum's option array that an expression names: `array`, or `array + 1` to leave the first out.
function choices(expression: Expression | undefined, tables: Tables): Choice[] {
  let node = expression?.node;
  let skip = 0;
  if (node?.type === 'binary_expression' && node.childForFieldName('operator')?.text === '+') {
    const right = node.childForFieldName('right');
    if (right?.type !== 'number_literal') return [];
    skip = Number(right.text);
    node = node.childForFieldName('left') ?? undefined;
  }
  return (node?.type === 'identifier' && tables.get(node.text)?.slice(skip)) || [];
}

// `{"MB", GUC_UNIT_KB, 1024.0}`: a unit and the base unit it converts to.
const UNIT_CONVERSION = `(initializer_list . (string_literal) @unit . (identifier) @base (#match? @base "^GUC_UNIT_") . (_))`;

// Units of each base unit, from guc.c's conversion tables.
function units(root: Node): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const { unit, base } of matches(root, UNIT_CONVERSION)) {
    const name = base.text.slice('GUC_UNIT_'.length);
    if (!/^\w+$/.test(string(unit))) continue;
    if (!found.has(name)) found.set(name, new Set());
    found.get(name)?.add(string(unit));
  }
  return found;
}
// Block sizes are those of a default build.
const UNIT_NAMES: Record<string, string> = {
  BYTE: 'B',
  KB: 'kB',
  MB: 'MB',
  BLOCKS: '8kB',
  XBLOCKS: '8kB',
  MS: 'ms',
  S: 's',
  MIN: 'min',
};

// What strtol() and strtod() read.
const NUMBER = '[+-]?(0[xX][0-9a-fA-F]+|([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?)';

// The first `from` letters of a word, then each further one optional after the one before.
function prefixes(word: string, from: number): string {
  const rest = [...word.slice(from)].reduceRight((tail, c) => `(${anyCase(c)}${tail})?`, '');
  return anyCase(word.slice(0, from)) + rest;
}
// parse_bool() takes any unambiguous prefix, in any case: each word with the length that tells it apart.
const BOOLEAN_WORDS: [string, number][] = [
  ['true', 1],
  ['false', 1],
  ['yes', 1],
  ['no', 1],
  ['on', 2],
  ['off', 2],
];
const BOOLEAN = `^(${BOOLEAN_WORDS.map(([word, from]) => prefixes(word, from)).join('|')}|1|0)$`;
const IDENTIFIER = '[A-Za-z_\\u0080-\\uffff][A-Za-z_0-9$\\u0080-\\uffff]*';

// What the settings read of the whole source.
interface Scan {
  defines: Defines;
  tables: Tables;
  conversions: Map<string, Set<string>>;
}

// The only definition of a macro, if it has exactly one.
const onlyDefinition = (name: string, defines: Defines): Expression | undefined =>
  defines.get(name)?.size === 1 ? [...(defines.get(name)?.values() ?? [])][0] : undefined;
// The expression a symbol stands for, as long as there is only one way to read it.
function expand(expression: Expression | undefined, defines: Defines): Expression | undefined {
  for (let i = 0; i < 8 && expression && defines.get(expression.text)?.size === 1; i++)
    expression = onlyDefinition(expression.text, defines);
  return expression;
}
const only = <T>(values: T[]): T | undefined => (values.length === 1 ? values[0] : undefined);

// One type of entry as a schema, and its default.
interface Setting {
  schema: Schema;
  value: unknown;
}

function boolSetting(entry: Entry, { defines }: Scan): Setting {
  const schema = { type: ['boolean', 'integer', 'string'], pattern: BOOLEAN, minimum: 0, maximum: 1 };
  // Before C23, `true` is itself a macro.
  const boot = /^(true|false)$/.test(entry.boot?.text ?? '') ? entry.boot?.text : expand(entry.boot, defines)?.text;
  const value = boot === 'true' || boot === 'false' ? boot === 'true' : undefined;
  return { schema, value };
}

function numericSetting(entry: Entry, { defines, conversions }: Scan, unit?: string): Setting {
  if (unit && !(conversions.has(unit) && UNIT_NAMES[unit])) throw new Error(`Unknown unit of ${entry.name}: ${unit}`);
  // With a unit, a fraction is rounded to the base unit.
  const type = entry.type === 'int' && !unit ? 'integer' : 'number';
  const suffix = unit ? `\\s*(${[...(conversions.get(unit) ?? [])].join('|')})?` : '';
  const schema: Schema = { type: [type, 'string'], pattern: `^\\s*${NUMBER}${suffix}\\s*$` };
  const low = numbers(entry.min, defines),
    high = numbers(entry.max, defines);
  if (low.length) schema.minimum = Math.min(...low);
  // DBL_MAX and the like are no limit worth stating.
  if (high.length) schema.maximum = Math.max(...high);
  return { schema, value: only(numbers(entry.boot, defines)) };
}

// The name of the option whose symbol the boot value is, or stands for.
function bootOption(symbol: string | undefined, options: Choice[], defines: Defines): string | undefined {
  for (let i = 0; i < 8 && symbol; i++) {
    const found = options.find(option => !option.hidden && option.symbol === symbol);
    if (found) return found.name;
    symbol = onlyDefinition(symbol, defines)?.text;
  }
}

function enumSetting(entry: Entry, { defines, tables }: Scan): Setting {
  const options = choices(entry.options, tables);
  if (!options.length) throw new Error(`Unknown options of ${entry.name}: ${entry.options?.text}`);
  const known = options.map(option => option.name);
  const shown = options.filter(option => !option.hidden).map(option => option.name);
  // What the JSON view may give as a boolean or a number.
  const has = (...words: string[]) => words.some(word => known.includes(word));
  const others: (boolean | number)[] = [];
  if (has('on', 'true')) others.push(true);
  if (has('off', 'false')) others.push(false);
  others.push(...known.filter(name => /^\d+$/.test(name)).map(Number));
  const schema = {
    anyOf: [{ enum: [...shown, ...others] }, { type: 'string', pattern: `^(${known.map(anyCaseEscaped).join('|')})$` }],
  };
  return { schema, value: bootOption(entry.boot?.text, options, defines) };
}

const stringSetting = (entry: Entry, { defines }: Scan): Setting => ({
  schema: { type: 'string' },
  value: literal(expand(entry.boot, defines)?.node),
});

const SETTINGS: Record<string, (entry: Entry, scan: Scan, unit?: string) => Setting> = {
  bool: boolSetting,
  int: numericSetting,
  real: numericSetting,
  enum: enumSetting,
  string: stringSetting,
};

function property(entry: Entry, scan: Scan): Schema {
  const unit = entry.flags?.match(/\bGUC_UNIT_(\w+)/)?.[1];
  if (!Object.hasOwn(SETTINGS, entry.type)) throw new Error(`Unknown type of ${entry.name}: ${entry.type}`);
  const { schema, value } = SETTINGS[entry.type](entry, scan, unit);
  const description = [entry.short, entry.long, unit && `A number is in units of ${UNIT_NAMES[unit]}.`]
    .filter(Boolean)
    .join(' ');
  return {
    ...schema,
    ...(description && { description }),
    ...(value !== undefined && { default: value }),
    ...(/no longer (supported|used|has any effect)|\bdeprecated\b/i.test(description) && { deprecated: true }),
  };
}

// `map_old_guc_names[] = { "sort_mem", "work_mem", …, NULL }`: the list of renamed settings in guc.c, in pairs.
const OLD_NAMES = '(init_declarator declarator: (_) @declarator value: (initializer_list) @list)';
// Read by the file parser itself.
const DIRECTIVES = [
  ['include', 'Reads another configuration file.'],
  ['include_if_exists', 'Reads another configuration file, if it exists.'],
  ['include_dir', 'Reads the .conf files of a directory.'],
];

// The C sources as one scan: macros and enum options of every file, the main table's first, as its enums are looked
// for there first. Each tree is let go once read.
async function scan(main: string, guc: string, files: Map<string, string>): Promise<Scan> {
  const found: Scan = { defines: new Map(), tables: new Map(), conversions: new Map() };
  const sources = [main, ...[...files].filter(([file]) => /\.[ch]$/.test(file)).map(([, text]) => text)];
  for (const text of sources) {
    const root = await parse('c', text);
    await addMacros(root, found.defines);
    addChoices(root, found.tables);
    root.tree.delete();
  }
  const root = await parse('c', guc);
  found.conversions = units(root);
  root.tree.delete();
  return found;
}

// The settings guc.c renames, as old name and new name in turn.
async function renames(guc: string): Promise<string[]> {
  const root = await parse('c', guc);
  const list = matches(root, OLD_NAMES).find(found => declared(found.declarator) === 'map_old_guc_names')?.list;
  const renamed = list
    ? children(list)
        .filter(item => item.type === 'string_literal')
        .map(item => string(item))
    : [];
  root.tree.delete();
  return renamed;
}

// `files` maps the paths of the source tree to their texts.
export async function convert(files: Map<string, string>): Promise<Schema> {
  const data = files.get('src/backend/utils/misc/guc_parameters.dat');
  const tables = files.get('src/backend/utils/misc/guc_tables.c');
  const guc = files.get('src/backend/utils/misc/guc.c');
  if (!guc) throw new Error('No guc.c');
  const main = tables || guc;
  const entries = data ? await fromData(data) : await fromC(main);
  if (!entries.length) throw new Error('No GUC entries');
  const context = await scan(main, guc, files);
  const renamed = await renames(guc);

  const properties: Record<string, Schema> = {};
  for (const entry of entries) {
    // Neither may stand in a configuration file.
    if (entry.context === 'PGC_INTERNAL' || /\bGUC_DISALLOW_IN_FILE\b/.test(entry.flags ?? '')) continue;
    properties[entry.name] = property(entry, context);
  }

  // Old names the server still maps to new ones.
  for (let i = 0; i + 1 < renamed.length; i += 2) {
    const [from, to] = [renamed[i], renamed[i + 1]];
    if (properties[to]) properties[from] = { ...properties[to], description: `Old name of ${to}.`, deprecated: true };
  }
  for (const [name, description] of DIRECTIVES) properties[name] = { type: 'string', description };

  // Names are matched in any case.
  const inAnyCase = Object.entries(properties).map(([name, schema]) => [`^${anyCaseEscaped(name)}$`, schema]);
  return {
    $schema: DIALECT,
    title: 'postgresql.conf',
    type: 'object',
    properties,
    patternProperties: {
      ...Object.fromEntries(inAnyCase),
      [`^${IDENTIFIER}(\\.${IDENTIFIER})+$`]: {
        type: ['string', 'number', 'boolean'],
        description: 'A parameter of an extension or a custom one.',
      },
    },
    additionalProperties: false,
  };
}

// The C and header files the parameters are read from, and the files `SOURCES` names, as paths of the source tree.
const READ = /^src\/(backend|include)\/.*\.([ch]|dat)$/;
const wanted = (file: string) =>
  READ.test(file) || file === 'COPYRIGHT' || Object.values<string>(SOURCES).includes(file);

const text = (files: Map<string, string>, file: string): string => {
  const found = files.get(file);
  if (found === undefined) throw new Error(`No ${file} in the source`);
  return found;
};

// The authentication methods of the pg_hba schema, whether or not it lists include directives.
const methodsOf = (schema: Schema): string[] =>
  schema.items.anyOf?.[0].properties.method.enum ?? schema.items.properties.method.enum;

// Every maintained major releases on the same days, so each is walked back until a tag is too old: the older ones of
// its major are older still, and are not dated.
function datedBy(since: number) {
  const old = new Set<number>();
  return async (tag: string): Promise<number> => {
    const major = (versioning.parse(tag) as Order)[0];
    if (old.has(major)) return 0;
    const { commit } = await github<{ commit: { committer: { date: string } } }>(`${REPOSITORY}/commits/${tag}`);
    const date = Date.parse(commit.committer.date);
    if (date < since) old.add(major);
    return date;
  };
}

// What a complete parse has: the settings the server cannot start without, and the options of the other two files.
function incomplete({ schemas }: Output): string[] {
  const settings = Object.keys(schemas.postgresql.properties);
  const expected = ['shared_buffers', 'work_mem', 'wal_level', 'DateStyle', 'shared_preload_libraries'];
  const methods = methodsOf(schemas.pg_hba).length;
  const parameters = Object.keys(schemas.pg_service.definitions.service.properties).length;
  return [
    ...(settings.length < 300 || !expected.every(name => schemas.postgresql.properties[name])
      ? [`${settings.length} parameters`]
      : []),
    ...(methods < 10 || parameters < 30 ? [`${methods} methods, ${parameters} connection parameters`] : []),
  ];
}

const generator = defineGenerator({
  app: 'postgres',
  repository: REPOSITORY,
  versions: since => tags(REPOSITORY, versioning, { stale: Number.POSITIVE_INFINITY, datedBy: datedBy(since) })(since),
  async release(version): Promise<Release> {
    const key = versioning.parse(version);
    if (!key) throw new Error(`No PostgreSQL release: ${version}`);
    return { version, prerelease: versioning.prerelease(key) };
  },
  ref: release => `refs/tags/${release.version}`,
  // The whole source tree is one archive, read in memory for the files wanted.
  sources: {},
  async convert(_, { tree, release }) {
    const files = await tree(wanted, { archive: 'tar.gz' });
    const sorted = new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const others = Object.fromEntries(
      Object.entries(SOURCES).map(([key, file]) => [key, text(sorted, file)]),
    ) as Record<keyof typeof SOURCES, string>;
    return {
      schemas: { postgresql: await convert(sorted), ...(await convertFiles(others)) },
      details: { license: text(sorted, 'COPYRIGHT'), ...(release.prerelease && { prerelease: true }) },
    };
  },
  expect: incomplete,
  source: ({ ref }) => `https://codeload.github.com/${REPOSITORY}/tar.gz/${ref}`,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
