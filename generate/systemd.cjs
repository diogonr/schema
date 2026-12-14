// systemd publishes no schema. The gperf tables name every key of a section and the function that parses it; the man pages
// describe them, and the parsers' source says which values each accepts. A schema describes the JSON view of an ini
// file: { Section: { Key: value or array of values } }.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, emit } = require('../lib/emit.ts');
const { download, github, record } = require('../lib/upstream.ts');
const { reader, tableItems } = require('./systemd/parsers.cjs');
const oracle = require('./systemd/oracle.cjs');
const { parse } = require('../lib/xml.ts');

const REPOSITORY = 'systemd/systemd';
// Tables by the group of files that share them: section names repeat between groups. `core` is required at every release,
// the others may be missing from older ones. `.c` files hold a ConfigTableItem array instead of a gperf table, which
// tableItems() reads as gperf rows.
const TABLES = {
  core: [
    'src/core/load-fragment-gperf.gperf.in',
    'src/resolve/resolved-gperf.gperf',
    'src/journal/journald-gperf.gperf',
  ],
  network: ['src/network/networkd-network-gperf.gperf'],
  netdev: ['src/network/netdev/netdev-gperf.gperf'],
  link: ['src/udev/net/link-config-gperf.gperf'],
  nspawn: ['src/nspawn/nspawn-gperf.gperf'],
  networkd: ['src/network/networkd-gperf.gperf'],
  system: ['src/core/main.c'],
  logind: ['src/login/logind-gperf.gperf'],
  timesyncd: ['src/timesync/timesyncd-gperf.gperf'],
  coredump: ['src/coredump/coredump-gperf.gperf'],
  sleep: ['src/shared/sleep-config.c'],
  oomd: ['src/oom/oomd-conf.c'],
  homed: ['src/home/homed-gperf.gperf'],
  pstore: ['src/pstore/pstore.c'],
  remote: ['src/journal-remote/journal-remote-main.c'],
  upload: ['src/journal-remote/journal-upload.c'],
  dnssd: ['src/resolve/resolved-dnssd-gperf.gperf'],
  delegate: ['src/resolve/resolved-dns-delegate-gperf.gperf'],
};
// The man pages that document each section of a unit, the most specific first.
const EXECUTION = ['systemd.exec', 'systemd.kill', 'systemd.resource-control'];
const UNIT = {
  Unit: ['systemd.unit'],
  Install: ['systemd.unit'],
  Service: ['systemd.service', ...EXECUTION],
  Socket: ['systemd.socket', ...EXECUTION],
  Mount: ['systemd.mount', ...EXECUTION],
  Swap: ['systemd.swap', ...EXECUTION],
  Slice: ['systemd.slice', 'systemd.resource-control'],
  Scope: ['systemd.scope', 'systemd.resource-control', 'systemd.kill'],
  Automount: ['systemd.automount'],
  Timer: ['systemd.timer'],
  Path: ['systemd.path'],
};
const unit = (type, minimum, install = true) => ({
  title: `systemd.${type.toLowerCase()}`,
  sections: ['Unit', type, ...(install ? ['Install'] : [])],
  main: type,
  minimum,
  pages: UNIT,
});
// A file that is not a unit: one man page for all of its sections, which are every section of its group unless listed.
// `also` names the pages a section's man page refers to for some of its keys.
const config = (title, group, main, minimum, page, sections, also) => ({
  title,
  group,
  main,
  minimum,
  page,
  sections,
  also,
});
// File name to its sections, and the fewest keys the main one may have.
const FILES = {
  service: unit('Service', 200),
  timer: unit('Timer', 12),
  path: unit('Path', 7),
  socket: unit('Socket', 200),
  mount: unit('Mount', 150),
  swap: unit('Swap', 150),
  slice: unit('Slice', 25),
  scope: unit('Scope', 25, false),
  automount: unit('Automount', 3),
  resolved: config('resolved.conf', 'core', 'Resolve', 12, 'resolved.conf', ['Resolve']),
  journald: config('journald.conf', 'core', 'Journal', 25, 'journald.conf', ['Journal']),
  network: config('systemd.network', 'network', 'Network', 50, 'systemd.network', undefined, {
    Match: ['systemd.link'],
    'SR-IOV': ['systemd.link'],
  }),
  netdev: config('systemd.netdev', 'netdev', 'NetDev', 4, 'systemd.netdev', undefined, {
    Match: ['systemd.network', 'systemd.link'],
  }),
  link: config('systemd.link', 'link', 'Link', 50, 'systemd.link'),
  nspawn: config('systemd.nspawn', 'nspawn', 'Exec', 25, 'systemd.nspawn'),
  dnssd: config('systemd.dnssd', 'dnssd', 'Service', 5, 'systemd.dnssd'),
  'dns-delegate': config('systemd.dns-delegate', 'delegate', 'Delegate', 3, 'systemd.dns-delegate'),
  networkd: config('networkd.conf', 'networkd', 'Network', 5, 'networkd.conf'),
  system: config('system.conf', 'system', 'Manager', 50, 'systemd-system.conf', ['Manager']),
  logind: config('logind.conf', 'logind', 'Login', 25, 'logind.conf'),
  timesyncd: config('timesyncd.conf', 'timesyncd', 'Time', 5, 'timesyncd.conf'),
  coredump: config('coredump.conf', 'coredump', 'Coredump', 5, 'coredump.conf'),
  sleep: config('sleep.conf', 'sleep', 'Sleep', 8, 'systemd-sleep.conf', ['Sleep']),
  oomd: config('oomd.conf', 'oomd', 'OOM', 2, 'oomd.conf', ['OOM']),
  oomrule: config('systemd.oomrule', 'oomd', 'Rule', 3, 'oomd.conf', ['Rule']),
  homed: config('homed.conf', 'homed', 'Home', 2, 'homed.conf'),
  pstore: config('pstore.conf', 'pstore', 'PStore', 2, 'pstore.conf', ['PStore']),
  'journal-remote': config('journal-remote.conf', 'remote', 'Remote', 6, 'journal-remote.conf', ['Remote']),
  'journal-upload': config('journal-upload.conf', 'upload', 'Upload', 4, 'journal-upload.conf', ['Upload']),
};
const MINIMUM = { Unit: 100, Install: 4 };
// Sections a .network or .netdev file may hold several times, each configuring one more object.
const REPEATABLE = new Set([
  'Address',
  'Neighbor',
  'IPv6AddressLabel',
  'RoutingPolicyRule',
  'NextHop',
  'Route',
  'IPv6Prefix',
  'IPv6RoutePrefix',
  'IPv6PREF64Prefix',
  'BridgeFDB',
  'BridgeMDB',
  'BridgeVLAN',
  'DHCPServerStaticLease',
  'SR-IOV',
  'WireGuardPeer',
  'L2TPSession',
  'MACsecReceiveChannel',
  'MACsecTransmitAssociation',
  'MACsecReceiveAssociation',
]);

