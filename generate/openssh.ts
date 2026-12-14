// OpenSSH has no schema for sshd_config and ssh_config. The keywords come from the parser's tables, their types from
// what its switch does with the argument, and their descriptions from the manual pages.
import path from 'node:path';
import { unwrap } from '../lib/docs.ts';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { deprecated, document, many, sorted } from '../lib/shape.ts';
import { args, children, defines, match, matches, type Node, parse, string, table } from '../lib/source.ts';
import { tags, type Versioning } from '../lib/versions.ts';
import * as oracle from './openssh/oracle.ts';

const REPOSITORY = 'openssh/openssh-portable';
// The parser ignores case and some tables are lowercase: the spelling of aliases, which no manual lists.
const ALIASES = [
  'ChallengeResponseAuthentication',
  'DSAAuthentication',
  'HostBasedAcceptedKeyTypes',
  'HostbasedKeyTypes',
  'HostDSAKey',
  'IdentityFile2',
  'KeepAlive',
  'PubkeyAcceptedKeyTypes',
  'SKeyAuthentication',
  'SmartcardDevice',
  'TISAuthentication',
];
// Opcodes of keywords that are no longer used, and the macro names that are not opcodes.
const DEAD = /^(?:[so](?:Deprecated|Ignore|Unsupported|BadOption)$|SSHCONF_)/;

// A row such as `{ "port", sPort, SSHCFG_GLOBAL }`: the name and the opcode. Rows inside `#if` blocks are read too.
const TABLE_ROW = '(initializer_list . (string_literal) @name . (identifier) @opcode)';
// In a macro's body: a declaration such as `SSHCONF_STRING(pid_file, PidFile, …)`, or another macro, which a list of
// bare names makes the grammar read as a type.
const IN_BODY = `
  (call_expression
    function: (identifier) @macro (#match? @macro "^SSHCONF_(INT|INTFLAG|STRING|STRARRAY|CUSTOM|ALIAS)$")
    arguments: (argument_list) @arguments)
  ([(identifier) (type_identifier)] @name (#match? @name "^SSHD_CONFIG_"))`;

// The keyword a macro of servconf.h declares, and its opcode.
function macroKeyword(macro: string, args: string[]): { name: string; opcode: string } {
  // CUSTOM and ALIAS take the name first; STRARRAY third; the others second.
  let at = macro === 'STRARRAY' ? 2 : 1;
  if (macro === 'CUSTOM' || macro === 'ALIAS') at = 0;
  const name = args[at];
  // The second argument of ALIAS is the keyword it stands for.
  return { name, opcode: `s${macro === 'ALIAS' ? args[1] : name}` };
}

// The macros `SSHD_CONFIG_ENTRIES` expands to, in order: { macro, args }. Each definition of a macro counts, as the
// table holds every keyword some build accepts. A macro's body is text to the C grammar, so it is parsed on its own.
async function configMacros(header: string): Promise<{ macro: string; args: string[] }[]> {
  const defined = new Map<string, Node[]>();
  for (const { name, body } of defines(await parse('c', header))) {
    if (body === undefined) continue;
    defined.set(name, [...(defined.get(name) ?? []), await parse('c', body)]);
  }
  const found: { macro: string; args: string[] }[] = [];
  const expand = (name: string, seen: Set<string>) => {
    for (const body of seen.has(name) ? [] : (defined.get(name) ?? [])) {
      for (const { macro, arguments: list, name: inner } of matches(body, IN_BODY)) {
        if (inner) expand(inner.text, new Set([...seen, name]));
        else found.push({ macro: macro.text.slice('SSHCONF_'.length), args: args(list).map(arg => arg.text) });
      }
    }
  };
  expand('SSHD_CONFIG_ENTRIES', new Set());
  return found;
}

// The comment on the line of a table row, as in `{ "dsaauthentication", sPubkeyAuthentication }, /* alias */`.
function rowComment(row: Node): string {
  let next = row.nextSibling;
  if (next?.type === ',') next = next.nextSibling;
  return next?.type === 'comment' && next.startPosition.row === row.endPosition.row ? next.text : '';
}

// The flags of a keyword, such as `SSHCFG_ALL`, among a macro's arguments or a row's values.
const FLAGS = /\bSSHCFG_(?:GLOBAL|MATCH|ALL)\b/;

