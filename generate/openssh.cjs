// OpenSSH has no schema for sshd_config and ssh_config. The keywords come from the parser's tables, their types from
// what its switch does with the argument, and their descriptions from the manual pages.
const fs = require('node:fs');
const path = require('node:path');
const oracle = require('./openssh/oracle.cjs');
const { DIALECT, github, download, emit } = require('../lib/schema.cjs');
const { parse, matches, match, string } = require('../lib/source.cjs');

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

// `keywords[] = { … }`: the table of keyword names and opcodes.
const KEYWORD_TABLE = `(init_declarator
  declarator: (array_declarator declarator: (identifier) @name (#eq? @name "keywords"))
  value: (initializer_list) @table)`;
// A row such as `{ "port", sPort, SSHCFG_GLOBAL }`: the name and the opcode. Rows inside `#if` blocks are read too.
const TABLE_ROW = '(initializer_list . (string_literal) @name . (identifier) @opcode)';
// Every `#define` of servconf.h, whatever `#if` branch it is in.
const DEFINE = '(preproc_def name: (identifier) @name value: (preproc_arg) @body)';
// In a macro's body: a declaration such as `SSHCONF_STRING(pid_file, PidFile, …)`, or another macro, which a list of
// bare names makes the grammar read as a type.
const IN_BODY = `
  (call_expression
    function: (identifier) @macro (#match? @macro "^SSHCONF_(INT|INTFLAG|STRING|STRARRAY|CUSTOM|ALIAS)$")
    arguments: (argument_list) @arguments)
  ([(identifier) (type_identifier)] @name (#match? @name "^SSHD_CONFIG_"))`;

// The keyword a macro of servconf.h declares, and its opcode.
function macroKeyword(macro, args) {
  // CUSTOM and ALIAS take the name first; STRARRAY third; the others second.
  let at = macro === 'STRARRAY' ? 2 : 1;
  if (macro === 'CUSTOM' || macro === 'ALIAS') at = 0;
  const name = args[at];
  // The second argument of ALIAS is the keyword it stands for.
  return { name, opcode: `s${macro === 'ALIAS' ? args[1] : name}` };
}

// The macros `SSHD_CONFIG_ENTRIES` expands to, in order: { macro, args }. Each definition of a macro counts, as the
// table holds every keyword some build accepts. A macro's body is text to the C grammar, so it is parsed on its own.
async function configMacros(header) {
  const defined = new Map();
  for (const { name, body } of matches(await parse('c', header), DEFINE)) {
    defined.set(name.text, [...(defined.get(name.text) || []), await parse('c', body.text)]);
  }
  const found = [];
  const expand = (name, seen) => {
    for (const body of seen.has(name) ? [] : defined.get(name) || []) {
      for (const { macro, arguments: list, name: inner } of matches(body, IN_BODY)) {
        if (inner) expand(inner.text, new Set([...seen, name]));
        else found.push({ macro: macro.text.slice('SSHCONF_'.length), args: list.namedChildren.map(arg => arg.text) });
      }
    }
  };
  expand('SSHD_CONFIG_ENTRIES', new Set());
  return found;
}

// The comment on the line of a table row, as in `{ "dsaauthentication", sPubkeyAuthentication }, /* alias */`.
function rowComment(row) {
  let next = row.nextSibling;
  if (next?.type === ',') next = next.nextSibling;
  return next?.type === 'comment' && next.startPosition.row === row.endPosition.row ? next.text : '';
}

// The flags of a keyword, such as `SSHCFG_ALL`, among a macro's arguments or a row's values.
const FLAGS = /\bSSHCFG_(?:GLOBAL|MATCH|ALL)\b/;

