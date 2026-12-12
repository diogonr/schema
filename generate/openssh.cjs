// OpenSSH has no schema for sshd_config and ssh_config. The keywords come from the parser's tables, their types from
// what its switch does with the argument, and their descriptions from the manual pages.
const path = require('node:path');
const fs = require('node:fs');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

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
const DEAD = /^(?:[so](?:Deprecated|Ignore|Unsupported|BadOption)$|SSHCONF_)/;

// Keyword to opcode. Newer sshd builds its table from the macros in servconf.h.
function keywords(source, header) {
  const table = source.match(/\bkeywords\[\] = \{\n([\s\S]*?)\n\};/)?.[1];
  if (!table) throw new Error('No keyword table');
  const found = new Map(),
    aliases = new Set(),
    spelling = new Map();
  const add = (name, opcode) => {
    if (!DEAD.test(opcode) && !found.has(name.toLowerCase())) found.set(name.toLowerCase(), opcode);
  };
  if (table.includes('SSHD_CONFIG_ENTRIES')) {
    for (const [, macro, list] of header.matchAll(/^SSHCONF_(INT|INTFLAG|STRING|STRARRAY|CUSTOM|ALIAS)\(([^)]*)\)/gm)) {
      const args = list.split(',').map(arg => arg.trim());
      const name = macro === 'CUSTOM' || macro === 'ALIAS' ? args[0] : args[macro === 'STRARRAY' ? 2 : 1];
      add(name, `s${macro === 'ALIAS' ? args[1] : name}`);
      spelling.set(name.toLowerCase(), name);
      if (macro === 'ALIAS') aliases.add(name.toLowerCase());
    }
  }
  for (const [, name, opcode, comment] of table.matchAll(
    /\{\s*"([\w-]+)",\s*([so][A-Z]\w*)[^}]*\},?[ \t]*(\/\*.*?\*\/)?/g,
  )) {
    add(name, opcode);
    if (/alias|obsolete/.test(comment)) aliases.add(name);
  }
  return { found, aliases, spelling };
}