// Known without the parsers' source, which a tristate's cannot be read from.
const BOOLEAN = /^config_parse_(bool|tristate)$/;

// `{%- macro EXEC_CONTEXT(type) -%}…{%- endmacro -%}`: group 1 is the name, group 2 the body.
const MACRO_DEFINITION = /\{%-? *macro (\w+)\(type\) *-?%\}([\s\S]*?)\{%-? *endmacro *-?%\}/g;
// `{{ EXEC_CONTEXT('Service') }}`
const MACRO_USE = /\{\{ *(\w+)\('(\w+)'\) *\}\}/g;
// A gperf row, `Service.Type, config_parse_service_type, 0, offsetof(Service, type)`: section, key, parser and the
// parser's first argument.
const GPERF_ROW = /^([\w-]+)\.(\w+), *(\w+) *, *(\w*)/gm;

// The text with each use of a jinja macro replaced by its body, and the definitions removed.
function expandMacros(gperf) {
  const macros = new Map();
  const define = (_, name, body) => {
    macros.set(name, body);
    return '';
  };
  const expand = (_, name, type) => {
    if (!macros.has(name)) throw new Error(`Unknown gperf macro: ${name}`);
    return macros.get(name).replaceAll('{{type}}', type);
  };
  return gperf.replace(MACRO_DEFINITION, define).replace(MACRO_USE, expand);
}

