// Reads what systemd's config parsers accept from their C source: the string tables behind enum parsers, boolean
// spellings and the range checks of numbers. A value is only narrowed when every use of it is understood, so a parser
// that reads it any other way (a time span, a size, a list, a path) stays untyped.
import type { Schema } from '../../lib/emit.ts';
import { args, children, match, matches, type Node, parser, string } from '../../lib/source.ts';

// Bounds of an integer.
interface Bounds {
  minimum?: number;
  maximum?: number;
}

// Constants of libc and the kernel's headers, which the tree does not carry.
const EXTERNAL: Record<string, number> = {
  PRIO_MIN: -20,
  PRIO_MAX: 20,
  OOM_SCORE_ADJ_MIN: -1000,
  OOM_SCORE_ADJ_MAX: 1000,
  LOG_DEBUG: 7,
  'LOG_FAC(~0)': 127,
  UINT8_MAX: 255,
  UINT16_MAX: 65535,
  UINT32_MAX: 4294967295,
  INT32_MAX: 2147483647,
  INT_MAX: 2147483647,
  UINT_MAX: 4294967295,
};
// What a number of each width holds, for `safe_atou16` and its like.
const WIDTHS: Record<string, Bounds> = {
  safe_atoi: {},
  safe_atoi32: {},
  safe_atoli: {},
  safe_atou: { minimum: 0 },
  safe_atou8: { minimum: 0, maximum: 255 },
  safe_atou16: { minimum: 0, maximum: 65535 },
  safe_atou32: { minimum: 0, maximum: 4294967295 },
  safe_atou64: { minimum: 0 },
};

// The JSON types behind the labels of unit_dump_config_items(), systemd's own table of what a parser reads. A label
// that is missing here fails the run; one without a type also takes a boolean, so it narrows nothing.
const LABELS: Record<string, string | string[] | undefined> = {
  BOOLEAN: 'boolean',
  INTEGER: 'integer',
  LONG: 'integer',
  UNSIGNED: 'integer',
  // Text that may be written as a bare number.
  ...Object.fromEntries(
    [
      'CPUAFFINITY',
      'ERRNO',
      'LIMIT',
      'MODE',
      'NANOSECONDS',
      'SECONDS',
      'SIGNAL',
      'SIZE',
      'SOCKET [...]',
      'STATUS',
      'STRING',
      'STRING [...]',
      'TIMER',
      'TOS',
    ].map(label => [label, ['string', 'number']]),
  ),
  ...Object.fromEntries(
    [
      'ACCESS',
      'ACTION',
      'ARCHS',
      'BOUNDINGSET',
      'BPF_DELEGATE_ATTACHMENTS',
      'BPF_DELEGATE_COMMANDS',
      'BPF_DELEGATE_MAPS',
      'BPF_DELEGATE_PROGRAMS',
      'CPUSCHEDPOLICY',
      'CPUSCHEDPRIO',
      'CPUWEIGHT',
      'DEVICE',
      'DEVICELATENCY',
      'DEVICEWEIGHT',
      'ENVIRON',
      'FACILITY',
      'FAMILIES',
      'FILE',
      'FILESYSTEMS',
      'INPUT',
      'IOCLASS',
      'IOPRIORITY',
      'KILLMODE',
      'LABEL',
      'LEVEL',
      'MOUNTFLAG',
      'NETWORKINTERFACE',
      'NICE',
      'NODE',
      'OOMSCOREADJUST',
      'OUTPUT',
      'PATH',
      'PATH [...]',
      'PATH [ARGUMENT [...]]',
      'PATH[:PATH[:OPTIONS]] [...]',
      'PERSONALITY',
      'POLICY',
      'REGEX',
      'SECUREBITS',
      'SERVICE',
      'SERVICEEXITTYPE',
      'SERVICERESTART',
      'SERVICERESTARTMODE',
      'SERVICETYPE',
      'SLICE',
      'SOCKETBIND',
      'SOCKETS',
      'SYSCALLS',
      'TIMEOUTMODE',
      'UNIT',
      'UNIT [...]',
      'URL',
      'WEIGHT',
    ].map(label => [label, 'string']),
  ),
  CONDITION: undefined,
  NAMESPACES: undefined,
  NOTSUPPORTED: undefined,
  OTHER: undefined,
};

// Tests, fuzzers and the boot loader define names of their own.
const IGNORED = /^src\/(?:test|fuzz|boot)\/|\/(?:test|fuzz)-[^/]*$/;

