// Reads what git's C source does with each configuration value: `git_config_bool` and its relatives, the
// `repo_config_get_*` lookups and the words a value is compared with. This is pattern matching, not a C parser: what it
// cannot follow is reported as a free string or left out, never guessed.
const { uncomment, closing, split } = require('../../lib/c.cjs');

// How an accessor, or a parser it is built on, reads its argument.
const ACCESSORS = {
  git_config_bool: ['boolean'],
  git_parse_maybe_bool: ['boolean'],
  git_parse_maybe_bool_text: ['boolean'],
  git_config_int: ['integer'],
  git_config_int64: ['integer'],
  git_config_ulong: ['unsigned'],
  git_config_size_t: ['unsigned'],
  git_config_ssize_t: ['integer'],
  git_parse_int: ['integer'],
  git_parse_signed: ['integer'],
  git_parse_ulong: ['unsigned'],
  git_parse_unsigned: ['unsigned'],
  git_parse_ssize_t: ['integer'],
  git_config_bool_or_int: ['boolean', 'integer'],
  git_config_double: ['number'],
  git_config_string: ['text'],
  git_config_pathname: ['text'],
  git_config_expiry_date: ['text'],
  git_config_colorbool: ['color'],
};
// The same for `repo_config_get_<name>`, `git_config_get_<name>` and `repo_cfg_<name>`.
const GETTERS = {
  bool: ['boolean'],
  maybe_bool: ['boolean'],
  bool_or_int: ['boolean', 'integer'],
  int: ['integer'],
  ulong: ['unsigned'],
  pathname: ['text'],
  expiry: ['text'],
  expiry_in_days: ['integer'],
  string: ['text'],
  string_tmp: ['text'],
  string_multi: ['text'],
  value_multi: ['text'],
  value: [],
};
// Calls that look at a value without deciding what it may be.
const NEUTRAL =
  /^(if|while|return|error|error_errno|die|warning|config_error_nonbool|BUG|_|N_|sizeof|free|FREE_AND_NULL)$/;
const REJECTS = /\b(die|error)\s*\(|return\s+-1\b/;
// Some values are only warned about, and ignored.
const WARNS = /\bwarning\s*\(/;
const PARSES_NUMBERS = /^(atoi|atol|strtol|strtoul|strtoll|strtoull|strtoimax|strtoumax|strtol_i|strtoul_ui)$/;
const CONSTANTS = { INT_MAX: 2147483647, UINT_MAX: 4294967295, Z_BEST_COMPRESSION: 9 };
const LITERAL = /^"((?:\\.|[^"\\])*)"$/;

// Character literals would otherwise be taken for brackets and quotes.
const prepare = source =>
  uncomment(source).replace(/("(?:\\.|[^"\\\n])*")|'(?:\\[^'\n]+|[^'\\\n])'/g, (_, string) => string || "'c'");