// Section to key to parser, with the jinja macros of the unit table expanded.
function keys(gperf) {
  const text = expandMacros(gperf);
  const sections = {};
  for (const [, section, key, parser, argument] of text.matchAll(GPERF_ROW)) {
    const found = (sections[section] ||= new Map());
    // Both branches of a build option are listed: the one that says "disabled in this build" loses.
    const replaceable = !found.has(key) || found.get(key).parser === 'config_parse_warn_compat';
    if (replaceable) found.set(key, { parser, argument });
  }
  return sections;
}

// `&MOUNT_PATH;` and the like are declared in a file the man page names: such a name stands for itself. The text of
// the parser has the other entities decoded.
const UNDECLARED_ENTITY = /&([\w.-]+);/g;

// XML text on one line.
const plain = text =>
  text
    .replace(UNDECLARED_ENTITY, (_, name) => name)
    .replace(/\s+/g, ' ')
    .trim();

// A title such as `[Route] Section Options`.
const SECTION_TITLE = /^\s*\[([\w-]+)\]/;
// A term such as `Metric=`.
const KEY_TERM = /^(\w+)=/;

// Collects the descriptions of a man page, one token at a time.
function manReader() {
  const found = new Map();
  // The <varlistentry> elements that are open, innermost last.
  const entries = [];
  let inTerm = false;
  // The text of the open <varname>, <title> and <para>; undefined outside one.
  let varname, title, paragraph;
  // How many entries were open where the paragraph started.
  let paragraphDepth = 0;
  // The section the last title named.
  let section;

  // Key to the release that added it, from the entry's `<xi:include href="version-info.xml" xpointer="v252"/>`.
  const since = new Map();

  function closeEntry() {
    const { keys, paragraphs, section: under, version } = entries.pop();
    const text = paragraphs.slice(0, 3).join('\n\n');
    for (const key of keys) {
      const id = under ? `${under}.${key}` : key;
      if (text && !found.has(id)) found.set(id, text);
      if (version && !since.has(id)) since.set(id, version);
    }
  }

  function closeTitle() {
    section = title.match(SECTION_TITLE)?.[1] ?? section;
    title = undefined;
  }

  function closeVarname() {
    const key = varname.match(KEY_TERM)?.[1];
    if (key) entries.at(-1)?.keys.push(key);
    varname = undefined;
  }

  // Only an entry's own paragraphs: those of a nested list belong to its values.
  function para(closing) {
    const entry = entries.at(-1);
    if (!closing && paragraph === undefined && entry) {
      paragraph = '';
      paragraphDepth = entries.length;
    } else if (closing && paragraph !== undefined && entries.length === paragraphDepth) {
      if (plain(paragraph)) entry.paragraphs.push(plain(paragraph));
      paragraph = undefined;
    }
  }

  function tag(name, closing, selfClosing, attributes = {}) {
    if (name === 'xi:include' && !closing && attributes.href === 'version-info.xml' && entries.length)
      entries.at(-1).version ??= attributes.xpointer;
    if (name === 'varlistentry') {
      if (closing) closeEntry();
      else entries.push({ keys: [], paragraphs: [], section });
    } else if (name === 'refsect1' && !closing) section = undefined;
    else if (name === 'title') {
      if (closing) closeTitle();
      else title = '';
    } else if (name === 'term') inTerm = !closing;
    else if (name === 'varname' && inTerm && !selfClosing) {
      if (closing) closeVarname();
      else varname = '';
    } else if (name === 'para' && !selfClosing) para(closing);
  }

  function text(token) {
    if (title !== undefined) title += token;
    if (varname !== undefined) varname += token;
    if (paragraph !== undefined && entries.length === paragraphDepth) paragraph += token;
  }

  return { found, since, tag, text };
}

