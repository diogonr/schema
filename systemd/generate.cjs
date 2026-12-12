// systemd publishes no schema. The gperf tables name every key of a section and the function that parses it; the man pages
// describe them. A schema describes the JSON view of an ini file: { Section: { Key: value or array of values } }.
const fs = require('node:fs');
const path = require('node:path');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'systemd/systemd';
const TABLES = ['src/core/load-fragment-gperf.gperf.in', 'src/resolve/resolved-gperf.gperf', 'src/journal/journald-gperf.gperf'];
// The man pages that document each section, the most specific first.
const EXECUTION = ['systemd.exec', 'systemd.kill', 'systemd.resource-control'];
const PAGES = {
  Unit: ['systemd.unit'], Install: ['systemd.unit'], Service: ['systemd.service', ...EXECUTION],
  Socket: ['systemd.socket', ...EXECUTION], Mount: ['systemd.mount', ...EXECUTION], Timer: ['systemd.timer'],
  Path: ['systemd.path'], Resolve: ['resolved.conf'], Journal: ['journald.conf'],
};
// File name to its sections, and the fewest keys the main one may have.
const FILES = {
  service: [['Unit', 'Service', 'Install'], 200], timer: [['Unit', 'Timer', 'Install'], 12], path: [['Unit', 'Path', 'Install'], 7],
  socket: [['Unit', 'Socket', 'Install'], 200], mount: [['Unit', 'Mount', 'Install'], 150],
  resolved: [['Resolve'], 12], journald: [['Journal'], 25],
};
const MINIMUM = { Unit: 100, Install: 4 };

// Parsers of conf-parser.c whose accepted values are certain.
const BOOLEAN = /^config_parse_(bool|tristate)$/;
const INTEGER = /^config_parse_(int|long)$/;
const UNSIGNED = /^config_parse_(unsigned|uint16|uint32|uint64)$/;

