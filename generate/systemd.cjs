// systemd publishes no schema. The gperf tables name every key of a section and the function that parses it; the man pages
// describe them. A schema describes the JSON view of an ini file: { Section: { Key: value or array of values } }.
const fs = require('node:fs');
const path = require('node:path');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'systemd/systemd';
// Tables by the group of files that share them: section names repeat between groups. `core` is required at every release,
// the others may be missing from older ones. `.c` files hold a ConfigTableItem array instead of a gperf table.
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

// Parsers of conf-parser.c whose accepted values are certain.
const BOOLEAN = /^config_parse_(bool|tristate)$/;
const INTEGER = /^config_parse_(int|long)$/;
const UNSIGNED = /^config_parse_(unsigned|uint16|uint32|uint64)$/;

// Section to key to parser, with the jinja macros of the unit table expanded.
function keys(gperf) {
  const macros = new Map();
  const text = gperf
    .replace(/\{%-? *macro (\w+)\(type\) *-?%\}([\s\S]*?)\{%-? *endmacro *-?%\}/g, (_, name, body) => {
      macros.set(name, body);
      return '';
    })
    .replace(/\{\{ *(\w+)\('(\w+)'\) *\}\}/g, (_, name, type) => {
      if (!macros.has(name)) throw new Error(`Unknown gperf macro: ${name}`);
      return macros.get(name).replaceAll('{{type}}', type);
    });
  const sections = {};
  const rows = [
    ...text.matchAll(/^([\w-]+)\.(\w+), *(\w+) *, *(\w*)/gm),
    ...text.matchAll(/^\s*\{\s*"([\w-]+)",\s*"(\w+)",\s*(?:\/\*.*?\*\/\s*)?(config_parse_\w+),\s*(\w*)/gm),
  ];
  for (const [, section, key, parser, argument] of rows) {
    const found = (sections[section] ||= new Map());
    // Both branches of a build option are listed: the one that says "disabled in this build" loses.
    if (!found.has(key) || found.get(key).parser === 'config_parse_warn_compat') found.set(key, { parser, argument });
  }
  return sections;
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ', mdash: '-', ndash: '-', hellip: '...' };
const plain = text =>
  text
    .replace(/&#(x?)([0-9a-fA-F]+);/g, (_, hex, code) => String.fromCodePoint(parseInt(code, hex ? 16 : 10)))
    .replace(/&([\w.-]+);/g, (_, name) => ENTITIES[name] ?? name)
    .replace(/\s+/g, ' ')
    .trim();

// Key to the first paragraphs of the <varlistentry> whose <term> names it. Under a title like "[Route] Section Options"
// the key is `Route.Key`: many sections share key names.
function describe(xml) {
  const found = new Map(),
    entries = [];
  let term = false,
    name,
    paragraph,
    depth = 0,
    title,
    section;
  for (const [token, close, tag, empty] of xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .matchAll(/<(\/?)([\w:.-]+)(?:\s[^<>]*?)?(\/?)>|<[!?][^>]*>|[^<]+/g)) {
    const entry = entries.at(-1);
    if (tag === 'varlistentry') {
      if (!close) entries.push({ keys: [], paragraphs: [], section });
      else {
        const { keys, paragraphs, section: under } = entries.pop();
        const text = paragraphs.slice(0, 3).join('\n\n');
        for (let key of keys) {
          if (under) key = `${under}.${key}`;
          if (text && !found.has(key)) found.set(key, text);
        }
      }
    } else if (tag === 'refsect1' && !close) section = undefined;
    else if (tag === 'title') {
      if (!close) title = '';
      else {
        section = title.match(/^\s*\[([\w-]+)\]/)?.[1] ?? section;
        title = undefined;
      }
    } else if (tag === 'term') term = !close;
    else if (tag === 'varname' && term && !empty) {
      if (!close) name = '';
      else {
        const key = name.match(/^(\w+)=/)?.[1];
        if (key) entry?.keys.push(key);
        name = undefined;
      }
    } else if (tag === 'para' && !empty) {
      // Only an entry's own paragraphs: those of a nested list belong to its values.
      if (!close && paragraph === undefined && entry) {
        paragraph = '';
        depth = entries.length;
      } else if (close && paragraph !== undefined && entries.length === depth) {
        if (plain(paragraph)) entry.paragraphs.push(plain(paragraph));
        paragraph = undefined;
      }
    } else if (!tag && !token.startsWith('<')) {
      if (title !== undefined) title += token;
      if (name !== undefined) name += token;
      if (paragraph !== undefined && entries.length === depth) paragraph += token;
    }
  }
  return found;
}

function property({ parser, argument }, description) {
  const value = BOOLEAN.test(parser)
    ? { type: 'boolean' }
    : INTEGER.test(parser)
      ? { type: 'integer' }
      : UNSIGNED.test(parser)
        ? { type: 'integer', minimum: 0 }
        : // Any other parser may read a boolean, a number or text.
          { type: ['string', 'number', 'boolean'] };
  const obsolete = argument === 'DISABLED_LEGACY' || parser.startsWith('config_parse_obsolete_');
  return {
    anyOf: [value, { type: 'array', items: value }],
    ...(description && { description }),
    ...(obsolete && { deprecated: true }),
  };
}

// `gperf` is the text of the tables by group, or of the core group alone; `man` maps a page name to its XML.
function convert(gperf, man = {}) {
  const groups = typeof gperf === 'string' ? { core: gperf } : gperf;
  const tables = Object.fromEntries(Object.entries(groups).map(([group, text]) => [group, keys(text)]));
  const pages = new Map(Object.entries(man).map(([name, xml]) => [name, describe(xml)]));
  const extension = { '^X-': {} };
  return Object.fromEntries(
    Object.entries(FILES).flatMap(([file, spec]) => {
      const found = tables[spec.group || 'core'];
      if (!found?.[spec.main]) return [];
      const section = name => {
        const names = spec.pages?.[name] || (spec.page ? [spec.page, ...(spec.also?.[name] || [])] : []);
        // The entry under the section's own title, or else one under no section's title.
        const description = key =>
          [`${name}.${key}`, key].flatMap(id => names.map(page => pages.get(page)?.get(id))).find(Boolean);
        const object = {
          type: 'object',
          additionalProperties: false,
          patternProperties: extension,
          properties: Object.fromEntries(
            [...found[name]].map(([key, entry]) => [key, property(entry, description(key))]),
          ),
        };
        return REPEATABLE.has(name) ? { anyOf: [object, { type: 'array', items: object }] } : object;
      };
      return [
        [
          file,
          {
            $schema: DIALECT,
            title: spec.title,
            type: 'object',
            additionalProperties: false,
            patternProperties: extension,
            properties: Object.fromEntries(
              (spec.sections || Object.keys(found)).filter(name => found[name]).map(name => [name, section(name)]),
            ),
          },
        ],
      ];
    }),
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

async function main(version, out = path.join(__dirname, '../systemd')) {
  version ||= await latest();
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const groups = Object.fromEntries(
    await Promise.all(
      Object.entries(TABLES).map(async ([group, files]) => {
        const texts = await Promise.all(files.map(file => (group === 'core' ? download : optional)(`${base}/${file}`)));
        return [group, texts.join('\n')];
      }),
    ),
  );
  const present = Object.entries(FILES).filter(([, spec]) => groups[spec.group || 'core']);
  const names = [...new Set([...Object.values(UNIT).flat(), ...present.flatMap(([, spec]) => spec.page || [])])];
  const man = Object.fromEntries(
    await Promise.all(names.map(async name => [name, await optional(`${base}/man/${name}.xml`)])),
  );
  const schemas = convert(groups, man);
  const counts = [];
  for (const [file, spec] of present) {
    // A table may gain its file before its section does, as .oomrule did after oomd.conf.
    if (spec.group === 'oomd' && spec.main === 'Rule' && !schemas[file]) continue;
    const sections = Object.fromEntries(
      Object.entries(schemas[file]?.properties || {}).map(([name, section]) => [
        name,
        Object.values((section.anyOf?.[0] || section).properties),
      ]),
    );
    for (const [name, expected] of [
      [spec.main, spec.minimum],
      ...(spec.pages ? spec.sections.filter(n => n !== spec.main).map(n => [n, MINIMUM[n]]) : []),
    ]) {
      const length = sections[name]?.length || 0;
      if (length < expected) throw new Error(`Incomplete table parse for ${file}: ${length} keys in [${name}]`);
    }
    // Most keys are documented; few descriptions means the man pages were misread.
    for (const [name, properties] of spec.pages
      ? Object.entries(sections).filter(([name]) => name !== 'Install')
      : [[spec.main, Object.values(sections).flat()]]) {
      if (properties.filter(p => p.description).length < properties.length / 2)
        throw new Error(`Incomplete man parse for ${file} [${name}]`);
    }
    counts.push(`${file} ${spec.pages ? sections[spec.main].length : Object.values(sections).flat().length}`);
  }
  fs.rmSync(out, { recursive: true, force: true });
  const files = Object.entries(schemas).flatMap(([name, schema]) => write(out, name, new Map([[name, schema]])));
  metadata(out, { version, source: `https://github.com/${REPOSITORY}/tree/${version}`, files: files.sort() });
  console.log(`systemd ${version}: ${counts.join(', ')} keys`);
}
module.exports = { convert, main, recent };
if (require.main === module)
  main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
