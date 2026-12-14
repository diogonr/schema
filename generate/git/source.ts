// Reads what git's C source does with each configuration value, from its syntax trees: `git_config_bool` and its
// relatives, the `repo_config_get_*` lookups and the words a value is compared with. What it cannot follow is reported as
// a free string or left out, never guessed.
import type { Schema } from '../../lib/emit.ts';
import {
  children,
  declared,
  functions as definitions,
  literal,
  defines as macrosOf,
  matches,
  type Node,
  parse,
} from '../../lib/source.ts';

type Type = 'boolean' | 'integer' | 'unsigned' | 'number' | 'text' | 'color';

// How an accessor, or a parser it is built on, reads its argument.
const ACCESSORS: Record<string, Type[]> = {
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
const GETTERS: Record<string, Type[]> = {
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
const CONSTANTS: Record<string, number> = { INT_MAX: 2147483647, UINT_MAX: 4294967295, Z_BEST_COMPRESSION: 9 };

// What is found out about the values a key takes.
interface Evidence {
  types: Set<Type>;
  values: Set<string>;
  // Other values than the listed ones may be read.
  open: boolean;
  rejects: boolean;
  warns: boolean;
  minimum?: number;
  maximum?: number;
}
// Where it was found as well.
export interface Found extends Evidence {
  files: Set<string>;
}

interface Call {
  name: string;
  args: Node[];
  node: Node;
  start: number;
  end: number;
}
interface Condition {
  condition: Node;
  consequence: Node;
}
interface Fn {
  file: string;
  name: string;
  parameters: (string | undefined)[];
  body: Node;
  calls: Call[];
  ifs: Condition[];
  returns: Node[];
  identifiers: Node[];
  start: number;
  end: number;
}
// A part of a function's body, from `start` to `end`.
interface Range {
  fn: Fn;
  start: number;
  end: number;
}
type Constants = Record<string, number>;

// shared: a required child of a node by its field name
export const required = (node: Node, name: string): Node => {
  const child = node.childForFieldName(name);
  if (!child) throw new Error(`No ${name} in a ${node.type}`);
  return child;
};

// The text of an argument that is one string literal.
const literalOf = (node: Node | null | undefined) => literal(node, { concatenated: false });

// The calls of a body in source order. A call through a field, `ops->parse(…)`, is named by the field.
const CALL = `
  (call_expression function: (identifier) @name arguments: (argument_list) @arguments) @call
  (call_expression function: (field_expression field: (field_identifier) @name) arguments: (argument_list) @arguments) @call`;
function callsOf(body: Node): Call[] {
  return matches(body, CALL).map(({ name, arguments: list, call }) => ({
    name: name.text,
    args: children(list),
    node: call,
    start: call.startIndex,
    end: call.endIndex,
  }));
}

// Every function of the sources. `start` and `end` bound the inside of its braces.
async function functions(files: Record<string, string>): Promise<Fn[]> {
  const found: Fn[] = [];
  for (const [file, source] of Object.entries(files)) {
    for (const { name, parameters, body } of definitions(await parse('c', source))) {
      if (!name) continue;
      found.push({
        file,
        name,
        parameters,
        body,
        calls: callsOf(body),
        ifs: matches<Condition>(body, '(if_statement condition: (_) @condition consequence: (_) @consequence)'),
        returns: matches(body, '(return_statement (_) @value)').map(({ value }) => value),
        identifiers: matches(body, '(identifier) @name').map(({ name }) => name),
        start: body.startIndex + 1,
        end: body.endIndex - 1,
      });
    }
  }
  return found;
}

const scope = (fn: Fn, start = fn.start, end = fn.end): Range => ({ fn, start, end });
const inside = ({ start, end }: Range, node: Node) => node.startIndex >= start && node.endIndex <= end;
const callsIn = (within: Range) => within.fn.calls.filter(call => call.start >= within.start && call.end <= within.end);
// The `if` tests of a range.
const ifsIn = (within: Range) => within.fn.ifs.filter(({ condition }) => inside(within, condition));
// The innermost test in `within` that holds a node.
const testOf = (within: Range, node: Node) =>
  ifsIn(within).findLast(
    ({ condition }) => condition.startIndex < node.startIndex && node.startIndex < condition.endIndex - 1,
  );

// The token before a node, as the source has it.
function before(node: Node | null): Node | null {
  while (node && !node.previousSibling) node = node.parent;
  let previous = node?.previousSibling ?? null;
  while (previous?.childCount) previous = previous.lastChild;
  return previous;
}
const negated = (node: Node) => before(node)?.type === '!';
// `strcmp(…) == 0` or `!= 0`: the operator.
function comparedWithZero(node: Node): string | undefined {
  const parent = node.parent;
  if (parent?.type !== 'binary_expression' || required(parent, 'left').id !== node.id) return;
  const operator = required(parent, 'operator').text;
  return /^[!=]=$/.test(operator) && required(parent, 'right').text === '0' ? operator : undefined;
}

// Whether a range refuses what reaches it: it calls die() or error(), or returns -1.
const rejects = (within: Range) =>
  callsIn(within).some(call => REJECTS.test(call.name)) ||
  within.fn.returns.some(value => inside(within, value) && value.text.replace(/\s+/g, '') === '-1');
const warns = (within: Range) => callsIn(within).some(call => call.name === 'warning');
// The part of a test's consequence that lies in a range.
const consequenceIn = (within: Range, { consequence }: Condition) =>
  scope(within.fn, consequence.startIndex, Math.min(consequence.endIndex, within.end));

// What runs when the test of a call matches: the statement the `if` guards, or, where the test leaves the function on a
// mismatch, everything after it. `strcmp` is zero on a match, `skip_prefix` is not.
function guarded(fn: Fn, call: Call, zeroMatches: boolean): Range {
  const test = testOf(scope(fn), call.node);
  if (!test) return scope(fn, call.start);
  const zero = comparedWithZero(call.node);
  const positive = zeroMatches ? (zero ? zero === '==' : negated(call.node)) : !negated(call.node);
  const then = test.consequence;
  return positive ? scope(fn, then.startIndex, then.endIndex) : scope(fn, then.endIndex);
}

// Whether the test of a call only rejects its word, as for a value that was removed.
function refused(within: Range, call: Call): boolean {
  const test = testOf(within, call.node);
  // `if (strcmp(…)) die()` rejects the others instead.
  if (!test || !(comparedWithZero(call.node) === '==' || negated(call.node))) return false;
  const then = test.consequence;
  const first = then.type === 'compound_statement' ? children(then)[0] : then;
  const called = first?.type === 'expression_statement' ? first.namedChild(0) : undefined;
  return called?.type === 'call_expression' && REJECTS.test(required(called, 'function').text);
}

const empty = (): Evidence => ({ types: new Set(), values: new Set(), open: false, rejects: false, warns: false });
function merge<E extends Evidence>(into: E, other: Evidence): E {
  for (const type of other.types) into.types.add(type);
  for (const value of other.values) into.values.add(value);
  into.open ||= other.open;
  into.rejects ||= other.rejects;
  into.warns ||= other.warns;
  for (const [limit, pick] of [
    ['minimum', Math.min],
    ['maximum', Math.max],
  ] as const) {
    const value = other[limit];
    if (value !== undefined) into[limit] = into[limit] === undefined ? value : pick(into[limit], value);
  }
  return into;
}

// The value of a bound: a number, or a constant's name.
function bound(node: Node, constants: Constants): number | undefined {
  const text = node.text.replace(/\s+/g, '');
  if (/^-?\d+$/.test(text)) return Number(text);
  return node.type === 'identifier' ? constants[text] : undefined;
}
// Whether a node is the last of a parenthesized list: `level == -1)`.
function closesParenthesis(node: Node | null): boolean {
  while (node && !node.nextSibling) node = node.parent;
  return node?.nextSibling?.type === ')';
}

// `*pointer` as `pointer`.
const dereferenced = (node: Node): Node =>
  node.type === 'pointer_expression' && required(node, 'operator').text === '*' ? required(node, 'argument') : node;

// The comparisons of a test, each as { name, operator, bound }: `level > 9`, `*level > 9`.
const comparisons = (node: Node) =>
  matches<{ left: Node; operator: Node; bound: Node }>(
    node,
    '(binary_expression left: (_) @left operator: _ @operator right: (_) @bound)',
  ).flatMap(found => {
    const name = dereferenced(found.left);
    return name.type === 'identifier' ? [{ ...found, name }] : [];
  });

// The range a number must be in, from the tests that reject it.
function limits(within: Range, name: string, constants: Constants): { minimum?: number; maximum?: number } {
  const out: { minimum?: number; maximum?: number } = {};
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

// The variable a call's result is stored in: `level = git_config_int(…)`, `opts->level = …` or `int level = …`.
function storedIn(node: Node): string | undefined {
  const parent = node.parent;
  if (parent?.type === 'assignment_expression' && required(parent, 'right').id === node.id) {
    const left = dereferenced(required(parent, 'left'));
    if (left.type === 'identifier') return left.text;
    if (left.type === 'field_expression') return required(left, 'field').text;
  }
  if (parent?.type === 'init_declarator') return declared(required(parent, 'declarator'));
}

// Whether an argument is the variable `name`, a cast of it included.
function is(argument: Node, name: string): boolean {
  const value = argument.type === 'cast_expression' ? argument.childForFieldName('value') : argument;
  return value?.type === 'identifier' && value.text === name;
}
// Whether a use of a variable only tests whether it is set: `!value`, `value && …`, `if (value`.
function tests(node: Node): boolean {
  const previous = before(node);
  if (['!', '&&', '||'].includes(previous?.type ?? '')) return true;
  return previous?.type === '(' && previous.parent?.parent?.type === 'if_statement';
}

type Analyze = (within: Range, name: string, file: string, depth?: number) => Evidence;

function analyzer(all: Fn[], constants: Constants): Analyze {
  const byName = new Map<string, Fn[]>();
  for (const fn of all) byName.set(fn.name, [...(byName.get(fn.name) || []), fn]);
  const find = (name: string, file: string) => {
    const named = byName.get(name) || [];
    return named.find(fn => fn.file === file) || (named.length === 1 ? named[0] : undefined);
  };

  // What `within` does with the variable `name`.
  function analyze(within: Range, name: string, file: string, depth = 0): Evidence {
    const out = empty();
    let uses = 0,
      known = 0,
      stored = false;
    for (const call of callsIn(within)) {
      const at = call.args.findIndex(argument => is(argument, name));
      if (at < 0) continue;
      known++;
      if (/^str(case)?cmp$/.test(call.name)) {
        const value = literalOf(call.args[1 - at]);
        if (value === undefined) out.open = true;
        else if (!refused(within, call)) out.values.add(value);
      } else if (ACCESSORS[call.name]) {
        stored ||= ACCESSORS[call.name].includes('text');
        for (const type of ACCESSORS[call.name]) out.types.add(type);
        const result = storedIn(call.node);
        if (result) Object.assign(out, limits(within, result, constants));
      } else if (PARSES_NUMBERS.test(call.name)) {
        out.types.add('integer');
        out.open = true;
      } else if (!NEUTRAL.test(call.name)) {
        const callee = depth < 3 ? find(call.name, file) : undefined;
        const parameter = callee?.parameters[at];
        if (callee && parameter) merge(out, analyze(scope(callee), parameter, callee.file, depth + 1));
        else out.open = true;
      }
    }
    // Any other use, such as an assignment or a look at its characters, can take values that are not listed.
    for (const use of within.fn.identifiers) {
      if (use.text !== name || !inside(within, use) || tests(use)) continue;
      if (use.parent?.type === 'pointer_expression' && required(use.parent, 'operator').text === '&') continue;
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
const canonical = (key: string) => key.toLowerCase().replace(/%[\d.*]*s/g, '*');
const KEY = /^[a-z][a-z0-9-]*(\.([\w*-]+|%[\d.*]*s))+$/i;

// shared: the value of an integer `#define`, as `#define NAME 4` and `#define NAME (-1)`, of every source; the first
// of a name wins.
async function defines(files: Record<string, string>): Promise<Constants> {
  const found = { ...CONSTANTS };
  for (const source of Object.values(files)) {
    for (const { name, body } of macrosOf(await parse('c', source))) {
      if (body === undefined || Object.hasOwn(found, name)) continue;
      const root = await parse('c', `int _ = ${body};`);
      let value = matches(root, '(init_declarator value: (_) @value)')[0]?.value;
      if (value?.type === 'parenthesized_expression' && value.namedChildCount === 1)
        value = value.namedChild(0) as Node;
      const text = value?.text.replace(/\s+/g, '');
      if (/^-?\d+$/.test(text ?? '')) found[name] = Number(text);
      root.tree.delete();
    }
  }
  return found;
}

// The variable an argument names, `&name` as `name`.
const variableOf = (node: Node | undefined): string | undefined =>
  (node?.type === 'pointer_expression' ? required(node, 'argument') : node)?.text;

// `x = "a.b"`, `x = xstrfmt("a.%s.b", …)`, `.x = "a.b"`: the strings variables are given.
const STRING = `
  (assignment_expression left: (_) @variable operator: "=" right: (_) @value)
  (init_declarator declarator: (_) @variable value: (_) @value)
  (initializer_pair designator: (field_designator (field_identifier) @variable) value: (_) @value)`;
interface Named {
  variable: string;
  text: string;
  start: number;
}
function strings(fn: Fn): Named[] {
  const found: Named[] = [];
  for (const { variable, value } of matches(fn.body, STRING)) {
    let text = literalOf(value);
    if (value.type === 'call_expression' && required(value, 'function').text === 'xstrfmt') {
      text = literalOf(children(required(value, 'arguments'))[0]);
    }
    if (text === undefined || /["\n]/.test(text)) continue;
    let name: { text?: string; startIndex: number } = variable;
    if (variable.type === 'field_expression') name = required(variable, 'field');
    else if (!/identifier$/.test(variable.type)) name = { text: declared(variable), startIndex: variable.startIndex };
    if (name.text) found.push({ variable: name.text, text, start: name.startIndex });
  }
  return found;
}

// Whether a call is the test of `!name && …`, which a key without a subsection passes.
function withoutSubsection(node: Node): boolean {
  if (node.parent?.type === 'unary_expression') node = node.parent;
  const parent = node.parent;
  if (parent?.type !== 'binary_expression' || required(parent, 'operator').text !== '&&') return false;
  if (required(parent, 'right').id !== node.id) return false;
  let left = required(parent, 'left');
  while (left.type === 'binary_expression' && required(left, 'operator').text === '&&') left = required(left, 'right');
  return left.type === 'unary_expression' && left.text.replace(/\s+/g, '') === '!name';
}

interface Prefix {
  variable: string | undefined;
  prefix: string;
  start: number;
}

// `files` maps a path to its source. Returns canonical key → what is done with its value, and in which files; `a.b.*`
// stands for every name under `a.b`.
export async function read(files: Record<string, string>): Promise<Map<string, Found>> {
  const all = await functions(files);
  const constants = await defines(files);
  const analyze = analyzer(all, constants);
  const found = new Map<string, Found>();
  const add = (key: string, evidence: Evidence, file: string) => {
    const name = canonical(key);
    const known = found.get(name) || { ...empty(), files: new Set<string>() };
    known.files.add(file);
    found.set(name, merge(known, evidence));
  };

  // The variables of each function that hold a part of a key: from where, and what comes before it.
  const prefixes = new Map<Fn, Prefix[]>(all.map(fn => [fn, []]));
  for (const [fn, held] of prefixes) {
    for (const { name, args, start } of fn.calls) {
      const prefix = literalOf(args[1]);
      if (name === 'parse_config_key' && prefix && args.length === 5) {
        held.push({ variable: variableOf(args[4]), prefix: `${prefix}.*.`, start });
      } else if (name === 'skip_prefix' && prefix?.endsWith('.') && args[2]) {
        held.push({ variable: variableOf(args[2]), prefix, start });
      }
    }
  }
  const prefixAt = (held: Prefix[], variable: string | undefined, start: number) =>
    held.findLast(p => p.variable === variable && p.start < start)?.prefix;
  // Some pass the rest of a key on.
  for (const [fn, held] of prefixes) {
    for (const { name, args, start } of fn.calls) {
      const at = args.findIndex(argument => prefixAt(held, argument.text, start));
      const callee = at < 0 ? undefined : all.find(other => other.name === name && other.file === fn.file);
      if (callee?.parameters[at]) {
        const prefix = prefixAt(held, args[at].text, start) as string;
        prefixes.get(callee)?.push({ variable: callee.parameters[at], prefix, start: -1 });
      }
    }
  }

  for (const fn of all) {
    const { file } = fn;
    const value = fn.parameters.find(p => p === 'value' || p === 'v' || p === 'val');
    const held = prefixes.get(fn) ?? [];
    // The variables that hold a whole key. One may be used for several in turn.
    const named = strings(fn);
    for (const { name, args, start } of fn.calls) {
      const text = literalOf(args[1]);
      if (name === 'strbuf_addf' && text) named.push({ variable: `${variableOf(args[0])}.buf`, text, start });
    }
    named.sort((a, b) => a.start - b.start);
    const keyOf = (argument: Node | undefined, start: number) =>
      literalOf(argument) ?? named.findLast(s => s.variable === argument?.text && s.start < start)?.text;

    const compared = new Set<string>();
    for (const call of fn.calls) {
      const { name, args, start } = call;
      const getter = name.match(/^(?:repo_config_get|git_config_get|git_configset_get|repo_cfg)(?:_(\w+))?$/);
      if (getter) {
        const at = args.findIndex(argument => KEY.test(keyOf(argument, start) || ''));
        const types = GETTERS[getter[1] || 'value'];
        if (at < 0 || !types) continue;
        const evidence = { ...empty(), types: new Set(types) };
        const result = args[at + 1] && variableOf(args[at + 1]);
        // A looked-up string or raw value is often read further on.
        if (/^(value|string|string_tmp)$/.test(getter[1] || 'value') && /^\w+$/.test(result || '')) {
          const then = guarded(fn, call, true);
          const further = analyze(then.end - then.start > 2 ? then : scope(fn, start), result as string, file);
          if (further.types.size || further.values.size) merge(evidence, further);
        } else if (result && /integer|unsigned/.test(types.join())) {
          const target = args[at + 1];
          const argument = target.type === 'pointer_expression' ? required(target, 'argument') : target;
          const variable = argument.type === 'field_expression' ? required(argument, 'field').text : argument.text;
          Object.assign(evidence, limits(scope(fn, start), variable, constants));
        }
        add(keyOf(args[at], start) as string, evidence, file);
      } else if (/^str(case)?cmp$/.test(name) && value) {
        const side = args.findIndex(argument => literalOf(argument) !== undefined);
        if (side < 0) continue;
        const word = literalOf(args[side]) as string;
        const variable = args[1 - side]?.text;
        const prefix = prefixAt(held, variable, start);
        let key: string | false = prefix ? prefix + word : KEY.test(word) && word;
        if (!key || variable === value) continue;
        if (prefix) compared.add(prefix);
        // `!name && …` is the key without a subsection.
        if (withoutSubsection(call.node)) key = key.replace('.*.', '.');
        add(key, analyze(guarded(fn, call, true), value, file), file);
      }
    }
    // A prefix whose rest is not compared with names: every name under it is read alike.
    for (const call of fn.calls) {
      const prefix = literalOf(call.args[1]);
      if (!value || call.name !== 'skip_prefix' || !prefix?.endsWith('.') || compared.has(prefix)) continue;
      const evidence = analyze(guarded(fn, call, false), value, file);
      if (evidence.types.size || evidence.values.size || evidence.open) add(`${prefix}*`, evidence, file);
    }
  }
  return found;
}

// git's integers take a unit, such as `512m`.
const UNITS = '^[-+]?[0-9]+[kKmMgG]?$';

// The schema of a value, and whether the source says more than "text".
export function schemaOf({ types, values, open, rejects, warns, minimum, maximum }: Evidence): {
  strong: boolean;
  schema: Schema;
} {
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