// The macros that define a parser, a number parser or a string table's lookup; the suffix of the name is the kind.
// `DEFINE_CONFIG_PARSE_ENUM(config_parse_x, x, X)`, `DEFINE_SETTER(config_parse_x, x_parse, …)`
const CONFIG_PARSE = /^DEFINE_(?:CONFIG_PARSE(_ENUM_FULL|_ENUM_WITH_DEFAULT|_ENUMV|_ENUM|_PTR)?|SETTER)$/;
// `DEFINE_PARSER(uint8, uint8_t, safe_atou8)` makes config_parse_uint8.
const NUMBER_PARSE = /^DEFINE_PARSER$/;
// `DEFINE_STRING_TABLE_LOOKUP_WITH_FALLBACK(level, int, LOG_FAC(~0))`
const LOOKUP =
  /^DEFINE_(?:PRIVATE_)?STRING_TABLE_LOOKUP(?:_FROM_STRING)?(_WITH_BOOLEAN|_WITH_FALLBACK|_FROM_STRING_FALLBACK|_FALLBACK)?$/;
// A macro used at the top of a file. The grammar does not know macros: the use reads as a call, a declaration of a
// function or a type, depending on its arguments.
const MACRO_USE = '((identifier) @macro (#match? @macro "^DEFINE_"))';
// `#define WEIGHT_MAX UINT64_C(10000)`
const DEFINE = '(preproc_def name: (identifier) @name value: (preproc_arg) @value)';
// `static const char *const x_table[] = { … }`: a table, whatever the pointers around its name.
const TABLE = '(array_declarator declarator: (identifier) @name (#match? @name "_table$"))';
const FUNCTION = '(function_definition declarator: (_) @declarator body: (compound_statement)) @function';
// In parse_boolean(): `if (STRCASE_IN_SET(v, "1", "yes")) return 1;`
const SPELLINGS = `(if_statement
  condition: (parenthesized_expression (call_expression) @condition)
  consequence: (return_statement (number_literal) @value))`;
// In unit_dump_config_items(): `{ config_parse_bool, "BOOLEAN" }`.
const LABEL =
  '(initializer_list . (identifier) @parser . (string_literal) @label . (#match? @parser "^config_parse_"))';
// Logging and assertions read a value without accepting it.
const LOGGING = /^(?:log_(?:syntax|oom|warning|error|debug|notice|info|full|unit)\w*|assert\w*)$/;

// A set of accepted values: words, the spellings of false and true, and a range of numbers.
interface Accepted {
  words: string[];
  booleans: string[];
  integer?: Bounds;
}
const accepted = (parts: Partial<Accepted> = {}): Accepted => ({
  words: [],
  booleans: [],
  integer: undefined,
  ...parts,
});

// What an index holds of each kind of definition, every one with the file it is in.
interface Located {
  file: string;
}
interface Row {
  text: string;
  literal?: string;
}
interface Defined extends Located {
  // The macro's use, with the kind its suffix names (`_ENUM`), and the argument the parser is made from.
  kind: string;
  from?: string;
}
interface Lookup extends Located {
  kind: string;
  extra?: string;
}
interface Table extends Located {
  entries: Row[];
}
interface Constant extends Located {
  value: string;
}
interface Function_ extends Located {
  params: (string | undefined)[];
  // Parsed again on its own when a question needs it, so that no file's tree is kept.
  code(): Node;
}
interface Index {
  functions: Map<string, Function_[]>;
  parsers: Map<string, Defined[]>;
  lookups: Map<string, Lookup[]>;
  tables: Map<string, Table[]>;
  defines: Map<string, Constant[]>;
}

type Cparse = (text: string) => Node;

// A C parser that answers at once, for the code a question needs; the grammar loads once, before.
async function cParser(): Promise<Cparse> {
  const c = await parser('c');
  return text => {
    const tree = c.parse(text);
    if (!tree) throw new Error('Could not parse C source');
    return tree.rootNode;
  };
}

// The arguments of a macro's use, as text: what lies between its parentheses, split at the commas the grammar found,
// whatever it made of the pieces in between.
function macroArguments(name: Node): string[] | undefined {
  const parent = name.parent;
  let list: Node | null;
  if (parent?.type === 'call_expression') list = parent.childForFieldName('arguments');
  else if (parent?.type === 'function_declarator') list = parent.childForFieldName('parameters');
  else if (parent?.type === 'macro_type_specifier') list = parent;
  else return;
  if (!list) return;
  const start = list.startIndex;
  const groups: Node[][] = [[]];
  const add = (node: Node) => {
    if (node.type === 'ERROR') node.children.forEach(add);
    else if (node.type === ',') groups.push([]);
    else if (node.isNamed && node.type !== 'comment' && node.id !== name.id) groups.at(-1)?.push(node);
  };
  list.children.forEach(add);
  const text = list.text;
  return groups
    .filter(group => group.length)
    .map(group => text.slice(group[0].startIndex - start, (group.at(-1) as Node).endIndex - start));
}