// Every function of the sources, as { file, name, parameters, body }.
function functions(files) {
  const found = [];
  const head = /^(?:[A-Za-z_][\w \t*]*?[ \t*\n])(\w+)\s*\(/gm;
  for (const [file, source] of Object.entries(files)) {
    const text = prepare(source);
    for (const match of text.matchAll(head)) {
      const open = match.index + match[0].length - 1;
      const end = closing(text, open);
      const brace = end < 0 ? null : text.slice(end + 1).match(/^\s*\{/);
      if (!brace) continue;
      const start = end + brace[0].length;
      const stop = closing(text, start);
      if (stop < 0) continue;
      const parameters = split(text.slice(open + 1, end)).map(p => p.match(/(\w+)\s*(\[\])?$/)?.[1]);
      found.push({ file, name: match[1], parameters, body: text.slice(start + 1, stop) });
    }
  }
  return found;
}

// Calls of a body, as { name, args, index }.
function* calls(body) {
  for (const match of body.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const end = closing(body, open);
    if (end > 0) yield { name: match[1], args: split(body.slice(open + 1, end)), index: match.index, end };
  }
}

// The statement that starts at `from`: a block, or everything to the next semicolon.
function statement(body, from) {
  const start = from + body.slice(from).match(/^\s*/)[0].length;
  if (body[start] === '{') return body.slice(start, closing(body, start) + 1 || body.length);
  for (let i = start; i < body.length; i++) {
    if (body[i] === '"') for (i++; i < body.length && body[i] !== '"'; i++) body[i] === '\\' && i++;
    else if (body[i] === '(' || body[i] === '{') i = closing(body, i) < 0 ? body.length : closing(body, i);
    else if (body[i] === ';') return body.slice(start, i + 1);
  }
  return body.slice(start);
}

// The `if` conditions of a body, as { from, open, close }.
function conditions(body) {
  return [...body.matchAll(/\bif\s*\(/g)].map(match => {
    const open = match.index + match[0].length - 1;
    return { open, close: closing(body, open) };
  });
}

// What runs when the test at `index` matches: the statement the `if` guards, or, where the test leaves the function on a
// mismatch, everything after it.
function guarded(body, index, matches) {
  const condition = conditions(body).findLast(c => c.open < index && index < c.close);
  if (!condition) return body.slice(index);
  const negated = /!\s*$/.test(body.slice(0, index));
  const zero = body.slice(index).match(/^\w+\s*\([^()]*\)\s*(==|!=)\s*0/)?.[1];
  // `strcmp` is zero on a match, `skip_prefix` is not.
  const positive = matches === 'zero' ? (zero ? zero === '==' : negated) : !negated;
  const then = statement(body, condition.close + 1);
  return positive
    ? then
    : body.slice(condition.close + 1 + body.slice(condition.close + 1).indexOf(then) + then.length);
}

// Whether the test at `index` only rejects its word, as for a value that was removed.
function refused(body, index) {
  const condition = conditions(body).findLast(c => c.open < index && index < c.close);
  // `if (strcmp(…)) die()` rejects the others instead.
  const zero = body.slice(index).match(/^\w+\s*\([^()]*\)\s*==\s*0/);
  if (!condition || !(zero || /!\s*$/.test(body.slice(0, index)))) return false;
  return /^\{?\s*(die|error)\s*\(/.test(statement(body, condition.close + 1));
}

const empty = () => ({ types: new Set(), values: new Set(), open: false, rejects: false, warns: false });
function merge(into, other) {
  for (const type of other.types) into.types.add(type);
  for (const value of other.values) into.values.add(value);
  into.open ||= other.open;
  into.rejects ||= other.rejects;
  into.warns ||= other.warns;
  for (const [limit, pick] of [
    ['minimum', Math.min],
    ['maximum', Math.max],
  ]) {
    if (other[limit] !== undefined)
      into[limit] = into[limit] === undefined ? other[limit] : pick(into[limit], other[limit]);
  }
  return into;
}

// The range a number must be in, from the tests that reject it.
function range(scope, name, constants) {
  const out = {};
  for (const { open, close } of conditions(scope)) {
    if (!REJECTS.test(statement(scope, close + 1))) continue;
    const test = new RegExp(`(?<![\\w.>])${name}\\s*(<=|>=|<|>)\\s*(-?\\w+)`, 'g');
    for (const [, operator, bound] of scope.slice(open, close).matchAll(test)) {
      const number = /^-?\d+$/.test(bound) ? Number(bound) : constants[bound];
      // The limits of the C type are no information.
      if (number === undefined || Math.abs(number) >= CONSTANTS.INT_MAX) continue;
      if (operator === '<') out.minimum = number;
      if (operator === '<=') out.minimum = number + 1;
      if (operator === '>') out.maximum = number;
      if (operator === '>=') out.maximum = number - 1;
    }
  }
  // `-1` often stands for the default, and is let through before the range is tested.
  const special = scope.match(new RegExp(`\\b${name}\\s*==\\s*(-\\d+)\\)`));
  if (special && out.minimum !== undefined) out.minimum = Math.min(out.minimum, Number(special[1]));
  return out;
}

function analyzer(all, constants) {
  const byName = new Map();
  for (const fn of all) byName.set(fn.name, [...(byName.get(fn.name) || []), fn]);
  const find = (name, file) => {
    const named = byName.get(name) || [];
    return named.find(fn => fn.file === file) || (named.length === 1 ? named[0] : undefined);
  };

  // What `scope` does with the variable `name`.
  function analyze(scope, name, file, depth = 0) {
    const out = empty();
    const is = argument => argument.replace(/^\([^)]*\)\s*/, '') === name;
    let uses = 0,
      known = 0,
      stored = false;
    for (const call of calls(scope)) {
      const at = call.args.findIndex(is);
      if (at < 0) continue;
      if (!/^(if|while)$/.test(call.name)) known++;
      if (/^str(case)?cmp$/.test(call.name)) {
        const value = call.args[1 - at]?.match(LITERAL)?.[1];
        if (value === undefined) out.open = true;
        else if (!refused(scope, call.index)) out.values.add(value);
      } else if (ACCESSORS[call.name]) {
        stored ||= ACCESSORS[call.name].includes('text');
        for (const type of ACCESSORS[call.name]) out.types.add(type);
        const result = scope.slice(0, call.index).match(/(\w+)\s*=\s*$/)?.[1];
        if (result) Object.assign(out, range(scope, result, constants));
      } else if (PARSES_NUMBERS.test(call.name)) {
        out.types.add('integer');
        out.open = true;
      } else if (!NEUTRAL.test(call.name)) {
        const callee = depth < 3 ? find(call.name, file) : undefined;
        const parameter = callee?.parameters[at];
        if (parameter) merge(out, analyze(callee.body, parameter, callee.file, depth + 1));
        else out.open = true;
      }
    }
    // Any other use, such as an assignment or a look at its characters, can take values that are not listed.
    for (const match of scope
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .matchAll(new RegExp(`(?<![\\w.>&])${name}\\b`, 'g'))) {
      const before = scope.slice(0, match.index);
      if (!/(!\s*|&&\s*|\|\|\s*|\bif\s*\(\s*)$/.test(before)) uses++;
    }
    if (uses > known || (out.values.size && stored)) out.open = true;
    if (REJECTS.test(scope) || out.types.has('boolean')) out.rejects = true;
    if (WARNS.test(scope)) out.warns = true;
    return out;
  }
  return analyze;
}

// A key as git compares it: lower case, `*` for a part the user names.
const canonical = key => key.toLowerCase().replace(/%[\d.*]*s/g, '*');
const KEY = /^[a-z][a-z0-9-]*(\.([\w*-]+|%[\d.*]*s))+$/i;

// `#define NAME 4` of all sources.
function defines(files) {
  const found = { ...CONSTANTS };
  for (const source of Object.values(files)) {
    for (const [, name, value] of source.matchAll(/^#\s*define\s+(\w+)\s+\(?(-?\d+)\)?\s*$/gm)) found[name] ??= +value;
  }
  return found;
}

// `files` maps a path to its source. Returns canonical key → what is done with its value, and in which files; `a.b.*`
// stands for every name under `a.b`.
function read(files) {
  const all = functions(files);
  const constants = defines(files);
  const analyze = analyzer(all, constants);
  const found = new Map();
  const add = (key, evidence, file) => {
    const name = canonical(key);
    const known = found.get(name) || { ...empty(), files: new Set() };
    known.files.add(file);
    found.set(name, merge(known, evidence));
  };

  // The variables of each function that hold a part of a key: from where, and what comes before it.
  const prefixes = new Map(all.map(fn => [fn, []]));
  for (const [fn, parts] of prefixes) {
    for (const { name, args, index } of calls(fn.body)) {
      const literal = args[1]?.match(LITERAL)?.[1];
      if (name === 'parse_config_key' && literal && args.length === 5) {
        parts.push({ variable: args[4].replace(/^&/, ''), prefix: `${literal}.*.`, index });
      } else if (name === 'skip_prefix' && literal?.endsWith('.')) {
        parts.push({ variable: args[2].replace(/^&/, ''), prefix: literal, index });
      }
    }
  }
  const prefixAt = (parts, variable, index) => parts.findLast(p => p.variable === variable && p.index < index)?.prefix;
  // Some pass the rest of a key on.
  for (const [fn, parts] of prefixes) {
    for (const { name, args, index } of calls(fn.body)) {
      const at = args.findIndex(argument => prefixAt(parts, argument, index));
      const callee = at < 0 ? undefined : all.find(other => other.name === name && other.file === fn.file);
      if (callee?.parameters[at]) {
        const prefix = prefixAt(parts, args[at], index);
        prefixes.get(callee).push({ variable: callee.parameters[at], prefix, index: -1 });
      }
    }
  }

  for (const fn of all) {
    const { body, file } = fn;
    const value = fn.parameters.find(p => p === 'value' || p === 'v' || p === 'val');
    const parts = prefixes.get(fn);
    // The variables that hold a whole key. One may be used for several in turn.
    const strings = [];
    for (const match of body.matchAll(/\b(\w+)\s*=\s*(?:xstrfmt\(\s*)?"([^"\n]*)"/g)) {
      strings.push({ variable: match[1], text: match[2], index: match.index });
    }
    for (const { name, args, index } of calls(body)) {
      const literal = args[1]?.match(LITERAL)?.[1];
      if (name === 'strbuf_addf' && literal) {
        strings.push({ variable: `${args[0].replace(/^&/, '')}.buf`, text: literal, index });
      }
    }
    strings.sort((a, b) => a.index - b.index);
    const literalOf = (argument, index) =>
      argument?.match(LITERAL)?.[1] ?? strings.findLast(s => s.variable === argument && s.index < index)?.text;

    const compared = new Set();
    for (const { name, args, index } of calls(body)) {
      const getter = name.match(/^(?:repo_config_get|git_config_get|git_configset_get|repo_cfg)(?:_(\w+))?$/);
      if (getter) {
        const at = args.findIndex(argument => KEY.test(literalOf(argument, index) || ''));
        const types = GETTERS[getter[1] || 'value'];
        if (at < 0 || !types) continue;
        const evidence = { ...empty(), types: new Set(types) };
        const result = args[at + 1]?.replace(/^&/, '');
        // A looked-up string or raw value is often read further on.
        if (/^(value|string|string_tmp)$/.test(getter[1] || 'value') && /^\w+$/.test(result || '')) {
          const scope = guarded(body, index, 'zero');
          const further = analyze(scope.length > 2 ? scope : body.slice(index), result, file);
          if (further.types.size || further.values.size) merge(evidence, further);
        } else if (result && /integer|unsigned/.test(types.join())) {
          Object.assign(evidence, range(body.slice(index), result.replace(/.*(->|\.)/, ''), constants));
        }
        add(literalOf(args[at], index), evidence, file);
      } else if (/^str(case)?cmp$/.test(name) && value) {
        const side = args.findIndex(argument => LITERAL.test(argument));
        if (side < 0) continue;
        const literal = args[side].match(LITERAL)[1];
        const variable = args[1 - side];
        const prefix = prefixAt(parts, variable, index);
        let key = prefix ? prefix + literal : KEY.test(literal) && literal;
        if (!key || variable === value) continue;
        if (prefix) compared.add(prefix);
        // `!name && …` is the key without a subsection.
        if (/!name\s*&&\s*!?\s*$/.test(body.slice(0, index))) key = key.replace('.*.', '.');
        add(key, analyze(guarded(body, index, 'zero'), value, file), file);
      }
    }
    // A prefix whose rest is not compared with names: every name under it is read alike.
    for (const { name, args, index } of calls(body)) {
      const prefix = args[1]?.match(LITERAL)?.[1];
      if (!value || name !== 'skip_prefix' || !prefix?.endsWith('.') || compared.has(prefix)) continue;
      const evidence = analyze(guarded(body, index, 'nonzero'), value, file);
      if (evidence.types.size || evidence.values.size || evidence.open) add(`${prefix}*`, evidence, file);
    }
  }
  return found;
}

// git's integers take a unit, such as `512m`.
const UNITS = '^[-+]?[0-9]+[kKmMgG]?$';

// The schema of a value, and whether the source says more than "text".
function schemaOf({ types, values, open, rejects, warns, minimum, maximum }) {
  const boolean = types.has('boolean');
  const integer = types.has('integer') || types.has('unsigned');
  const words = [...values].filter(Boolean).sort();
  // A warning does not speak for another reader that keeps any text.
  const refuses = rejects || (warns && !types.has('text'));
  const closed = words.length && !open && refuses && !integer && !types.has('number');
  const range = {
    ...(minimum !== undefined && { minimum }),
    ...(maximum !== undefined && { maximum }),
  };
  if (types.has('color')) {
    return { strong: true, schema: { type: ['boolean', 'string'], enum: [true, false, 'always', 'auto', 'never'] } };
  }
  if (closed) {
    const schema = boolean
      ? { type: ['boolean', 'string'], enum: [true, false, ...words] }
      : { type: 'string', enum: words };
    return { strong: true, schema };
  }
  if (boolean && integer) return { strong: true, schema: { type: ['boolean', 'integer', 'string'], ...range } };
  if (integer) {
    const plain = !words.length && !open && !types.has('text');
    // Read by an unsigned accessor alone.
    const unsigned = !types.has('integer');
    const pattern = unsigned ? UNITS.replace('[-+]', '[+]') : UNITS;
    const schema = {
      type: ['integer', 'string'],
      ...(plain && { pattern }),
      ...(unsigned && { minimum: 0 }),
      ...range,
    };
    return { strong: true, schema };
  }
  if (types.has('number')) return { strong: true, schema: { type: ['number', 'string'] } };
  if (boolean) {
    const also = words.length || open || types.has('text');
    return { strong: true, schema: { type: also ? ['boolean', 'string'] : 'boolean' } };
  }
  return { strong: false, schema: { type: 'string' } };
}

module.exports = { read, schemaOf };
