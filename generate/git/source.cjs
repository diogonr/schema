// Reads what git's C source does with each configuration value, from its syntax trees: `git_config_bool` and its
// relatives, the `repo_config_get_*` lookups and the words a value is compared with. What it cannot follow is reported as
// a free string or left out, never guessed.
const { parse, matches, string, functions: definitions } = require('../../lib/source.cjs');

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
// Calls that refuse a value; `return -1` does too.
const REJECTS = /^(die|error)$/;
const PARSES_NUMBERS = /^(atoi|atol|strtol|strtoul|strtoll|strtoull|strtoimax|strtoumax|strtol_i|strtoul_ui)$/;
const CONSTANTS = { INT_MAX: 2147483647, UINT_MAX: 4294967295, Z_BEST_COMPRESSION: 9 };

// The parts of an argument list, comments left out.
const parts = node => node.namedChildren.filter(child => child.type !== 'comment');
// The text of an argument that is one string literal.
const literal = node => (node?.type === 'string_literal' ? string(node) : undefined);

// The calls of a body in source order, as { name, args, node, start, end }. A call through a field, `ops->parse(…)`, is
// named by the field.
const CALL = `
  (call_expression function: (identifier) @name arguments: (argument_list) @arguments) @call
  (call_expression function: (field_expression field: (field_identifier) @name) arguments: (argument_list) @arguments) @call`;
function callsOf(body) {
  return matches(body, CALL).map(({ name, arguments: list, call }) => ({
    name: name.text,
    args: parts(list),
    node: call,
    start: call.startIndex,
    end: call.endIndex,
  }));
}

// Every function of the sources, as { file, name, parameters, body, calls, ifs, identifiers, start, end }: `start` and
// `end` bound the inside of its braces.
async function functions(files) {
  const found = [];
  for (const [file, source] of Object.entries(files)) {
    for (const { name, parameters, body } of definitions(await parse('c', source))) {
      if (!name) continue;
      found.push({
        file,
        name,
        parameters,
        body,
        calls: callsOf(body),
        ifs: matches(body, '(if_statement condition: (_) @condition consequence: (_) @consequence)'),
        returns: matches(body, '(return_statement (_) @value)').map(({ value }) => value),
        identifiers: matches(body, '(identifier) @name').map(({ name }) => name),
        start: body.startIndex + 1,
        end: body.endIndex - 1,
      });
    }
  }
  return found;
}

// A part of a function's body, from `start` to `end`, and what lies in it.
const scope = (fn, start = fn.start, end = fn.end) => ({ fn, start, end });
const inside = ({ start, end }, node) => node.startIndex >= start && node.endIndex <= end;
const callsIn = range => range.fn.calls.filter(call => call.start >= range.start && call.end <= range.end);
// The `if` tests of a range, each as { condition, consequence }.
const ifsIn = range => range.fn.ifs.filter(({ condition }) => inside(range, condition));
// The innermost test in `range` that holds a node.
const testOf = (range, node) =>
  ifsIn(range).findLast(
    ({ condition }) => condition.startIndex < node.startIndex && node.startIndex < condition.endIndex - 1,
  );

// The token before a node, as the source has it.
function before(node) {
  while (node && !node.previousSibling) node = node.parent;
  let previous = node?.previousSibling;
  while (previous?.childCount) previous = previous.lastChild;
  return previous;
}
const negated = node => before(node)?.type === '!';
// `strcmp(…) == 0` or `!= 0`: the operator.
function comparedWithZero(node) {
  const parent = node.parent;
  if (parent?.type !== 'binary_expression' || parent.childForFieldName('left').id !== node.id) return;
  const operator = parent.childForFieldName('operator').text;
  return /^[!=]=$/.test(operator) && parent.childForFieldName('right').text === '0' ? operator : undefined;
}

// Whether a range refuses what reaches it: it calls die() or error(), or returns -1.
const rejects = range =>
  callsIn(range).some(call => REJECTS.test(call.name)) ||
  range.fn.returns.some(value => inside(range, value) && value.text.replace(/\s+/g, '') === '-1');
const warns = range => callsIn(range).some(call => call.name === 'warning');
// The part of a test's consequence that lies in a range.
const consequenceIn = (range, { consequence }) =>
  scope(range.fn, consequence.startIndex, Math.min(consequence.endIndex, range.end));

// What runs when the test of a call matches: the statement the `if` guards, or, where the test leaves the function on a
// mismatch, everything after it.
function guarded(fn, call, matches) {
  const test = testOf(scope(fn), call.node);
  if (!test) return scope(fn, call.start);
  const zero = comparedWithZero(call.node);
  // `strcmp` is zero on a match, `skip_prefix` is not.
  const positive = matches === 'zero' ? (zero ? zero === '==' : negated(call.node)) : !negated(call.node);
  const then = test.consequence;
  return positive ? scope(fn, then.startIndex, then.endIndex) : scope(fn, then.endIndex);
}