// Key to the first paragraphs of the <varlistentry> whose <term> names it. Under a title like "[Route] Section Options"
// the key is `Route.Key`: many sections share key names.
function describe(xml) {
  const reader = manReader();
  // The reader is fed the tags and the text in document order, as a stream: a <para> that holds another ends at the
  // first </para>.
  const feed = element => {
    // The reader does not take an empty <para> or <varname>, which the parser does not tell from `<x/>`.
    if (!element.children.length && (element.name === 'para' || element.name === 'varname')) return;
    reader.tag(element.name, false, false, element.attributes);
    for (const child of element.children) {
      if (typeof child === 'string') reader.text(child);
      else feed(child);
    }
    reader.tag(element.name, true, false);
  };
  const root = parse(xml);
  feed(root);
  // The descriptions, with the release each key appeared in and the section of the manual the page is in.
  return Object.assign(reader.found, { since: reader.since, volume: root.first('manvolnum')?.line });
}

// What the parser of a key accepts. `read` gives what the parser's source says.
function valueSchema(parser, read) {
  if (BOOLEAN.test(parser)) return { type: 'boolean' };
  const found = parser.startsWith('config_parse_') ? read?.(parser) : undefined;
  // Any other parser may read a boolean, a number or text.
  return found || { type: ['string', 'number', 'boolean'] };
}

// A key may be repeated, which the JSON view writes as an array.
function property({ parser, argument }, description, read) {
  const value = valueSchema(parser, read);
  const obsolete = argument === 'DISABLED_LEGACY' || parser.startsWith('config_parse_obsolete_');
  return {
    anyOf: [value, { type: 'array', items: value }],
    ...(description && { description }),
    ...(obsolete && { deprecated: true }),
  };
}

// Keys and sections starting with `X-` are ignored by systemd.
const EXTENSION = { '^X-': {} };

// The man pages that document one section of a file, the most specific first.
function manPages(spec, section) {
  if (spec.pages?.[section]) return spec.pages[section];
  return spec.page ? [spec.page, ...(spec.also?.[section] || [])] : [];
}

// SchemaStore's label for a key no man page names. One that is only named elsewhere, under another section's title,
// is left without a description.
const undocumented = (key, pages) =>
  [...pages.values()].some(page => [...page.keys()].some(id => id === key || id.endsWith(`.${key}`)))
    ? undefined
    : 'UNDOCUMENTED.';

// `found` is Key to parser for the section, `pages` page name to its descriptions.
function sectionSchema(spec, name, found, pages, read) {
  const names = manPages(spec, name);
  // The entry under the section's own title, or else one under no section's title.
  const description = key => {
    const ids = [`${name}.${key}`, key];
    return ids.flatMap(id => names.map(page => pages.get(page)?.get(id))).find(Boolean);
  };
  const object = {
    type: 'object',
    additionalProperties: false,
    patternProperties: EXTENSION,
    properties: Object.fromEntries(
      [...found].map(([key, entry]) => [key, property(entry, description(key) || undocumented(key, pages), read)]),
    ),
  };
  return REPEATABLE.has(name) ? { anyOf: [object, { type: 'array', items: object }] } : object;
}

// `found` is Section to Key to parser, for the group of the file.
function fileSchema(spec, found, pages, read) {
  const names = (spec.sections || Object.keys(found)).filter(name => found[name]);
  return {
    $schema: DIALECT,
    title: spec.title,
    type: 'object',
    additionalProperties: false,
    patternProperties: EXTENSION,
    properties: Object.fromEntries(names.map(name => [name, sectionSchema(spec, name, found[name], pages, read)])),
  };
}