interface Keywords {
  // Lowercase keyword to opcode.
  found: Map<string, string>;
  // The keywords that are aliases of others, or obsolete.
  aliases: Set<string>;
  // Lowercase keyword to its spelling in the macros.
  spelling: Map<string, string>;
  // Lowercase keyword to the flags that say where it may stand.
  flags: Map<string, string>;
}

// Keyword to opcode, and to the flags that say where it may stand. Newer sshd builds its table from the macros in
// servconf.h.
async function keywords(root: Node, header: string): Promise<Keywords> {
  const rows = table(root, 'keywords');
  if (!rows) throw new Error('No keyword table');
  const found = new Map<string, string>();
  const aliases = new Set<string>();
  const spelling = new Map<string, string>();
  const flags = new Map<string, string>();
  const add = (name: string, opcode: string, flag = '') => {
    const lower = name.toLowerCase();
    if (DEAD.test(opcode) || found.has(lower)) return;
    found.set(lower, opcode);
    flags.set(lower, flag);
  };
  // The macro stands where rows would, so the grammar sees it as a stray name.
  if (match(rows, '((identifier) @entries (#eq? @entries "SSHD_CONFIG_ENTRIES"))')) {
    for (const { macro, args } of await configMacros(header)) {
      const { name, opcode } = macroKeyword(macro, args);
      add(
        name,
        opcode,
        args.find(arg => FLAGS.test(arg)),
      );
      spelling.set(name.toLowerCase(), name);
      if (macro === 'ALIAS') aliases.add(name.toLowerCase());
    }
  }
  for (const { name, opcode } of matches(rows, TABLE_ROW)) {
    const keyword = string(name);
    const row = name.parent;
    if (!row) continue;
    add(
      keyword,
      opcode.text,
      children(row)
        .slice(2)
        .find(value => FLAGS.test(value.text))?.text,
    );
    if (/alias|obsolete/.test(rowComment(row))) aliases.add(keyword);
  }
  return { found, aliases, spelling, flags };
}

// `switch (opcode) { … }` in the function that parses a line.
const LINE_SWITCH = `(function_definition
  declarator: (function_declarator declarator: (identifier) @function (#match? @function "^process_\\\\w*config_line_depth$"))
  body: (compound_statement (switch_statement
    condition: (parenthesized_expression (identifier) @subject (#eq? @subject "opcode"))
    body: (compound_statement) @cases)))`;

// A `case X:` label (null for `default:`) or a statement of a switch.
interface Piece {
  label?: string | null;
  statement?: Node;
}

// The labels and statements of a switch in source order, as the compiler sees them with every `#if` branch kept:
// `{ label }` for `case X:` (null for `default:`), then the statements after it. Those of a nested switch are its own.
function flatten(node: Node, out: Piece[] = []): Piece[] {
  if (node.type === 'case_statement') {
    const value = node.childForFieldName('value');
    out.push({ label: value?.text ?? null });
    for (const child of children(node)) if (child.id !== value?.id) flatten(child, out);
  } else if (/^preproc_(if|ifdef|else|elif|elifdef)$/.test(node.type)) {
    const condition = node.childForFieldName('name') ?? node.childForFieldName('condition');
    for (const child of children(node)) if (child.id !== condition?.id) flatten(child, out);
  } else if (node.type !== 'comment' && !node.type.startsWith('preproc_')) out.push({ statement: node });
  return out;
}

// Opcode to the statements that handle it; stacked labels share the statements after them. Labels after `default:`
// are not reached.
function cases(root: Node): Map<string, Node[]> {
  const body = match(root, LINE_SWITCH)?.cases;
  const out = new Map<string, Node[]>();
  let waiting: string[] = [];
  let code: Node[] = [];
  const settle = () => {
    if (!code.length) return;
    for (const opcode of waiting) out.set(opcode, code);
    waiting = [];
    code = [];
  };
  for (const { label, statement } of body ? children(body).flatMap(child => flatten(child)) : []) {
    if (statement) {
      if (waiting.length) code.push(statement);
      continue;
    }
    settle();
    if (label === null) break;
    waiting.push(label as string);
  }
  settle();
  return out;
}

// `multistate multistate_flag[] = { { "yes", 1 }, … };`: the name and the list.
const VALUE_LIST = `(declaration
  type: (struct_specifier name: (type_identifier) @type (#eq? @type "multistate"))
  declarator: (init_declarator
    declarator: (array_declarator declarator: (identifier) @name (#match? @name "^multistate_"))
    value: (initializer_list) @list))`;