// Whether the test of a call only rejects its word, as for a value that was removed.
function refused(range, call) {
  const test = testOf(range, call.node);
  // `if (strcmp(…)) die()` rejects the others instead.
  if (!test || !(comparedWithZero(call.node) === '==' || negated(call.node))) return false;
  const then = test.consequence;
  const first = then.type === 'compound_statement' ? parts(then)[0] : then;
  const called = first?.type === 'expression_statement' && first.namedChild(0);
  return called?.type === 'call_expression' && REJECTS.test(called.childForFieldName('function').text);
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

// The value of a bound: a number, or a constant's name.
function bound(node, constants) {
  const text = node.text.replace(/\s+/g, '');
  if (/^-?\d+$/.test(text)) return Number(text);
  return node.type === 'identifier' ? constants[text] : undefined;
}
// Whether a node is the last of a parenthesized list: `level == -1)`.
function closesParenthesis(node) {
  while (node && !node.nextSibling) node = node.parent;
  return node?.nextSibling?.type === ')';
}
// The comparisons of a test, each as { name, operator, bound }: `level > 9`, `*level > 9`.
const comparisons = node =>
  matches(node, '(binary_expression left: (_) @left operator: _ @operator right: (_) @bound)').flatMap(found => {
    const name = dereferenced(found.left);
    return name.type === 'identifier' ? [{ ...found, name }] : [];
  });

// The range a number must be in, from the tests that reject it.
function range(within, name, constants) {
  const out = {};
  for (const test of ifsIn(within)) {
    if (!rejects(consequenceIn(within, test))) continue;
    for (const { name: compared, operator, bound: limit } of comparisons(test.condition)) {
      if (compared.text !== name || !/^[<>]=?$/.test(operator.text)) continue;
      const number = bound(limit, constants);
      // The limits of the C type are no information.
      if (number === undefined || Math.abs(number) >= CONSTANTS.INT_MAX) continue;
      if (operator.text === '<') out.minimum = number;
      if (operator.text === '<=') out.minimum = number + 1;
      if (operator.text === '>') out.maximum = number;
      if (operator.text === '>=') out.maximum = number - 1;
    }
  }
  // `-1` often stands for the default, and is let through before the range is tested.
  const special = matches(
    within.fn.body,
    '(binary_expression left: (identifier) @name operator: "==" right: (_) @bound) @comparison',
  )
    .filter(found => inside(within, found.comparison) && found.name.text === name)
    .find(found => /^-\d+$/.test(found.bound.text.replace(/\s+/g, '')) && closesParenthesis(found.comparison));
  if (special && out.minimum !== undefined)
    out.minimum = Math.min(out.minimum, Number(special.bound.text.replace(/\s+/g, '')));
  return out;
}

// `*pointer` as `pointer`.
const dereferenced = node =>
  node.type === 'pointer_expression' && node.childForFieldName('operator').text === '*'
    ? node.childForFieldName('argument')
    : node;

// The variable a call's result is stored in: `level = git_config_int(…)`, `opts->level = …` or `int level = …`.
function storedIn(node) {
  const parent = node.parent;
  if (parent?.type === 'assignment_expression' && parent.childForFieldName('right').id === node.id) {
    const left = dereferenced(parent.childForFieldName('left'));
    if (left.type === 'identifier') return left.text;
    if (left.type === 'field_expression') return left.childForFieldName('field').text;
  }
  if (parent?.type === 'init_declarator') return declaredName(parent.childForFieldName('declarator'));
}
function declaredName(node) {
  while (node && node.type !== 'identifier') node = node.childForFieldName('declarator');
  return node?.text;
}

// Whether an argument is the variable `name`, a cast of it included.
function is(argument, name) {
  const value = argument.type === 'cast_expression' ? argument.childForFieldName('value') : argument;
  return value?.type === 'identifier' && value.text === name;
}
// Whether a use of a variable only tests whether it is set: `!value`, `value && …`, `if (value`.
function tests(node) {
  const previous = before(node);
  if (['!', '&&', '||'].includes(previous?.type)) return true;
  return previous?.type === '(' && previous.parent.parent?.type === 'if_statement';
}

function analyzer(all, constants) {
  const byName = new Map();
  for (const fn of all) byName.set(fn.name, [...(byName.get(fn.name) || []), fn]);
  const find = (name, file) => {
    const named = byName.get(name) || [];
    return named.find(fn => fn.file === file) || (named.length === 1 ? named[0] : undefined);
  };

  // What `within` does with the variable `name`.
  function analyze(within, name, file, depth = 0) {
    const out = empty();
    let uses = 0,
      known = 0,
      stored = false;
    for (const call of callsIn(within)) {
      const at = call.args.findIndex(argument => is(argument, name));
      if (at < 0) continue;
      known++;
      if (/^str(case)?cmp$/.test(call.name)) {
        const value = literal(call.args[1 - at]);
        if (value === undefined) out.open = true;
        else if (!refused(within, call)) out.values.add(value);
      } else if (ACCESSORS[call.name]) {
        stored ||= ACCESSORS[call.name].includes('text');
        for (const type of ACCESSORS[call.name]) out.types.add(type);
        const result = storedIn(call.node);
        if (result) Object.assign(out, range(within, result, constants));
      } else if (PARSES_NUMBERS.test(call.name)) {
        out.types.add('integer');
        out.open = true;
      } else if (!NEUTRAL.test(call.name)) {
        const callee = depth < 3 ? find(call.name, file) : undefined;
        const parameter = callee?.parameters[at];
        if (parameter) merge(out, analyze(scope(callee), parameter, callee.file, depth + 1));
        else out.open = true;
      }
    }
    // Any other use, such as an assignment or a look at its characters, can take values that are not listed.
    for (const use of within.fn.identifiers) {
      if (use.text !== name || !inside(within, use) || tests(use)) continue;
      if (use.parent?.type === 'pointer_expression' && use.parent.childForFieldName('operator').text === '&') continue;
      uses++;
    }
    if (uses > known || (out.values.size && stored)) out.open = true;
    if (rejects(within) || out.types.has('boolean')) out.rejects = true;
    if (warns(within)) out.warns = true;
    return out;
  }
  return analyze;
}

// A key as git compares it: lower case, `*` for a part the user names.
const canonical = key => key.toLowerCase().replace(/%[\d.*]*s/g, '*');
const KEY = /^[a-z][a-z0-9-]*(\.([\w*-]+|%[\d.*]*s))+$/i;

// `#define NAME 4` and `#define NAME (-1)` of all sources: the first of a name.
async function defines(files) {
  const found = { ...CONSTANTS };
  for (const source of Object.values(files)) {
    for (const { name, body } of matches(
      await parse('c', source),
      '(preproc_def name: (identifier) @name value: (preproc_arg) @body)',
    )) {
      if (Object.hasOwn(found, name.text)) continue;
      const root = await parse('c', `int _ = ${body.text};`);
      let value = matches(root, '(init_declarator value: (_) @value)')[0]?.value;
      if (value?.type === 'parenthesized_expression' && value.namedChildCount === 1) value = value.namedChild(0);
      const text = value?.text.replace(/\s+/g, '');
      if (/^-?\d+$/.test(text ?? '')) found[name.text] = Number(text);
      root.tree.delete();
    }
  }
  return found;
}

// The variable an argument names, `&name` as `name`.
const variableOf = node => (node?.type === 'pointer_expression' ? node.childForFieldName('argument') : node)?.text;

// `x = "a.b"`, `x = xstrfmt("a.%s.b", …)`, `.x = "a.b"`: the strings variables are given, as { variable, text, start }.
const STRING = `
  (assignment_expression left: (_) @variable operator: "=" right: (_) @value)
  (init_declarator declarator: (_) @variable value: (_) @value)
  (initializer_pair designator: (field_designator (field_identifier) @variable) value: (_) @value)`;
function strings(fn) {
  const found = [];
  for (const { variable, value } of matches(fn.body, STRING)) {
    let text = literal(value);
    if (value.type === 'call_expression' && value.childForFieldName('function').text === 'xstrfmt') {
      text = literal(parts(value.childForFieldName('arguments'))[0]);
    }
    if (text === undefined || /["\n]/.test(text)) continue;
    let name = variable;
    if (name.type === 'field_expression') name = name.childForFieldName('field');
    else if (!/identifier$/.test(name.type)) name = { text: declaredName(name), startIndex: name.startIndex };
    if (name.text) found.push({ variable: name.text, text, start: name.startIndex });
  }
  return found;
}

// Whether a call is the test of `!name && …`, which a key without a subsection passes.
function withoutSubsection(node) {
  if (node.parent?.type === 'unary_expression') node = node.parent;
  const parent = node.parent;
  if (parent?.type !== 'binary_expression' || parent.childForFieldName('operator').text !== '&&') return false;
  if (parent.childForFieldName('right').id !== node.id) return false;
  let left = parent.childForFieldName('left');
  while (left.type === 'binary_expression' && left.childForFieldName('operator').text === '&&')
    left = left.childForFieldName('right');
  return left.type === 'unary_expression' && left.text.replace(/\s+/g, '') === '!name';
}

// `files` maps a path to its source. Returns canonical key → what is done with its value, and in which files; `a.b.*`
// stands for every name under `a.b`.
async function read(files) {
  const all = await functions(files);
  const constants = await defines(files);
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
  for (const [fn, held] of prefixes) {
    for (const { name, args, start } of fn.calls) {
      const prefix = literal(args[1]);
      if (name === 'parse_config_key' && prefix && args.length === 5) {
        held.push({ variable: variableOf(args[4]), prefix: `${prefix}.*.`, start });
      } else if (name === 'skip_prefix' && prefix?.endsWith('.') && args[2]) {
        held.push({ variable: variableOf(args[2]), prefix, start });
      }
    }
  }
  const prefixAt = (held, variable, start) => held.findLast(p => p.variable === variable && p.start < start)?.prefix;
  // Some pass the rest of a key on.
  for (const [fn, held] of prefixes) {
    for (const { name, args, start } of fn.calls) {
      const at = args.findIndex(argument => prefixAt(held, argument.text, start));
      const callee = at < 0 ? undefined : all.find(other => other.name === name && other.file === fn.file);
      if (callee?.parameters[at]) {
        const prefix = prefixAt(held, args[at].text, start);
        prefixes.get(callee).push({ variable: callee.parameters[at], prefix, start: -1 });
      }
    }
  }

  for (const fn of all) {
    const { file } = fn;
    const value = fn.parameters.find(p => p === 'value' || p === 'v' || p === 'val');
    const held = prefixes.get(fn);
    // The variables that hold a whole key. One may be used for several in turn.
    const named = strings(fn);
    for (const { name, args, start } of fn.calls) {
      const text = literal(args[1]);
      if (name === 'strbuf_addf' && text) named.push({ variable: `${variableOf(args[0])}.buf`, text, start });
    }
    named.sort((a, b) => a.start - b.start);
    const literalOf = (argument, start) =>
      literal(argument) ?? named.findLast(s => s.variable === argument?.text && s.start < start)?.text;

    const compared = new Set();
    for (const call of fn.calls) {
      const { name, args, start } = call;
      const getter = name.match(/^(?:repo_config_get|git_config_get|git_configset_get|repo_cfg)(?:_(\w+))?$/);
      if (getter) {
        const at = args.findIndex(argument => KEY.test(literalOf(argument, start) || ''));
        const types = GETTERS[getter[1] || 'value'];
        if (at < 0 || !types) continue;
        const evidence = { ...empty(), types: new Set(types) };
        const result = args[at + 1] && variableOf(args[at + 1]);
        // A looked-up string or raw value is often read further on.
        if (/^(value|string|string_tmp)$/.test(getter[1] || 'value') && /^\w+$/.test(result || '')) {
          const then = guarded(fn, call, 'zero');
          const further = analyze(then.end - then.start > 2 ? then : scope(fn, start), result, file);
          if (further.types.size || further.values.size) merge(evidence, further);
        } else if (result && /integer|unsigned/.test(types.join())) {
          const field =
            args[at + 1].type === 'pointer_expression' ? args[at + 1].childForFieldName('argument') : args[at + 1];
          const variable = field.type === 'field_expression' ? field.childForFieldName('field').text : field.text;
          Object.assign(evidence, range(scope(fn, start), variable, constants));
        }
        add(literalOf(args[at], start), evidence, file);
      } else if (/^str(case)?cmp$/.test(name) && value) {
        const side = args.findIndex(argument => literal(argument) !== undefined);
        if (side < 0) continue;
        const word = literal(args[side]);
        const variable = args[1 - side]?.text;
        const prefix = prefixAt(held, variable, start);
        let key = prefix ? prefix + word : KEY.test(word) && word;
        if (!key || variable === value) continue;
        if (prefix) compared.add(prefix);
        // `!name && …` is the key without a subsection.
        if (withoutSubsection(call.node)) key = key.replace('.*.', '.');
        add(key, analyze(guarded(fn, call, 'zero'), value, file), file);
      }
    }
    // A prefix whose rest is not compared with names: every name under it is read alike.
    for (const call of fn.calls) {
      const prefix = literal(call.args[1]);
      if (!value || call.name !== 'skip_prefix' || !prefix?.endsWith('.') || compared.has(prefix)) continue;
      const evidence = analyze(guarded(fn, call, 'nonzero'), value, file);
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