// The name a declarator declares, through any pointers.
function declaredName(declarator: Node | null): string | undefined {
  let inner = declarator;
  while (inner && inner.type !== 'identifier') inner = inner.childForFieldName('declarator');
  return inner?.text;
}

// The function a declarator declares, under any pointers: its name and its parameters' names.
function declared(declarator: Node): { name: string; params: (string | undefined)[] } | undefined {
  let node: Node | null = declarator;
  while (node && node.type !== 'function_declarator') node = node.childForFieldName('declarator');
  const name = node?.childForFieldName('declarator');
  if (!node || name?.type !== 'identifier') return;
  const parameters = node.childForFieldName('parameters');
  const params = children(parameters as Node).map(param => declaredName(param.childForFieldName('declarator')));
  return { name: name.text, params };
}

// Every definition of a name, by the file that has it.
function index(files: Record<string, string>, c: Cparse): Index {
  const found: Index = {
    functions: new Map(),
    parsers: new Map(),
    lookups: new Map(),
    tables: new Map(),
    defines: new Map(),
  };
  const add = <T>(map: Map<string, T[]>, name: string, entry: T) => map.set(name, [...(map.get(name) || []), entry]);
  for (const [file, text] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (IGNORED.test(file)) continue;
    const root = c(text);
    // Only a one-line value: a macro that continues is code, not a constant.
    for (const { name, value } of matches(root, DEFINE))
      if (!value.text.includes('\n')) add(found.defines, name.text, { file, value: value.text.trim() });
    for (const { macro } of matches(root, MACRO_USE)) {
      const given = macroArguments(macro);
      if (!given?.length) continue;
      const config = macro.text.match(CONFIG_PARSE);
      const lookup = macro.text.match(LOOKUP);
      if (config) add(found.parsers, given[0], { file, kind: config[1] || '', from: given[1] });
      else if (NUMBER_PARSE.test(macro.text))
        add(found.parsers, `config_parse_${given[0]}`, { file, kind: '', from: given[2] });
      else if (lookup)
        add(found.lookups, given[0], { file, kind: lookup[1] || '', extra: given.slice(2).join(', ') || undefined });
    }
    for (const { name } of matches(root, TABLE)) {
      let node = name.parent;
      while (node && node.type !== 'init_declarator') node = node.parent;
      const body = node?.childForFieldName('value');
      if (body?.type === 'initializer_list') add(found.tables, name.text, { file, entries: rows(body) });
    }
    for (const { function: definition, declarator } of matches(root, FUNCTION)) {
      const function_ = declared(declarator);
      if (!function_) continue;
      const source = definition.text;
      let parsed: Node | undefined;
      const code = () => {
        parsed ??= match(c(source), FUNCTION)?.function;
        return parsed as Node;
      };
      add(found.functions, function_.name, { file, params: function_.params, code });
    }
    root.tree.delete();
  }
  return found;
}

// The values of a table's initializer, in order, `[KEY] = "value"` read as its value. Rows inside `#if` blocks are
// read too: the grammar wraps the directive in an error and may read the next row as an assignment.
function rows(list: Node): Row[] {
  const out: (Node | null)[] = [];
  const add = (node: Node) => {
    if (node.type === 'ERROR') node.children.forEach(add);
    else if (node.type === 'initializer_pair') out.push(node.childForFieldName('value'));
    else if (node.type === 'assignment_expression') out.push(node.childForFieldName('right'));
    else if (node.isNamed && node.type !== 'comment' && !node.type.startsWith('preproc_')) out.push(node);
  };
  list.children.forEach(add);
  return (out as Node[]).map(node => ({
    text: node.text,
    literal: node.type === 'string_literal' ? string(node) : undefined,
  }));
}

// The definition a use in `file` means: its own, else the only one.
function pick<T extends Located>(map: Map<string, T[]>, name: string, file?: string): T | undefined {
  const all = map.get(name) || [];
  const own = all.filter(entry => entry.file === file);
  const found = own.length ? own : all;
  const distinct = new Set(
    found.map(entry => ('code' in entry ? entry.file : JSON.stringify({ ...entry, file: undefined }))),
  );
  if (distinct.size > 1) throw new Error(`Ambiguous definition of ${name}: ${found.map(f => f.file).join(', ')}`);
  return found[0];
}