// Name of each value list to its words.
function multistates(root: Node): Map<string, string[]> {
  return new Map(
    matches(root, VALUE_LIST).map(({ name, list }) => [
      name.text,
      children(list).flatMap(row => {
        const word = row.type === 'initializer_list' ? row.namedChild(0) : null;
        return word?.type === 'string_literal' ? [string(word)] : [];
      }),
    ]),
  );
}

// What a case does, read from its statements: the labels it jumps to or defines, the functions it calls, the value
// list it picks, the fields it indexes or names, and whether it loops over the arguments.
// Separate patterns, not an alternation: a predicate fails when its capture is absent.
const FACTS = `
  (goto_statement label: (statement_identifier) @goto)
  (labeled_statement label: (statement_identifier) @label)
  (call_expression function: (identifier) @call)
  (assignment_expression left: (identifier) @pointer (#eq? @pointer "multistate_ptr") right: (identifier) @list)
  (subscript_expression argument: (field_expression field: (field_identifier) @indexed))
  (field_identifier) @field
  (assignment_expression right: (identifier) @taken (#eq? @taken "strs"))
  (while_statement condition: (parenthesized_expression (binary_expression left: (parenthesized_expression
    (assignment_expression left: (identifier) @argument (#match? @argument "^arg2?$")
      right: (call_expression function: (identifier) @next (#eq? @next "argv_next")))))))`;

interface Facts {
  goto: Set<string>;
  label: Set<string>;
  call: Set<string>;
  indexed: Set<string>;
  field: Set<string>;
  taken: Set<string>;
  // The value list the case picks.
  list?: string;
  loops?: boolean;
  parses(name: string): boolean;
}

const COLLECTED = ['goto', 'label', 'call', 'indexed', 'field', 'taken'] as const;

function facts(code: Node[]): Facts {
  const out: Facts = {
    goto: new Set(),
    label: new Set(),
    call: new Set(),
    indexed: new Set(),
    field: new Set(),
    taken: new Set(),
    // Being the shared parser is the same as jumping to it.
    parses: name => out.goto.has(name) || out.label.has(name),
  };
  for (const node of code) {
    for (const found of matches(node, FACTS)) {
      for (const kind of COLLECTED) if (found[kind]) out[kind].add(found[kind].text);
      if (found.list && !out.list) out.list = found.list.text;
      if (found.next) out.loops = true;
    }
  }
  return out;
}

// Calls that read a number, which may have a unit, and the shared time parser: the value may be written as a number.
const READS_NUMBER = ['convtime', 'atoi_err', 'a2port', 'sscanf', 'scan_scaled'];
// Shared parsers, and calls that append: the keyword takes several values.
const LIST_PARSERS = /^parse_(filenames|char_array|allowdeny\w+)$/;
const APPENDS =
  /^(opt_array_append\d*|add_(identity|certificate)_file|add_(local|remote)_forward|queue_listen_addr|servconf_add_host\w*)$/;

// The schema of a keyword, from the statements of its case.
function typed(code: Node[], states: Map<string, string[]>): Schema {
  const seen = facts(code);
  // Only a jump to the shared parser, or being it, proves that nothing else is accepted.
  if (seen.parses('parse_flag') || seen.parses('parse_multistate')) {
    const name = seen.list || (seen.parses('parse_flag') && 'multistate_flag');
    const values = states.get(name as string);
    if (!values) throw new Error(`Unknown value list: ${name}`);
    return { type: 'string', enum: values };
  }
  if (seen.parses('parse_int')) return { type: 'integer', minimum: 0 };
  const number = seen.parses('parse_time') || [...seen.call].some(call => READS_NUMBER.includes(call));
  const scalar = { type: number ? ['string', 'integer'] : 'string' };
  return takesMany(seen) ? many(scalar) : scalar;
}

// Whether a keyword takes several values, on one line or over several.
const takesMany = (seen: Facts) =>
  [...seen.goto].some(label => LIST_PARSERS.test(label)) ||
  seen.loops ||
  [...seen.call].some(call => APPENDS.test(call)) ||
  seen.indexed.has('ports') ||
  seen.field.has('subsystem_name');