const groupOf = spec => spec.group || 'core';

// `gperf` is the text of the tables by group, or of the core group alone; `man` maps a page name to its XML, and
// `read` types a parser's value.
function convert(gperf, man = {}, read) {
  const groups = typeof gperf === 'string' ? { core: gperf } : gperf;
  const tables = Object.fromEntries(Object.entries(groups).map(([group, text]) => [group, keys(text)]));
  const pages = new Map(Object.entries(man).map(([name, xml]) => [name, describe(xml)]));
  // A file is left out when the release has no table with its main section.
  const present = Object.entries(FILES).filter(([, spec]) => tables[groupOf(spec)]?.[spec.main]);
  return Object.fromEntries(
    present.map(([file, spec]) => [file, fileSchema(spec, tables[groupOf(spec)], pages, read)]),
  );
}

// Tags are `v262` or `v262.2`, which is not semver.
const newest = releases =>
  releases
    .filter(r => !r.draft && !r.prerelease)
    .map(r => r.tag_name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
async function latest() {
  const version = newest(await github(`${REPOSITORY}/releases?per_page=100`));
  if (!version) throw new Error(`No release in ${REPOSITORY}`);
  return version;
}

async function recent(since) {
  const found = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await github(`${REPOSITORY}/releases?per_page=100&page=${page}`);
    found.push(
      ...batch
        .filter(r => !r.draft && Date.parse(r.published_at) >= since)
        .map(r => ({ version: r.tag_name, prerelease: r.prerelease || /-rc/.test(r.tag_name) })),
    );
    // Older branches get point releases, so the order is by date and one full page may not be enough.
    if (batch.length < 100 || Date.parse(batch.at(-1).published_at) < since) break;
  }
  return found.length ? found : [{ version: await latest(), prerelease: false }];
}

// Empty for a file the release does not have.
const optional = url =>
  download(url).catch(error => {
    if (error.message.startsWith('404 ')) return '';
    throw error;
  });

// The text of the tables of each group, at the release whose files are under `base`.
async function downloadTables(base) {
  const groups = await Promise.all(
    Object.entries(TABLES).map(async ([group, files]) => {
      const get = group === 'core' ? download : optional;
      const texts = await Promise.all(
        files.map(async file => {
          const text = await get(`${base}/${file}`);
          return file.endsWith('.c') ? tableItems(text) : text;
        }),
      );
      return [group, texts.join('\n')];
    }),
  );
  return Object.fromEntries(groups);
}

// Page name to XML, for the pages that document the files in `present`.
async function downloadPages(base, present) {
  const unitPages = Object.values(UNIT).flat();
  const configPages = present.flatMap(([, spec]) => spec.page || []);
  const names = [...new Set([...unitPages, ...configPages])];
  const pages = await Promise.all(names.map(async name => [name, await optional(`${base}/man/${name}.xml`)]));
  return Object.fromEntries(pages);
}

// Section name to the schemas of its keys.
function sectionProperties(schema) {
  const sections = Object.entries(schema?.properties || {}).map(([name, section]) => {
    // A repeatable section is the object, or an array of it.
    const object = section.anyOf?.[0] || section;
    return [name, Object.values(object.properties)];
  });
  return Object.fromEntries(sections);
}

// Throws when the tables of one file, or its man pages, were evidently misread. `sections` is from sectionProperties.
function checkComplete(file, spec, sections) {
  const others = spec.pages ? spec.sections.filter(name => name !== spec.main) : [];
  const minimums = [[spec.main, spec.minimum], ...others.map(name => [name, MINIMUM[name]])];
  for (const [name, expected] of minimums) {
    const length = sections[name]?.length || 0;
    if (length < expected) throw new Error(`Incomplete table parse for ${file}: ${length} keys in [${name}]`);
  }
  // Most keys are documented; few descriptions means the man pages were misread. A unit is checked section by section,
  // any other file as a whole.
  const checked = spec.pages
    ? Object.entries(sections).filter(([name]) => name !== 'Install')
    : [[spec.main, Object.values(sections).flat()]];
  for (const [name, properties] of checked) {
    const described = properties.filter(p => p.description !== 'UNDOCUMENTED.').length;
    if (described < properties.length / 2) throw new Error(`Incomplete man parse for ${file} [${name}]`);
  }
}

