// Reads what systemd's config parsers accept from their C source: the string tables behind enum parsers, boolean
// spellings and the range checks of numbers. A value is only narrowed when every use of it is understood, so a parser
// that reads it any other way (a time span, a size, a list, a path) stays untyped.
const { Parser } = require('web-tree-sitter');
const { grammar, matches, match, string } = require('../../lib/source.cjs');

// Constants of libc and the kernel's headers, which the tree does not carry.
const EXTERNAL = {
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
const WIDTHS = {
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
const LABELS = {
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

// A C parser that answers at once, for the code a question needs; the grammar loads once, before.
async function cParser() {
  const language = await grammar('c');
  const parser = new Parser();
  parser.setLanguage(language);
  return text => parser.parse(text).rootNode;
}

// The arguments of a macro's use, as text: what lies between its parentheses, split at the commas the grammar found,
// whatever it made of the pieces in between.
function macroArguments(name) {
  const parent = name.parent;
  let list;
  if (parent?.type === 'call_expression') list = parent.childForFieldName('arguments');
  else if (parent?.type === 'function_declarator') list = parent.childForFieldName('parameters');
  else if (parent?.type === 'macro_type_specifier') list = parent;
  else return;
  const groups = [[]];
  const add = node => {
    if (node.type === 'ERROR') node.children.forEach(add);
    else if (node.type === ',') groups.push([]);
    else if (node.isNamed && node.type !== 'comment' && node.id !== name.id) groups.at(-1).push(node);
  };
  list.children.forEach(add);
  const text = list.text;
  return groups
    .filter(group => group.length)
    .map(group => text.slice(group[0].startIndex - list.startIndex, group.at(-1).endIndex - list.startIndex));
}

// The function a declarator declares, under any pointers: its name and its parameters' names.
function declared(declarator) {
  let node = declarator;
  while (node && node.type !== 'function_declarator') node = node.childForFieldName('declarator');
  const name = node?.childForFieldName('declarator');
  if (name?.type !== 'identifier') return;
  const params = node
    .childForFieldName('parameters')
    .namedChildren.filter(param => param.type !== 'comment')
    .map(param => {
      let inner = param.childForFieldName('declarator');
      while (inner && inner.type !== 'identifier') inner = inner.childForFieldName('declarator');
      return inner?.text;
    });
  return { name: name.text, params };
}

// Every definition of a name, by the file that has it.
function index(files, c) {
  const found = { functions: new Map(), parsers: new Map(), lookups: new Map(), tables: new Map(), defines: new Map() };
  const add = (map, name, entry) => map.set(name, [...(map.get(name) || []), entry]);
  for (const [file, text] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (IGNORED.test(file)) continue;
    const root = c(text);
    // Only a one-line value: a macro that continues is code, not a constant.
    for (const { name, value } of matches(root, DEFINE))
      if (!value.text.includes('\n')) add(found.defines, name.text, { file, value: value.text.trim() });
    for (const { macro } of matches(root, MACRO_USE)) {
      const args = macroArguments(macro);
      if (!args?.length) continue;
      const config = macro.text.match(CONFIG_PARSE);
      const lookup = macro.text.match(LOOKUP);
      if (config) add(found.parsers, args[0], { file, kind: config[1] || '', from: args[1] });
      else if (NUMBER_PARSE.test(macro.text))
        add(found.parsers, `config_parse_${args[0]}`, { file, kind: '', from: args[2] });
      else if (lookup)
        add(found.lookups, args[0], { file, kind: lookup[1] || '', extra: args.slice(2).join(', ') || undefined });
    }
    for (const { name } of matches(root, TABLE)) {
      let node = name.parent;
      while (node && node.type !== 'init_declarator') node = node.parent;
      const body = node?.childForFieldName('value');
      if (body?.type === 'initializer_list') add(found.tables, name.text, { file, entries: entries(body) });
    }
    for (const { function: definition, declarator } of matches(root, FUNCTION)) {
      const function_ = declared(declarator);
      if (!function_) continue;
      const source = definition.text;
      let parsed;
      // Parsed again on its own when a question needs it, so that no file's tree is kept.
      const code = () => (parsed ??= match(c(source), FUNCTION).function);
      add(found.functions, function_.name, { file, params: function_.params, code });
    }
    root.tree.delete();
  }
  return found;
}

// The values of a table's initializer, in order, `[KEY] = "value"` read as its value. Rows inside `#if` blocks are
// read too: the grammar wraps the directive in an error and may read the next row as an assignment.
function entries(list) {
  const out = [];
  const add = node => {
    if (node.type === 'ERROR') node.children.forEach(add);
    else if (node.type === 'initializer_pair') out.push(node.childForFieldName('value'));
    else if (node.type === 'assignment_expression') out.push(node.childForFieldName('right'));
    else if (node.isNamed && node.type !== 'comment' && !node.type.startsWith('preproc_')) out.push(node);
  };
  list.children.forEach(add);
  return out.map(node => ({ text: node.text, literal: node.type === 'string_literal' ? string(node) : undefined }));
}

// The definition a use in `file` means: its own, else the only one.
function pick(map, name, file) {
  const all = map.get(name) || [];
  const own = all.filter(entry => entry.file === file);
  const found = own.length ? own : all;
  const distinct = new Set(found.map(({ file, code, ...entry }) => (code ? file : JSON.stringify(entry))));
  if (distinct.size > 1) throw new Error(`Ambiguous definition of ${name}: ${found.map(f => f.file).join(', ')}`);
  return found[0];
}

// A set of accepted values: words, the spellings of false and true, and a range of numbers.
const accepted = (parts = {}) => ({ words: [], booleans: [], integer: undefined, ...parts });
function union(a, b) {
  const bound = (name, choose) =>
    a.integer[name] === undefined || b.integer[name] === undefined
      ? undefined
      : choose(a.integer[name], b.integer[name]);
  let integer = a.integer || b.integer;
  if (a.integer && b.integer) {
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
function* descendants(node) {
  yield node;
  for (const child of node.children) yield* descendants(child);
}

// The name of the function a call calls: `f(…)` or `x->f(…)`.
function callee(call) {
  const function_ = call?.childForFieldName('function');
  if (function_?.type === 'identifier') return function_.text;
  if (function_?.type === 'field_expression') return function_.childForFieldName('field').text;
}
const logs = node => node.type === 'call_expression' && LOGGING.test(callee(node) || '');
// Whether `node` is inside a call to a logging function, below `top`.
function logged(node, top) {
  for (let up = node.parent; up && up.id !== top.id; up = up.parent) if (logs(up)) return true;
  return false;
}

// `a || b || c` as [a, b, c]; parentheses keep a group whole.
function operands(node, operator) {
  if (node.type !== 'binary_expression' || node.childForFieldName('operator').type !== operator) return [node];
  return [
    ...operands(node.childForFieldName('left'), operator),
    ...operands(node.childForFieldName('right'), operator),
  ];
}
// The expression inside `( … )`.
const inner = node =>
  node?.type === 'parenthesized_expression' ? node.namedChildren.find(n => n.type !== 'comment') : node;

// A C integer literal: decimal, octal or hexadecimal, with any suffix. The grammar reads a sign as part of it.
function literal(text) {
  const [, sign, digits] = text.replace(/[uUlL]+$/, '').match(/^([-+]?)(\w+)$/) || [];
  let value;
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
function constant(node) {
  for (const part of descendants(node)) {
    if (part.isNamed ? !BOUND_NODES.has(part.type) : !BOUND_TOKENS.has(part.type)) return false;
    if (part.type === 'number_literal' && literal(part.text) === undefined) return false;
    const called = part.parent?.type === 'call_expression' && part.parent.childForFieldName('function').id === part.id;
    if (part.type === 'identifier' && !called && /^(?:[a-z]|SIGRT)/.test(part.text)) return false;
  }
  return true;
}

async function reader(files) {
  const c = await cParser();
  const source = index(files, c);
  const used = new Set();

  // An expression on its own, as the value of a declaration.
  const expressions = new Map();
  const expression = text => {
    if (!expressions.has(text))
      expressions.set(text, match(c(`int x = ${text};`), '(init_declarator value: (_) @value)')?.value);
    return expressions.get(text);
  };

  // The number of a C expression in `file`, or undefined.
  function evaluate(node, file, depth = 0) {
    if (!node || depth > 5) return;
    if (Object.hasOwn(EXTERNAL, node.text)) return BigInt(EXTERNAL[node.text]);
    const operand = name => evaluate(node.childForFieldName(name), file, depth);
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
        const args = node.childForFieldName('arguments').namedChildren;
        return /^U?INT\d+_C$/.test(callee(node)) && args.length === 1 ? evaluate(args[0], file, depth) : undefined;
      }
      case 'unary_expression': {
        const value = operand('argument');
        const operator = node.childForFieldName('operator').type;
        if (value === undefined) return;
        return { '-': -value, '+': value }[operator];
      }
      case 'binary_expression': {
        const [left, right] = [operand('left'), operand('right')];
        if (left === undefined || right === undefined) return;
        const operator = node.childForFieldName('operator').type;
        if (operator === '/' && !right) return;
        return {
          '+': left + right,
          '-': left - right,
          '*': left * right,
          '/': left / right,
          '<<': left << right,
          '>>': left >> right,
        }[operator];
      }
    }
  }
  function number(node, file) {
    const value = evaluate(node, file);
    if (value === undefined || !Number.isSafeInteger(Number(value)))
      throw new Error(`Unknown bound in ${file}: ${node?.text}`);
    return Number(value);
  }

  function booleans() {
    const found = pick(source.functions, 'parse_boolean');
    const sets = [];
    for (const { condition, value } of found ? matches(found.code(), SPELLINGS) : []) {
      const [subject, ...words] = condition.childForFieldName('arguments').namedChildren;
      if (callee(condition) === 'STRCASE_IN_SET' && subject.text === found.params[0] && /^[01]$/.test(value.text))
        sets.push({ words: words.map(string), value: value.text });
    }
    if (sets.length !== 2) throw new Error('Cannot read the spellings of parse_boolean');
    used.add(found.file);
    const spelled = value => sets.find(set => set.value === value).words;
    return { true: spelled('1'), false: spelled('0') };
  }

  // The strings of `name`, a table of `file`.
  function table(name, file) {
    const found = pick(source.tables, name, file);
    if (!found) throw new Error(`Unknown string table: ${name}`);
    used.add(found.file);
    const words = [];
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
  function lookup(name, kind, extra, file) {
    const found = accepted({ words: table(name, file) });
    if (kind.includes('BOOLEAN')) found.booleans = ['false', 'true'];
    if (kind.includes('FALLBACK')) found.integer = { minimum: 0, maximum: number(expression(extra), file) };
    return found;
  }

  // What `name` accepts in its parameter number `at`, or undefined when some use of it is not understood.
  function accepts(name, at, file, seen = new Set()) {
    if (Object.hasOwn(WIDTHS, name)) return accepted({ integer: { ...WIDTHS[name] } });
    const made = name.match(/^(\w+)_from_string$/)?.[1];
    const generated = made && pick(source.lookups, made, file);
    if (generated) {
      used.add(generated.file);
      return lookup(`${made}_table`, generated.kind, generated.extra, generated.file);
    }
    const found = pick(source.functions, name, file);
    const param = found?.params[at];
    if (!param || seen.has(name)) return;
    used.add(found.file);
    return body(found.code(), param, found.file, new Set([...seen, name]));
  }

  // The bounds a validator such as `nice_is_valid` puts on its argument: `return n >= PRIO_MIN && n < PRIO_MAX;`.
  function validator(check, file) {
    const found = check && pick(source.functions, check, file);
    const statements = found
      ?.code()
      .childForFieldName('body')
      .namedChildren.filter(n => n.type !== 'comment');
    const returned =
      statements?.length === 1 && statements[0].type === 'return_statement' && statements[0].namedChild(0);
    if (!returned) return;
    used.add(found.file);
    const out = [];
    for (const part of operands(returned, '&&')) {
      const operator = part.type === 'binary_expression' && part.childForFieldName('operator').type;
      const limit = operator && part.childForFieldName('right');
      const known =
        /^[<>]=?$/.test(operator) &&
        part.childForFieldName('left').text === found.params[0] &&
        /^(identifier|number_literal)$/.test(limit.type);
      if (!known) throw new Error(`Unknown condition of ${check}: ${returned.text}`);
      out.push([operator, number(limit, found.file)]);
    }
    return out;
  }

  // The bounds the conditions that reject `variable` leave it, in the function `code`.
  function range(code, variable, file) {
    const out = {};
    const narrow = (side, value) => {
      const choose = side === 'minimum' ? Math.max : Math.min;
      out[side] = out[side] === undefined ? value : choose(out[side], value);
    };
    const top = code.childForFieldName('body');
    const all = [...descendants(top)].filter(node => !logged(node, top));
    // Where the parser branches on the key, a nested condition, or an `else if`, may hold for one key only.
    const branches = all.some(
      node =>
        node.type === 'switch_statement' ||
        (/^(field_)?identifier$/.test(node.type) && /^(lvalue|ltype)$/.test(node.text)),
    );
    const nested = node => {
      for (let up = node.parent; up.id !== top.id; up = up.parent)
        if (/^(compound_statement|initializer_list|field_declaration_list)$/.test(up.type)) return true;
      return false;
    };
    for (const statement of all) {
      if (statement.type !== 'if_statement') continue;
      if (branches && (nested(statement) || statement.parent.type === 'else_clause')) continue;
      // Only a condition that gives up bounds the value: one that returns an error, or logs and returns.
      const block = [...descendants(statement.childForFieldName('consequence'))];
      const logging = block.find(logs);
      const gives = block.some(node => {
        if (node.type !== 'return_statement') return false;
        const value = node.namedChild(0);
        return (
          (value && (logs(value) || value.text.startsWith('-E'))) || (logging && node.startIndex > logging.startIndex)
        );
      });
      if (!gives) continue;
      for (const term of operands(inner(statement.childForFieldName('condition')), '||')) {
        const operator = term.type === 'binary_expression' && term.childForFieldName('operator').type;
        const bound = operator && term.childForFieldName('right');
        if (/^[<>]=?$/.test(operator) && term.childForFieldName('left').text === variable && constant(bound)) {
          const value = number(bound, file);
          // Rejecting `< 5` leaves at least 5.
          if (operator === '<') narrow('minimum', value);
          if (operator === '<=') narrow('minimum', value + 1);
          if (operator === '>') narrow('maximum', value);
          if (operator === '>=') narrow('maximum', value - 1);
        }
        // `!nice_is_valid(n)` rejects what the validator does not accept.
        const call =
          term.type === 'unary_expression' &&
          term.childForFieldName('operator').type === '!' &&
          term.childForFieldName('argument');
        const args = call?.type === 'call_expression' && call.childForFieldName('arguments').namedChildren;
        const check =
          args?.length === 1 && args[0].text === variable && callee(call)?.match(/_is_valid$/) && callee(call);
        for (const [limit, value] of (check && validator(check, file)) || []) {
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
  function use(code, param, call, file, seen) {
    const name = callee(call);
    const nodes = call.childForFieldName('arguments').namedChildren.filter(n => n.type !== 'comment');
    const args = nodes.map(n => n.text);
    const at = args.indexOf(param);
    if (!name || at < 0) return;
    const others = nodes.filter((_, i) => i !== at);
    const literals = others.every(other => other.type === 'string_literal');
    if (name === 'isempty') return accepted({ words: [''] });
    if (/^(streq|STR_IN_SET|STRCASE_IN_SET|strcaseeq)$/.test(name))
      return literals ? accepted({ words: others.map(string) }) : undefined;
    if (name === 'parse_boolean') {
      // `parse_boolean(v) == 0` only tests for false.
      const parent = call.parent;
      const compared =
        parent?.type === 'binary_expression' &&
        parent.childForFieldName('left').id === call.id &&
        parent.childForFieldName('operator').type === '==' &&
        parent.childForFieldName('right').text === '0';
      return accepted({ booleans: compared ? ['false'] : ['false', 'true'] });
    }
    const variable = args[at + 1]?.replace(/^&\s*/, '');
    // `safe_atou_bounded(s, min, max, &v)` and `config_parse_uint32_bounded(…, rvalue, min, max, …)`
    if (/^(?:safe_atou|config_parse_\w+)_bounded$/.test(name))
      return accepted({ integer: { minimum: number(nodes[at + 1], file), maximum: number(nodes[at + 2], file) } });
    if (Object.hasOwn(WIDTHS, name)) return accepted({ integer: { ...WIDTHS[name], ...range(code, variable, file) } });
    const direct = name.match(/^string_table_lookup_from_string(_with_boolean|_fallback)?$/);
    if (direct) return lookup(args[0], (direct[1] || '').toUpperCase(), args[3], file);
    const found = accepts(name, at, file, seen);
    if (found?.integer && args[at + 1]?.startsWith('&'))
      return { ...found, integer: { ...found.integer, ...range(code, variable, file) } };
    return found;
  }

  // What the function `code` makes of its parameter `param`, from every use of it but logging's.
  function body(code, param, file, seen) {
    const top = code.childForFieldName('body');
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

  function schema({ words, booleans: states, integer }) {
    const number = integer && { type: 'integer', ...integer };
    const spellings = states.length ? booleans() : {};
    if (!words.length && !number && states.length === 2) return { type: 'boolean' };
    const values = [
      ...new Set([...states.map(state => state === 'true'), ...words, ...states.flatMap(s => spellings[s])]),
    ];
    if (!values.length) return number;
    return number ? { anyOf: [number, { enum: values }] } : { enum: values };
  }

  // Two programs may have a parser of the same name: the value is narrowed only where both can be read.
  function handwritten(parser) {
    const all = source.functions.get(parser);
    if (!all) throw new Error(`Unknown parser: ${parser}`);
    const found = all.map(({ file, params }) => accepts(parser, params.indexOf('rvalue'), file));
    return found.every(Boolean) ? found.reduce(union) : undefined;
  }

  // Parser to the type systemd itself gives it: `{ config_parse_bool, "BOOLEAN" }` rows in unit_dump_config_items().
  function labels() {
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
  function parserSchema(parser) {
    const defined = pick(source.parsers, parser);
    let found;
    if (!defined) found = handwritten(parser);
    else {
      const { kind, from, file } = defined;
      used.add(file);
      // A list of words in one string.
      if (kind === '_ENUMV') return { type: 'string' };
      const name = kind === '_ENUM' || kind === '_ENUM_WITH_DEFAULT' ? `${from}_from_string` : from;
      if (kind.startsWith('_ENUM') && !pick(source.lookups, from, file) && !pick(source.functions, name, file))
        throw new Error(`Unknown enum of ${parser}: ${name}`);
      found = accepts(name, 0, file);
      if (found && kind === '_ENUM_WITH_DEFAULT') found = union(found, accepted({ words: [''] }));
    }
    if (found) return schema(found);
    const type = labelled.get(parser);
    return type && { type };
  }
  // How lines that repeat a key combine, as its parser's source reads: `append` where a line adds to a list or a set,
  // `append-empty-resets` where an empty one also clears it, `last-wins` otherwise. Only a first guess: the running
  // systemd decides (oracle.cjs), and this answers for the keys it cannot try. Undefined for an unknown parser.
  function repeat(parser, seen = new Set()) {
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
    const names = calls.map(callee).filter(Boolean);
    const appends = names.some(name => APPENDS.test(name));
    // A parser that hands the value to another one combines lines as that one does.
    const handed = [...new Set(names.filter(name => name.startsWith('config_parse_') && name !== parser))];
    if (!appends && handed.length === 1) return repeat(handed[0], seen);
    if (!appends) return 'last-wins';
    // `if (isempty(rvalue)) { … }`: a branch that frees, clears or assigns resets what earlier lines added.
    const resets = calls
      .filter(
        call => callee(call) === 'isempty' && call.childForFieldName('arguments').namedChildren[0]?.text === rvalue,
      )
      .map(call => {
        let node = call.parent;
        while (node && node.type !== 'if_statement' && node.type !== 'compound_statement') node = node.parent;
        return node?.type === 'if_statement' ? node.childForFieldName('consequence') : undefined;
      })
      .filter(Boolean)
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

// Calls that add one more item to what earlier lines stored.
const APPENDS =
  /^(?:strv_(?:extend|push|consume|env_merge|env_replace)\w*|(?:ordered_)?(?:set|hashmap)_(?:ensure_)?(?:put|consume)\w*|LIST_(?:APPEND|PREPEND|INSERT_AFTER)|GREEDY_REALLOC\w*|\w+_append\w*|cpu_set_add\w*|bitmap_set|unit_add_(?:two_)?dependenc\w*|set_merge)$/;
// Calls that drop what earlier lines stored.
const RESETS = /free|clear|reset|_done$|unset|_zero|empty/;

// A row of a ConfigTableItem array, `{ "Sleep", "AllowSuspend", config_parse_tristate, 0, &x }`: the section, the key,
// the parser and its first argument. A comment may stand before the parser.
const TABLE_ITEM = `(initializer_list . (string_literal) @section . (string_literal) @key . (comment)?
  . (identifier) @parser (#match? @parser "^config_parse_") . (_) @argument)`;

// The rows of the ConfigTableItem arrays of a C file, as the lines of a gperf table: `Sleep.AllowSuspend,
// config_parse_tristate, 0`.
async function tableItems(source) {
  const c = await cParser();
  return matches(c(source), TABLE_ITEM)
    .map(
      ({ section, key, parser, argument }) => `${string(section)}.${string(key)}, ${parser.text}, ${argument.text}\n`,
    )
    .join('');
}

module.exports = { reader, tableItems };