// Label to the statements from it to the end of its case: what a `goto` runs.
function labelled(handlers: Map<string, Node[]>): Map<string, Node[]> {
  const out = new Map<string, Node[]>();
  for (const code of handlers.values()) {
    code.forEach((statement, at) => {
      const label = statement.childForFieldName('label');
      if (statement.type === 'labeled_statement' && label) out.set(label.text, code.slice(at));
    });
  }
  return out;
}

// A case's statements and those of every label it jumps to.
function reached(code: Node[], labels: Map<string, Node[]>): Node[] {
  const out = [...code];
  const seen = new Set<string>();
  for (let at = 0; at < out.length; at++) {
    for (const { goto } of matches(out[at], '(goto_statement label: (statement_identifier) @goto)')) {
      if (seen.has(goto.text) || !labels.has(goto.text)) continue;
      seen.add(goto.text);
      out.push(...(labels.get(goto.text) as Node[]));
    }
  }
  return out;
}

// Calls that make a path of the value, and calls that keep it as a host key or certificate file.
const PATH_CALLS = /^(derelativise_path|tilde_expand_filename|servconf_add_host(key|cert))$/;
// Where a case stores the value: `if (*activep …) target = …;`. The condition tells whether a later line may replace it.
const STORE = `(if_statement
  condition: (parenthesized_expression) @condition (#match? @condition "activep")
  consequence: (_) @then)`;
const TARGET = `(assignment_expression left: [(field_expression) (pointer_expression)] @target)`;
// The loop over a line's arguments.
const ARGUMENT_LOOP = `(while_statement condition: (parenthesized_expression (binary_expression left: (parenthesized_expression
  (assignment_expression right: (call_expression function: (identifier) @next (#eq? @next "argv_next"))))))) @loop`;

// The opcodes of keywords that structure the file rather than set an option.
const BLOCKS = ['sMatch', 'sInclude'];

interface Rule {
  repeat: string;
  'x-value'?: string;
}

// How lines that repeat a keyword combine, and what its value is, from what its case and the labels it jumps to do.
function rule(code: Node[], labels: Map<string, Node[]>): Rule {
  const all = reached(code, labels);
  const seen = facts(all);
  const stores = all.flatMap(node => matches(node, STORE)).filter(({ then }) => match(then, TARGET));
  // `if (*activep)` alone stores every line's value; a condition that the option is still unset keeps the first.
  const bare = stores.some(({ condition }) => condition.text.replace(/\s/g, '') === '(*activep)');
  const guarded = stores.some(({ condition }) => condition.text.replace(/\s/g, '') !== '(*activep)');
  // A store inside the loop over the arguments takes each value on its own, so each line adds its values.
  const loops = all.flatMap(node => matches(node, ARGUMENT_LOOP)).map(({ loop }) => loop);
  const storesEach = stores.some(({ then }) =>
    loops.some(loop => then.startIndex >= loop.startIndex && then.endIndex <= loop.endIndex),
  );
  let repeat = 'first-wins';
  // Subsystem keeps the first line of each subsystem name.
  if (seen.field.has('subsystem_name')) repeat = 'keyed-first-wins';
  // A list read into `strs` is kept only when the option has none yet: the first line wins.
  else if (seen.taken.has('strs')) repeat = 'first-wins';
  else if (
    [...seen.call].some(call => APPENDS.test(call)) ||
    seen.indexed.has('ports') ||
    [...seen.goto].some(label => LIST_PARSERS.test(label)) ||
    storesEach
  )
    repeat = 'append';
  else if (bare && !guarded) repeat = 'last-wins';
  const out: Rule = { repeat };
  if ([...seen.call].some(call => PATH_CALLS.test(call))) out['x-value'] = 'path';
  // The field the value goes in names it a command, as `authorized_keys_command`. Subsystem's value starts with a name.
  else if (repeat !== 'keyed-first-wins' && [...seen.field].some(field => /_command$/.test(field)))
    out['x-value'] = 'command';
  return out;
}

// The arguments of `.It Cm`, as in `.It Cm Host , Cm Match`.
const KEYWORD_ITEM = /^\.It Cm (.+)$/;
const KEYWORD_SEPARATOR = /\s*,\s*Cm\s+|\s+/;
// Comments, and macros that only lay out the page.
const LAYOUT_LINE = /^\.(Bl|El|Bd|Ed|Sm|Bk|Ek)\b/;

interface Documented {
  name: string;
  description: string;
}