// The C sources of a release, by their path in the tree.
function sources(version) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'systemd-'));
  const git = (...args) => execFileSync('git', args, { cwd: directory, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const url = `https://github.com/${REPOSITORY}.git`;
    git('clone', '-q', '--depth=1', '--filter=blob:none', '--sparse', `--branch=${version}`, url, '.');
    git('sparse-checkout', 'set', 'src');
    const found = fs.readdirSync(path.join(directory, 'src'), { recursive: true, withFileTypes: true });
    return Object.fromEntries(
      found
        .filter(entry => entry.isFile() && /\.[ch]$/.test(entry.name))
        .map(entry => path.join(entry.parentPath, entry.name))
        .map(file => [path.relative(directory, file), fs.readFileSync(file, 'utf8')]),
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// Throws when the parsers' source was evidently misread: some keys every release types.
function checkTyped(service) {
  const value = key => service.properties.Service.properties[key]?.anyOf[0];
  const expected = {
    ProtectSystem: found => found.enum?.includes('strict'),
    Type: found => found.enum?.includes('oneshot'),
    Nice: found => found.anyOf?.[0].minimum === -20,
    OOMScoreAdjust: found => found.anyOf?.[0].maximum === 1000,
    CPUWeight: found => found.anyOf?.[1].enum.includes('idle'),
    ExecStart: found => found.type === 'string',
  };
  for (const [key, holds] of Object.entries(expected))
    if (!holds(value(key) || {})) throw new Error(`Incomplete parser parse: ${key}`);
}

// What the value of a key is, by its parser. [Install] keys are read by install.c with generic parsers: the lists of
// unit names among them are marked by theirs.
const MARKS = {
  unit: /^config_parse_(unit_deps|obsolete_unit_deps|unit_slice|socket_service|service_sockets|trigger_unit)$/,
  command: /^config_parse_exec$/,
  path: /^config_parse_(unit_path_printf|unit_path_strv_printf|namespace_path_strv|unit_env_file|bind_paths|pid_file|working_directory|unit_mounts_for|path_spec|unit_condition_path)$/,
};
const INSTALL_UNITS = /^config_parse_(strv|alias|also)$/;
const mark = (section, parser) =>
  section === 'Install'
    ? INSTALL_UNITS.test(parser) && 'unit'
    : Object.keys(MARKS).find(name => MARKS[name].test(parser));

// Where the rules systemd showed are kept, by release: building and running it takes a while, and the record says
// which rules it decided and which the parsers' source did.
const RECORDS = path.join(__dirname, 'systemd/repeat');
const recordFile = version => path.join(RECORDS, `${version}.json`);

// Each key's rule and what decided it: `systemd` when a running systemd showed it (`systemd [Slice]` when a scope key
// took the rule its Slice key showed), `source` when only the parser's C source gives it.
const decidedFile = version => path.join(RECORDS, `${version}.decided.json`);
function writeDecided(version, decided, formats) {
  const published = Object.values(formats).flatMap(format =>
    Object.entries(format.keys).flatMap(([key, entry]) => entry.scope.map(section => `${section}.${key}`)),
  );
  const keys = [...new Set(published)].sort();
  const out = Object.fromEntries(keys.map(key => [key, { repeat: decided[key].rule, decided: decided[key].decided }]));
  fs.writeFileSync(decidedFile(version), `${JSON.stringify(out, null, 2)}\n`);
}

// A scope is never read from a file, so its keys take the rule the same key has in these sections.
const LIKE = { Scope: ['Slice', 'Service'] };

// Section to key to parser of the unit files: the core table, and install.c's for [Install].
async function unitTables(gperf, install) {
  const table = keys(gperf);
  const rows = install && keys(await tableItems(install)).Install;
  if (rows) table.Install = rows;
  return table;
}

// What systemd showed for each key of a unit's own section and of [Unit], `Section.Key` to the answer of
// oracle.observe(). Read from the release's record, else asked of systemd and recorded.
async function observed(version, table, schemas, { observe = oracle.observe, record = recordFile(version) } = {}) {
  if (fs.existsSync(record)) return JSON.parse(fs.readFileSync(record, 'utf8')).observed;
  if (observe === oracle.observe && !oracle.available())
    throw new Error(`No ${path.relative(process.cwd(), record)} and no Docker to run systemd ${version} in`);
  const cases = [];
  const add = (type, section) => {
    const properties = schemas[type]?.properties[section]?.properties || {};
    for (const [key, { parser }] of table[section] || [])
      if (properties[key])
        cases.push({ id: `${section}.${key}`, type, section, key, parser, schema: properties[key].anyOf?.[0] });
  };
  add('service', 'Unit');
  for (const [file, spec] of Object.entries(FILES)) if (spec.pages && !LIKE[spec.main]) add(file, spec.main);
  const found = await observe(version, cases, { log: message => console.log(`systemd ${version}: ${message}`) });
  const out = Object.fromEntries([...found].sort(([a], [b]) => (a < b ? -1 : 1)));
  if (observe === oracle.observe) {
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, `${JSON.stringify({ version, observed: out }, null, 2)}\n`);
  }
  return out;
}

// The rule of each key of the unit files: what systemd showed where a pair of values showed it, else what the
// parser's source reads. `Section.Key` to { rule, decided, systemd, source }.
function rules(table, seen, read) {
  const out = {};
  for (const [section, entries] of Object.entries(table))
    for (const [key, { parser }] of entries) {
      const own = seen[`${section}.${key}`];
      const like = (LIKE[section] || []).map(other => seen[`${other}.${key}`]).find(found => found?.repeat);
      const shown = [own, like].find(found => found && found.repeat !== 'unclear');
      const source = read.repeat(parser);
      if (shown)
        out[`${section}.${key}`] = {
          rule: oracle.rule(shown),
          decided: own ? 'systemd' : `systemd [${LIKE[section].find(other => seen[`${other}.${key}`] === like)}]`,
          systemd: shown,
          source,
        };
      else if (source)
        out[`${section}.${key}`] = {
          rule: source,
          decided: 'source',
          systemd: own,
          source,
        };
    }
  return out;
}

// The format file of each unit type: its keys under the sections the schema gives them, with the rule, what the
// value is, and where the manual describes the key and since which release.
function unitFormats(version, table, decided, pages, schemas) {
  const formats = {};
  for (const [file, spec] of Object.entries(FILES)) {
    if (!spec.pages || !schemas[file]) continue;
    const keysOf = {};
    for (const section of spec.sections) {
      const properties = schemas[file].properties[section]?.properties || {};
      for (const key of Object.keys(properties)) {
        const found = decided[`${section}.${key}`];
        if (!found) throw new Error(`No rule for ${file} [${section}] ${key}`);
        const parser = table[section].get(key).parser;
        const value = mark(section, parser);
        const page = manPages(spec, section).find(name =>
          [`${section}.${key}`, key].some(id => pages.get(name)?.has(id)),
        );
        const documented = page && pages.get(page);
        const id = documented && [`${section}.${key}`, key].find(name => documented.has(name));
        const since = documented?.since.get(id);
        const entry = {
          repeat: found.rule,
          'x-source': found.decided === 'source' ? 'source' : 'observed',
          scope: [section],
          ...(value && { 'x-value': value }),
          ...(page && { 'x-docs': `${page}(${documented.volume || 5})#${key}=` }),
          ...(since && { 'x-since': [since] }),
        };
        const before = keysOf[key];
        if (before && before.repeat !== entry.repeat)
          throw new Error(
            `${file}: ${key} is ${before.repeat} in [${before.scope}] and ${entry.repeat} in [${section}]`,
          );
        // A key in several sections is observed only where systemd showed its rule in every one of them.
        keysOf[key] = before
          ? {
              ...before,
              ...(entry['x-source'] === 'source' && { 'x-source': 'source' }),
              scope: [...before.scope, section],
            }
          : entry;
      }
    }
    formats[file] = {
      syntax: 'systemd',
      upstream: { url: `https://github.com/${REPOSITORY}/tree/${version}`, version },
      keys: keysOf,
    };
  }
  return formats;
}

// A key whose lines do not add up takes one value, not an array, where systemd showed that rule (`x-source` observed
// in its format file). A rule only the parser's source gives may be wrong, and narrowing on it would refuse a unit
// systemd loads, so those keys keep the array. Returns them.
const SINGLE = new Set(['first-wins', 'last-wins']);
function narrow(schemas, formats) {
  const kept = [];
  for (const [file, format] of Object.entries(formats))
    for (const [key, entry] of Object.entries(format.keys)) {
      if (!SINGLE.has(entry.repeat)) continue;
      if (entry['x-source'] !== 'observed') {
        kept.push(`${file} [${entry.scope.join(', ')}] ${key}`);
        continue;
      }
      for (const section of entry.scope) {
        const property = schemas[file].properties[section].properties[key];
        if (!property.anyOf) continue;
        const [value, array] = property.anyOf;
        if (array?.type !== 'array' || property.anyOf.length !== 2)
          throw new Error(`${file} [${section}] ${key}: not a value or an array`);
        const { anyOf, ...rest } = property;
        if (Object.keys(rest).some(name => name in value))
          throw new Error(`${file} [${section}] ${key}: ${Object.keys(rest)} clash`);
        schemas[file].properties[section].properties[key] = { ...value, ...rest };
      }
    }
  return kept;
}

async function main(version, out = path.join(__dirname, '../systemd')) {
  version ||= await latest();
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const groups = await downloadTables(base);
  const present = Object.entries(FILES).filter(([, spec]) => groups[groupOf(spec)]);
  const man = await downloadPages(base, present);
  const code = sources(version);
  const read = await reader(code);
  const schemas = convert(groups, man, read);
  for (const file of [...read.used].sort()) record(`${base}/${file}`, code[file]);
  checkTyped(schemas.service);
  const counts = [];
  for (const [file, spec] of present) {
    // A table may gain its file before its section does, as .oomrule did after oomd.conf.
    if (spec.group === 'oomd' && spec.main === 'Rule' && !schemas[file]) continue;
    const sections = sectionProperties(schemas[file]);
    checkComplete(file, spec, sections);
    // Of a unit, the keys of its own section; of another file, all of them.
    const counted = spec.pages ? sections[spec.main] : Object.values(sections).flat();
    counts.push(`${file} ${counted.length}`);
  }
  const table = await unitTables(groups.core, code['src/shared/install.c']);
  const decided = rules(table, await observed(version, table, schemas), read);
  const pages = new Map(Object.entries(man).map(([name, xml]) => [name, describe(xml)]));
  const formats = unitFormats(version, table, decided, pages, schemas);
  writeDecided(version, decided, formats);
  const kept = narrow(schemas, formats);
  if (kept.length)
    console.log(`systemd ${version}: one value by the source's reading only, kept an array:\n  ${kept.join('\n  ')}`);
  emit(out, { schemas, formats, version, source: `https://github.com/${REPOSITORY}/tree/${version}` });
  console.log(`systemd ${version}: ${counts.join(', ')} keys`);
}
module.exports = { convert, main, recent, unitTables, observed, rules, unitFormats, narrow, describe };
if (require.main === module)
  main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
