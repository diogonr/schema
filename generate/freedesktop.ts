// freedesktop.org specifies these files in prose and tables, with no machine-readable schema. A schema describes the
// JSON view of an ini-like file, { "Group": { Key: value } }, or of an environment as { VARIABLE: value }.
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { document, ini, many } from '../lib/shape.ts';
import { download } from '../lib/upstream.ts';
import { numeric } from '../lib/versions.ts';
import { type Element, parse } from '../lib/xml.ts';

const GITLAB = 'https://gitlab.freedesktop.org';
const SPECS = `${GITLAB}/xdg/xdg-specs/-/raw`;
// These live outside the versioned specifications: their newest text is read.
const ICONS = 'https://specifications.freedesktop.org/icon-theme/latest/';
const SOUNDS = `${GITLAB}/xdg/sound-theme-spec/-/raw/master/spec/sound-theme-spec.xml`;
const DIRS = `${GITLAB}/xdg/xdg-user-dirs/-/raw/master/data/user-dirs.defaults`;

type Rows = string[][];

// DocBook (`<tgroup>`) or HTML (`<table>`) tables as rows of cells, each the text of one `<entry>`, `<td>` or `<th>`.
const rowsOf = (table: Element): Rows =>
  table.find(['row', 'tr']).map(row => row.find(['entry', 'td', 'th']).map(cell => cell.line));

// DocBook and HTML key tables: [key, description, value type, …]. Tables are told apart by their fifth heading.
function tables(root: Element): Rows[] {
  return root
    .find(['tgroup', 'table'])
    .map(rowsOf)
    .filter(rows => rows[0]?.[0] === 'Key' && rows[0][2] === 'Value Type');
}

// The JSON type of one value of a kind such as `boolean`, `integers` or `localestring(s)`.
function jsonType(kind: string): string {
  if (kind === 'boolean') return 'boolean';
  if (/^integers?$/.test(kind)) return 'integer';
  return kind === 'numeric' ? 'number' : 'string';
}

// A plural kind, `strings` or `string(s)`, also takes a list.
function typed(kind: string): Schema {
  const plural = /\(s\)$|s$/.test(kind) && kind !== 'numeric';
  const one = { type: jsonType(kind) };
  return plural ? many(one) : one;
}

// One group from table rows. Localized keys are written `Key[locale]`.
function group(rows: Rows, more: Record<string, Schema> = {}): Schema {
  const properties: Record<string, Schema> = {};
  const localized: string[] = [];
  const required: string[] = [];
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
  const pattern = `^(${localized.join('|')})\\[[^\\]]+\\]$`;
  return ini({ properties, required, patterns: localized.length ? { [pattern]: { type: 'string' } } : {} });
}

// The key names an appendix writes as `<varname>` or `<literal>`.
const names = (root: Element, id: string): string[] => [
  ...new Set(
    root
      .find('appendix')
      .filter(appendix => appendix.attributes.id === id)
      .flatMap(appendix => appendix.find(['varname', 'literal']))
      .map(element => element.text)
      .filter(name => /^[A-Z][A-Za-z]+$/.test(name)),
  ),
];

export function convert(xml: string): Schema {
  const root = parse(xml);
  // The main group's table, then the one of the actions.
  const [main, ...rest] = tables(root).filter(rows => rows.some(row => row[0] === 'Exec'));
  const actions = rest[0];
  if (!main || !actions) throw new Error('No desktop entry key tables');
  const old = Object.fromEntries([
    ...names(root, 'historical-items').map(key => [key, { description: 'Reserved for historical reasons.' }]),
    ...names(root, 'deprecated-items').map(key => [key, { description: 'Deprecated.', deprecated: true }]),
  ]);
  return document({
    title: '*.desktop',
    required: ['Desktop Entry'],
    additionalProperties: false,
    properties: { 'Desktop Entry': group(main, old) },
    patternProperties: { '^Desktop Action [A-Za-z0-9-]+$': group(actions), '^X-': { type: 'object' } },
  });
}

