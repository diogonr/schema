// Reads the `struct ctl_table` entries of the kernel's C source as syntax trees: every /proc/sys key with its type,
// range and mode. What it cannot resolve is left out of the schema, never guessed.
import {
  children,
  declared,
  functions,
  defines as macros,
  match,
  matches,
  type Node,
  parse,
  string,
} from '../../lib/source.ts';

// shared: a required child of a node by its field name
const required = (node: Node, name: string): Node => {
  const child = node.childForFieldName(name);
  if (!child) throw new Error(`No ${name} in a ${node.type}`);
  return child;
};

// Tables registered under a path built at run time, one per network device.
const PER_DEVICE: Record<string, string[]> = {
  devinet_sysctl: ['net/ipv4/conf/*'],
  addrconf_sysctl: ['net/ipv6/conf/*'],
  neigh_sysctl_template: ['net/ipv4/neigh/*', 'net/ipv6/neigh/*'],
  mpls_dev_table: ['net/mpls/conf/*'],
};
// Templates that one file copies and another registers.
const ELSEWHERE: Record<string, string[]> = {
  ipv6_icmp_table_template: ['net/ipv6/icmp'],
  ipv6_route_table_template: ['net/ipv6/route'],
};

const CONSTANTS: Record<string, number> = {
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

// Attributes and annotations the kernel's headers define as macros, such as `__read_mostly`, `__init` and `__user`:
// lower-case names that stand for nothing, for an `__attribute__`, for a section, or for another of them. The grammar
// does not know them, and reads a declaration that has one as an error.
function attributes(definitions: Map<string, string[]>): Set<string> {
  const found = new Set<string>();
  for (let grown = true; grown; ) {
    grown = false;
    for (const [name, bodies] of definitions) {
      if (found.has(name) || !/^__[a-z][a-z0-9_]*$/.test(name)) continue;
      if (!bodies.some(body => !body || /^(__attribute__|__section)\s*\(/.test(body) || found.has(body))) continue;
      found.add(name);
      grown = true;
    }
  }
  return found;
}
// The preprocessor's work on them, which the grammar does not do: each is blanked before a file is parsed, with as many
// spaces so that positions hold.
const blanking = (names: Set<string>) => {
  const pattern = new RegExp(`\\b(?:${[...names].join('|')})\\b`, 'g');
  return (text: string) => text.replace(pattern, name => ' '.repeat(name.length));
};

// Each `#define` without parameters, and whether its body is on one line.
const defines = (root: Node) =>
  macros(root).map(({ name, body }) => ({ name, value: body?.trim() ?? '', line: !body?.includes('\\') }));

// A C expression read on its own, as the initializer of a declaration. Results are kept, as the same text recurs.
const VALUE = '(translation_unit . (declaration declarator: (init_declarator value: (_) @value)) .)';
const expressions = new Map<string, Node | undefined>();
async function expression(text: string | undefined): Promise<Node | undefined> {
  if (text === undefined) return;
  if (!expressions.has(text)) expressions.set(text, match(await parse('c', `int _ = ${text};`), VALUE)?.value);
  return expressions.get(text);
}

// The integer types whose arrays a sysctl reads as a vector of numbers.
const VECTOR_TYPE = /(^|\s)(int|long|u8|u16|u32|unsigned)$/;
// `int name[N]`, as a variable, a field or a parameter: the names of the arrays of integers that are not of one.
function arrays(root: Node, into: Set<string>) {
  for (const { array } of matches(root, '(array_declarator) @array')) {
    const name = array.childForFieldName('declarator');
    if (!name || !/^(identifier|field_identifier)$/.test(name.type)) continue;
    if (array.childForFieldName('size')?.text === '1') continue;
    let holder = array.parent;
    while (holder?.type === 'init_declarator' || holder?.type === 'array_declarator') holder = holder.parent;
    const type = /declaration$/.test(holder?.type ?? '') && holder?.childForFieldName('type');
    if (type && VECTOR_TYPE.test(type.text.replace(/\s+/g, ' '))) into.add(name.text);
  }
}

// The size in bytes of the types a sysctl's data has, on a 64-bit build.
const TYPE_SIZE = Object.fromEntries(
  Object.entries({
    1: 'char,signed char,unsigned char,bool,_Bool,u8,s8,__u8,__s8',
    2: 'short,unsigned short,short int,unsigned short int,u16,s16,__u16,__s16',
    4: 'int,signed,signed int,unsigned,unsigned int,uint,u32,s32,__u32,__s32,gid_t,uid_t,kgid_t,kuid_t,pid_t',
    8: 'long,long int,signed long,unsigned long,unsigned long int,long unsigned int,ulong,long long,unsigned long long,u64,s64,__u64,__s64,size_t,ssize_t',
  }).flatMap(([bytes, names]) => names.split(',').map(name => [name, Number(bytes)])),
);

// A declared variable or field: the type's text and the text of each array dimension (a number for `[]` with an
// initializer list). `unknown` for a pointer or a function. Text, not nodes, so that the trees of the headers can be let
// go.
interface Shape {
  type: string;
  dimensions: (string | number | undefined)[];
  unknown?: boolean;
}
type Declarations = Map<string, Shape[]>;

// Each variable and field declared under `node`, as name to the shapes it is declared with.
function declarations(node: Node, into: Declarations = new Map()): Declarations {
  for (const { declaration } of matches(node, '[(declaration) (field_declaration)] @declaration')) {
    const type = declaration.childForFieldName('type');
    if (!type) continue;
    for (const first of declaration.childrenForFieldName('declarator')) {
      let declarator: Node | null = first;
      const shape: Shape = { type: type.text.replace(/\s+/g, ' '), dimensions: [] };
      let values: Node | null | undefined;
      while (declarator && !/^(field_)?identifier$/.test(declarator.type)) {
        if (declarator.type === 'init_declarator') values = declarator.childForFieldName('value');
        else if (declarator.type === 'array_declarator') {
          const size = declarator.childForFieldName('size');
          shape.dimensions.push(
            size ? size.text : values?.type === 'initializer_list' ? children(values).length : undefined,
          );
        } else shape.unknown = true;
        declarator = declarator.childForFieldName('declarator');
      }
      if (!declarator) continue;
      into.set(declarator.text, [...(into.get(declarator.text) || []), shape]);
    }
  }
  return into;
}

// What an expression's names and parts stand for: `value` the expression of a name, `element` that of an element of an
// array, `sizeof` the bytes of a `sizeof`.
interface Scope {
  value(name: string): Promise<Node | undefined> | Node | undefined;
  element(name: string, index: number): Node | undefined;
  sizeof?(node: Node): Promise<number | undefined>;
}

// The bytes a declared shape takes, or undefined.
async function bytes(shape: Shape, scope: Scope): Promise<number | undefined> {
  let total = shape.unknown ? undefined : TYPE_SIZE[shape.type];
  for (const dimension of shape.dimensions) {
    if (total === undefined) return;
    const count = typeof dimension === 'number' ? dimension : await evaluate(await expression(dimension), scope);
    total = count !== undefined && count > 0 ? total * count : undefined;
  }
  return total;
}

// `sizeof(int)`, `sizeof(name)`, `sizeof(x.field)`, `sizeof(((struct s *)0)->field)`: the bytes, with `chain` the
// declarations to look a name up in, nearest first. A name the nearest scope that has it declares in two ways has none.
async function sizeOf(node: Node, chain: Declarations[], scope: Scope): Promise<number | undefined> {
  let inside = node.childForFieldName('value') ?? node.childForFieldName('type');
  while (inside?.type === 'parenthesized_expression') inside = inside.namedChild(0);
  if (!inside) return;
  const text = inside.text.replace(/\s+/g, ' ');
  // `sizeof(u32)` reads as the name of a variable.
  if (/^(type_descriptor|identifier)$/.test(inside.type) && Object.hasOwn(TYPE_SIZE, text)) return TYPE_SIZE[text];
  let name: string | undefined;
  if (inside.type === 'field_expression') name = required(inside, 'field').text;
  else if (inside.type === 'identifier') name = inside.text;
  // `sizeof(name)` of a name the grammar cannot tell from a type.
  else if (inside.type === 'type_descriptor' && inside.namedChildren.length === 1) name = text;
  const shapes = name === undefined ? undefined : chain.find(names => names.has(name))?.get(name);
  if (!shapes) return;
  const sizes = new Set(await Promise.all(shapes.map(shape => bytes(shape, scope))));
  return sizes.size === 1 ? [...sizes][0] : undefined;
}

// The element the generic vector handlers read: its bytes, and whether it may be negative.
interface Element {
  bytes: number;
  signed: boolean;
}
const ELEMENT: [RegExp, Element][] = [
  [/^proc_do(?:int|_roint)vec/, { bytes: 4, signed: true }],
  [/^proc_douintvec/, { bytes: 4, signed: false }],
  [/^proc_doulongvec/, { bytes: 8, signed: false }],
  [/^proc_dou8vec/, { bytes: 1, signed: false }],
];
const element = (handler: string | undefined) => ELEMENT.find(([pattern]) => pattern.test(handler ?? ''))?.[1];

// `int name = value;` and its relatives: the value a variable starts with.
const INTEGER_TYPE = /(^|\s)(int|long|u8|u16|u32|uint)$/;
function initialized(root: Node): Map<string, Node> {
  const found = new Map<string, Node>();
  for (const { type, declarator, value } of matches(
    root,
    '(declaration type: (_) @type declarator: (init_declarator declarator: (_) @declarator value: (_) @value))',
  )) {
    const name = declared(declarator);
    if (value.type === 'initializer_list' || !INTEGER_TYPE.test(type.text.replace(/\s+/g, ' '))) continue;
    if (name && !found.has(name)) found.set(name, value);
  }
  return found;
}

// A macro with parameters: `#define UCOUNT_ENTRY(name) { .procname = name, … }`.
const MACRO =
  '(preproc_function_def name: (identifier) @name parameters: (preproc_params) @parameters value: (preproc_arg) @body)';
// The grammar cannot read `##`, the operator that pastes two tokens: in the copy of a body that is parsed to find the
// parameters it stands as a `+` of the same length.
const PASTE = /##/g;
const unpasted = (body: string) => body.replace(PASTE, '+ ');

// A text as a list of entries, so that the rows of a table, a designated row and a macro's body all parse alike.
const LIST = 'int _[] = {\n';
const list = async (text: string) => match(await parse('c', `${LIST}${text}\n};`), '(initializer_list) @list')?.list;

// Whether an initializer list is an entry: it sets `.procname`.
const PROCNAME = '(initializer_pair designator: (field_designator (field_identifier) @field (#eq? @field "procname")))';
const designated = (pair: Node): string | undefined => {
  const designator = pair.type === 'initializer_pair' && pair.childForFieldName('designator');
  return designator && designator.type === 'field_designator' ? designator.namedChild(0)?.text : undefined;
};
const isEntry = (node: Node) =>
  node.type === 'initializer_list' && children(node).some(part => designated(part) === 'procname');

interface EntryMacro {
  parameters: string[];
  body: string;
  tree: Node;
  calls: Set<string>;
  sets: boolean;
}
type EntryMacros = Map<string, EntryMacro>;

// The macros of a file that stand for table entries, such as `UCOUNT_ENTRY("max_user_namespaces")`: those that set
// `.procname`, themselves or through another one.
async function entryMacros(root: Node): Promise<EntryMacros> {
  const macros = new Map<string, EntryMacro>();
  for (const { name, parameters, body } of matches(root, MACRO)) {
    const text = body.text.replace(/\\\r?\n/g, '\n');
    const tree = (await list(unpasted(text)))?.tree.rootNode;
    if (!tree) continue;
    macros.set(name.text, {
      parameters: children(parameters).map(parameter => parameter.text),
      body: text,
      tree,
      calls: new Set(matches(tree, '(call_expression function: (identifier) @call)').map(found => found.call.text)),
      sets: Boolean(match(tree, PROCNAME)),
    });
  }
  const entries = new Map([...macros].filter(([, macro]) => macro.sets));
  for (let grown = true; grown; ) {
    grown = false;
    for (const [name, macro] of macros) {
      if (entries.has(name) || ![...macro.calls].some(call => entries.has(call))) continue;
      entries.set(name, macro);
      grown = true;
    }
  }
  return entries;
}

// The text a call of an entry macro stands for: its body with the arguments in place of the parameters, tokens joined
// where it pastes them, and the macros it calls expanded in turn.
async function expand(call: Node, macros: EntryMacros, depth = 0): Promise<string> {
  const macro = macros.get(required(call, 'function').text) as EntryMacro;
  const args = children(required(call, 'arguments')).map(argument => argument.text);
  let text = '',
    at = 0;
  for (const { name } of matches(macro.tree, '(identifier) @name')) {
    const index = macro.parameters.indexOf(name.text);
    if (index < 0 || args[index] === undefined || name.startIndex < LIST.length) continue;
    const start = name.startIndex - LIST.length;
    text += macro.body.slice(at, start) + args[index];
    at = start + name.text.length;
  }
  text = (text + macro.body.slice(at)).replace(/\s*##\s*/g, '');
  return depth < 4 ? expandAll(text, macros, depth + 1) : text;
}

// A text with each call of an entry macro in it expanded.
async function expandAll(text: string, macros: EntryMacros, depth: number): Promise<string> {
  const tree = await list(text);
  let out = '',
    at = 0;
  for (const call of outermost(tree, macros)) {
    const start = call.startIndex - LIST.length;
    out += text.slice(at, start) + (await expand(call, macros, depth));
    at = start + call.text.length;
  }
  return out + text.slice(at);
}

// The calls of entry macros under `node` that no other one holds.
function outermost(node: Node | undefined, macros: EntryMacros): Node[] {
  if (!node) return [];
  if (node.type === 'call_expression' && macros.has(node.childForFieldName('function')?.text ?? '')) return [node];
  return children(node).flatMap(child => outermost(child, macros));
}

// An entry's fields: name to value.
type Fields = Record<string, Node | null>;

// The entries under `node`, those its entry macros stand for included.
async function entriesUnder(node: Node, macros: EntryMacros): Promise<Fields[]> {
  if (isEntry(node)) {
    const fields: Fields = {};
    for (const part of children(node)) {
      const name = designated(part);
      if (name) fields[name] = part.childForFieldName('value');
    }
    return [fields];
  }
  if (node.type === 'call_expression' && macros.has(node.childForFieldName('function')?.text ?? '')) {
    const expanded = await list(await expand(node, macros));
    return expanded ? entriesUnder(expanded, macros) : [];
  }
  const found: Fields[] = [];
  for (const child of children(node)) found.push(...(await entriesUnder(child, macros)));
  return found;
}

// `struct ctl_table name[] = { … }`, or a struct that holds one: `struct … { … } name = { … }`.
const TABLE = `(declaration
  type: (_) @type
  declarator: (init_declarator declarator: (_) @declarator value: (initializer_list) @value)) @declaration`;

interface TableEntry {
  name: string;
  table: string;
  fields: Fields;
}

// The tables of a file and their entries.
async function entries(root: Node, macros: EntryMacros): Promise<TableEntry[]> {
  const found: TableEntry[] = [];
  for (const { type, declarator, value } of matches(root, TABLE)) {
    const table = type.type === 'struct_specifier' && type.childForFieldName('name')?.text === 'ctl_table';
    const holder = type.type === 'struct_specifier' && type.childForFieldName('body');
    if (!(table && declarator.type === 'array_declarator') && !holder) continue;
    const name = declared(declarator);
    if (!name) continue;
    for (const fields of await entriesUnder(value, macros)) {
      const procname = fields.procname?.type === 'string_literal' && string(fields.procname);
      if (procname && !procname.includes('"')) found.push({ name: procname, table: name, fields });
    }
  }
  return found;
}

// The calls that register a table under a path.
const REGISTER = /^(?:__)?register_(?:net_)?sysctl(?:_table|_sz|_init)?$/;
const CALL = '(call_expression function: (identifier) @function arguments: (argument_list) @arguments)';

// The variable an argument names: `table`, `&table`, `table[0]`, `&table->field`.
function named(node: Node | undefined): string | undefined {
  let found: Node | null | undefined = node;
  if (found?.type === 'pointer_expression' && required(found, 'operator').text === '&') {
    found = found.childForFieldName('argument');
  }
  while (found && /^(subscript_expression|field_expression)$/.test(found.type))
    found = found.childForFieldName('argument');
  return found?.type === 'identifier' ? found.text : undefined;
}

const ASSIGNMENT = `
  (assignment_expression left: (_) @left operator: "=" right: (_) @right)
  (init_declarator declarator: (_) @declarator value: (_) @value)`;

// What a variable is set to in the file: `variable = template;`, `= kmemdup(template, …)`, `= &template[0]`, or
// `memcpy(variable, template, …)`. The first assignment counts, then the first copy.
function origins(root: Node): (variable: string) => string | undefined {
  const assigned = new Map<string, string>(),
    copied = new Map<string, string>();
  const source = (node: Node | null | undefined): string | undefined => {
    let value = node;
    if (value?.type === 'call_expression') {
      if (!/^kmemdup\w*$/.test(required(value, 'function').text)) return;
      value = children(required(value, 'arguments'))[0];
    }
    if (value?.type === 'pointer_expression' && required(value, 'operator').text === '&') {
      value = value.childForFieldName('argument');
    }
    if (value?.type === 'subscript_expression') value = value.childForFieldName('argument');
    return value?.type === 'identifier' ? value.text : undefined;
  };
  // The variable an assignment or a declaration sets.
  const target = ({ left, declarator }: { left?: Node; declarator?: Node }): string | undefined => {
    if (declarator) return declared(declarator);
    let node: Node | null | undefined = left;
    if (node?.type === 'pointer_expression') node = node.childForFieldName('argument');
    if (node?.type === 'field_expression') node = node.childForFieldName('field');
    return node?.type.endsWith('identifier') ? node.text : undefined;
  };
  // In source order, assignments and declarations alike.
  for (const found of matches<{ left?: Node; right?: Node; declarator?: Node; value?: Node }>(root, ASSIGNMENT)) {
    const name = target(found);
    const from = name && source(found.right ?? found.value);
    if (name && from && !assigned.has(name)) assigned.set(name, from);
  }
  for (const { function: called, arguments: list } of matches(root, CALL)) {
    const [to, from] = children(list);
    if (called.text !== 'memcpy' || to?.type !== 'identifier' || copied.has(to.text)) continue;
    const name = named(from);
    if (name) copied.set(to.text, name);
  }
  return variable => assigned.get(variable) ?? copied.get(variable);
}

// The directories each table of a file is registered under.
async function paths(
  root: Node,
  tables: Set<string>,
  define: (name: string) => string | undefined,
): Promise<Map<string, string[]>> {
  const registered = new Map<string, string[]>();
  const all = new Set<string>();
  const origin = origins(root);
  const alias = (start: string | undefined) => {
    let variable = start;
    const seen = new Set<string>();
    while (variable && !tables.has(variable) && !seen.has(variable)) {
      seen.add(variable);
      variable = origin(variable);
    }
    return variable && tables.has(variable) ? variable : undefined;
  };
  // A path is a string, or a macro that stands for one.
  const pathOf = async (argument: Node) => {
    if (argument.type === 'string_literal') return string(argument);
    const value = argument.type === 'identifier' ? await expression(define(argument.text)) : undefined;
    return value?.type === 'string_literal' ? string(value) : undefined;
  };
  for (const { function: called, arguments: list } of matches(root, CALL)) {
    if (!REGISTER.test(called.text)) continue;
    const args = children(list);
    let at = -1,
      path: string | undefined;
    for (let i = 0; i < args.length && at < 0; i++) {
      path = await pathOf(args[i]);
      if (path !== undefined) at = i;
    }
    if (at < 0 || !path || path.includes('%')) continue;
    all.add(path);
    const table = alias(named(args[at + 1]));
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
// The names of the functions a handler may hand its work to.
const DELEGATE = /^(?:(?:\w+_)?(?:proc|sysctl)_\w+|\w+_handler|\w+_sysctl\w*)$/;

// A copy of the entry a handler is given: `struct ctl_table copy;` or `copy = *table;`. One with an initializer list is
// a table built there.
const COPY = `
  (declaration type: (struct_specifier name: (type_identifier) @type (#eq? @type "ctl_table"))
    declarator: (identifier) @copy)
  (declaration type: (struct_specifier name: (type_identifier) @type (#eq? @type "ctl_table"))
    declarator: (init_declarator declarator: (identifier) @copy value: (_) @value))
  (assignment_expression left: (identifier) @copy
    right: (pointer_expression operator: "*" argument: (identifier) @entry (#match? @entry "^(table|ctl)$")))`;
// A field the code sets: `.extra1 = …` in an initializer, or `copy.extra1 = …`.
const SETS = `
  (initializer_pair designator: (field_designator (field_identifier) @field) value: (_) @value)
  (assignment_expression left: (field_expression operator: "." field: (field_identifier) @field) operator: "=" right: (_) @value)`;

// What a handler that copies the entry sets itself.
interface Extra {
  extra1?: Node;
  extra2?: Node;
  maxlen?: Node;
  // It builds a table, rather than changing a copy of the entry.
  built: boolean;
  // The code of the handler, where the arrays its fields name are declared.
  code: Node;
}
// What a handler reads and writes: its type, the generic handler it ends in, and the range it sets itself.
interface Kind {
  type: string;
  handler: string;
  extra?: Extra;
}

function classify(
  name: string | undefined,
  body: (name: string) => Node | undefined,
  seen = new Set<string>(),
): Kind | undefined {
  if (!name || seen.has(name)) return;
  seen.add(name);
  if (name === 'proc_dobool' || name === 'proc_do_static_key') return { type: 'boolean', handler: name };
  if (TEXT.test(name)) return { type: 'string', handler: name };
  if (INTEGER.test(name)) return { type: 'integer', handler: name };
  const code = body(name);
  if (!code) return;
  const calls = matches(code, '(call_expression function: (identifier) @call)').map(found => found.call.text);
  if (calls.includes('proc_dostring')) return { type: 'string', handler: 'proc_dostring' };
  for (const called of calls.filter(call => DELEGATE.test(call))) {
    const found = classify(called, body, seen);
    if (!found) continue;
    // A table built here has its own limits; a copy of the entry keeps those it does not replace.
    const copies = matches(code, COPY);
    const built = copies.some(copy => copy.value?.type === 'initializer_list');
    if (copies.length) {
      const set = matches(code, SETS);
      const own = (name: string) => {
        const value = set.find(found => found.field.text === name)?.value;
        // `copy.extra1 = copy.extra2` narrows the limits while running.
        const narrows =
          value && matches(value, '(field_identifier) @field').some(found => /^extra[12]$/.test(found.field.text));
        return narrows ? undefined : value;
      };
      // The size it reads, `.maxlen = sizeof(range)` of an array declared here, and the code that declares it.
      const extra: Extra = { extra1: own('extra1'), extra2: own('extra2'), maxlen: own('maxlen'), built, code };
      return { ...found, extra: found.extra || extra };
    }
    return found;
  }
}

// `(void *)`, `(unsigned long)`, `(int)`, `(long)`: casts that leave a number as it is.
const PLAIN_CAST = /^(?:void|unsigned\s+\w+|int|long)\s*\*?$/;

// The number a C expression stands for, or undefined. `scope` gives the expression a name stands for (`value`), and an
// element of an array (`element`).
async function evaluate(node: Node | null | undefined, scope: Scope, depth = 0): Promise<number | undefined> {
  if (!node || depth > 5) return;
  const value = await calculate(node, scope, depth);
  const result = value === undefined ? undefined : Math.trunc(Number(value));
  return Number.isSafeInteger(result) ? result : undefined;
}

async function calculate(node: Node, scope: Scope, depth: number): Promise<number | undefined> {
  const inner = (child: Node | null) => (child ? calculate(child, scope, depth) : undefined);
  switch (node.type) {
    case 'number_literal': {
      const literal = node.text.match(/^([-+]?)(0x[\da-f]+|\d+)[ul]*$/i);
      if (!literal) return;
      const magnitude = /^0\d/.test(literal[2]) ? Number.parseInt(literal[2], 8) : Number(literal[2]);
      return literal[1] === '-' ? -magnitude : magnitude;
    }
    case 'sizeof_expression':
      return scope.sizeof?.(node);
    case 'identifier':
      if (Object.hasOwn(CONSTANTS, node.text)) return CONSTANTS[node.text];
      return evaluate(await scope.value(node.text), scope, depth + 1);
    case 'parenthesized_expression':
      return node.namedChildren.length === 1 ? inner(node.namedChild(0)) : undefined;
    case 'cast_expression':
      return PLAIN_CAST.test(required(node, 'type').text) ? inner(node.childForFieldName('value')) : undefined;
    // `&limit`: the limit.
    case 'pointer_expression':
      return required(node, 'operator').text === '&' ? inner(node.childForFieldName('argument')) : undefined;
    // `sysctl_vals[2]`: an element of an array of constants.
    case 'subscript_expression': {
      const index = node.childForFieldName('index');
      if (!index || !/^\d+$/.test(index.text)) return;
      const element = scope.element(required(node, 'argument').text, Number(index.text));
      return element ? evaluate(element, scope, depth + 1) : undefined;
    }
    case 'unary_expression': {
      const value = await inner(node.childForFieldName('argument'));
      const operator = required(node, 'operator').text;
      if (value === undefined || !/^[-+]$/.test(operator)) return;
      return operator === '-' ? -value : value;
    }
    case 'binary_expression': {
      const a = await inner(node.childForFieldName('left'));
      const b = await inner(node.childForFieldName('right'));
      if (a === undefined || b === undefined) return;
      const operations: Record<string, () => number | undefined> = {
        '+': () => a + b,
        '-': () => a - b,
        '*': () => a * b,
        '/': () => (b ? Math.trunc(a / b) : undefined),
        '<<': () => a * 2 ** b,
        '>>': () => Math.floor(a / 2 ** b),
        '<': () => Number(a < b),
        '>': () => Number(a > b),
      };
      return operations[required(node, 'operator').text]?.();
    }
  }
}

const literalMode = (mode: Node | null | undefined) =>
  mode && /^0[0-7]{3}$/.test(mode.text) ? Number.parseInt(mode.text, 8) : undefined;

// The limits of an integer entry.
async function range(
  { handler = '', extra }: Partial<Kind>,
  fields: Fields,
  scope: Scope,
): Promise<{ minimum?: number; maximum?: number }> {
  // Jiffies and millisecond handlers compare in another unit than the one written.
  if (/jiffies/.test(handler)) return {};
  const out: { minimum?: number; maximum?: number } = {};
  if (/u8vec/.test(handler)) Object.assign(out, { minimum: 0, maximum: 255 });
  else if (/uintvec|ulongvec/.test(handler)) out.minimum = 0;
  if (extra || /_minmax/.test(handler)) {
    const limit = (name: 'extra1' | 'extra2') => (extra?.built ? extra[name] : (extra?.[name] ?? fields[name]));
    const minimum = await evaluate(limit('extra1'), scope);
    const maximum = await evaluate(limit('extra2'), scope);
    if (minimum !== undefined) out.minimum = minimum;
    if (maximum !== undefined) out.maximum = maximum;
  }
  if (out.minimum !== undefined && out.maximum !== undefined && out.minimum > out.maximum) return {};
  return out;
}

// A text of 1 to `count` whole numbers, separated by white space, as the kernel reads a vector: fewer leave the others
// as they are.
const numbers = (count: number, signed: boolean) => {
  const number = signed ? '-?\\d+' : '\\d+';
  return `^\\s*${number}(?:\\s+${number}){0,${count - 1}}\\s*$`;
};

// The limits of each number of a vector, as prose: { each }. The generic handlers hold every element to the same
// `*extra1` and `*extra2`; an array given there, such as `ip_local_port_range_min[]`, counts by its first element.
async function each(kind: Partial<Kind>, fields: Fields, scope: Scope): Promise<{ each?: string }> {
  const first: Scope = {
    ...scope,
    value: async name => (await scope.value(name)) ?? scope.element(name, 0),
  };
  const { minimum, maximum } = await range(kind, fields, first);
  const signed = element(kind.handler)?.signed ?? false;
  // What the pattern already says: an unsigned number is at least 0.
  if (maximum === undefined && (minimum === undefined || (!signed && minimum === 0))) return {};
  const lowest = minimum ?? (signed ? undefined : 0);
  if (maximum === undefined) return { each: `Each value: at least ${lowest}.` };
  if (lowest === undefined) return { each: `Each value: at most ${maximum}.` };
  return { each: `Each value: ${lowest}–${maximum}.` };
}

// The size `.maxlen` gives: { count } for `N * sizeof(…)`, { name } for `sizeof(name)` or `sizeof(x->name)`.
function size(maxlen: Node | null | undefined): { count?: number; name?: string } | undefined {
  if (maxlen?.type === 'binary_expression' && required(maxlen, 'operator').text === '*') {
    const count = required(maxlen, 'left');
    if (count.type === 'number_literal' && required(maxlen, 'right').type === 'sizeof_expression')
      return { count: Number(count.text) };
    return;
  }
  if (maxlen?.type !== 'sizeof_expression') return;
  let inside = maxlen.childForFieldName('value') ?? maxlen.childForFieldName('type');
  if (inside?.type === 'parenthesized_expression') inside = inside.namedChild(0);
  if (inside?.type === 'field_expression') return { name: required(inside, 'field').text };
  if (inside?.type === 'identifier') return { name: inside.text };
  // `sizeof(name)` of a name the grammar cannot tell from a type.
  if (inside?.type === 'type_descriptor' && inside.namedChildren.length === 1) return { name: inside.text };
}

// `name[] = { … }`: the values of an array.
const ARRAY = `(declaration declarator: (init_declarator
  declarator: (array_declarator declarator: (identifier) @name) value: (initializer_list) @values))`;

// What the source says of a key: `*` stands for a device, `each` is the limits of each number of a vector.
export interface Entry {
  type?: string;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  each?: string;
  readOnly?: true;
  // The file it was read from.
  file: string;
}
const FIELDS = ['type', 'minimum', 'maximum', 'pattern', 'each', 'readOnly'] as const;

// `files` maps a path in the kernel tree to its source. Returns each key, with what its entry says.
export async function read(files: Record<string, string>): Promise<Map<string, Entry>> {
  const sources = Object.entries(files)
    .filter(([file]) => !/(^|\/)(tests?\/|test[_-])|_test\.c$/.test(file))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const headers = sources.filter(([file]) => file.startsWith('include/')),
    others = sources.filter(([file]) => !file.startsWith('include/'));
  // The macros of the headers that stand for a number or a string, and those that are attributes.
  const globalDefines = new Map<string, string>(),
    definitions = new Map<string, string[]>();
  // The arrays of integers each file declares, those of the headers under ''.
  const vectors = new Map<string, Set<string>>([['', new Set()]]);
  // The variables and fields each file declares, those of the headers under ''.
  const declaredIn = new Map<string, Declarations>([['', new Map()]]);
  for (const [, source] of headers) {
    const root = await parse('c', source);
    for (const { name, value, line } of defines(root)) {
      definitions.set(name, [...(definitions.get(name) || []), value]);
      if (line && value && !globalDefines.has(name)) globalDefines.set(name, value);
    }
    arrays(root, vectors.get('') as Set<string>);
    declarations(root, declaredIn.get(''));
    root.tree.delete();
  }
  const prepare = blanking(attributes(definitions));

  const bodies = new Map<string, { file: string; body: Node }[]>(),
    initializers = new Map<string, Node>(),
    tables: [string, Node][] = [];
  for (const [file, source] of others) {
    const root = await parse('c', prepare(source));
    const arrayNames = new Set<string>();
    vectors.set(file, arrayNames);
    arrays(root, arrayNames);
    declaredIn.set(file, declarations(root));
    for (const { name, body } of functions(root)) {
      if (name) bodies.set(name, [...(bodies.get(name) || []), { file, body }]);
    }
    for (const { name, values } of matches(root, ARRAY))
      if (!initializers.has(name.text)) initializers.set(name.text, values);
    if (source.includes('ctl_table')) tables.push([file, root]);
  }

  const keys = new Map<string, Entry>();
  for (const [file, root] of tables) {
    const local = new Map(
      defines(root)
        .filter(({ line, value }) => line && value)
        .map(({ name, value }) => [name, value]),
    );
    const define = (name: string) => local.get(name) || globalDefines.get(name);
    const variables = initialized(root);
    const scope: Scope = {
      value: async name => {
        const text = define(name);
        return text ? expression(text) : variables.get(name);
      },
      element: (name, index) => {
        const values = initializers.get(name);
        return values && children(values)[index];
      },
    };
    // How many numbers an integer entry reads: the bytes `.maxlen` gives, of the table its handler builds when it
    // builds one, over those of the element its generic handler reads.
    const elements = async (kind: Kind, fields: Fields, from: string) => {
      const reads = element(kind.handler);
      if (!reads) return;
      const own = kind.extra?.maxlen;
      // A table built without `.maxlen` reads nothing; `.maxlen = table->maxlen` is the entry's.
      if (kind.extra?.built && !own) return;
      const inherited = own?.type === 'field_expression' && required(own, 'field').text === 'maxlen';
      const maxlen = own && !inherited ? own : fields.maxlen;
      // The handler's own variables first, such as `int range[2]`.
      const chain = [
        ...(own && maxlen === own && kind.extra ? [declarations(kind.extra.code)] : []),
        ...[declaredIn.get(from), declaredIn.get('')].filter(found => found !== undefined),
      ];
      const sized: Scope = { ...scope, sizeof: node => sizeOf(node, chain, scope) };
      const total = await evaluate(maxlen, sized);
      return total !== undefined && total > 0 && total % reads.bytes === 0 ? total / reads.bytes : undefined;
    };
    const body = (name: string) => {
      const found = bodies.get(name);
      return (found?.find(f => f.file === file) || found?.[0])?.body;
    };
    const listed = await entries(root, await entryMacros(root));
    const registered = await paths(root, new Set(listed.map(entry => entry.table)), define);
    for (const { name, table, fields } of listed) {
      for (const directory of registered.get(table) || []) {
        const pointer = fields.proc_handler?.type === 'pointer_expression';
        const handler = (pointer ? fields.proc_handler?.childForFieldName('argument') : fields.proc_handler)?.text;
        const kind = classify(handler, body);
        let type = kind?.type;
        const count = kind && type === 'integer' ? await elements(kind, fields, file) : undefined;
        const sized = size(fields.maxlen);
        const vector =
          (count !== undefined && count > 1) ||
          (count === undefined &&
            type !== 'string' &&
            sized &&
            ((sized.count ?? 0) > 1 ||
              (sized.name !== undefined && (vectors.get('')?.has(sized.name) || vectors.get(file)?.has(sized.name)))));
        if (vector) type = 'string';
        const key = `${directory}/${name}`.replaceAll('/', '.');
        const mode = literalMode(fields.mode);
        const schema: Omit<Entry, 'file'> = {
          ...(type && { type: type === 'boolean' ? 'integer' : type }),
          ...(type === 'boolean' && { minimum: 0, maximum: 1 }),
          ...(type === 'integer' && (await range(kind ?? {}, fields, scope))),
          ...(count !== undefined && count > 1 && { pattern: numbers(count, element(kind?.handler)?.signed ?? false) }),
          ...(count !== undefined && count > 1 && (await each(kind ?? {}, fields, scope))),
          ...(mode !== undefined && !(mode & 0o222) && { readOnly: true as const }),
        };
        const known = keys.get(key);
        if (!known) keys.set(key, { ...schema, file });
        // Declared twice, such as once per architecture: only what both say holds.
        else {
          for (const field of FIELDS) if (known[field] !== schema[field]) delete known[field];
          if (!known.type) delete known.pattern;
        }
      }
    }
  }
  return keys;
}
