// OpenSSH has no schema for sshd_config and ssh_config. The keywords come from the parser's tables, their types from
// what its switch does with the argument, and their descriptions from the manual pages.
const path = require('node:path');
const { DIALECT, github, download, emit } = require('../lib/schema.cjs');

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

// The body of the `keywords[] = { … };` table.
const KEYWORD_TABLE = /\bkeywords\[\] = \{\n([\s\S]*?)\n\};/;
// A declaration in servconf.h such as `SSHCONF_STRING(PidFile, …)`: the kind of the macro and its arguments.
const CONFIG_MACRO = /^SSHCONF_(INT|INTFLAG|STRING|STRARRAY|CUSTOM|ALIAS)\(([^)]*)\)/gm;
// A table row such as `{ "port", sPort, SSHCFG_GLOBAL }, /* obsolete alias */`: name, opcode and comment.
const TABLE_ROW = /\{\s*"([\w-]+)",\s*([so][A-Z]\w*)[^}]*\},?[ \t]*(\/\*.*?\*\/)?/g;

// The keyword a macro of servconf.h declares, and its opcode.
function macroKeyword(macro, list) {
  const args = list.split(',').map(arg => arg.trim());
  // CUSTOM and ALIAS take the name first; STRARRAY third; the others second.
  let at = macro === 'STRARRAY' ? 2 : 1;
  if (macro === 'CUSTOM' || macro === 'ALIAS') at = 0;
  const name = args[at];
  // The second argument of ALIAS is the keyword it stands for.
  return { name, opcode: `s${macro === 'ALIAS' ? args[1] : name}` };
}

// Keyword to opcode. Newer sshd builds its table from the macros in servconf.h.
function keywords(source, header) {
  const table = source.match(KEYWORD_TABLE)?.[1];
  if (!table) throw new Error('No keyword table');
  const found = new Map(),
    aliases = new Set(),
    spelling = new Map();
  const add = (name, opcode) => {
    const lower = name.toLowerCase();
    if (!DEAD.test(opcode) && !found.has(lower)) found.set(lower, opcode);
  };
  if (table.includes('SSHD_CONFIG_ENTRIES')) {
    for (const [, macro, list] of header.matchAll(CONFIG_MACRO)) {
      const { name, opcode } = macroKeyword(macro, list);
      add(name, opcode);
      spelling.set(name.toLowerCase(), name);
      if (macro === 'ALIAS') aliases.add(name.toLowerCase());
    }
  }
  for (const [, name, opcode, comment] of table.matchAll(TABLE_ROW)) {
    add(name, opcode);
    if (/alias|obsolete/.test(comment)) aliases.add(name);
  }
  return { found, aliases, spelling };
}

