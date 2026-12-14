// systemd publishes no schema. The gperf tables name every key of a section and the function that parses it; the man pages
// describe them, and the parsers' source says which values each accepts. A schema describes the JSON view of an ini
// file: { Section: { Key: value or array of values } }.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Schema } from '../lib/emit.ts';
import { type Context, cli, defineGenerator, type Output } from '../lib/generator.ts';
import { document, ini, many } from '../lib/shape.ts';
import { record } from '../lib/upstream.ts';
import { githubReleases, numeric } from '../lib/versions.ts';
import { type Element, parse } from '../lib/xml.ts';
import * as oracle from './systemd/oracle.ts';
import { type Reader, reader, tableItems } from './systemd/parsers.ts';

const REPOSITORY = 'systemd/systemd';
// Tables by the group of files that share them: section names repeat between groups. `core` is required at every release,
// the others may be missing from older ones. `.c` files hold a ConfigTableItem array instead of a gperf table, which
// tableItems() reads as gperf rows.
const TABLES: Record<string, string[]> = {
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
const UNIT: Record<string, string[]> = {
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
// A file of the JSON view and where its keys are read from.
interface Spec {
  title: string;
  // The sections the file has: every section of its group unless listed.
  sections?: string[];
  // The section whose keys a release must have, and the fewest it may have.
  main: string;
  minimum: number;
  // The group of tables its sections are in, `core` unless given.
  group?: string;
  // A unit's man pages by section; another file has one page, with `also` naming those it refers to for some sections.
  pages?: Record<string, string[]>;
  page?: string;
  also?: Record<string, string[]>;
}
const unit = (type: string, minimum: number, install = true): Spec => ({
  title: `systemd.${type.toLowerCase()}`,
  sections: ['Unit', type, ...(install ? ['Install'] : [])],
  main: type,
  minimum,
  pages: UNIT,
});
// A file that is not a unit: one man page for all of its sections, which are every section of its group unless listed.
// `also` names the pages a section's man page refers to for some of its keys.
const config = (
  title: string,
  group: string,
  main: string,
  minimum: number,
  page: string,
  sections?: string[],
  also?: Record<string, string[]>,
): Spec => ({
  title,
  group,
  main,
  minimum,
  page,
  sections,
  also,
});
// File name to its sections, and the fewest keys the main one may have.
const FILES: Record<string, Spec> = {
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
const MINIMUM: Record<string, number> = { Unit: 100, Install: 4 };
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
function expandMacros(gperf: string): string {
  const macros = new Map<string, string>();
  const define = (_: string, name: string, body: string) => {
    macros.set(name, body);
    return '';
  };
  const expand = (_: string, name: string, type: string) => {
    const body = macros.get(name);
    if (body === undefined) throw new Error(`Unknown gperf macro: ${name}`);
    return body.replaceAll('{{type}}', type);
  };
  return gperf.replace(MACRO_DEFINITION, define).replace(MACRO_USE, expand);
}

// What the table says of a key: the function that parses it, and that function's first argument.
interface Entry {
  parser: string;
  argument?: string;
}
// Section to key to its entry.
type Table = Record<string, Map<string, Entry>>;

// Section to key to parser, with the jinja macros of the unit table expanded.
function keys(gperf: string): Table {
  const text = expandMacros(gperf);
  const sections: Table = {};
  for (const [, section, key, parser, argument] of text.matchAll(GPERF_ROW)) {
    const found = (sections[section] ||= new Map());
    // Both branches of a build option are listed: the one that says "disabled in this build" loses.
    const replaceable = !found.has(key) || found.get(key)?.parser === 'config_parse_warn_compat';
    if (replaceable) found.set(key, { parser, argument });
  }
  return sections;
}

// `&MOUNT_PATH;` and the like are declared in a file the man page names: such a name stands for itself. The text of
// the parser has the other entities decoded.
const UNDECLARED_ENTITY = /&([\w.-]+);/g;

// XML text on one line.
const plain = (text: string) =>
  text
    .replace(UNDECLARED_ENTITY, (_, name) => name)
    .replace(/\s+/g, ' ')
    .trim();

// A title such as `[Route] Section Options`.
const SECTION_TITLE = /^\s*\[([\w-]+)\]/;
// A term such as `Metric=`.
const KEY_TERM = /^(\w+)=/;

// An open <varlistentry>: the keys its terms name, its own paragraphs, and the release it says added them.
interface Opened {
  keys: string[];
  paragraphs: string[];
  section?: string;
  version?: string;
}

// Collects the descriptions of a man page, one token at a time.
function manReader() {
  const found = new Map<string, string>();
  // The <varlistentry> elements that are open, innermost last.
  const entries: Opened[] = [];
  let inTerm = false;
  // The text of the open <varname>, <title> and <para>; undefined outside one.
  let varname: string | undefined, title: string | undefined, paragraph: string | undefined;
  // How many entries were open where the paragraph started.
  let paragraphDepth = 0;
  // The section the last title named.
  let section: string | undefined;

  // Key to the release that added it, from the entry's `<xi:include href="version-info.xml" xpointer="v252"/>`.
  const since = new Map<string, string>();

  function closeEntry() {
    const { keys, paragraphs, section: under, version } = entries.pop() as Opened;
    const text = paragraphs.slice(0, 3).join('\n\n');
    for (const key of keys) {
      const id = under ? `${under}.${key}` : key;
      if (text && !found.has(id)) found.set(id, text);
      if (version && !since.has(id)) since.set(id, version);
    }
  }

  function closeTitle() {
    section = title?.match(SECTION_TITLE)?.[1] ?? section;
    title = undefined;
  }

  function closeVarname() {
    const key = varname?.match(KEY_TERM)?.[1];
    if (key) entries.at(-1)?.keys.push(key);
    varname = undefined;
  }

  // Only an entry's own paragraphs: those of a nested list belong to its values.
  function para(closing: boolean) {
    const entry = entries.at(-1);
    if (!closing && paragraph === undefined && entry) {
      paragraph = '';
      paragraphDepth = entries.length;
    } else if (closing && paragraph !== undefined && entries.length === paragraphDepth) {
      if (plain(paragraph)) entry?.paragraphs.push(plain(paragraph));
      paragraph = undefined;
    }
  }

  function tag(name: string, closing: boolean, selfClosing: boolean, attributes: Record<string, string> = {}) {
    const open = entries.at(-1);
    if (name === 'xi:include' && !closing && attributes.href === 'version-info.xml' && open)
      open.version ??= attributes.xpointer;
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

  function text(token: string) {
    if (title !== undefined) title += token;
    if (varname !== undefined) varname += token;
    if (paragraph !== undefined && entries.length === paragraphDepth) paragraph += token;
  }

  return { found, since, tag, text };
}

// Key to the first paragraphs of the <varlistentry> whose <term> names it. Under a title like "[Route] Section Options"
// the key is `Route.Key`: many sections share key names.
// A man page: key to its description, with the release each key appeared in and the section of the manual the page
// is in.
export type Page = Map<string, string> & { since: Map<string, string>; volume?: string };

export function describe(xml: string): Page {
  const reader = manReader();
  // The reader is fed the tags and the text in document order, as a stream: a <para> that holds another ends at the
  // first </para>.
  const feed = (element: Element) => {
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

// What the parsers' source says a parser accepts.
type Typed = (parser: string) => Schema | undefined;

// What the parser of a key accepts. `read` gives what the parser's source says.
function valueSchema(parser: string, read?: Typed): Schema {
  if (BOOLEAN.test(parser)) return { type: 'boolean' };
  const found = parser.startsWith('config_parse_') ? read?.(parser) : undefined;
  // Any other parser may read a boolean, a number or text.
  return found || { type: ['string', 'number', 'boolean'] };
}

// A key may be repeated, which the JSON view writes as an array.
function property({ parser, argument }: Entry, description: string | undefined, read?: Typed): Schema {
  const value = valueSchema(parser, read);
  const obsolete = argument === 'DISABLED_LEGACY' || parser.startsWith('config_parse_obsolete_');
  return {
    ...many(value),
    ...(description && { description }),
    ...(obsolete && { deprecated: true }),
  };
}

// The man pages that document one section of a file, the most specific first.
function manPages(spec: Spec, section: string): string[] {
  if (spec.pages?.[section]) return spec.pages[section];
  return spec.page ? [spec.page, ...(spec.also?.[section] || [])] : [];
}

// SchemaStore's label for a key no man page names. One that is only named elsewhere, under another section's title,
// is left without a description.
const undocumented = (key: string, pages: Map<string, Page>) =>
  [...pages.values()].some(page => [...page.keys()].some(id => id === key || id.endsWith(`.${key}`)))
    ? undefined
    : 'UNDOCUMENTED.';

// `found` is Key to parser for the section, `pages` page name to its descriptions.
function sectionSchema(
  spec: Spec,
  name: string,
  found: Map<string, Entry>,
  pages: Map<string, Page>,
  read?: Typed,
): Schema {
  const names = manPages(spec, name);
  // The entry under the section's own title, or else one under no section's title.
  const description = (key: string) => {
    const ids = [`${name}.${key}`, key];
    return ids.flatMap(id => names.map(page => pages.get(page)?.get(id))).find(Boolean);
  };
  const object = ini({
    properties: Object.fromEntries(
      [...found].map(([key, entry]) => [key, property(entry, description(key) || undocumented(key, pages), read)]),
    ),
  });
  return REPEATABLE.has(name) ? many(object) : object;
}

// `found` is Section to Key to parser, for the group of the file.
function fileSchema(spec: Spec, found: Table, pages: Map<string, Page>, read?: Typed): Schema {
  const names = (spec.sections || Object.keys(found)).filter(name => found[name]);
  return document({
    title: spec.title,
    ...ini({
      properties: Object.fromEntries(names.map(name => [name, sectionSchema(spec, name, found[name], pages, read)])),
    }),
  });
}

const groupOf = (spec: Spec) => spec.group || 'core';

// The schema of each file the tables have: `gperf` is the text of the tables by group, or of the core group alone;
// `pages` maps a man page's name to its descriptions, and `read` types a parser's value.
function schemasOf(
  gperf: string | Record<string, string>,
  pages: Map<string, Page>,
  read?: Typed,
): Record<string, Schema> {
  const groups = typeof gperf === 'string' ? { core: gperf } : gperf;
  const tables = Object.fromEntries(Object.entries(groups).map(([group, text]) => [group, keys(text)]));
  // A file is left out when the release has no table with its main section.
  const present = Object.entries(FILES).filter(([, spec]) => tables[groupOf(spec)]?.[spec.main]);
  return Object.fromEntries(
    present.map(([file, spec]) => [file, fileSchema(spec, tables[groupOf(spec)], pages, read)]),
  );
}

// `man` maps a man page's name to its XML.
export function convert(
  gperf: string | Record<string, string>,
  man: Record<string, string> = {},
  read?: Typed,
): Record<string, Schema> {
  return schemasOf(gperf, describePages(man), read);
}

const describePages = (man: Record<string, string>) =>
  new Map(Object.entries(man).map(([name, xml]) => [name, describe(xml)]));

// Empty for a file the release does not have.
const optional = (context: Context, file: string) =>
  context.download(context.raw(file)).catch(error => {
    if (error.message.startsWith('404 ')) return '';
    throw error;
  });

// The text of the tables of each group. The core group's files are among the sources; the others may be missing from
// older releases.
async function downloadTables(files: Record<string, string>, context: Context): Promise<Record<string, string>> {
  const groups = await Promise.all(
    Object.entries(TABLES).map(async ([group, paths]) => {
      const texts = await Promise.all(
        paths.map(async file => {
          const text = group === 'core' ? files[file] : await optional(context, file);
          return file.endsWith('.c') ? tableItems(text) : text;
        }),
      );
      return [group, texts.join('\n')];
    }),
  );
  return Object.fromEntries(groups);
}

// Page name to XML, for the pages that document the files in `present`.
async function downloadPages(context: Context, present: [string, Spec][]): Promise<Record<string, string>> {
  const unitPages = Object.values(UNIT).flat();
  const configPages = present.flatMap(([, spec]) => spec.page || []);
  const names = [...new Set([...unitPages, ...configPages])];
  const pages = await Promise.all(names.map(async name => [name, await optional(context, `man/${name}.xml`)]));
  return Object.fromEntries(pages);
}

// Section name to the schemas of its keys.
function sectionProperties(schema: Schema | undefined): Record<string, Schema[]> {
  const sections = Object.entries<Schema>(schema?.properties || {}).map(([name, section]) => {
    // A repeatable section is the object, or an array of it.
    const object = section.anyOf?.[0] || section;
    return [name, Object.values<Schema>(object.properties)];
  });
  return Object.fromEntries(sections);
}

// What is wrong with the tables of one file, or its man pages, if they were evidently misread. `sections` is from
// sectionProperties.
function incomplete(file: string, spec: Spec, sections: Record<string, Schema[]>): string[] {
  const problems: string[] = [];
  const others = spec.pages ? (spec.sections ?? []).filter(name => name !== spec.main) : [];
  const minimums: [string, number][] = [
    [spec.main, spec.minimum],
    ...others.map((name): [string, number] => [name, MINIMUM[name]]),
  ];
  for (const [name, expected] of minimums) {
    const length = sections[name]?.length || 0;
    if (length < expected) problems.push(`${file}: ${length} keys in [${name}], fewer than ${expected}`);
  }
  // Most keys are documented; few descriptions means the man pages were misread. A unit is checked section by section,
  // any other file as a whole.
  const checked: [string, Schema[]][] = spec.pages
    ? Object.entries(sections).filter(([name]) => name !== 'Install')
    : [[spec.main, Object.values(sections).flat()]];
  for (const [name, properties] of checked) {
    const described = properties.filter(p => p.description !== 'UNDOCUMENTED.').length;
    if (described < properties.length / 2)
      problems.push(`${file} [${name}]: ${described} of ${properties.length} keys described`);
  }
  return problems;
}

// The C sources of a release, by their path in the tree. The sparse checkout of `src` is cheaper than the contents of
// every file one request at a time.
function checkout({ work, ref }: Context): Record<string, string> {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: work, stdio: ['ignore', 'pipe', 'inherit'] });
  git(
    'clone',
    '-q',
    '--depth=1',
    '--filter=blob:none',
    '--sparse',
    `--branch=${ref}`,
    `https://github.com/${REPOSITORY}.git`,
    '.',
  );
  git('sparse-checkout', 'set', 'src');
  const found = fs.readdirSync(path.join(work, 'src'), { recursive: true, withFileTypes: true });
  return Object.fromEntries(
    found
      .filter(entry => entry.isFile() && /\.[ch]$/.test(entry.name))
      .map(entry => path.join(entry.parentPath, entry.name))
      .map(file => [path.relative(work, file), fs.readFileSync(file, 'utf8')]),
  );
}

// What is missing if the parsers' source was evidently misread: some keys every release types.
function untyped(service: Schema): string[] {
  // A key narrowed to one value is its value; any other is a value or an array of it.
  const value = (key: string): Schema | undefined => {
    const property = service.properties.Service.properties[key];
    return property?.anyOf?.[1]?.type === 'array' ? property.anyOf[0] : property;
  };
  const expected: Record<string, (found: Schema) => boolean> = {
    ProtectSystem: found => found.enum?.includes('strict'),
    Type: found => found.enum?.includes('oneshot'),
    Nice: found => found.anyOf?.[0].minimum === -20,
    OOMScoreAdjust: found => found.anyOf?.[0].maximum === 1000,
    CPUWeight: found => found.anyOf?.[1].enum.includes('idle'),
    ExecStart: found => found.type === 'string',
  };
  return Object.entries(expected)
    .filter(([key, holds]) => !holds(value(key) || {}))
    .map(([key]) => `service: ${key} is not typed`);
}

// What the value of a key is, by its parser. [Install] keys are read by install.c with generic parsers: the lists of
// unit names among them are marked by theirs.
const MARKS: Record<string, RegExp> = {
  unit: /^config_parse_(unit_deps|obsolete_unit_deps|unit_slice|socket_service|service_sockets|trigger_unit)$/,
  command: /^config_parse_exec$/,
  path: /^config_parse_(unit_path_printf|unit_path_strv_printf|namespace_path_strv|unit_env_file|bind_paths|pid_file|working_directory|unit_mounts_for|path_spec|unit_condition_path)$/,
};
const INSTALL_UNITS = /^config_parse_(strv|alias|also)$/;
const mark = (section: string, parser: string): string | false | undefined =>
  section === 'Install'
    ? INSTALL_UNITS.test(parser) && 'unit'
    : Object.keys(MARKS).find(name => MARKS[name].test(parser));

// Where the rules systemd showed are kept, by release: building and running it takes a while, and the record says
// which rules it decided and which the parsers' source did.
const RECORDS = path.join(import.meta.dirname, 'systemd/repeat');
const recordFile = (version: string) => path.join(RECORDS, `${version}.json`);

// How a key's rule was decided: `systemd` when a running systemd showed it (`systemd [Slice]` when a scope key took
// the rule its Slice key showed), `source` when only the parser's C source gives it.
interface Decision {
  rule: string;
  decided: string;
  systemd?: oracle.Rule;
  source?: string;
}

// The format file of a unit type.
interface UnitFormat {
  syntax: 'systemd';
  upstream: { url: string; version: string };
  keys: Record<
    string,
    {
      repeat: string;
      'x-source': 'source' | 'observed';
      scope: string[];
      'x-value'?: string;
      'x-docs'?: string;
      'x-since'?: string[];
    }
  >;
}

// Each key's rule and what decided it.
const decidedFile = (version: string) => path.join(RECORDS, `${version}.decided.json`);
function writeDecided(version: string, decided: Record<string, Decision>, formats: Record<string, UnitFormat>) {
  const published = Object.values(formats).flatMap(format =>
    Object.entries(format.keys).flatMap(([key, entry]) => entry.scope.map(section => `${section}.${key}`)),
  );
  const keys = [...new Set(published)].sort();
  const out = Object.fromEntries(keys.map(key => [key, { repeat: decided[key].rule, decided: decided[key].decided }]));
  fs.writeFileSync(decidedFile(version), `${JSON.stringify(out, null, 2)}\n`);
}

// A scope is never read from a file, so its keys take the rule the same key has in these sections.
const LIKE: Record<string, string[]> = { Scope: ['Slice', 'Service'] };

// Section to key to parser of the unit files: the core table, and install.c's for [Install].
export async function unitTables(gperf: string, install: string | undefined): Promise<Table> {
  const table = keys(gperf);
  const rows = install && keys(await tableItems(install)).Install;
  if (rows) table.Install = rows;
  return table;
}

// What systemd showed for each key of a unit's own section and of [Unit], `Section.Key` to the answer of
// oracle.observe(). Read from the release's record, else asked of systemd and recorded.
async function observed(
  version: string,
  table: Table,
  schemas: Record<string, Schema>,
): Promise<Record<string, oracle.Observed>> {
  const file = recordFile(version);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')).observed;
  if (!oracle.available())
    throw new Error(`No ${path.relative(process.cwd(), file)} and no Docker to run systemd ${version} in`);
  const cases: oracle.Item[] = [];
  const add = (type: string, section: string) => {
    const properties = schemas[type]?.properties[section]?.properties || {};
    for (const [key, { parser }] of table[section] || [])
      if (properties[key])
        cases.push({ id: `${section}.${key}`, type, section, key, parser, schema: properties[key].anyOf?.[0] });
  };
  add('service', 'Unit');
  for (const [name, spec] of Object.entries(FILES)) if (spec.pages && !LIKE[spec.main]) add(name, spec.main);
  const found = await oracle.observe(version, cases, { log: message => console.log(`systemd ${version}: ${message}`) });
  const out = Object.fromEntries([...found].sort(([a], [b]) => (a < b ? -1 : 1)));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version, observed: out }, null, 2)}\n`);
  return out;
}

// The rule of each key of the unit files: what systemd showed where a pair of values showed it, else what the
// parser's source reads. `Section.Key` to the rule and what decided it.
export function rules(
  table: Table,
  seen: Record<string, oracle.Rule>,
  read: Pick<Reader, 'repeat'>,
): Record<string, Decision> {
  const out: Record<string, Decision> = {};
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
export function unitFormats(
  version: string,
  table: Table,
  decided: Record<string, Decision>,
  pages: Map<string, Page>,
  schemas: Record<string, Schema>,
): Record<string, UnitFormat> {
  const formats: Record<string, UnitFormat> = {};
  for (const [file, spec] of Object.entries(FILES)) {
    if (!spec.pages || !schemas[file]) continue;
    const keysOf: UnitFormat['keys'] = {};
    for (const section of spec.sections ?? []) {
      const properties = schemas[file].properties[section]?.properties || {};
      for (const key of Object.keys(properties)) {
        const found = decided[`${section}.${key}`];
        if (!found) throw new Error(`No rule for ${file} [${section}] ${key}`);
        const parser = (table[section].get(key) as Entry).parser;
        const value = mark(section, parser);
        const page = manPages(spec, section).find(name =>
          [`${section}.${key}`, key].some(id => pages.get(name)?.has(id)),
        );
        const documented = page ? pages.get(page) : undefined;
        const id = documented && [`${section}.${key}`, key].find(name => documented.has(name));
        const since = documented && id ? documented.since.get(id) : undefined;
        const entry: UnitFormat['keys'][string] = {
          repeat: found.rule,
          'x-source': found.decided === 'source' ? 'source' : 'observed',
          scope: [section],
          ...(value && { 'x-value': value }),
          ...(page && { 'x-docs': `${page}(${documented?.volume || 5})#${key}=` }),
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
export function narrow(schemas: Record<string, Schema>, formats: Record<string, Pick<UnitFormat, 'keys'>>): string[] {
  const kept: string[] = [];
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

// The files a release's tables promise, by the output that came of them: what the check holds it to.
const promised = new WeakMap<Output, [string, Spec][]>();

function problems(output: Output): string[] {
  const found = (promised.get(output) ?? []).flatMap(([file, spec]) =>
    incomplete(file, spec, sectionProperties(output.schemas[file])),
  );
  return [...(output.schemas.service ? untyped(output.schemas.service) : ['service: no schema']), ...found];
}

const generator = defineGenerator({
  app: 'systemd',
  repository: REPOSITORY,
  // Tags are `v262` or `v262.2`, which is not semver; a release candidate is flagged by its name too.
  versions: githubReleases(REPOSITORY, {
    versioning: numeric,
    prerelease: release => release.prerelease || /-rc/.test(release.tag_name),
  }),
  sources: Object.fromEntries(TABLES.core.map(file => [file, file])),
  async convert(files, context) {
    const version = context.release.version;
    const groups = await downloadTables(files, context);
    const present = Object.entries(FILES).filter(([, spec]) => groups[groupOf(spec)]);
    const pages = describePages(await downloadPages(context, present));
    const code = checkout(context);
    const read = await reader(code);
    const schemas = schemasOf(groups, pages, read);
    for (const file of [...read.used].sort()) record(context.raw(file), code[file]);
    const table = await unitTables(groups.core, code['src/shared/install.c']);
    const decided = rules(table, await observed(version, table, schemas), read);
    const formats = unitFormats(version, table, decided, pages, schemas);
    writeDecided(version, decided, formats);
    const kept = narrow(schemas, formats);
    if (kept.length)
      console.log(`systemd ${version}: one value by the source's reading only, kept an array:\n  ${kept.join('\n  ')}`);
    const output: Output = {
      schemas, // format.ts types `upstream` as text, but it is the url and version of the release.
      formats: formats as unknown as Output['formats'],
    };
    // A table may gain its file before its section does, as .oomrule did after oomd.conf.
    promised.set(
      output,
      present.filter(([file, spec]) => schemas[file] || !(spec.group === 'oomd' && spec.main === 'Rule')),
    );
    return output;
  },
  expect: problems,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
