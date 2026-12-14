// Reads what systemd's config parsers accept from their C source: the string tables behind enum parsers, boolean
// spellings and the range checks of numbers. A value is only narrowed when every use of it is understood, so a parser
// that reads it any other way (a time span, a size, a list, a path) stays untyped.
const { evaluate, uncomment, closing, split } = require('../sysctl/ctl-table.cjs');

// Constants of libc and the kernel's headers, which the tree does not carry.
const EXTERNAL = {
  PRIO_MIN: '-20',
  PRIO_MAX: '20',
  OOM_SCORE_ADJ_MIN: '-1000',
  OOM_SCORE_ADJ_MAX: '1000',
  LOG_DEBUG: '7',
  'LOG_FAC(~0)': '127',
  UINT8_MAX: '255',
  UINT16_MAX: '65535',
  UINT32_MAX: '4294967295',
  INT32_MAX: '2147483647',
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

const DEFINITION = /^[A-Za-z_][\w \t*]*?[ \t*\n](\w+)\s*\(([^;{}()]*(?:\([^()]*\)[^;{}()]*)*)\)\s*(?:_\w+_\s*)?\{/gm;
const CONFIG_PARSE =
  /^(?:static )?DEFINE_(?:CONFIG_PARSE(_ENUM_FULL|_ENUM_WITH_DEFAULT|_ENUMV|_ENUM|_PTR)?|SETTER)\(\s*(\w+)\s*,\s*(\w+)/gm;
// `DEFINE_PARSER(uint8, uint8_t, safe_atou8)` makes config_parse_uint8.
const NUMBER_PARSE = /^DEFINE_PARSER\(\s*(\w+)\s*,[^,]+,\s*(\w+)/gm;
const LOOKUP =
  /^DEFINE_(?:PRIVATE_)?STRING_TABLE_LOOKUP(_FROM_STRING)?(_WITH_BOOLEAN|_WITH_FALLBACK|_FROM_STRING_FALLBACK|_FALLBACK)?\(\s*(\w+)\s*,[^,)]+(?:,\s*([^;\n]+?))?\s*\)\s*;/gm;
const TABLE = /\b(\w+)_table\s*\[[^\]]*\]\s*=\s*\{/g;
// Tests, fuzzers and the boot loader define names of their own.
const IGNORED = /^src\/(?:test|fuzz|boot)\/|\/(?:test|fuzz)-[^/]*$/;

// Every definition of a name, by the file that has it.
function index(files) {
  const found = { functions: new Map(), parsers: new Map(), lookups: new Map(), tables: new Map(), defines: new Map() };
  const add = (map, name, entry) => map.set(name, [...(map.get(name) || []), entry]);
  for (const [file, raw] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (IGNORED.test(file)) continue;
    const source = uncomment(raw);
    for (const [, name, value] of source.matchAll(/^[ \t]*#[ \t]*define[ \t]+(\w+)[ \t]+([^\n\\]+)$/gm))
      add(found.defines, name, { file, value: value.trim() });
    for (const [, kind = '', name, from] of source.matchAll(CONFIG_PARSE))
      add(found.parsers, name, { file, kind, from });
    for (const [, type, from] of source.matchAll(NUMBER_PARSE))
      add(found.parsers, `config_parse_${type}`, { file, kind: '', from });
    for (const [, , kind = '', name, extra] of source.matchAll(LOOKUP)) add(found.lookups, name, { file, kind, extra });
    for (const match of source.matchAll(TABLE)) {
      const open = match.index + match[0].length - 1;
      add(found.tables, `${match[1]}_table`, { file, body: source.slice(open + 1, closing(source, open)) });
    }
    for (const match of source.matchAll(DEFINITION)) {
      const open = match.index + match[0].length - 1;
      const params = split(match[2]).map(param => param.match(/(\w+)\s*(?:\[\s*\])?$/)?.[1]);
      add(found.functions, match[1], { file, params, code: () => source.slice(open, closing(source, open) + 1) });
    }
  }
  return found;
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

function reader(files) {
  const source = index(files);
  const used = new Set();

  // The number of a C expression in `file`.
  function number(expression, file) {
    if (Object.hasOwn(EXTERNAL, expression)) return Number(EXTERNAL[expression]);
    const lookup = name => EXTERNAL[name] ?? pick(source.defines, name, file)?.value;
    const value = evaluate(expression.replace(/\bU?INT\d+_C\s*\(\s*(\w+)\s*\)/g, '$1'), name =>
      lookup(name)?.replace(/\bU?INT\d+_C\s*\(\s*(\w+)\s*\)/g, '$1'),
    );
    if (value === undefined) throw new Error(`Unknown bound in ${file}: ${expression}`);
    return value;
  }

  function booleans() {
    const found = pick(source.functions, 'parse_boolean');
    const sets = [
      ...(found?.code().matchAll(/STRCASE_IN_SET\s*\(\s*v\s*,([^)]*)\)\s*\)\s*return\s+([01])\s*;/g) || []),
    ];
    if (sets.length !== 2) throw new Error('Cannot read the spellings of parse_boolean');
    used.add(found.file);
    const spelled = value => split(sets.find(set => set[2] === value)[1]).map(word => JSON.parse(word));
    return { true: spelled('1'), false: spelled('0') };
  }

  // The strings of `name`, a table of `file`.
  function table(name, file) {
    const found = pick(source.tables, name, file);
    if (!found) throw new Error(`Unknown string table: ${name}`);
    used.add(found.file);
    const words = [];
    for (const entry of split(found.body.replace(/^[ \t]*#.*$/gm, ''))) {
      const value = entry.replace(/^\[[^\]]*\]\s*=\s*/, '');
      if (value === 'NULL') continue;
      const literal = /^"(?:\\.|[^"\\])*"$/.test(value) ? value : pick(source.defines, value, found.file)?.value;
      if (!/^"(?:\\.|[^"\\])*"$/.test(literal || '')) throw new Error(`Unknown entry of ${name}: ${entry}`);
      words.push(JSON.parse(literal));
    }
    return words;
  }

  // A table lookup: `kind` is the suffix of its macro, `extra` the fallback's largest number.
  function lookup(name, kind, extra, file) {
    const found = accepted({ words: table(name, file) });
    if (kind.includes('BOOLEAN')) found.booleans = ['false', 'true'];
    if (kind.includes('FALLBACK')) found.integer = { minimum: 0, maximum: number(extra, file) };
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

  // The bounds the conditions that reject `variable` leave it.
  function range(code, variable, file) {
    const out = {};
    const narrow = (side, value) => {
      const choose = side === 'minimum' ? Math.max : Math.min;
      out[side] = out[side] === undefined ? value : choose(out[side], value);
    };
    const escaped = variable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const comparison = new RegExp(`^${escaped}\\s*(<=|>=|<|>)\\s*([\\w()+\\- ]+)$`);
    const validator = new RegExp(`^!\\s*(\\w+_is_valid)\\s*\\(\\s*${escaped}\\s*\\)$`);
    // Where the parser branches on the key, a nested condition, or an `else if`, may hold for one key only.
    const branches = /\b(?:lvalue|ltype|switch)\b/.test(code);
    for (const match of code.matchAll(/\bif\s*\(/g)) {
      const before = code.slice(0, match.index);
      if (branches && (before.split('{').length - before.split('}').length > 1 || /\belse\s*$/.test(before))) continue;
      const open = match.index + match[0].length - 1;
      const end = closing(code, open);
      const rest = code.slice(end + 1).trimStart();
      const block = rest.startsWith('{') ? rest.slice(0, closing(rest, 0) + 1) : rest.slice(0, rest.indexOf(';') + 1);
      // Only a condition that gives up bounds the value.
      if (!/\breturn\s+(?:LOG|-E)|\bLOG\b[\s\S]*\breturn\b/.test(block)) continue;
      for (const term of code.slice(open + 1, end).split('||')) {
        const [, operator, bound] = term.trim().match(comparison) || [];
        // A variable, or libc's real-time signals, is only known at run time.
        if (operator && !/\b(?:SIGRT\w+|[a-z]\w*)\b(?!\s*\()/.test(bound)) {
          const value = number(bound.trim(), file);
          // Rejecting `< 5` leaves at least 5.
          if (operator === '<') narrow('minimum', value);
          if (operator === '<=') narrow('minimum', value + 1);
          if (operator === '>') narrow('maximum', value);
          if (operator === '>=') narrow('maximum', value - 1);
        }
        const check = term.trim().match(validator)?.[1];
        const found = check && pick(source.functions, check, file);
        const condition = found?.code().match(/^\{\s*return\s+([^;]+);\s*\}$/)?.[1];
        if (!condition) continue;
        used.add(found.file);
        for (const part of condition.split('&&')) {
          const [, inner, limit] = part.trim().match(new RegExp(`^${found.params[0]}\\s*(<=|>=|<|>)\\s*(\\w+)$`)) || [];
          if (!inner) throw new Error(`Unknown condition of ${check}: ${condition}`);
          const value = number(limit, found.file);
          if (inner === '<') narrow('maximum', value - 1);
          if (inner === '<=') narrow('maximum', value);
          if (inner === '>') narrow('minimum', value + 1);
          if (inner === '>=') narrow('minimum', value);
        }
      }
    }
    return out;
  }

  // The innermost call around `at`: its name and arguments.
  function call(code, at) {
    let depth = 0;
    for (let i = at - 1; i >= 0; i--) {
      if (code[i] === ')') depth++;
      else if (code[i] === '(' && !depth--) {
        const name = code.slice(0, i).match(/(\w+)\s*$/)?.[1];
        const end = closing(code, i);
        return name && { name, args: split(code.slice(i + 1, end)), end };
      }
    }
  }

  // What one call makes of the parameter, or undefined when it is not understood.
  function use(code, param, { name, args, end }, file, seen) {
    const at = args.indexOf(param);
    if (at < 0) return;
    const others = args.filter((_, i) => i !== at);
    const literals = others.every(other => /^"(?:\\.|[^"\\])*"$/.test(other));
    if (name === 'isempty') return accepted({ words: [''] });
    if (/^(streq|STR_IN_SET|STRCASE_IN_SET|strcaseeq)$/.test(name))
      return literals ? accepted({ words: others.map(word => JSON.parse(word)) }) : undefined;
    if (name === 'parse_boolean')
      return accepted({ booleans: /^\s*==\s*0\b/.test(code.slice(end + 1)) ? ['false'] : ['false', 'true'] });
    const variable = args[at + 1]?.replace(/^&\s*/, '');
    // `safe_atou_bounded(s, min, max, &v)` and `config_parse_uint32_bounded(…, rvalue, min, max, …)`
    if (/^(?:safe_atou|config_parse_\w+)_bounded$/.test(name))
      return accepted({ integer: { minimum: number(args[at + 1], file), maximum: number(args[at + 2], file) } });
    if (Object.hasOwn(WIDTHS, name)) return accepted({ integer: { ...WIDTHS[name], ...range(code, variable, file) } });
    const direct = name.match(/^string_table_lookup_from_string(_with_boolean|_fallback)?$/);
    if (direct) return lookup(args[0], (direct[1] || '').toUpperCase(), args[3], file);
    const found = accepts(name, at, file, seen);
    if (found?.integer && args[at + 1]?.startsWith('&'))
      return { ...found, integer: { ...found.integer, ...range(code, variable, file) } };
    return found;
  }

  function body(text, param, file, seen) {
    // Logging reads a value without accepting it.
    let code = text.replace(/^[ \t]*#(?:[^\n]*\\\n)*[^\n]*/gm, '');
    for (
      let match;
      (match = /\b(?:log_(?:syntax|oom|warning|error|debug|notice|info|full|unit)\w*|assert\w*)\s*\(/.exec(code));
    ) {
      const end = closing(code, match.index + match[0].length - 1);
      code = `${code.slice(0, match.index)}LOG${code.slice(end + 1)}`;
    }
    const blanked = code.replace(/"(?:\\.|[^"\\\n])*"/g, literal => ' '.repeat(literal.length));
    let out = accepted();
    for (const match of blanked.matchAll(new RegExp(`(?<![.\\w]|->)${param}\\b`, 'g'))) {
      const around = call(code, match.index);
      const found = around && use(code, param, around, file, seen);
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

  // Parser to the type systemd itself gives it.
  function labels() {
    const found = source.functions.get('unit_dump_config_items')?.[0];
    if (!found) return new Map();
    used.add(found.file);
    const entries = [...found.code().matchAll(/\{\s*(config_parse_\w+),\s*"([^"]*)"\s*\}/g)];
    return new Map(
      entries.map(([, parser, label]) => {
        if (!Object.hasOwn(LABELS, label)) throw new Error(`Unknown label of ${parser}: ${label}`);
        return [parser, LABELS[label]];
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
  // `used` lists the files the answers so far came from.
  return Object.assign(parserSchema, { used });
}

module.exports = { reader };