// Opcode to the code that handles it; stacked labels share the code after them.
function cases(source) {
  const start = source.search(/^process_\w*config_line_depth\(/m);
  let body = start < 0 ? '' : source.slice(source.indexOf('switch (opcode)', start));
  body = body.slice(0, body.search(/^\tdefault:/m));
  const parts = body.split(/^\tcase ([so][A-Z]\w*):.*$/m);
  const out = new Map();
  let waiting = [];
  for (let i = 1; i < parts.length; i += 2) {
    waiting.push(parts[i]);
    if (!parts[i + 1].replace(/^#.*$/gm, '').trim()) continue;
    for (const opcode of waiting) out.set(opcode, parts[i + 1]);
    waiting = [];
  }
  return out;
}

function multistates(source) {
  return new Map(
    [...source.matchAll(/\bmultistate (multistate_\w+)\[\] = \{\n([\s\S]*?)\n\};/g)].map(([, name, body]) => [
      name,
      [...body.matchAll(/\{\s*"([^"]+)"/g)].map(match => match[1]),
    ]),
  );
}

function typed(code, states) {
  // Only a jump to the shared parser, or being it, proves that nothing else is accepted.
  if (/goto parse_(flag|multistate);|^\s*parse_(flag|multistate):/m.test(code)) {
    const name = code.match(/multistate_ptr = (multistate_\w+)/)?.[1] || (/parse_flag/.test(code) && 'multistate_flag');
    const values = states.get(name);
    if (!values) throw new Error(`Unknown value list: ${name}`);
    return { type: 'string', enum: values };
  }
  if (/goto parse_int;|^\s*parse_int:/m.test(code)) return { type: 'integer', minimum: 0 };
  const number = /parse_time|convtime|atoi_err|a2port|sscanf|scan_scaled/.test(code);
  const scalar = { type: number ? ['string', 'integer'] : 'string' };
  const list =
    /goto parse_(filenames|char_array|allowdeny\w+);|while \(\(arg2? = argv_next|opt_array_append|add_(identity|certificate)_file|add_(local|remote)_forward|queue_listen_addr|options->ports\[|servconf_add_host|subsystem_name/.test(
      code,
    );
  return list ? { anyOf: [scalar, { type: 'array', items: scalar }] } : scalar;
}

// The top-level `.It Cm Keyword` items of an mdoc page, as plain text.
function manual(source) {
  const found = new Map();
  const program = source.match(/^\.Nm (\S+)/m)?.[1] || '';
  let depth = 0,
    names = [],
    lines = [];
  const flush = () => {
    const description = lines
      .join('\n')
      .replace(/([^\n])\n(?!\n)/g, '$1 ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    for (const name of names) found.set(name.toLowerCase(), { name, description });
    names = [];
    lines = [];
  };
  for (const line of source.split('\n')) {
    if (line.startsWith('.Sh ')) flush();
    if (line.startsWith('.Bl')) depth++;
    if (line.startsWith('.El')) depth--;
    const item = depth === 1 && line.match(/^\.It Cm (.+)$/);
    if (item) {
      flush();
      names = item[1].split(/\s*,\s*Cm\s+|\s+/).filter(name => /^[A-Za-z]\w+$/.test(name));
      continue;
    }
    if (!names.length || line.startsWith('.\\"') || /^\.(Bl|El|Bd|Ed|Sm|Bk|Ek)\b/.test(line)) continue;
    lines.push(roff(line, program));
  }
  flush();
  return found;
}
function roff(line, program) {
  if (/^\.Pp/.test(line)) return '';
  if (line.startsWith('.')) {
    line = line
      .slice(1)
      .replace(/\bXr (\S+) (\d)/g, '$1($2)')
      .replace(/\b(?:Qq|Dq|Ql|Sq) (.*?)((?: [.,;:)])*)$/, '"$1"$2')
      .replace(/^Nm\b(?! \w)|\bNm\b/, program)
      .replace(/(^| )(It|Cm|Ar|Pa|Ev|Li|Em|Sx|Va|Dv|Fl|Ic|No|Pf|Op|Oo|Oc)(?= |$)/g, '')
      .replace(/ Ns ?/g, '')
      .replace(/ ([.,;:)])(?= |$)/g, '$1')
      .replace(/\( /g, '(')
      .trim();
  }
  return line
    .replace(/\\&/g, '')
    .replace(/\\\(en|\\\(em/g, '-')
    .replace(/\\-/g, '-')
    .replace(/\\e/g, '\\');
}

// `source` is servconf.c or readconf.c, `page` its manual, `header` servconf.h where the table lives there.
function convert(source, page, title, header = '') {
  const { found, aliases, spelling } = keywords(source, header);
  const handlers = cases(source),
    states = multistates(source),
    documented = manual(page);
  const properties = {};
  const unnamed = [];
  for (const [lower, opcode] of found) {
    const name =
      documented.get(lower)?.name || spelling.get(lower) || ALIASES.find(alias => alias.toLowerCase() === lower);
    if (!name) {
      unnamed.push(lower);
      continue;
    }
    const code = handlers.get(opcode);
    if (code === undefined) throw new Error(`No handler for ${opcode}`);
    // An alias is documented under the keyword it stands for.
    const canonical =
      aliases.has(lower) &&
      [...found].find(([other, code]) => code === opcode && !aliases.has(other) && documented.has(other))?.[0];
    const description =
      documented.get(lower)?.description || (canonical && `Alias of ${documented.get(canonical).name}.`);
    properties[name] = {
      ...typed(code, states),
      ...(description && { description }),
      ...(aliases.has(lower) && { deprecated: true }),
    };
  }
  // A keyword nothing spells would be rejected as unknown.
  if (unnamed.length > 3) throw new Error(`Undocumented keywords: ${unnamed.join(', ')}`);
  // The manual writes `Hostname`; most configurations write `HostName`.
  if (properties.Hostname) properties.HostName = properties.Hostname;
  const sorted = Object.fromEntries(Object.entries(properties).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { $schema: DIALECT, title, type: 'object', additionalProperties: false, properties: sorted };
}

const parse = tag =>
  tag
    .match(/^V_(\d+)_(\d+)_P(\d+)$/)
    ?.slice(1)
    .map(Number);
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

async function main(version, out = path.join(__dirname, '../openssh')) {
  version ||= (await tags())[0];
  const get = file => download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/${file}`);
  const schemas = [];
  for (const [name, source] of [
    ['sshd_config', 'servconf.c'],
    ['ssh_config', 'readconf.c'],
  ]) {
    const code = await get(source);
    const header = code.includes('SSHD_CONFIG_ENTRIES') ? await get('servconf.h') : '';
    const schema = convert(code, await get(`${name}.5`), name, header);
    const all = Object.values(schema.properties);
    const count = test => all.filter(test).length;
    if (all.length < 80 || count(p => p.enum) < 20 || count(p => p.description) < 75) {
      throw new Error(
        `Incomplete ${name} parse: ${all.length} keywords, ${count(p => p.enum)} enums, ${count(p => p.description)} described`,
      );
    }
    schemas.push([name, schema, `${all.length} keywords (${count(p => p.enum)} enums)`]);
  }
  fs.rmSync(out, { recursive: true, force: true });
  const files = schemas.flatMap(([name, schema]) => write(out, name, new Map([[name, schema]])));
  metadata(out, { version, source: `https://github.com/${REPOSITORY}/tree/${version}`, files: files.sort() });
  console.log(`openssh ${version}: ${schemas.map(([name, , summary]) => `${name} ${summary}`).join(', ')}`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