// The top-level `.It Cm Keyword` items of an mdoc page, as plain text.
function manual(source: string): Map<string, Documented> {
  const found = new Map<string, Documented>();
  const program = source.match(/^\.Nm (\S+)/m)?.[1] || '';
  // How deep in `.Bl` lists the line is, and the keywords and text of the current item.
  let depth = 0;
  let names: string[] = [];
  let lines: string[] = [];
  const flush = () => {
    const description = unwrap(lines);
    for (const name of names) found.set(name.toLowerCase(), { name, description });
    names = [];
    lines = [];
  };
  for (const line of source.split('\n')) {
    if (line.startsWith('.Sh ')) flush();
    if (line.startsWith('.Bl')) depth++;
    if (line.startsWith('.El')) depth--;
    const item = depth === 1 && line.match(KEYWORD_ITEM);
    if (item) {
      flush();
      names = item[1].split(KEYWORD_SEPARATOR).filter(name => /^[A-Za-z]\w+$/.test(name));
      continue;
    }
    if (!names.length || line.startsWith('.\\"') || LAYOUT_LINE.test(line)) continue;
    lines.push(roff(line, program));
  }
  flush();
  return found;
}

// A macro name on its own, such as `Ar` or `Pa`: dropped, its arguments are the text.
const INLINE_MACRO = /(^| )(It|Cm|Ar|Pa|Ev|Li|Em|Sx|Va|Dv|Fl|Ic|No|Pf|Op|Oo|Oc)(?= |$)/g;

// A macro line, such as `Xr ssh 1 ,` once its dot is gone, as text.
function macroText(line: string, program: string): string {
  return (
    line
      // `Xr ssh 1` is ssh(1).
      .replace(/\bXr (\S+) (\d)/g, '$1($2)')
      // `Dq some words .` is "some words".
      .replace(/\b(?:Qq|Dq|Ql|Sq) (.*?)((?: [.,;:)])*)$/, '"$1"$2')
      // A bare `Nm` is the name of the program.
      .replace(/^Nm\b(?! \w)|\bNm\b/, program)
      .replace(INLINE_MACRO, '')
      // `Ns` removes the space around it.
      .replace(/ Ns ?/g, '')
      // Punctuation is its own argument.
      .replace(/ ([.,;:)])(?= |$)/g, '$1')
      .replace(/\( /g, '(')
      .trim()
  );
}