function union(a: Accepted, b: Accepted): Accepted {
  let integer = a.integer || b.integer;
  if (a.integer && b.integer) {
    const bound = (name: keyof Bounds, choose: (x: number, y: number) => number) => {
      const [x, y] = [a.integer?.[name], b.integer?.[name]];
      return x === undefined || y === undefined ? undefined : choose(x, y);
    };
    const minimum = bound('minimum', Math.min);
    const maximum = bound('maximum', Math.max);
    integer = { ...(minimum !== undefined && { minimum }), ...(maximum !== undefined && { maximum }) };
  }
  return accepted({
    words: [...new Set([...a.words, ...b.words])],
    booleans: [...new Set([...a.booleans, ...b.booleans])],
    integer,
  });
}

// The nodes under `node` in source order, `node` included.
function* descendants(node: Node): Generator<Node> {
  yield node;
  for (const child of node.children) yield* descendants(child);
}

// The name of the function a call calls: `f(…)` or `x->f(…)`.
function callee(call: Node | null | undefined): string | undefined {
  const function_ = call?.childForFieldName('function');
  if (function_?.type === 'identifier') return function_.text;
  if (function_?.type === 'field_expression') return function_.childForFieldName('field')?.text;
}
const logs = (node: Node) => node.type === 'call_expression' && LOGGING.test(callee(node) || '');
// Whether `node` is inside a call to a logging function, below `top`.
function logged(node: Node, top: Node): boolean {
  for (let up = node.parent; up && up.id !== top.id; up = up.parent) if (logs(up)) return true;
  return false;
}

// The operator and operands of a binary expression.
function binary(node: Node | null | undefined) {
  if (node?.type !== 'binary_expression') return;
  const [left, operator, right] = ['left', 'operator', 'right'].map(name => node.childForFieldName(name) as Node);
  return { left, operator: operator.type, right };
}

// `a || b || c` as [a, b, c]; parentheses keep a group whole.
function operands(node: Node, operator: string): Node[] {
  const found = binary(node);
  if (!found || found.operator !== operator) return [node];
  return [...operands(found.left, operator), ...operands(found.right, operator)];
}
// The expression inside `( … )`.
const inner = (node: Node | null | undefined) =>
  node?.type === 'parenthesized_expression' ? node.namedChildren.find(n => n.type !== 'comment') : node;

// A C integer literal: decimal, octal or hexadecimal, with any suffix. The grammar reads a sign as part of it.
function literal(text: string): bigint | undefined {
  const [, sign, digits] = text.replace(/[uUlL]+$/, '').match(/^([-+]?)(\w+)$/) || [];
  let value: bigint | undefined;
  if (/^0[xX][\da-fA-F]+$/.test(digits)) value = BigInt(digits);
  else if (/^0[0-7]+$/.test(digits)) value = BigInt(`0o${digits.slice(1)}`);
  else if (/^\d+$/.test(digits)) value = BigInt(digits);
  return sign === '-' && value !== undefined ? -value : value;
}

// The parts a bound may be made of: sums of numbers and constants, and macros such as `UINT64_C(5)`.
const BOUND_NODES = new Set([
  'number_literal',
  'identifier',
  'call_expression',
  'argument_list',
  'binary_expression',
  'unary_expression',
  'parenthesized_expression',
]);
const BOUND_TOKENS = new Set(['(', ')', '+', '-']);
// Whether a comparison's other side is a constant. A variable, or libc's real-time signals, is only known at run time;
// a product or a shift is left alone.
function constant(node: Node): boolean {
  for (const part of descendants(node)) {
    if (part.isNamed ? !BOUND_NODES.has(part.type) : !BOUND_TOKENS.has(part.type)) return false;
    if (part.type === 'number_literal' && literal(part.text) === undefined) return false;
    const called = part.parent?.type === 'call_expression' && part.parent.childForFieldName('function')?.id === part.id;
    if (part.type === 'identifier' && !called && /^(?:[a-z]|SIGRT)/.test(part.text)) return false;
  }
  return true;
}

// Calls that add one more item to what earlier lines stored.
const APPENDS =
  /^(?:strv_(?:extend|push|consume|env_merge|env_replace)\w*|(?:ordered_)?(?:set|hashmap)_(?:ensure_)?(?:put|consume)\w*|LIST_(?:APPEND|PREPEND|INSERT_AFTER)|GREEDY_REALLOC\w*|\w+_append\w*|cpu_set_add\w*|bitmap_set|unit_add_(?:two_)?dependenc\w*|set_merge)$/;
