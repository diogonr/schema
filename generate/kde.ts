// KDE publishes no schema for its rc files. The KConfigXT (.kcfg) files that generate the settings classes declare
// most groups and keys; the rest are read by hand in C++, and listed below with the file that reads them. Applications
// write more than that, so unknown ones are allowed. A group `[A][B]` is the object `A.B`.
import { DIALECT, type Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { deprecated, integer } from '../lib/shape.ts';
import { github, tree } from '../lib/upstream.ts';
import { tags, type Versioning } from '../lib/versions.ts';
import { type Element, parse } from '../lib/xml.ts';

// The smallest number of keys a complete parse of each file yields; kwalletrc has a kcfg only in newer releases.
const FILES: Record<string, number> = {
  kwinrc: 150,
  kdeglobals: 25,
  kscreenlockerrc: 4,
  kwalletrc: 8,
  dolphinrc: 60,
  'plasma-localerc': 8,
};
// Plasma gives the version. Gear and Frameworks number their own: each takes its newest release of that time.
const PLASMA = 'kwin';
const REPOSITORIES = [
  'kwin',
  'plasma-workspace',
  'plasma-desktop',
  'kscreenlocker',
  'dolphin',
  'kwallet',
  'kio',
  'kxmlgui',
  'kded',
];

const TYPES: Record<string, Schema> = {
  bool: { type: 'boolean' },
  int: integer(),
  uint: integer({ unsigned: true }),
  int64: integer(),
  uint64: integer({ unsigned: true }),
  longlong: integer(),
  ulonglong: integer({ unsigned: true }),
  double: { type: 'number' },
  // A list of one value is written like the value, so a list takes that too.
  stringlist: { type: ['array', 'string'], items: { type: 'string' } },
  pathlist: { type: ['array', 'string'], items: { type: 'string' } },
  urllist: { type: ['array', 'string'], items: { type: 'string' } },
  intlist: { type: ['array', 'integer'], items: { type: 'integer' } },
  ...Object.fromEntries(
    ['string', 'password', 'path', 'url', 'color', 'font', 'datetime', 'time', 'size', 'rect', 'point'].map(type => [
      type,
      { type: 'string' },
    ]),
  ),
};
// A whole or decimal number, such as `-1` or `0.5`.
const NUMBER = /^-?\d+(\.\d+)?$/;
const number = (text: string | undefined) =>
  text !== undefined && NUMBER.test(text.trim()) ? Number(text) : undefined;
const numeric = (schema: Schema) => schema.type === 'integer' || schema.type === 'number';

// The text of the first <name> of an entry that has any, on one line. The labels of the choices of an enum are not
// the entry's own.
const firstText = (entry: Element, name: string) =>
  entry
    .find(name, 'choices')
    .map(found => found.line)
    .find(Boolean);

// The label and the longer explanation of an entry.
function describeEntry(entry: Element): string {
  const label = firstText(entry, 'label');
  const help = firstText(entry, 'whatsthis') || firstText(entry, 'tooltip');
  return [...new Set([label, help].filter(Boolean))].join('\n');
}

type Choice = Record<string, string>;

function typeSchema(type: string, choices: Choice[]): Schema {
  const schema = structuredClone(TYPES[type] || {});
  if (type !== 'enum') return schema;
  // Without choices the enum is declared in C++, and the file may hold its name or its number.
  if (choices.length)
    Object.assign(schema, { type: 'string', enum: choices.map(choice => choice.value ?? choice.name) });
  else schema.type = ['string', 'integer'];
  return schema;
}

// A default of an enum is the name of a choice, possibly qualified (`EnumStyle::Dark`), or its index.
function chosen(value: string, choices: Choice[]): string | undefined {
  const last = value.split('::').pop();
  const named = choices.find(choice => choice.name === last || choice.value === last);
  const index = number(value);
  const choice = named || (index !== undefined ? choices[index] : undefined);
  return choice ? (choice.value ?? choice.name) : undefined;
}

// The text of a default as a value of the schema's type, or undefined when it is not one.
function typedDefault(value: string, schema: Schema): unknown {
  if (schema.type === 'boolean') return /^(true|false)$/.test(value) ? value === 'true' : undefined;
  if (numeric(schema)) return number(value);
  if (schema.type === 'string') return value;
  if (schema.items) {
    const items = value ? value.split(',') : [];
    const values: (string | number | undefined)[] = schema.items.type === 'integer' ? items.map(number) : items;
    return values.includes(undefined) ? undefined : values;
  }
}

function defaultValue(entry: Element, type: string, choices: Choice[], schema: Schema): unknown {
  // A <default param="…"> belongs to one instance of a parameterised entry.
  const found = entry.find('default', 'choices').find(found => found.attributes.param === undefined);
  if (!found) return;
  const value = found.text.trim();
  if (type === 'enum' && choices.length) return chosen(value, choices);
  // A default written in C++ has no value here.
  const code = found.attributes.code === 'true' || found.attributes.type === 'code';
  if (!code) return typedDefault(value, schema);
}

// The schema of one <entry>.
function property(entry: Element): Schema {
  const type = (entry.attributes.type || 'String').toLowerCase();
  const choices = entry.find('choices').flatMap(list => list.find('choice').map(choice => choice.attributes));
  const schema = typeSchema(type, choices);
  const description = describeEntry(entry);
  if (description) schema.description = description;
  for (const [name, keyword] of [
    ['min', 'minimum'],
    ['max', 'maximum'],
  ]) {
    const bound = number(entry.find(name, 'choices')[0]?.text);
    if (bound !== undefined && numeric(schema)) schema[keyword] = bound;
  }
  const value = defaultValue(entry, type, choices, schema);
  if (value !== undefined) schema.default = value;
  return schema;
}

// Two files may declare the same key. What they disagree on is widened or left out.
function merge(a: Schema | undefined, b: Schema): Schema {
  if (!a) return b;
  const description = a.description || b.description;
  if (JSON.stringify(a.type) !== JSON.stringify(b.type) || !a.enum !== !b.enum)
    return description ? { description } : {};
  const out = { ...b, ...a, ...(description && { description }) };
  if (a.enum) out.enum = [...new Set([...a.enum, ...b.enum])];
  for (const [keyword, pick] of [
    ['minimum', Math.min],
    ['maximum', Math.max],
  ] as const) {
    if (a[keyword] !== undefined && b[keyword] !== undefined) out[keyword] = pick(a[keyword], b[keyword]);
    else delete out[keyword];
  }
  return out;
}

const bool: Schema = { type: 'boolean' };
const string: Schema = { type: 'string' };
const list: Schema = { type: ['array', 'string'], items: string };

// The file dialog stores its settings in whichever application's file opened it.
const DIALOG = 'kio/src/filewidgets/kdiroperator.cpp';
const DEFAULTS = 'kio/src/filewidgets/defaults-kfile.h';
const dialog: [string, Schema, string][] = [
  ['Show Inline Previews', bool, DIALOG],
  ['Show hidden files', bool, DIALOG],
  ['Sort by', { enum: ['Name', 'Size', 'Date', 'Type'] }, DIALOG],
  ['Sort directories first', bool, DIALOG],
  ['View Style', { enum: ['Simple', 'Detail', 'Tree', 'DetailTree'] }, DIALOG],
  ['Show Speedbar', bool, DEFAULTS],
  ['Places Icons Auto-resize', bool, DEFAULTS],
  ['Places Icons Static Size', integer(), DEFAULTS],
];
const switcher = 'plasma-workspace/libklookandfeel/klookandfeelmanifest.cpp';
const FAVORITES = 'plasma-workspace/applets/kicker/kastatsfavoritesmodel.cpp';
const ACTIVITIES = 'plasma-desktop/imports/activitymanager/switcherbackend.cpp';

// [rc file, group path, key, schema, the file that reads it]. A path part starting with `^` matches group names.
const DECLARED: [string, string[], string, Schema, string][] = [
  ...['kdeglobals', 'dolphinrc'].flatMap((rc): [string, string[], string, Schema, string][] =>
    dialog.map(([key, schema, file]) => [rc, ['KFileDialog Settings'], key, schema, file]),
  ),
  [
    'kdeglobals',
    ['General'],
    'BrowserApplication',
    deprecated({ ...string, description: 'Read by KDE Frameworks 5; Frameworks 6 uses the MIME associations.' }),
    'kio@v5.116.0/src/gui/openurljob.cpp',
  ],
  ['dolphinrc', ['MainWindow'], 'MenuBar', { enum: ['Enabled', 'Disabled'] }, 'kxmlgui/src/kmainwindow.cpp'],
  ['kwinrc', ['DesktopSwitcher'], 'LayoutName', string, switcher],
  ['kwinrc', ['WindowSwitcher'], 'LayoutName', string, switcher],
  ['kded5rc', ['^Module-'], 'autoload', bool, 'kded/src/kded.cpp'],
  ['kglobalshortcutsrc', ['plasmashell'], 'next activity', string, ACTIVITIES],
  ['kglobalshortcutsrc', ['plasmashell'], 'previous activity', string, ACTIVITIES],
  ['kicker-extra-favoritesrc', ['General'], 'IgnoreDefaults', bool, FAVORITES],
  ['kicker-extra-favoritesrc', ['General'], 'Prepend', list, FAVORITES],
  ['kicker-extra-favoritesrc', ['General'], 'Append', list, FAVORITES],
];
// The settings of the image wallpaper, which the lock screen keeps under its own group.
const WALLPAPER = 'plasma-workspace/wallpapers/image/imagepackage/contents/config/main.xml';
// KWin declares the keys of an input device in one table, with their C++ types.
const DEVICE = 'kwin/src/backends/libinput/device.cpp';
const CPP: Record<string, Schema> = {
  bool,
  quint32: integer({ unsigned: true }),
  qreal: { type: 'number' },
  QString: { type: ['number', 'string'] },
};

// The object a group path names, made on the way there.
function group(node: Schema, parts: string[]): Schema {
  for (const part of parts) {
    const map = part.startsWith('^') ? 'patternProperties' : 'properties';
    node[map] ||= {};
    node[map][part] ||= { type: 'object', properties: {} };
    node = node[map][part];
  }
  return node;
}

// A row of KWin's device table, giving the C++ type and the key:
// `ConfigData<bool>>(QByteArrayLiteral("NaturalScroll")`
const DEVICE_ROW = /ConfigData<(\w+)>>\(QByteArrayLiteral\("(\w+)"\)/g;

// The schemas of the keys of an input device, by name.
function deviceKeys(text: string): Record<string, Schema> {
  const rows = [...text.matchAll(DEVICE_ROW)];
  const keys = Object.fromEntries(rows.filter(([, type]) => CPP[type]).map(([, type, key]) => [key, CPP[type]]));
  if (!keys.NaturalScroll || !keys.PointerAcceleration) throw new Error(`Incomplete device table in ${DEVICE}`);
  keys.PointerAcceleration = { ...keys.PointerAcceleration, minimum: -1, maximum: 1 };
  return keys;
}

// [Libinput][vendor][product][name]; [Libinput][Defaults] holds the fallbacks.
function libinputSchema(keys: Record<string, Schema>): Schema {
  const device = { type: 'object', additionalProperties: { type: 'object', properties: keys } };
  return {
    type: 'object',
    properties: { Defaults: { type: 'object' } },
    additionalProperties: { type: 'object', additionalProperties: device },
  };
}

// Adds what kcfg files do not declare. `read` returns the text of a file, failing when there is none.
export function declare(files: Record<string, Schema>, read: (file: string) => string): Record<string, Schema> {
  const at = (rc: string, parts: string[]) => {
    files[rc] ||= { $schema: DIALECT, title: rc, type: 'object', properties: {} };
    return group(files[rc], parts);
  };
  for (const [rc, parts, key, schema, file] of DECLARED) {
    if (!read(file).includes(`"${key}"`)) throw new Error(`${file} no longer names "${key}"`);
    at(rc, parts).properties[key] = schema;
  }
  const wallpaper = at('kscreenlockerrc', ['Greeter', 'Wallpaper', 'org.kde.image', 'General']);
  for (const entry of parse(read(WALLPAPER)).find('entry'))
    wallpaper.properties[entry.attributes.name] = property(entry);
  if (!wallpaper.properties.Image) throw new Error(`No Image in ${WALLPAPER}`);

  const keys = deviceKeys(read(DEVICE));
  at('kcminputrc', []).properties.Libinput = libinputSchema(keys);
  return files;
}

// The kcfg files of KWin and its effects.
const KWIN_FILE = /^kwin\/src\/(kwin\.kcfg$|plugins\/)/;

// The rc file a kcfg declares, or undefined when it names none.
function rcName(target: Element, file: string): string | undefined {
  if (target.attributes.name) return target.attributes.name;
  // KWin and its effects are handed kwinrc at run time.
  if (target.attributes.arg === 'true' && KWIN_FILE.test(file)) return 'kwinrc';
}

// Adds the entries of one file to `groups`, a Map of group to Map of key to schema.
function addGroups(groups: Map<string, Map<string, Schema>>, root: Element): void {
  for (const group of root.find('group')) {
    // A nested group is written `[Parent][Child]`.
    const id = [group.attributes.parentGroupName, group.attributes.name].filter(Boolean).join('][');
    // `$(…)` stands for one group per screen, rule, script…: not knowable here.
    if (!id || id.includes('$(')) continue;
    for (const entry of group.find('entry')) {
      const key = entry.attributes.key || entry.attributes.name;
      if (!key || key.includes('$(')) continue;
      if (!groups.has(id)) groups.set(id, new Map());
      const keys = groups.get(id) as Map<string, Schema>;
      keys.set(key, merge(keys.get(key), property(entry)));
    }
  }
}

function rcSchema(name: string, groups: Map<string, Map<string, Schema>>): Schema {
  const schema: Schema = { $schema: DIALECT, title: name, type: 'object', properties: {} };
  for (const [id, keys] of groups) {
    const node = group(schema, id.split(']['));
    for (const [key, value] of keys) node.properties[key] = value;
  }
  return schema;
}

interface Source {
  // `repository/path`.
  file: string;
  text: string;
}

// Returns { rcName: schema }.
export function convert(sources: Source[]): Record<string, Schema> {
  const found = new Map<string, Map<string, Map<string, Schema>>>();
  for (const { file, text } of sources) {
    const xml = parse(text);
    const target = xml.first('kcfgfile');
    if (!target || target.attributes.stateConfig === 'true') continue;
    const name = rcName(target, file);
    if (name === undefined || !Object.hasOwn(FILES, name)) continue;
    if (!found.has(name)) found.set(name, new Map());
    addGroups(found.get(name) as Map<string, Map<string, Schema>>, xml);
  }
  return Object.fromEntries([...found].map(([name, groups]) => [name, rcSchema(name, groups)]));
}

// A version tag such as `v6.4.0`, as [6, 4, 0]. Betas and release candidates are numbered x.y.80 and up (Plasma, Gear).
const versioning: Versioning<number[]> = {
  parse: tag =>
    tag
      .match(/^v(\d+)\.(\d+)\.(\d+)$/)
      ?.slice(1)
      .map(Number),
  prerelease: ([, minor, patch]) => patch >= 80 || minor >= 80,
  compare: (a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2],
};

const kde = (repository: string) => `KDE/${repository}`;

// shared: the names of the tags that are versions, newest first
async function versionTags(repository: string): Promise<string[]> {
  const names = (await github<{ name: string }[]>(`${kde(repository)}/tags?per_page=100`)).map(tag => tag.name);
  return names
    .flatMap(name => {
      const key = versioning.parse(name);
      return key ? [{ name, key }] : [];
    })
    .sort((a, b) => versioning.compare(a.key, b.key))
    .map(({ name }) => name);
}

const dateOf = async (repository: string, tag: string) =>
  Date.parse(
    (await github<{ commit: { committer: { date: string } } }>(`${kde(repository)}/commits/${tag}`)).commit.committer
      .date,
  );

// The tag of a repository that goes with a Plasma version, released at `until`.
async function releaseOf(repository: string, version: string, until: number): Promise<string> {
  if (repository === PLASMA) return version;
  const all = await versionTags(repository);
  // Plasma repositories share the version.
  if (all.includes(version)) return version;
  for (const tag of all) {
    if (!versioning.prerelease(versioning.parse(tag) as number[]) && (await dateOf(repository, tag)) <= until)
      return tag;
  }
  throw new Error(`No release of ${repository} for Plasma ${version}`);
}

// The kcfg files of a repository at a tag, tests left out.
// shared: tree of a repository other than the generator's
async function kcfgSources(repository: string, tag: string): Promise<Source[]> {
  const kcfg = (file: string) => file.endsWith('.kcfg') && !/(^|\/)(auto)?tests?\//.test(file);
  const files = await tree(kde(repository), tag, kcfg);
  return [...files].map(([file, text]) => ({ file: `${repository}/${file}`, text }));
}

// `repository/path`, or `repository@tag/path`.
const PINNED_PATH = /^([^/@]+)(?:@([^/]+))?\/(.*)$/;

// The text of each file the hand-declared keys are read from, at its repository's release or at the tag its name
// pins, as in `kio@v5.116.0/src/gui/openurljob.cpp`.
async function declaringTexts(
  releases: Record<string, string>,
  download: (url: string) => Promise<string>,
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (const file of new Set([...DECLARED.map(entry => entry[4]), WALLPAPER, DEVICE])) {
    const [, repository, pinned, rest] = file.match(PINNED_PATH) as RegExpMatchArray;
    const url = `https://raw.githubusercontent.com/${kde(repository)}/${pinned || releases[repository]}/${rest}`;
    texts.set(file, await download(url));
  }
  return texts;
}

// How many keys a schema declares, in groups of any depth.
const count = (schema: Schema | undefined): number =>
  Object.values<Schema>(schema?.properties || {}).reduce(
    (sum, child) => sum + (child.properties ? count(child) : 1),
    0,
  );

const generator = defineGenerator({
  app: 'kde',
  repository: kde(PLASMA),
  versions: tags(kde(PLASMA), versioning, {
    // Older branches get patch releases after newer ones start, so a single old tag does not end the search.
    stale: 6,
  }),
  sources: {},
  async convert(_, { release, download }) {
    const until = await dateOf(PLASMA, release.version);
    const releases: Record<string, string> = {};
    const sources: Source[] = [];
    for (const repository of REPOSITORIES) {
      const tag = await releaseOf(repository, release.version, until);
      releases[repository] = tag;
      sources.push(...(await kcfgSources(repository, tag)));
    }
    const texts = await declaringTexts(releases, download);
    const schemas = declare(convert(sources), file => texts.get(file) as string);
    return { schemas, details: { releases } };
  },
  // kwalletrc has a kcfg only in newer releases.
  expect: ({ schemas }) =>
    Object.entries(FILES).flatMap(([name, keys]) =>
      name === 'kwalletrc' && !schemas[name]
        ? []
        : count(schemas[name]) < keys
          ? [`${name}: fewer than ${keys} keys`]
          : [],
    ),
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