// Section to key to parser, with the jinja macros of the unit table expanded.
function keys(gperf) {
  const macros = new Map();
  const text = gperf
    .replace(/\{%-? *macro (\w+)\(type\) *-?%\}([\s\S]*?)\{%-? *endmacro *-?%\}/g, (_, name, body) => (macros.set(name, body), ''))
    .replace(/\{\{ *(\w+)\('(\w+)'\) *\}\}/g, (_, name, type) => {
      if (!macros.has(name)) throw new Error(`Unknown gperf macro: ${name}`);
      return macros.get(name).replaceAll('{{type}}', type);
    });
  const sections = {};
  for (const [, section, key, parser, argument] of text.matchAll(/^(\w+)\.(\w+), *(\w+) *, *(\w*)/gm)) {
    const found = sections[section] ||= new Map();
    // Both branches of a build option are listed: the one that says "disabled in this build" loses.
    if (!found.has(key) || found.get(key).parser === 'config_parse_warn_compat') found.set(key, { parser, argument });
  }
  return sections;
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ', mdash: '-', ndash: '-', hellip: '...' };
const plain = text => text.replace(/&#(x?)([0-9a-fA-F]+);/g, (_, hex, code) => String.fromCodePoint(parseInt(code, hex ? 16 : 10)))
  .replace(/&([\w.-]+);/g, (_, name) => ENTITIES[name] ?? name).replace(/\s+/g, ' ').trim();

// Key to the first paragraphs of the <varlistentry> whose <term> names it.
function describe(xml) {
  const found = new Map(), entries = [];
  let term = false, name, paragraph, depth = 0;
  for (const [token, close, tag, empty] of xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<(\/?)([\w:.-]+)(?:\s[^<>]*?)?(\/?)>|<[!?][^>]*>|[^<]+/g)) {
    const entry = entries.at(-1);
    if (tag === 'varlistentry') {
      if (!close) entries.push({ keys: [], paragraphs: [] });
      else {
        const { keys, paragraphs } = entries.pop();
        const text = paragraphs.slice(0, 3).join('\n\n');
        for (const key of keys) if (text && !found.has(key)) found.set(key, text);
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
      if (!close && paragraph === undefined && entry) { paragraph = ''; depth = entries.length; }
      else if (close && paragraph !== undefined && entries.length === depth) {
        if (plain(paragraph)) entry.paragraphs.push(plain(paragraph));
        paragraph = undefined;
      }
    } else if (!tag && !token.startsWith('<')) {
      if (name !== undefined) name += token;
      if (paragraph !== undefined && entries.length === depth) paragraph += token;
    }
  }
  return found;
}

function property({ parser, argument }, description) {
  const value = BOOLEAN.test(parser) ? { type: 'boolean' } : INTEGER.test(parser) ? { type: 'integer' }
    : UNSIGNED.test(parser) ? { type: 'integer', minimum: 0 }
    // Any other parser may read a boolean, a number or text.
    : { type: ['string', 'number', 'boolean'] };
  const obsolete = argument === 'DISABLED_LEGACY' || parser.startsWith('config_parse_obsolete_');
  return { anyOf: [value, { type: 'array', items: value }], ...(description && { description }), ...(obsolete && { deprecated: true }) };
}

// `gperf` is the text of the tables, `man` maps a page name to its XML.
function convert(gperf, man = {}) {
  const tables = keys(gperf);
  const pages = new Map(Object.entries(man).map(([name, xml]) => [name, describe(xml)]));
  const extension = { '^X-': {} };
  const section = name => ({
    type: 'object', additionalProperties: false, patternProperties: extension,
    properties: Object.fromEntries([...tables[name]].map(([key, entry]) =>
      [key, property(entry, PAGES[name]?.map(page => pages.get(page)?.get(key)).find(Boolean))])),
  });
  return Object.fromEntries(Object.entries(FILES).filter(([, [sections]]) => sections.some(name => tables[name])).map(([file, [sections]]) => [file, {
    $schema: DIALECT, title: ['resolved', 'journald'].includes(file) ? `${file}.conf` : `systemd.${file}`, type: 'object',
    additionalProperties: false, patternProperties: extension,
    properties: Object.fromEntries(sections.filter(name => tables[name]).map(name => [name, section(name)])),
  }]));
}

// Tags are `v262` or `v262.2`, which is not semver.
const newest = releases => releases.filter(r => !r.draft && !r.prerelease)
  .map(r => r.tag_name).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
async function latest() {
  const version = newest(await github(`${REPOSITORY}/releases?per_page=100`));
  if (!version) throw new Error(`No release in ${REPOSITORY}`);
  return version;
}

async function recent(since) {
  const found = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await github(`${REPOSITORY}/releases?per_page=100&page=${page}`);
    found.push(...batch.filter(r => !r.draft && Date.parse(r.published_at) >= since)
      .map(r => ({ version: r.tag_name, prerelease: r.prerelease || /-rc/.test(r.tag_name) })));
    // Older branches get point releases, so the order is by date and one full page may not be enough.
    if (batch.length < 100 || Date.parse(batch.at(-1).published_at) < since) break;
  }
  return found.length ? found : [{ version: await latest(), prerelease: false }];
}

async function main(version, out = path.join(__dirname, 'schemas')) {
  version ||= await latest();
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const gperf = (await Promise.all(TABLES.map(file => download(`${base}/${file}`)))).join('\n');
  const names = [...new Set(Object.values(PAGES).flat())];
  const man = Object.fromEntries(await Promise.all(names.map(async name => [name, await download(`${base}/man/${name}.xml`)])));
  const schemas = convert(gperf, man);
  const counts = [];
  for (const [file, [sections, minimum]] of Object.entries(FILES)) {
    const main = sections.length > 1 ? sections[1] : sections[0];
    for (const name of sections) {
      const properties = Object.values(schemas[file]?.properties[name]?.properties || {});
      const expected = name === main ? minimum : MINIMUM[name];
      if (properties.length < expected) throw new Error(`Incomplete gperf parse: ${properties.length} keys in [${name}]`);
      // Most keys are documented; few descriptions means the man pages were misread.
      if (name !== 'Install' && properties.filter(p => p.description).length < properties.length / 2) throw new Error(`Incomplete man parse for [${name}]`);
    }
    counts.push(`${file} ${Object.keys(schemas[file].properties[main].properties).length}`);
  }
  fs.rmSync(out, { recursive: true, force: true });
  const files = Object.entries(schemas).flatMap(([name, schema]) => write(out, name, new Map([[name, schema]])));
  metadata(out, { version, source: `https://github.com/${REPOSITORY}/tree/${version}`, files: files.sort() });
  console.log(`systemd ${version}: ${counts.join(', ')} keys`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
