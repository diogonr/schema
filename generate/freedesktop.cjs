// freedesktop.org specifies these files in prose and tables, with no machine-readable schema. A schema describes the
// JSON view of an ini-like file, { "Group": { Key: value } }, or of an environment as { VARIABLE: value }.
const path = require('node:path');
const { DIALECT, download, emit } = require('../lib/schema.cjs');

const GITLAB = 'https://gitlab.freedesktop.org';
const SPECS = `${GITLAB}/xdg/xdg-specs/-/raw`;
// These live outside the versioned specifications: their newest text is read.
const ICONS = 'https://specifications.freedesktop.org/icon-theme/latest/';
const SOUNDS = `${GITLAB}/xdg/sound-theme-spec/-/raw/master/spec/sound-theme-spec.xml`;
const DIRS = `${GITLAB}/xdg/xdg-user-dirs/-/raw/master/data/user-dirs.defaults`;

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ', mdash: '-', ndash: '-', hellip: '...' };

// Markup as one line of plain text.
const plain = text =>
  text
    // Comments, then tags.
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '')
    // `&#8212;`, `&#x2014;` and `&lt;`; unknown names stay.
    .replace(/&#(x?)([0-9a-fA-F]+);/g, (_, hex, code) => String.fromCodePoint(parseInt(code, hex ? 16 : 10)))
    .replace(/&(\w+);/g, (all, name) => ENTITIES[name] ?? all)
    .replace(/\s+/g, ' ')
    .trim();

// A table of DocBook (`<tgroup>`) or HTML (`<table>`).
const TABLE = /<(tgroup|table)\b[\s\S]*?<\/\1>/g;
// A row and its content.
const ROW = /<(row|tr)\b[^>]*>([\s\S]*?)<\/\1>/g;
// A cell and its content.
const CELL = /<(entry|td|th)\b[^>]*>([\s\S]*?)<\/\1>/g;

const cells = row => [...row.matchAll(CELL)].map(cell => plain(cell[2]));
const rowsOf = table => [...table.matchAll(ROW)].map(([, , row]) => cells(row));

// DocBook and HTML key tables: [key, description, value type, …]. Tables are told apart by their fifth heading.
function tables(source) {
  return [...source.matchAll(TABLE)]
    .map(([table]) => rowsOf(table))
    .filter(rows => rows[0]?.[0] === 'Key' && rows[0][2] === 'Value Type');
}

// The JSON type of one value of a kind such as `boolean`, `integers` or `localestring(s)`.
function jsonType(kind) {
  if (kind === 'boolean') return 'boolean';
  if (/^integers?$/.test(kind)) return 'integer';
  return kind === 'numeric' ? 'number' : 'string';
}

// A plural kind, `strings` or `string(s)`, also takes a list.
function typed(kind) {
  const many = /\(s\)$|s$/.test(kind) && kind !== 'numeric';
  const one = { type: jsonType(kind) };
  return many ? { anyOf: [one, { type: 'array', items: one }] } : one;
}

// One group from table rows. Localized keys are written `Key[locale]`.
function group(rows, more = {}) {
  const properties = {},
    localized = [],
    required = [];
  // The fifth column names the entry types a key is for: one that is not for all (`1-3`) cannot be required of all.
  for (const [keys, description, kind, needed, types] of rows.slice(1)) {
    // One row may describe two keys.
    for (const key of keys.split(/,\s*/)) {
      properties[key] = { ...typed(kind), ...(description && { description }) };
      if (/^(locale|icon)string/.test(kind)) localized.push(key);
      if (needed === 'YES' && (!types || types === '1-3' || !/^\d/.test(types))) required.push(key);
    }
  }
  for (const [key, schema] of Object.entries(more)) properties[key] ||= schema;
  return {
    type: 'object',
    additionalProperties: false,
    ...(required.length && { required }),
    properties,
    patternProperties: {
      '^X-': {},
      ...(localized.length && { [`^(${localized.join('|')})\\[[^\\]]+\\]$`]: { type: 'string' } }),
    },
  };
}

const appendix = (xml, id) => xml.match(new RegExp(`<appendix id="${id}"[\\s\\S]*?</appendix>`))?.[0] || '';
const names = xml => [
  ...new Set([...xml.matchAll(/<(?:varname|literal)>([A-Z][A-Za-z]+)<\/(?:varname|literal)>/g)].map(match => match[1])),
];

function desktop(xml) {
  // The main group's table, then the one of the actions.
  const [main, ...rest] = tables(xml).filter(rows => rows.some(row => row[0] === 'Exec'));
  const actions = rest[0];
  if (!main || !actions) throw new Error('No desktop entry key tables');
  const old = Object.fromEntries([
    ...names(appendix(xml, 'historical-items')).map(key => [key, { description: 'Reserved for historical reasons.' }]),
    ...names(appendix(xml, 'deprecated-items')).map(key => [key, { description: 'Deprecated.', deprecated: true }]),
  ]);
  return {
    $schema: DIALECT,
    title: '*.desktop',
    type: 'object',
    required: ['Desktop Entry'],
    additionalProperties: false,
    properties: { 'Desktop Entry': group(main, old) },
    patternProperties: { '^Desktop Action [A-Za-z0-9-]+$': group(actions), '^X-': { type: 'object' } },
  };
}

// index.theme: the theme's own group, then one group per directory it lists.
function theme(source, title, heading) {
  const [main, directory] = tables(source);
  if (!main || !directory) throw new Error(`No key tables in ${heading}`);
  const icons = tables(source)[2];
  return {
    $schema: DIALECT,
    title,
    type: 'object',
    required: [heading],
    properties: { [heading]: group(main) },
    patternProperties: { '^X-': { type: 'object' } },
    additionalProperties: group(directory),
    ...(icons && { definitions: { iconData: group(icons) } }),
  };
}

function mimeapps(xml) {
  const value = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };
  const groups = [...new Set([...xml.matchAll(/^\[([A-Z][a-z]+ [A-Za-z]+)\]/gm)].map(match => match[1]))];
  if (groups.length < 3) throw new Error('No mimeapps.list groups');
  const paragraphs = [...xml.matchAll(/<para>([\s\S]*?)<\/para>/g)].map(match => plain(match[1]));
  return {
    $schema: DIALECT,
    title: 'mimeapps.list',
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(
      groups.map(name => [
        name,
        {
          type: 'object',
          additionalProperties: value,
          description: paragraphs.find(text => text.startsWith(`The [${name}] group`)),
        },
      ]),
    ),
  };
}

