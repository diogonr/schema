// Reads the `struct ctl_table` entries of the kernel's C source: every /proc/sys key with its type, range and mode.
// This is pattern matching, not a C parser: what it cannot resolve is left out of the schema, never guessed.

// Tables registered under a path built at run time, one per network device.
const PER_DEVICE = {
  devinet_sysctl: ['net/ipv4/conf/*'],
  addrconf_sysctl: ['net/ipv6/conf/*'],
  neigh_sysctl_template: ['net/ipv4/neigh/*', 'net/ipv6/neigh/*'],
  mpls_dev_table: ['net/mpls/conf/*'],
};
// Templates that one file copies and another registers.
const ELSEWHERE = {
  ipv6_icmp_table_template: ['net/ipv6/icmp'],
  ipv6_route_table_template: ['net/ipv6/route'],
};

const CONSTANTS = {
  SYSCTL_ZERO: 0,
  SYSCTL_ONE: 1,
  SYSCTL_TWO: 2,
  SYSCTL_THREE: 3,
  SYSCTL_FOUR: 4,
  SYSCTL_ONE_HUNDRED: 100,
  SYSCTL_TWO_HUNDRED: 200,
  SYSCTL_ONE_THOUSAND: 1000,
  SYSCTL_THREE_THOUSAND: 3000,
  SYSCTL_INT_MAX: 2147483647,
  SYSCTL_MAXOLDUID: 65535,
  SYSCTL_NEG_ONE: -1,
  SYSCTL_LONG_ZERO: 0,
  SYSCTL_LONG_ONE: 1,
  INT_MAX: 2147483647,
  INT_MIN: -2147483648,
  UINT_MAX: 4294967295,
  U8_MAX: 255,
  U16_MAX: 65535,
  USHRT_MAX: 65535,
};

// Comments blanked, string literals kept.
const uncomment = source =>
  source.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (_, literal) => literal || ' ',
  );

// The index of the brace or parenthesis that closes the one at `open`, or -1.
function closing(text, open) {
  const [a, b] = text[open] === '{' ? ['{', '}'] : ['(', ')'];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '"') for (i++; i < text.length && text[i] !== '"'; i++) text[i] === '\\' && i++;
    else if (text[i] === a) depth++;
    else if (text[i] === b && !--depth) return i;
  }
  return -1;
}