// Keyword to opcode, and to the flags that say where it may stand. Newer sshd builds its table from the macros in
// servconf.h.
async function keywords(root, header) {
  const table = match(root, KEYWORD_TABLE)?.table;
  if (!table) throw new Error('No keyword table');
  const found = new Map(),
    aliases = new Set(),
    spelling = new Map(),
    flags = new Map();
  const add = (name, opcode, flag = '') => {
    const lower = name.toLowerCase();
    if (DEAD.test(opcode) || found.has(lower)) return;
    found.set(lower, opcode);
    flags.set(lower, flag);
  };
  // The macro stands where rows would, so the grammar sees it as a stray name.
  if (match(table, '((identifier) @entries (#eq? @entries "SSHD_CONFIG_ENTRIES"))')) {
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
  for (const { name, opcode } of matches(table, TABLE_ROW)) {
    const keyword = string(name);
    const row = name.parent;
    add(keyword, opcode.text, row.namedChildren.slice(2).find(value => FLAGS.test(value.text))?.text);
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

// The labels and statements of a switch in source order, as the compiler sees them with every `#if` branch kept:
// `{ label }` for `case X:` (null for `default:`), then the statements after it. Those of a nested switch are its own.
function flatten(node, out = []) {
  if (node.type === 'case_statement') {
    const value = node.childForFieldName('value');
    out.push({ label: value?.text ?? null });
    for (const child of node.namedChildren) if (child.id !== value?.id) flatten(child, out);
  } else if (/^preproc_(if|ifdef|else|elif|elifdef)$/.test(node.type)) {
    const condition = node.childForFieldName('name') ?? node.childForFieldName('condition');
    for (const child of node.namedChildren) if (child.id !== condition?.id) flatten(child, out);
  } else if (node.type !== 'comment' && !node.type.startsWith('preproc_')) out.push({ statement: node });
  return out;
}

// Opcode to the statements that handle it; stacked labels share the statements after them. Labels after `default:`
// are not reached.
function cases(root) {
  const body = match(root, LINE_SWITCH)?.cases;
  const out = new Map();
  let waiting = [],
    code = [];
  const settle = () => {
    if (!code.length) return;
    for (const opcode of waiting) out.set(opcode, code);
    waiting = [];
    code = [];
  };
  for (const { label, statement } of body ? body.namedChildren.flatMap(child => flatten(child)) : []) {
    if (statement) {
      if (waiting.length) code.push(statement);
      continue;
    }
    settle();
    if (label === null) break;
    waiting.push(label);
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
function multistates(root) {
  return new Map(
    matches(root, VALUE_LIST).map(({ name, list }) => [
      name.text,
      list.namedChildren
        .filter(row => row.type === 'initializer_list' && row.namedChild(0)?.type === 'string_literal')
        .map(row => string(row.namedChild(0))),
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
function facts(code) {
  const out = {
    goto: new Set(),
    label: new Set(),
    call: new Set(),
    indexed: new Set(),
    field: new Set(),
    taken: new Set(),
  };
  for (const node of code) {
    for (const found of matches(node, FACTS)) {
      for (const kind of Object.keys(out)) if (found[kind]) out[kind].add(found[kind].text);
      if (found.list && !out.list) out.list = found.list.text;
      if (found.next) out.loops = true;
    }
  }
  // Being the shared parser is the same as jumping to it.
  out.parses = name => out.goto.has(name) || out.label.has(name);
  return out;
}

// Calls that read a number, which may have a unit, and the shared time parser: the value may be written as a number.
const READS_NUMBER = ['convtime', 'atoi_err', 'a2port', 'sscanf', 'scan_scaled'];
// Shared parsers, and calls that append: the keyword takes several values.
const LIST_PARSERS = /^parse_(filenames|char_array|allowdeny\w+)$/;
const APPENDS =
  /^(opt_array_append\d*|add_(identity|certificate)_file|add_(local|remote)_forward|queue_listen_addr|servconf_add_host\w*)$/;

// The schema of a keyword, from the statements of its case.
function typed(code, states) {
  const seen = facts(code);
  // Only a jump to the shared parser, or being it, proves that nothing else is accepted.
  if (seen.parses('parse_flag') || seen.parses('parse_multistate')) {
    const name = seen.list || (seen.parses('parse_flag') && 'multistate_flag');
    const values = states.get(name);
    if (!values) throw new Error(`Unknown value list: ${name}`);
    return { type: 'string', enum: values };
  }
  if (seen.parses('parse_int')) return { type: 'integer', minimum: 0 };
  const number = seen.parses('parse_time') || [...seen.call].some(call => READS_NUMBER.includes(call));
  const scalar = { type: number ? ['string', 'integer'] : 'string' };
  return takesMany(seen) ? { anyOf: [scalar, { type: 'array', items: scalar }] } : scalar;
}

// Whether a keyword takes several values, on one line or over several.
const takesMany = seen =>
  [...seen.goto].some(label => LIST_PARSERS.test(label)) ||
  seen.loops ||
  [...seen.call].some(call => APPENDS.test(call)) ||
  seen.indexed.has('ports') ||
  seen.field.has('subsystem_name');

// Label to the statements from it to the end of its case: what a `goto` runs.
function labelled(handlers) {
  const out = new Map();
  for (const code of handlers.values()) {
    code.forEach((statement, at) => {
      if (statement.type !== 'labeled_statement') return;
      out.set(statement.childForFieldName('label').text, code.slice(at));
    });
  }
  return out;
}

// A case's statements and those of every label it jumps to.
function reached(code, labels) {
  const out = [...code];
  const seen = new Set();
  for (let at = 0; at < out.length; at++) {
    for (const { goto } of matches(out[at], '(goto_statement label: (statement_identifier) @goto)')) {
      if (seen.has(goto.text) || !labels.has(goto.text)) continue;
      seen.add(goto.text);
      out.push(...labels.get(goto.text));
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

// How lines that repeat a keyword combine, and what its value is, from what its case and the labels it jumps to do.
function rule(code, labels) {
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
  const out = { repeat };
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

// Lines of one paragraph joined, paragraphs kept apart.
const paragraphs = lines =>
  lines
    .join('\n')
    .replace(/([^\n])\n(?!\n)/g, '$1 ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// The top-level `.It Cm Keyword` items of an mdoc page, as plain text.
function manual(source) {
  const found = new Map();
  const program = source.match(/^\.Nm (\S+)/m)?.[1] || '';
  // How deep in `.Bl` lists the line is, and the keywords and text of the current item.
  let depth = 0,
    names = [],
    lines = [];
  const flush = () => {
    const description = paragraphs(lines);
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
function macroText(line, program) {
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
function roff(line, program) {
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
function canonicalName(opcode, found, aliases, documented) {
  const same = [...found].find(([other, code]) => code === opcode && !aliases.has(other) && documented.has(other));
  return same?.[0];
}

// An alias is documented under the keyword it stands for.
function describeKeyword(lower, opcode, { found, aliases }, documented) {
  const own = documented.get(lower)?.description;
  if (own) return own;
  const canonical = aliases.has(lower) && canonicalName(opcode, found, aliases, documented);
  return canonical && `Alias of ${documented.get(canonical).name}.`;
}

// `source` is servconf.c or readconf.c, `page` its manual, `header` servconf.h where the table lives there.
async function convert(source, page, title, header = '') {
  return (await read(source, page, title, header)).schema;
}

// The schema, and per keyword how repeated lines combine, where it may stand and what its value is.
async function read(source, page, title, header = '') {
  const root = await parse('c', source);
  const table = await keywords(root, header);
  const handlers = cases(root),
    states = multistates(root),
    documented = manual(page),
    labels = labelled(handlers);
  const properties = {};
  const keys = {};
  const unnamed = [];
  for (const [lower, opcode] of table.found) {
    // The tables are lowercase: the spelling comes from the manual, the macros or ALIASES.
    const name =
      documented.get(lower)?.name || table.spelling.get(lower) || ALIASES.find(alias => alias.toLowerCase() === lower);
    if (!name) {
      unnamed.push(lower);
      continue;
    }
    const code = handlers.get(opcode);
    if (code === undefined) throw new Error(`No handler for ${opcode}`);
    const description = describeKeyword(lower, opcode, table, documented);
    properties[name] = {
      ...typed(code, states),
      ...(description && { description }),
      ...(table.aliases.has(lower) && { deprecated: true }),
    };
    // Each Match line opens a block and each Include line reads files: every line counts.
    const { repeat, ...value } = BLOCKS.includes(opcode) ? { repeat: 'append' } : rule(code, labels);
    keys[name] = {
      repeat,
      // Read from servconf.c; confirm() marks those `sshd -T` showed.
      'x-source': 'source',
      ...(/\bSSHCFG_(MATCH|ALL)\b/.test(table.flags.get(lower)) && { scope: ['Match'] }),
      // An array of a keyword whose lines do not add up is the values of one line, separated by spaces.
      ...(properties[name].anyOf && ['first-wins', 'last-wins'].includes(repeat) && { join: ' ' }),
      ...value,
      ...(documented.has(lower) && { 'x-docs': `${title}(5)#${documented.get(lower).name}` }),
    };
  }
  // A keyword nothing spells would be rejected as unknown.
  if (unnamed.length > 3) throw new Error(`Undocumented keywords: ${unnamed.join(', ')}`);
  // The manual writes `Hostname`; most configurations write `HostName`.
  if (properties.Hostname) {
    properties.HostName = properties.Hostname;
    keys.HostName = keys.Hostname;
  }
  const sorted = Object.fromEntries(Object.entries(properties).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { schema: { $schema: DIALECT, title, type: 'object', additionalProperties: false, properties: sorted }, keys };
}

// A release tag such as `V_9_9_P1`.
const TAG = /^V_(\d+)_(\d+)_P(\d+)$/;
// [9, 9, 1], or undefined for another tag.
const numbers = tag => tag.match(TAG)?.slice(1).map(Number);
// Release tags, newest first. Upstream tags no pre-releases.
async function tags() {
  const names = (await github(`${REPOSITORY}/tags?per_page=100`)).map(tag => tag.name).filter(numbers);
  if (!names.length) throw new Error(`No release tag in ${REPOSITORY}`);
  return names.sort((a, b) => {
    const [x, y] = [numbers(a), numbers(b)];
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
  });
}

async function recent(since) {
  const all = await tags();
  const found = [];
  for (const version of all) {
    const { commit } = await github(`${REPOSITORY}/commits/${version}`);
    if (Date.parse(commit.committer.date) < since) break;
    found.push({ version, prerelease: false });
  }
  return found.length ? found : [{ version: all[0], prerelease: false }];
}

// Throws when a schema is evidently incomplete; returns what the log says about it.
function summarise(name, schema) {
  const all = Object.values(schema.properties);
  const enums = all.filter(p => p.enum).length;
  const described = all.filter(p => p.description).length;
  if (all.length < 80 || enums < 20 || described < 75) {
    throw new Error(`Incomplete ${name} parse: ${all.length} keywords, ${enums} enums, ${described} described`);
  }
  return `${all.length} keywords (${enums} enums)`;
}

// Where what sshd showed is kept, by release: building and running it takes a while.
const RECORDS = path.join(__dirname, 'openssh/observed');
const recordFile = version => path.join(RECORDS, `${version}.json`);

// What `sshd -T` showed for each keyword of sshd_config, as oracle.observe() answers it. Read from the release's
// record, else asked of the release built in a container and recorded.
async function observed(version, schema, { observe = oracle.observe, record = recordFile(version) } = {}) {
  if (fs.existsSync(record)) return JSON.parse(fs.readFileSync(record, 'utf8'));
  if (observe === oracle.observe && !oracle.available())
    throw new Error(`No ${path.relative(process.cwd(), record)} and no Docker to run sshd ${version} in`);
  const sshd = observe === oracle.observe ? oracle.container(version) : { stop() {} };
  let found;
  try {
    found = await observe(sshd, schema, { log: message => console.log(`sshd ${version}: ${message}`) });
  } finally {
    sshd.stop();
  }
  if (found.version !== version) throw new Error(`Asked sshd ${version}, but ${found.version} answered`);
  if (observe === oracle.observe) {
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, `${JSON.stringify(found, null, 2)}\n`);
  }
  return found;
}

// The rules each repeat may be.
const REPEATS = new Set(['first-wins', 'last-wins', 'append', 'keyed-first-wins']);

// The keys of sshd_config with what sshd showed in place of what servconf.c reads, and `x-source: observed`, where sshd
// showed both how lines combine and whether the keyword may stand in a Match block, and kept both values of a line
// that joins them. The rest keep servconf.c's. Answers { keys, contradicted }: the keywords where sshd showed
// otherwise, with what changed.
function confirm(keys, seen = {}) {
  const contradicted = {};
  const out = {};
  for (const [name, entry] of Object.entries(keys)) {
    const shown = seen[name];
    if (!shown || !REPEATS.has(shown.repeat) || shown.match === undefined || shown.join === false) {
      out[name] = entry;
      continue;
    }
    const { repeat, 'x-source': _, scope, join, ...rest } = entry;
    out[name] = {
      repeat: shown.repeat,
      'x-source': 'observed',
      ...(shown.match && { scope: ['Match'] }),
      ...(shown.join && { join: shown.join }),
      ...rest,
    };
    const changes = [];
    if (repeat !== shown.repeat) changes.push(`repeat ${repeat} -> ${shown.repeat}`);
    if (Boolean(scope?.includes('Match')) !== shown.match) changes.push(`Match ${!shown.match} -> ${shown.match}`);
    if ((join ?? false) !== (shown.join ?? false))
      changes.push(`join ${JSON.stringify(join ?? null)} -> ${JSON.stringify(shown.join ?? null)}`);
    if (changes.length) contradicted[name] = changes.join(', ');
  }
  return { keys: out, contradicted };
}

async function main(version, out = path.join(__dirname, '../openssh')) {
  version ||= (await tags())[0];
  const get = file => download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/${file}`);
  const schemas = {};
  const formats = {};
  const summaries = [];
  const upstream = `https://github.com/${REPOSITORY}/tree/${version}`;
  for (const [name, source] of [
    ['sshd_config', 'servconf.c'],
    ['ssh_config', 'readconf.c'],
  ]) {
    const code = await get(source);
    // sshd's table may be built from servconf.h's macros.
    const header = source === 'servconf.c' ? await get('servconf.h') : '';
    const { schema, keys } = await read(code, await get(`${name}.5`), name, header);
    summaries.push(`${name} ${summarise(name, schema)}`);
    schemas[name] = schema;
    // sshd -T decides sshd's rules where it shows them; ssh_config's wait for an oracle of their own.
    if (name === 'sshd_config') {
      const confirmed = confirm(keys, (await observed(version, schema)).observed);
      for (const [keyword, change] of Object.entries(confirmed.contradicted))
        console.log(`openssh ${version}: sshd -T shows ${keyword} otherwise than servconf.c: ${change}`);
      formats[name] = { syntax: 'openssh', upstream: { url: upstream, version }, keys: confirmed.keys };
    }
  }
  emit(out, { schemas, formats, version, source: upstream });
  console.log(`openssh ${version}: ${summaries.join(', ')}`);
}
module.exports = { convert, read, main, recent, observed, confirm };
if (require.main === module) main(process.argv[2]);