// The XDG_* variables of the base directory specification and their stated defaults.
function environment(xml) {
  const paragraphs = [...xml.matchAll(/<para>([\s\S]*?)<\/para>/g)].map(match => plain(match[1]));
  const properties = {};
  for (const text of paragraphs) {
    const name = text.match(/^(?:If )?\$(XDG_[A-Z_]+)/)?.[1];
    if (!name) continue;
    const known = (properties[name] ||= { type: 'string', description: text });
    if (known.description !== text) known.description += `\n\n${text}`;
    const fallback = text.match(/a (?:default|value) equal to (\S+) should be used/)?.[1];
    if (fallback) known.default = fallback;
  }
  if (Object.keys(properties).length < 6)
    throw new Error(`Incomplete base directory parse: ${Object.keys(properties)}`);
  return { $schema: DIALECT, title: 'XDG base directories', type: 'object', properties };
}

function userDirs(defaults) {
  const properties = Object.fromEntries(
    [...defaults.matchAll(/^([A-Z]+)=(.+)$/gm)].map(([, name, directory]) => [
      `XDG_${name}_DIR`,
      { type: 'string', default: `$HOME/${directory}` },
    ]),
  );
  if (Object.keys(properties).length < 8) throw new Error('Incomplete user-dirs.defaults');
  return { $schema: DIALECT, title: 'user-dirs.dirs', type: 'object', properties };
}

async function latest() {
  const tags = JSON.parse(await download(`${GITLAB}/api/v4/projects/xdg%2Fxdg-specs/repository/tags?per_page=50`))
    .map(tag => tag.name)
    .filter(name => /^v\d+\.\d+$/.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  if (!tags.length) throw new Error('No xdg-specs tag');
  return tags[0];
}
const recent = async () => [{ version: await latest(), prerelease: false }];

async function main(version, out = path.join(__dirname, '../freedesktop')) {
  version ||= await latest();
  const spec = file => download(`${SPECS}/${version}/${file}`);
  const schemas = {
    desktop: desktop(await spec('desktop-entry/desktop-entry-spec.xml')),
    mimeapps: mimeapps(await spec('mime-apps/mime-apps-spec.xml')),
    basedir: environment(await spec('basedir/basedir-spec.xml')),
    'user-dirs': userDirs(await download(DIRS)),
    'icon-theme': theme(await download(ICONS), 'index.theme (icons)', 'Icon Theme'),
    'sound-theme': theme(await download(SOUNDS), 'index.theme (sounds)', 'Sound Theme'),
  };
  const keys = Object.keys(schemas.desktop.properties['Desktop Entry'].properties).length;
  if (keys < 30) throw new Error(`Incomplete desktop entry parse: ${keys} keys`);
  emit(out, {
    schemas,
    version,
    source: `${GITLAB}/xdg/xdg-specs/-/tree/${version}`,
    unversioned: [ICONS, SOUNDS, DIRS],
  });
  console.log(
    `freedesktop ${version}: ${keys} desktop entry keys, ${Object.keys(schemas.basedir.properties).length} variables, ${Object.keys(schemas['user-dirs'].properties).length} user directories`,
  );
}
module.exports = { convert: desktop, main, recent, mimeapps, environment, userDirs, theme };
if (require.main === module)
  main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