// The function with the switch over the keywords.
const LINE_PARSER = /^process_\w*config_line_depth\(/m;
// `case sPort:` at the switch's own indentation; splitting on it keeps the opcode.
const CASE_LABEL = /^\tcase ([so][A-Z]\w*):.*$/m;

// Opcode to the code that handles it; stacked labels share the code after them.
function cases(source) {
  const start = source.search(LINE_PARSER);
  let body = start < 0 ? '' : source.slice(source.indexOf('switch (opcode)', start));
  body = body.slice(0, body.search(/^\tdefault:/m));
  // [before the first case, opcode, code, opcode, code, …]
  const parts = body.split(CASE_LABEL);
  const out = new Map();
  let waiting = [];
  for (let i = 1; i < parts.length; i += 2) {
    const [opcode, code] = [parts[i], parts[i + 1]];
    waiting.push(opcode);
    // Nothing but preprocessor lines: the label is stacked on the next one.
    if (!code.replace(/^#.*$/gm, '').trim()) continue;
    for (const label of waiting) out.set(label, code);
    waiting = [];
  }
  return out;
}

// `multistate multistate_flag[] = { … };`: the name and the body.
const VALUE_LIST = /\bmultistate (multistate_\w+)\[\] = \{\n([\s\S]*?)\n\};/g;
// The word of a row such as `{ "yes", 1 },`.
const VALUE_ROW = /\{\s*"([^"]+)"/g;

// Name of each value list to its words.
function multistates(source) {
  const lists = [...source.matchAll(VALUE_LIST)].map(([, name, body]) => [
    name,
    [...body.matchAll(VALUE_ROW)].map(match => match[1]),
  ]);
  return new Map(lists);
}

// The case is, or jumps to, the shared parser of flags and value lists.
const PARSES_VALUE_LIST = /goto parse_(flag|multistate);|^\s*parse_(flag|multistate):/m;
// The same for the shared integer parser.
const PARSES_INTEGER = /goto parse_int;|^\s*parse_int:/m;
// Calls that read a number, which may have a unit: the value may be written as a number.
const READS_NUMBER = /parse_time|convtime|atoi_err|a2port|sscanf|scan_scaled/;
// Jumps, loops over the arguments and calls that append: the keyword takes several values.
const READS_LIST =
  /goto parse_(filenames|char_array|allowdeny\w+);|while \(\(arg2? = argv_next|opt_array_append|add_(identity|certificate)_file|add_(local|remote)_forward|queue_listen_addr|options->ports\[|servconf_add_host|subsystem_name/;

// The schema of a keyword, from the code of its case.
function typed(code, states) {
  // Only a jump to the shared parser, or being it, proves that nothing else is accepted.
  if (PARSES_VALUE_LIST.test(code)) {
    const named = code.match(/multistate_ptr = (multistate_\w+)/)?.[1];
    const name = named || (/parse_flag/.test(code) && 'multistate_flag');
    const values = states.get(name);
    if (!values) throw new Error(`Unknown value list: ${name}`);
    return { type: 'string', enum: values };
  }
  if (PARSES_INTEGER.test(code)) return { type: 'integer', minimum: 0 };
  const scalar = { type: READS_NUMBER.test(code) ? ['string', 'integer'] : 'string' };
  return READS_LIST.test(code) ? { anyOf: [scalar, { type: 'array', items: scalar }] } : scalar;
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
function convert(source, page, title, header = '') {
  const table = keywords(source, header);
  const handlers = cases(source),
    states = multistates(source),
    documented = manual(page);
  const properties = {};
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
  }
  // A keyword nothing spells would be rejected as unknown.
  if (unnamed.length > 3) throw new Error(`Undocumented keywords: ${unnamed.join(', ')}`);
  // The manual writes `Hostname`; most configurations write `HostName`.
  if (properties.Hostname) properties.HostName = properties.Hostname;
  const sorted = Object.fromEntries(Object.entries(properties).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { $schema: DIALECT, title, type: 'object', additionalProperties: false, properties: sorted };
}

// A release tag such as `V_9_9_P1`.
const TAG = /^V_(\d+)_(\d+)_P(\d+)$/;
// [9, 9, 1], or undefined for another tag.
const parse = tag => tag.match(TAG)?.slice(1).map(Number);
// Release tags, newest first. Upstream tags no pre-releases.
async function tags() {
  const names = (await github(`${REPOSITORY}/tags?per_page=100`)).map(tag => tag.name).filter(parse);
  if (!names.length) throw new Error(`No release tag in ${REPOSITORY}`);
  return names.sort((a, b) => {
    const [x, y] = [parse(a), parse(b)];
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

async function main(version, out = path.join(__dirname, '../openssh')) {
  version ||= (await tags())[0];
  const get = file => download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/${file}`);
  const schemas = {};
  const summaries = [];
  for (const [name, source] of [
    ['sshd_config', 'servconf.c'],
    ['ssh_config', 'readconf.c'],
  ]) {
    const code = await get(source);
    const header = code.includes('SSHD_CONFIG_ENTRIES') ? await get('servconf.h') : '';
    const schema = convert(code, await get(`${name}.5`), name, header);
    summaries.push(`${name} ${summarise(name, schema)}`);
    schemas[name] = schema;
  }
  emit(out, { schemas, version, source: `https://github.com/${REPOSITORY}/tree/${version}` });
  console.log(`openssh ${version}: ${summaries.join(', ')}`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