// index.theme: the theme's own group, then one group per directory it lists.
export function theme(source: string, title: string, heading: string): Schema {
  const [main, directory, icons] = tables(parse(source, { html: true }));
  if (!main || !directory) throw new Error(`No key tables in ${heading}`);
  return document({
    title,
    required: [heading],
    properties: { [heading]: group(main) },
    patternProperties: { '^X-': { type: 'object' } },
    additionalProperties: group(directory),
    ...(icons && { definitions: { iconData: group(icons) } }),
  });
}

export function mimeapps(xml: string): Schema {
  const root = parse(xml);
  const groups = [...new Set([...root.text.matchAll(/^\[([A-Z][a-z]+ [A-Za-z]+)\]/gm)].map(match => match[1]))];
  const paragraphs = root.find('para').map(para => para.line);
  return document({
    title: 'mimeapps.list',
    additionalProperties: false,
    properties: Object.fromEntries(
      groups.map(name => [
        name,
        {
          type: 'object',
          additionalProperties: many({ type: 'string' }),
          description: paragraphs.find(text => text.startsWith(`The [${name}] group`)),
        },
      ]),
    ),
  });
}

// The XDG_* variables of the base directory specification and their stated defaults.
export function environment(xml: string): Schema {
  const paragraphs = parse(xml)
    .find('para')
    .map(para => para.line);
  const properties: Record<string, Schema> = {};
  for (const text of paragraphs) {
    const name = text.match(/^(?:If )?\$(XDG_[A-Z_]+)/)?.[1];
    if (!name) continue;
    const known = (properties[name] ||= { type: 'string', description: text });
    if (known.description !== text) known.description += `\n\n${text}`;
    const fallback = text.match(/a (?:default|value) equal to (\S+) should be used/)?.[1];
    if (fallback) known.default = fallback;
  }
  return document({ title: 'XDG base directories', properties });
}

export function userDirs(defaults: string): Schema {
  const properties = Object.fromEntries(
    [...defaults.matchAll(/^([A-Z]+)=(.+)$/gm)].map(([, name, directory]) => [
      `XDG_${name}_DIR`,
      { type: 'string', default: `$HOME/${directory}` },
    ]),
  );
  return document({ title: 'user-dirs.dirs', properties });
}

// The versions of xdg-specs, newest first. GitLab's tags are no GitHub releases, so none has a date.
async function versions() {
  const tags = JSON.parse(await download(`${GITLAB}/api/v4/projects/xdg%2Fxdg-specs/repository/tags?per_page=50`)) as {
    name: string;
  }[];
  return tags
    .map(tag => tag.name)
    .filter(name => /^v\d+\.\d+$/.test(name))
    .sort(numeric.compare)
    .map(version => ({ version, prerelease: false }));
}

const generator = defineGenerator({
  app: 'freedesktop',
  versions,
  sources: ({ release }) => {
    const spec = (file: string) => `${SPECS}/${release.version}/${file}`;
    return {
      desktop: spec('desktop-entry/desktop-entry-spec.xml'),
      mimeapps: spec('mime-apps/mime-apps-spec.xml'),
      basedir: spec('basedir/basedir-spec.xml'),
      userDirs: DIRS,
      icons: ICONS,
      sounds: SOUNDS,
    };
  },
  convert: ({ desktop, mimeapps: apps, basedir, userDirs: dirs, icons, sounds }) => ({
    schemas: {
      desktop: convert(desktop),
      mimeapps: mimeapps(apps),
      basedir: environment(basedir),
      'user-dirs': userDirs(dirs),
      'icon-theme': theme(icons, 'index.theme (icons)', 'Icon Theme'),
      'sound-theme': theme(sounds, 'index.theme (sounds)', 'Sound Theme'),
    },
    details: { unversioned: [ICONS, SOUNDS, DIRS] },
  }),
  expect: {
    desktop: { at: '/properties/Desktop Entry', keys: 30 },
    mimeapps: { keys: 3 },
    basedir: { keys: 6 },
    'user-dirs': { keys: 8 },
  },
  source: ({ release }) => `${GITLAB}/xdg/xdg-specs/-/tree/${release.version}`,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