// Calls that drop what earlier lines stored.
const RESETS = /free|clear|reset|_done$|unset|_zero|empty/;

// What systemd's parsers accept, read from the C source of the files given.
export async function reader(files: Record<string, string>) {
  const c = await cParser();
  const source = index(files, c);
  const used = new Set<string>();

  // An expression on its own, as the value of a declaration.
  const expressions = new Map<string, Node | undefined>();
  const expression = (text: string) => {
    if (!expressions.has(text))
      expressions.set(text, match(c(`int x = ${text};`), '(init_declarator value: (_) @value)')?.value);
    return expressions.get(text);
  };

  // The number of a C expression in `file`, or undefined.
  function evaluate(node: Node | null | undefined, file: string, depth = 0): bigint | undefined {
    if (!node || depth > 5) return;
    if (Object.hasOwn(EXTERNAL, node.text)) return BigInt(EXTERNAL[node.text]);
    const operand = (name: string) => evaluate(node.childForFieldName(name), file, depth);
    switch (node.type) {
      case 'number_literal':
        return literal(node.text);
      case 'identifier': {
        const value = pick(source.defines, node.text, file)?.value;
        return value === undefined ? undefined : evaluate(expression(value), file, depth + 1);
      }
      case 'parenthesized_expression':
        return evaluate(inner(node), file, depth);
      case 'cast_expression':
        return operand('value');
      case 'call_expression': {
        // `UINT64_C(5)` is 5.
        const given = (node.childForFieldName('arguments') as Node).namedChildren;
        return /^U?INT\d+_C$/.test(callee(node) as string) && given.length === 1
          ? evaluate(given[0], file, depth)
          : undefined;
      }
      case 'unary_expression': {
        const value = operand('argument');
        const operator = (node.childForFieldName('operator') as Node).type;
        if (value === undefined) return;
        return ({ '-': -value, '+': value } as Record<string, bigint>)[operator];
      }
      case 'binary_expression': {
        const [left, right] = [operand('left'), operand('right')];
        if (left === undefined || right === undefined) return;
        const operator = (node.childForFieldName('operator') as Node).type;
        if (operator === '/' && !right) return;
        return (
          {
            '+': () => left + right,
            '-': () => left - right,
            '*': () => left * right,
            '/': () => left / right,
            '<<': () => left << right,
            '>>': () => left >> right,
          } as Record<string, () => bigint>
        )[operator]?.();
      }
    }
  }
  function number(node: Node | null | undefined, file: string): number {
    const value = evaluate(node, file);
    if (value === undefined || !Number.isSafeInteger(Number(value)))
      throw new Error(`Unknown bound in ${file}: ${node?.text}`);
    return Number(value);
  }

  function booleans(): { true: string[]; false: string[] } {
    const found = pick(source.functions, 'parse_boolean');
    const sets: { words: string[]; value: string }[] = [];
    for (const { condition, value } of found ? matches(found.code(), SPELLINGS) : []) {
      const [subject, ...words] = (condition.childForFieldName('arguments') as Node).namedChildren;
      if (callee(condition) === 'STRCASE_IN_SET' && subject.text === found?.params[0] && /^[01]$/.test(value.text))
        sets.push({ words: words.map(word => string(word)), value: value.text });
    }
    if (sets.length !== 2 || !found) throw new Error('Cannot read the spellings of parse_boolean');
    used.add(found.file);
    const spelled = (value: string) => (sets.find(set => set.value === value) as (typeof sets)[number]).words;
    return { true: spelled('1'), false: spelled('0') };
  }

  // The strings of `name`, a table of `file`.
  function table(name: string, file: string): string[] {
    const found = pick(source.tables, name, file);
    if (!found) throw new Error(`Unknown string table: ${name}`);
    used.add(found.file);
    const words: string[] = [];
    for (const entry of found.entries) {
      if (entry.text === 'NULL') continue;
      // A name stands for the string its macro is.
      let word = entry.literal;
      const value = word === undefined && pick(source.defines, entry.text, found.file)?.value;
      if (value) {
        const defined = expression(value);
        if (defined?.type === 'string_literal') word = string(defined);
      }
      if (word === undefined) throw new Error(`Unknown entry of ${name}: ${entry.text}`);
      words.push(word);
    }
    return words;
  }

  // A table lookup: `kind` is the suffix of its macro, `extra` the fallback's largest number.
  function lookup(name: string, kind: string, extra: string | undefined, file: string): Accepted {
    const found = accepted({ words: table(name, file) });
    if (kind.includes('BOOLEAN')) found.booleans = ['false', 'true'];
    if (kind.includes('FALLBACK')) found.integer = { minimum: 0, maximum: number(expression(extra as string), file) };
    return found;
  }

  // What `name` accepts in its parameter number `at`, or undefined when some use of it is not understood.
  function accepts(name: string, at: number, file?: string, seen = new Set<string>()): Accepted | undefined {
    if (Object.hasOwn(WIDTHS, name)) return accepted({ integer: { ...WIDTHS[name] } });
    const made = name.match(/^(\w+)_from_string$/)?.[1];
    const generated = made && pick(source.lookups, made, file);
    if (generated) {
      used.add(generated.file);
      return lookup(`${made}_table`, generated.kind, generated.extra, generated.file);
    }
    const found = pick(source.functions, name, file);
    const param = found?.params[at];
    if (!found || !param || seen.has(name)) return;
    used.add(found.file);
    return body(found.code(), param, found.file, new Set([...seen, name]));
  }

  // The bounds a validator such as `nice_is_valid` puts on its argument: `return n >= PRIO_MIN && n < PRIO_MAX;`.
  function validator(check: string, file: string): [string, number][] | undefined {
    const found = pick(source.functions, check, file);
    const statements = found && children(found.code().childForFieldName('body') as Node);
    const returned =
      statements?.length === 1 && statements[0].type === 'return_statement' && statements[0].namedChild(0);
    if (!returned || !found) return;
    used.add(found.file);
    const out: [string, number][] = [];
    for (const part of operands(returned, '&&')) {
      const compared = binary(part);
      const known =
        compared &&
        /^[<>]=?$/.test(compared.operator) &&
        compared.left.text === found.params[0] &&
        /^(identifier|number_literal)$/.test(compared.right.type);
      if (!known) throw new Error(`Unknown condition of ${check}: ${returned.text}`);
      out.push([compared.operator, number(compared.right, found.file)]);
    }
    return out;
  }

  // The bounds the conditions that reject `variable` leave it, in the function `code`.
  function range(code: Node, variable: string | undefined, file: string): Bounds {
    const out: Bounds = {};
    const narrow = (side: keyof Bounds, value: number) => {
      const choose = side === 'minimum' ? Math.max : Math.min;
      const before = out[side];
      out[side] = before === undefined ? value : choose(before, value);
    };
    const top = code.childForFieldName('body') as Node;
    const all = [...descendants(top)].filter(node => !logged(node, top));
    // Where the parser branches on the key, a nested condition, or an `else if`, may hold for one key only.
    const branches = all.some(
      node =>
        node.type === 'switch_statement' ||
        (/^(field_)?identifier$/.test(node.type) && /^(lvalue|ltype)$/.test(node.text)),
    );
    const nested = (node: Node) => {
      for (let up = node.parent as Node; up.id !== top.id; up = up.parent as Node)
        if (/^(compound_statement|initializer_list|field_declaration_list)$/.test(up.type)) return true;
      return false;
    };
    for (const statement of all) {
      if (statement.type !== 'if_statement') continue;
      if (branches && (nested(statement) || statement.parent?.type === 'else_clause')) continue;
      // Only a condition that gives up bounds the value: one that returns an error, or logs and returns.
      const block = [...descendants(statement.childForFieldName('consequence') as Node)];
      const logging = block.find(logs);
      const gives = block.some(node => {
        if (node.type !== 'return_statement') return false;
        const value = node.namedChild(0);
        return (
          (value && (logs(value) || value.text.startsWith('-E'))) || (logging && node.startIndex > logging.startIndex)
        );
      });
      if (!gives) continue;
      for (const term of operands(inner(statement.childForFieldName('condition')) as Node, '||')) {
        const compared = binary(term);
        if (
          compared &&
          /^[<>]=?$/.test(compared.operator) &&
          compared.left.text === variable &&
          constant(compared.right)
        ) {
          const value = number(compared.right, file);
          // Rejecting `< 5` leaves at least 5.
          if (compared.operator === '<') narrow('minimum', value);
          if (compared.operator === '<=') narrow('minimum', value + 1);
          if (compared.operator === '>') narrow('maximum', value);
          if (compared.operator === '>=') narrow('maximum', value - 1);
        }
        // `!nice_is_valid(n)` rejects what the validator does not accept.
        const call =
          term.type === 'unary_expression' && term.childForFieldName('operator')?.type === '!'
            ? term.childForFieldName('argument')
            : undefined;
        const given =
          call?.type === 'call_expression' ? (call.childForFieldName('arguments') as Node).namedChildren : undefined;
        const check = given?.length === 1 && given[0].text === variable ? callee(call) : undefined;
        for (const [limit, value] of (check?.match(/_is_valid$/) && validator(check, file)) || []) {
          if (limit === '<') narrow('maximum', value - 1);
          if (limit === '<=') narrow('maximum', value);
          if (limit === '>') narrow('minimum', value + 1);
          if (limit === '>=') narrow('minimum', value);
        }
      }
    }
    return out;
  }

  // What the call around one use of the parameter makes of it, or undefined when it is not understood.
  function use(code: Node, param: string, call: Node, file: string, seen: Set<string>): Accepted | undefined {
    const name = callee(call);
    const nodes = args(call);
    const given = nodes.map(n => n.text);
    const at = given.indexOf(param);
    if (!name || at < 0) return;
    const others = nodes.filter((_, i) => i !== at);
    const literals = others.every(other => other.type === 'string_literal');
    if (name === 'isempty') return accepted({ words: [''] });
    if (/^(streq|STR_IN_SET|STRCASE_IN_SET|strcaseeq)$/.test(name))
      return literals ? accepted({ words: others.map(word => string(word)) }) : undefined;
    if (name === 'parse_boolean') {
      // `parse_boolean(v) == 0` only tests for false.
      const compared = binary(call.parent);
      const tests =
        compared && compared.left.id === call.id && compared.operator === '==' && compared.right.text === '0';
      return accepted({ booleans: tests ? ['false'] : ['false', 'true'] });
    }
    const variable = given[at + 1]?.replace(/^&\s*/, '');
    // `safe_atou_bounded(s, min, max, &v)` and `config_parse_uint32_bounded(…, rvalue, min, max, …)`
    if (/^(?:safe_atou|config_parse_\w+)_bounded$/.test(name))
      return accepted({ integer: { minimum: number(nodes[at + 1], file), maximum: number(nodes[at + 2], file) } });
    if (Object.hasOwn(WIDTHS, name)) return accepted({ integer: { ...WIDTHS[name], ...range(code, variable, file) } });
    const direct = name.match(/^string_table_lookup_from_string(_with_boolean|_fallback)?$/);
    if (direct) return lookup(given[0], (direct[1] || '').toUpperCase(), given[3], file);
    const found = accepts(name, at, file, seen);
    if (found?.integer && given[at + 1]?.startsWith('&'))
      return { ...found, integer: { ...found.integer, ...range(code, variable, file) } };
    return found;
  }

  // What the function `code` makes of its parameter `param`, from every use of it but logging's.
  function body(code: Node, param: string, file: string, seen: Set<string>): Accepted | undefined {
    const top = code.childForFieldName('body') as Node;
    let out = accepted();
    for (const node of descendants(top)) {
      if (node.type !== 'identifier' || node.text !== param || logged(node, top)) continue;
      // Only an argument of a call is understood.
      const call = node.parent?.type === 'argument_list' ? node.parent.parent : undefined;
      const found = call?.type === 'call_expression' && use(code, param, call, file, seen);
      if (!found) return;
      out = union(out, found);
    }
    // A value that is only tested for being empty or special may be anything else.
    const narrowed = out.booleans.length || out.integer || out.words.some(word => word !== '');
    return narrowed ? out : undefined;
  }

  function schema({ words, booleans: states, integer }: Accepted): Schema | undefined {
    const number = integer && { type: 'integer', ...integer };
    const spellings = states.length ? booleans() : undefined;
    if (!words.length && !number && states.length === 2) return { type: 'boolean' };
    const values = [
      ...new Set([
        ...states.map(state => state === 'true'),
        ...words,
        ...states.flatMap(state => spellings?.[state as 'true' | 'false'] ?? []),
      ]),
    ];
    if (!values.length) return number;
    return number ? { anyOf: [number, { enum: values }] } : { enum: values };
  }

  // Two programs may have a parser of the same name: the value is narrowed only where both can be read.
  function handwritten(parser: string): Accepted | undefined {
    const all = source.functions.get(parser);
    if (!all) throw new Error(`Unknown parser: ${parser}`);
    const found = all.map(({ file, params }) => accepts(parser, params.indexOf('rvalue'), file));
    return found.every(Boolean) ? (found as Accepted[]).reduce(union) : undefined;
  }

  // Parser to the type systemd itself gives it: `{ config_parse_bool, "BOOLEAN" }` rows in unit_dump_config_items().
  function labels(): Map<string, string | string[] | undefined> {
    const found = source.functions.get('unit_dump_config_items')?.[0];
    if (!found) return new Map();
    used.add(found.file);
    return new Map(
      matches(found.code(), LABEL).map(({ parser, label: node }) => {
        const label = string(node);
        if (!Object.hasOwn(LABELS, label)) throw new Error(`Unknown label of ${parser.text}: ${label}`);
        return [parser.text, LABELS[label]];
      }),
    );
  }
  const labelled = labels();

  // The schema of a parser's value, or undefined when it cannot be told.
  function parserSchema(parser: string): Schema | undefined {
    const defined = pick(source.parsers, parser);
    let found: Accepted | undefined;
    if (!defined) found = handwritten(parser);
    else {
      const { kind, from, file } = defined;
      used.add(file);
      // A list of words in one string.
      if (kind === '_ENUMV') return { type: 'string' };
      const name = (kind === '_ENUM' || kind === '_ENUM_WITH_DEFAULT' ? `${from}_from_string` : from) as string;
      if (
        kind.startsWith('_ENUM') &&
        !pick(source.lookups, from as string, file) &&
        !pick(source.functions, name, file)
      )
        throw new Error(`Unknown enum of ${parser}: ${name}`);
      found = accepts(name, 0, file);
      if (found && kind === '_ENUM_WITH_DEFAULT') found = union(found, accepted({ words: [''] }));
    }
    if (found) return schema(found);
    const type = labelled.get(parser);
    return type ? { type } : undefined;
  }

  // How lines that repeat a key combine, as its parser's source reads: `append` where a line adds to a list or a set,
  // `append-empty-resets` where an empty one also clears it, `last-wins` otherwise. Only a first guess: the running
  // systemd decides (oracle.ts), and this answers for the keys it cannot try. Undefined for an unknown parser.
  function repeat(parser: string, seen = new Set<string>()): string | undefined {
    if (seen.has(parser)) return;
    seen.add(parser);
    // The parsers a macro makes store one value.
    if (source.parsers.has(parser)) return 'last-wins';
    const all = source.functions.get(parser);
    if (!all) return;
    const found = all.find(({ file }) => /^src\/(?:core|shared)\//.test(file)) || all[0];
    const code = found.code();
    const rvalue = found.params[found.params.indexOf('rvalue')] || 'rvalue';
    const calls = [...descendants(code)].filter(node => node.type === 'call_expression' && !logs(node));
    const names = calls.map(callee).filter(Boolean) as string[];
    const appends = names.some(name => APPENDS.test(name));
    // A parser that hands the value to another one combines lines as that one does.
    const handed = [...new Set(names.filter(name => name.startsWith('config_parse_') && name !== parser))];
    if (!appends && handed.length === 1) return repeat(handed[0], seen);
    if (!appends) return 'last-wins';
    // `if (isempty(rvalue)) { … }`: a branch that frees, clears or assigns resets what earlier lines added.
    const resets = calls
      .filter(
        call =>
          callee(call) === 'isempty' && (call.childForFieldName('arguments') as Node).namedChildren[0]?.text === rvalue,
      )
      .map(call => {
        let node = call.parent;
        while (node && node.type !== 'if_statement' && node.type !== 'compound_statement') node = node.parent;
        return node?.type === 'if_statement' ? node.childForFieldName('consequence') : undefined;
      })
      .filter((branch): branch is Node => !!branch)
      .some(branch =>
        [...descendants(branch)].some(
          node =>
            node.type === 'assignment_expression' ||
            (node.type === 'call_expression' && !logs(node) && RESETS.test(callee(node) || '')),
        ),
      );
    return resets ? 'append-empty-resets' : 'append';
  }

  // `used` lists the files the answers so far came from.
  return Object.assign(parserSchema, { used, repeat });
}

export type Reader = Awaited<ReturnType<typeof reader>>;

// A row of a ConfigTableItem array, `{ "Sleep", "AllowSuspend", config_parse_tristate, 0, &x }`: the section, the key,
// the parser and its first argument. A comment may stand before the parser.
const TABLE_ITEM = `(initializer_list . (string_literal) @section . (string_literal) @key . (comment)?
  . (identifier) @parser (#match? @parser "^config_parse_") . (_) @argument)`;

// The rows of the ConfigTableItem arrays of a C file, as the lines of a gperf table: `Sleep.AllowSuspend,
// config_parse_tristate, 0`.
export async function tableItems(text: string): Promise<string> {
  const c = await cParser();
  return matches(c(text), TABLE_ITEM)
    .map(
      ({ section, key, parser, argument }) => `${string(section)}.${string(key)}, ${parser.text}, ${argument.text}\n`,
    )
    .join('');
}