// Splits at the commas that are not inside brackets or a string.
function split(text) {
  const parts = [];
  let depth = 0,
    start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') for (i++; i < text.length && text[i] !== '"'; i++) text[i] === '\\' && i++;
    else if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth--;
    else if (c === ',' && !depth) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

// Expands the macros that stand for table entries, such as `UCOUNT_ENTRY("max_user_namespaces")`.
function expand(source) {
  const macros = new Map();
  for (const [, name, params, body] of source.matchAll(
    /^[ \t]*#[ \t]*define[ \t]+(\w+)\(([^)]*)\)((?:[^\n]*\\\n)*[^\n]*)/gm,
  ))
    macros.set(name, { params: split(params), body: body.replace(/\\\n/g, '\n') });
  // A macro is an entry's when it sets .procname, itself or through another one.
  const entries = new Set([...macros].filter(([, m]) => m.body.includes('.procname')).map(([name]) => name));
  for (let grown = true; grown; ) {
    grown = false;
    for (const [name, { body }] of macros) {
      if (entries.has(name) || ![...entries].some(other => new RegExp(`\\b${other}\\s*\\(`).test(body))) continue;
      entries.add(name);
      grown = true;
    }
  }
  let out = source.replace(/^[ \t]*#(?:[^\n]*\\\n)*[^\n]*/gm, '');
  for (let pass = 0; pass < 4 && entries.size; pass++) {
    const call = new RegExp(`\\b(${[...entries].join('|')})\\s*\\(`, 'g');
    let next = '',
      last = 0;
    for (let match = call.exec(out); match; match = call.exec(out)) {
      const open = match.index + match[0].length - 1;
      const end = closing(out, open);
      if (end < 0) break;
      const { params, body } = macros.get(match[1]);
      const args = split(out.slice(open + 1, end));
      const substituted = params.length
        ? body.replace(new RegExp(`(?<![.\\w])(?:${params.join('|')})\\b`, 'g'), p => args[params.indexOf(p)] ?? p)
        : body;
      next += out.slice(last, match.index) + substituted.replace(/\s*##\s*/g, '');
      last = call.lastIndex = end + 1;
    }
    if (!last) break;
    out = next + out.slice(last);
  }
  return out;
}

// The entries of a file, each with the name of the table that declares it and its fields.
function entries(source) {
  const tables = [
    ...source.matchAll(
      /\bstruct\s+ctl_table\s+(\w+)\s*\[[^\]]*\]\s*(?:\w+\s+)?=\s*\{|\}\s*(\w+)\s+(?:__\w+\s+)?=\s*\{/g,
    ),
  ].map(match => ({ name: match[1] || match[2], start: match.index }));
  const found = [];
  for (const match of source.matchAll(/\.procname\s*=/g)) {
    let open = match.index,
      depth = 0;
    for (; open >= 0; open--) {
      if (source[open] === '}') depth++;
      else if (source[open] === '{' && !depth--) break;
    }
    const end = open < 0 ? -1 : closing(source, open);
    if (end < 0) continue;
    const fields = {};
    for (const part of split(source.slice(open + 1, end))) {
      const field = part.match(/^\.(\w+)\s*=\s*([\s\S]*)$/);
      if (field) fields[field[1]] = field[2].trim();
    }
    const name = fields.procname?.match(/^"([^"]+)"$/)?.[1];
    const table = tables.findLast(table => table.start < open)?.name;
    if (name && table) found.push({ name, table, fields });
  }
  return found;
}

// The directories each table of a file is registered under.
function paths(source, tables, defines) {
  const registered = new Map();
  const all = new Set();
  const alias = variable => {
    const seen = new Set();
    while (variable && !tables.has(variable) && !seen.has(variable)) {
      seen.add(variable);
      const from = source.match(new RegExp(`\\b${variable}\\s*=\\s*(?:kmemdup\\w*\\(\\s*)?&?(\\w+)\\s*[,;[]`));
      const copy = source.match(new RegExp(`\\bmemcpy\\(\\s*${variable}\\s*,\\s*&?(\\w+)`));
      variable = from?.[1] || copy?.[1];
    }
    return tables.has(variable) ? variable : undefined;
  };
  for (const match of source.matchAll(/\b(?:__)?register_(?:net_)?sysctl(?:_table|_sz|_init)?\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const args = split(source.slice(open + 1, closing(source, open)));
    const at = args.findIndex(arg => /^"[^"]*"$/.test(arg) || /^"/.test(defines(arg) || ''));
    if (at < 0) continue;
    const path = (args[at].startsWith('"') ? args[at] : defines(args[at])).slice(1, -1);
    if (path.includes('%')) continue;
    all.add(path);
    const table = alias(args[at + 1]?.match(/^&?(\w+)/)?.[1]);
    if (table) registered.set(table, [...new Set([...(registered.get(table) || []), path])]);
  }
  // A file with one path registers its other tables there, through a variable this does not follow.
  for (const table of tables) {
    const fixed = PER_DEVICE[table] || ELSEWHERE[table];
    if (fixed) registered.set(table, fixed);
    else if (!registered.has(table) && all.size === 1) registered.set(table, [...all]);
  }
  return registered;
}

// The last two parse one number with their own code: debug flags and RDMA counters.
const INTEGER = /^(?:proc_do(?:u8|uint|ulong|int)vec\w*|proc_do_rointvec|proc_dodebug|svcrdma_counter_handler)$/;
const TEXT = /^proc_do(?:string|_uts_string|_large_bitmap|_uuid)$/;
const DELEGATE = /\b((?:\w+_)?(?:proc|sysctl)_\w+|\w+_handler|\w+_sysctl\w*)\s*\(/g;

// What a handler reads and writes: { type, handler: the generic one it ends in, extra: the range it sets itself }.
function classify(name, body, seen = new Set()) {
  if (!name || seen.has(name)) return;
  seen.add(name);
  if (name === 'proc_dobool' || name === 'proc_do_static_key') return { type: 'boolean', handler: name };
  if (TEXT.test(name)) return { type: 'string', handler: name };
  if (INTEGER.test(name)) return { type: 'integer', handler: name };
  const code = body(name);
  if (!code) return;
  if (/\bproc_dostring\s*\(/.test(code)) return { type: 'string', handler: 'proc_dostring' };
  for (const [, called] of code.matchAll(DELEGATE)) {
    const found = classify(called, body, seen);
    if (!found) continue;
    // A table built here has its own limits; a copy of the entry keeps those it does not replace.
    const built = /\bstruct\s+ctl_table\s+\w+\s*=\s*\{/.test(code);
    const copied = /\bstruct\s+ctl_table\s+\w+\s*[;,=]|\b\w+\s*=\s*\*\s*(?:table|ctl)\b/.test(code);
    if (built || copied) {
      const own = field => {
        const value = code.match(new RegExp(`\\.${field}\\s*=\\s*([^,;\\n}]+)`))?.[1];
        // `copy.extra1 = copy.extra2` narrows the limits while running.
        return /\.extra[12]\b/.test(value || '') ? undefined : value;
      };
      return { ...found, extra: found.extra || { extra1: own('extra1'), extra2: own('extra2'), built } };
    }
    return found;
  }
}

// The number a C expression stands for, or undefined. Only digits and operators are ever evaluated.
function evaluate(expression, lookup, depth = 0) {
  if (!expression || depth > 5) return;
  const value = expression.trim().replace(/^\(\s*(?:void|unsigned\s+\w+|int|long)\s*\*?\s*\)\s*/, '');
  const fixed = value.match(/^&\s*sysctl_(?:long_)?vals\[(\d+)\]$/);
  if (fixed) return Object.values(CONSTANTS)[Number(fixed[1])];
  let unknown = false;
  const numbers = value
    .replace(/^&\s*/, '')
    .replace(/\b(0x[\da-f]+|\d+)[ul]*\b/gi, (_, n) => String(Number(n)))
    .replace(/\b[A-Za-z_]\w*\b/g, word => {
      const known = Object.hasOwn(CONSTANTS, word) ? CONSTANTS[word] : evaluate(lookup(word), lookup, depth + 1);
      if (known === undefined) unknown = true;
      return `(${known})`;
    });
  if (unknown || !/^[\d\s()+\-*/<>]+$/.test(numbers)) return;
  try {
    const result = Math.trunc(new Function(`return (${numbers});`)());
    return Number.isSafeInteger(result) ? result : undefined;
  } catch {}
}

const C_TYPE = /^(?:int|long|short|char|unsigned|u?\d+|u(?:8|16|32|64))$/;

const literalMode = mode => (/^0[0-7]{3}$/.test(mode || '') ? Number.parseInt(mode, 8) : undefined);

// The limits of an integer entry.
function range({ handler, extra }, fields, lookup) {
  // Jiffies and millisecond handlers compare in another unit than the one written.
  if (/jiffies/.test(handler)) return {};
  const out = {};
  if (/u8vec/.test(handler)) Object.assign(out, { minimum: 0, maximum: 255 });
  else if (/uintvec|ulongvec/.test(handler)) out.minimum = 0;
  if (extra || /_minmax/.test(handler)) {
    const limit = field => (extra?.built ? extra[field] : (extra?.[field] ?? fields[field]));
    const minimum = evaluate(limit('extra1'), lookup);
    const maximum = evaluate(limit('extra2'), lookup);
    if (minimum !== undefined) out.minimum = minimum;
    if (maximum !== undefined) out.maximum = maximum;
  }
  if (out.minimum > out.maximum) return {};
  return out;
}

// `files` maps a path in the kernel tree to its source. Returns a Map of key, `*` standing for a device, to
// { type, minimum, maximum, readOnly, file }.
function read(files) {
  const sources = Object.entries(files)
    .filter(([file]) => !/(^|\/)(tests?\/|test[_-])|_test\.c$/.test(file))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([file, source]) => [file, uncomment(source)]);
  const globalDefines = new Map();
  // The arrays each file declares, those of the headers under ''.
  const arrays = new Map([['', new Set()]]);
  for (const [file, source] of sources) {
    for (const [, name, value] of source.matchAll(/^[ \t]*#[ \t]*define[ \t]+(\w+)[ \t]+([^\n\\]+)$/gm))
      if (file.startsWith('include/') && !globalDefines.has(name)) globalDefines.set(name, value.trim());
    const scope = file.startsWith('include/') ? '' : file;
    if (!arrays.has(scope)) arrays.set(scope, new Set());
    for (const [, name] of source.matchAll(
      /\b(?:int|long|u8|u16|u32|unsigned)\s+(?:__\w+\s+)?(\w+)\s*\[\s*(?!1\s*\])[^\]]*\]/g,
    ))
      if (!C_TYPE.test(name)) arrays.get(scope).add(name);
  }
  const functions = new Map();
  const define = /^[A-Za-z_][\w \t*]*?[ \t*\n](\w+)\s*\([^;{}()]*(?:\([^()]*\)[^;{}()]*)*\)\s*\{/gm;
  for (const [file, source] of sources) {
    if (file.startsWith('include/')) continue;
    for (const match of source.matchAll(define)) {
      const open = match.index + match[0].length - 1;
      const found = { file, code: () => source.slice(open, closing(source, open) + 1) };
      functions.set(match[1], [...(functions.get(match[1]) || []), found]);
    }
  }

  const keys = new Map();
  for (const [file, source] of sources) {
    if (!source.includes('ctl_table') || file.startsWith('include/')) continue;
    const local = new Map(
      [...source.matchAll(/^[ \t]*#[ \t]*define[ \t]+(\w+)[ \t]+([^\n\\]+)$/gm)].map(m => [m[1], m[2].trim()]),
    );
    const defines = name => local.get(name) || globalDefines.get(name);
    const lookup = name =>
      defines(name) ||
      source.match(
        new RegExp(
          `\\b(?:int|long|u8|u16|u32|uint)\\s+(?:__\\w+\\s+)?${name}(?:\\s+__\\w+)?\\s*=\\s*([^;{]+?)\\s*[;,]`,
        ),
      )?.[1];
    const body = name => {
      const found = functions.get(name);
      return (found?.find(f => f.file === file) || found?.[0])?.code();
    };
    const expanded = expand(source);
    const declared = entries(expanded);
    const registered = paths(expanded, new Set(declared.map(entry => entry.table)), defines);
    for (const { name, table, fields } of declared) {
      for (const directory of registered.get(table) || []) {
        const handler = fields.proc_handler?.replace(/^&\s*/, '');
        const kind = classify(handler, body) || {};
        let { type } = kind;
        const sized = fields.maxlen?.match(/^(\d+)\s*\*\s*sizeof|^sizeof\s*\(\s*(?:[\w.]+(?:->|\.))?(\w+)\s*\)$/);
        const vector =
          type !== 'string' &&
          sized &&
          (Number(sized[1]) > 1 || arrays.get('').has(sized[2]) || arrays.get(file).has(sized[2]));
        if (vector) type = 'string';
        const key = `${directory}/${name}`.replaceAll('/', '.');
        const mode = literalMode(fields.mode);
        const schema = {
          ...(type && { type: type === 'boolean' ? 'integer' : type }),
          ...(type === 'boolean' && { minimum: 0, maximum: 1 }),
          ...(type === 'integer' && range(kind, fields, lookup)),
          ...(mode !== undefined && !(mode & 0o222) && { readOnly: true }),
        };
        const known = keys.get(key);
        if (!known) keys.set(key, { ...schema, file });
        // Declared twice, such as once per architecture: only what both say holds.
        else
          for (const field of ['type', 'minimum', 'maximum', 'readOnly'])
            if (known[field] !== schema[field]) delete known[field];
      }
    }
  }
  return keys;
}

module.exports = { read, evaluate, uncomment, closing, split };