// One line of an item as plain text.
function roff(line: string, program: string): string {
  if (/^\.Pp/.test(line)) return '';
  if (line.startsWith('.')) line = macroText(line.slice(1), program);
  return (
    line
      // The zero-width `\&`, the dashes `\(en` and `\(em`, the minus `\-` and the backslash `\e`.
      .replace(/\\&/g, '')
      .replace(/\\\(en|\\\(em/g, '-')
      .replace(/\\-/g, '-')
      .replace(/\\e/g, '\\')
  );
}

// The keyword an alias stands for: another with its opcode that the manual documents.
function canonicalName(
  opcode: string,
  found: Map<string, string>,
  aliases: Set<string>,
  documented: Map<string, Documented>,
): string | undefined {
  const same = [...found].find(([other, code]) => code === opcode && !aliases.has(other) && documented.has(other));
  return same?.[0];
}

// An alias is documented under the keyword it stands for.
function describeKeyword(
  lower: string,
  opcode: string,
  { found, aliases }: Keywords,
  documented: Map<string, Documented>,
): string | undefined {
  const own = documented.get(lower)?.description;
  if (own) return own;
  const canonical = aliases.has(lower) ? canonicalName(opcode, found, aliases, documented) : undefined;
  return canonical && `Alias of ${documented.get(canonical)?.name}.`;
}

// `source` is servconf.c or readconf.c, `page` its manual, `header` servconf.h where the table lives there.
export async function convert(source: string, page: string, title: string, header = ''): Promise<Schema> {
  return (await read(source, page, title, header)).schema;
}

// The schema, and per keyword how repeated lines combine, where it may stand and what its value is.
export async function read(
  source: string,
  page: string,
  title: string,
  header = '',
): Promise<{ schema: Schema; keys: Record<string, Schema> }> {
  const root = await parse('c', source);
  const found = await keywords(root, header);
  const handlers = cases(root);
  const states = multistates(root);
  const documented = manual(page);
  const labels = labelled(handlers);
  const properties: Record<string, Schema> = {};
  const keys: Record<string, Schema> = {};
  const unnamed: string[] = [];
  for (const [lower, opcode] of found.found) {
    // The tables are lowercase: the spelling comes from the manual, the macros or ALIASES.
    const name =
      documented.get(lower)?.name || found.spelling.get(lower) || ALIASES.find(alias => alias.toLowerCase() === lower);
    if (!name) {
      unnamed.push(lower);
      continue;
    }
    const code = handlers.get(opcode);
    if (code === undefined) throw new Error(`No handler for ${opcode}`);
    const description = describeKeyword(lower, opcode, found, documented);
    const schema = { ...typed(code, states), ...(description && { description }) };
    properties[name] = found.aliases.has(lower) ? deprecated(schema) : schema;
    // Each Match line opens a block and each Include line reads files: every line counts.
    const { repeat, ...value }: Rule = BLOCKS.includes(opcode) ? { repeat: 'append' } : rule(code, labels);
    keys[name] = {
      repeat,
      // Read from servconf.c; confirm() marks those `sshd -T` showed.
      'x-source': 'source',
      ...(/\bSSHCFG_(MATCH|ALL)\b/.test(found.flags.get(lower) as string) && { scope: ['Match'] }),
      // An array of a keyword whose lines do not add up is the values of one line, separated by spaces.
      ...(properties[name].anyOf && ['first-wins', 'last-wins'].includes(repeat) && { join: ' ' }),
      ...value,
      ...(documented.has(lower) && { 'x-docs': `${title}(5)#${documented.get(lower)?.name}` }),
    };
  }
  // A keyword nothing spells would be rejected as unknown.
  if (unnamed.length > 3) throw new Error(`Undocumented keywords: ${unnamed.join(', ')}`);
  // The manual writes `Hostname`; most configurations write `HostName`.
  if (properties.Hostname) {
    properties.HostName = properties.Hostname;
    keys.HostName = keys.Hostname;
  }
  return { schema: document({ title, additionalProperties: false, properties: sorted(properties) }), keys };
}

// A release tag such as `V_9_9_P1`.
const TAG = /^V_(\d+)_(\d+)_P(\d+)$/;
// Newest first. Upstream tags no pre-releases.
const versioning: Versioning<number[]> = {
  parse: tag => tag.match(TAG)?.slice(1).map(Number),
  prerelease: () => false,
  compare: (a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2],
};

// A schema is evidently incomplete when it has too few keywords, enums or descriptions.
function incomplete(name: string, schema: Schema): string[] {
  const all: Schema[] = Object.values(schema.properties);
  const enums = all.filter(property => property.enum).length;
  const described = all.filter(property => property.description).length;
  if (all.length >= 80 && enums >= 20 && described >= 75) return [];
  return [`${name}: ${all.length} keywords, ${enums} enums, ${described} described`];
}

const generator = defineGenerator({
  app: 'openssh',
  repository: REPOSITORY,
  versions: tags(REPOSITORY, versioning),
  // sshd's table may be built from servconf.h's macros.
  sources: {
    sshd: 'servconf.c',
    sshdHeader: 'servconf.h',
    sshdPage: 'sshd_config.5',
    ssh: 'readconf.c',
    sshPage: 'ssh_config.5',
  },
  async convert(files, { ref, release }) {
    const sshd = await read(files.sshd, files.sshdPage, 'sshd_config', files.sshdHeader);
    const ssh = await read(files.ssh, files.sshPage, 'ssh_config');
    // sshd -T decides sshd's rules where it shows them; ssh_config's wait for an oracle of their own.
    const record = path.join(import.meta.dirname, 'openssh/observed', `${release.version}.json`);
    const keys = await oracle.decide(release.version, sshd.keys, sshd.schema, record);
    const upstream = { url: `https://github.com/${REPOSITORY}/tree/${ref}`, version: release.version };
    return {
      schemas: { sshd_config: sshd.schema, ssh_config: ssh.schema },
      // shared: lib/format.ts types `upstream` as a string, but format.schema.json takes { url, version }.
      formats: { sshd_config: { syntax: 'openssh', upstream: upstream as unknown as string, keys } },
    };
  },
  expect: ({ schemas }) => Object.entries(schemas).flatMap(([name, schema]) => incomplete(name, schema)),
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
