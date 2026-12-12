// KDE publishes no schema for its rc files. The KConfigXT (.kcfg) files that generate the settings classes declare
// most groups and keys; the rest are read by hand in C++, and listed below with the file that reads them. Applications
// write more than that, so unknown ones are allowed. A group `[A][B]` is the object `A.B`.
const path = require('node:path');
const { DIALECT, github, download, emit } = require('../lib/schema.cjs');

// The smallest number of keys a complete parse of each file yields; kwalletrc has a kcfg only in newer releases.
const FILES = { kwinrc: 150, kdeglobals: 25, kscreenlockerrc: 4, kwalletrc: 8, dolphinrc: 60, 'plasma-localerc': 8 };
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

// A CDATA section (group 1) or an entity (group 2) such as `&amp;`, `&#38;` or `&#x26;`.
const CDATA_OR_ENTITY = /<!\[CDATA\[([\s\S]*?)\]\]>|&(#x?[\da-f]+|amp|lt|gt|quot|apos);/gi;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntity(entity) {
  if (entity[0] !== '#') return ENTITIES[entity.toLowerCase()];
  // `#38` or `#x26`: Number reads the latter as `0x26`.
  const code = entity.slice(1).replace(/^x/i, '0x');
  return String.fromCodePoint(Number(code));
}

const unescape = text => text.replace(CDATA_OR_ENTITY, (_, cdata, entity) => cdata ?? decodeEntity(entity));

// `name="value"` or `name='value'`
const ATTRIBUTE = /([\w:]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const attributes = text => {
  const found = [...(text || '').matchAll(ATTRIBUTE)];
  return Object.fromEntries(found.map(([, key, double, single]) => [key, unescape(double ?? single)]));
};

// Every <name …/> and <name …>body</name>. None of the elements read this way nests in itself.
function elements(xml, name) {
  // Attributes, any of which may hold a quoted `>`.
  const head = `((?:[^>"']|"[^"]*"|'[^']*')*?)`;
  // `/>`, or `>`, the body and the closing tag.
  const rest = `(?:/>|>([\\s\\S]*?)</${name}\\s*>)`;
  // The lookahead keeps `<choice` from matching `<choices`.
  const element = new RegExp(`<${name}(?=[\\s/>])${head}${rest}`, 'g');
  return [...xml.matchAll(element)].map(([, head, body = '']) => ({ ...attributes(head), body }));
}

const TYPES = {
  bool: { type: 'boolean' },
  int: { type: 'integer' },
  uint: { type: 'integer', minimum: 0 },
  int64: { type: 'integer' },
  uint64: { type: 'integer', minimum: 0 },
  longlong: { type: 'integer' },
  ulonglong: { type: 'integer', minimum: 0 },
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
const number = text => (text !== undefined && NUMBER.test(text.trim()) ? Number(text) : undefined);
const numeric = schema => schema.type === 'integer' || schema.type === 'number';

// The `<choices>…</choices>` of an enum, whose elements have their own labels.
const CHOICES_BLOCK = /<choices[\s>][\s\S]*?<\/choices>/g;

// The text of the first <name> of an entry that has any, on one line.
function firstText(body, name) {
  return elements(body, name)
    .map(found => unescape(found.body).replace(/\s+/g, ' ').trim())
    .find(Boolean);
}

// The label and the longer explanation of an entry.
function describeEntry(body) {
  const label = firstText(body, 'label');
  const help = firstText(body, 'whatsthis') || firstText(body, 'tooltip');
  return [...new Set([label, help].filter(Boolean))].join('\n');
}

function typeSchema(type, choices) {
  const schema = structuredClone(TYPES[type] || {});
  if (type !== 'enum') return schema;
  // Without choices the enum is declared in C++, and the file may hold its name or its number.
  if (choices.length)
    Object.assign(schema, { type: 'string', enum: choices.map(choice => choice.value ?? choice.name) });
  else schema.type = ['string', 'integer'];
  return schema;
}

// A default of an enum is the name of a choice, possibly qualified (`EnumStyle::Dark`), or its index.
function chosen(value, choices) {
  const last = value.split('::').pop();
  const named = choices.find(choice => choice.name === last || choice.value === last);
  const choice = named || (number(value) !== undefined && choices[number(value)]);
  return choice ? (choice.value ?? choice.name) : undefined;
}

// The text of a default as a value of the schema's type, or undefined when it is not one.
function typedDefault(value, schema) {
  if (schema.type === 'boolean') return /^(true|false)$/.test(value) ? value === 'true' : undefined;
  if (numeric(schema)) return number(value);
  if (schema.type === 'string') return value;
  if (schema.items) {
    const items = value ? value.split(',') : [];
    const values = schema.items.type === 'integer' ? items.map(number) : items;
    return values.includes(undefined) ? undefined : values;
  }
}

function defaultValue(body, type, choices, schema) {
  // A <default param="…"> belongs to one instance of a parameterised entry.
  const found = elements(body, 'default').find(found => found.param === undefined);
  if (!found) return;
  const value = unescape(found.body).trim();
  if (type === 'enum' && choices.length) return chosen(value, choices);
  // A default written in C++ has no value here.
  const code = found.code === 'true' || found.type === 'code';
  if (!code) return typedDefault(value, schema);
}

// The schema of one <entry>.
function property(entry) {
  const type = (entry.type || 'String').toLowerCase();
  const choices = elements(entry.body, 'choices').flatMap(list => elements(list.body, 'choice'));
  const body = entry.body.replace(CHOICES_BLOCK, '');
  const schema = typeSchema(type, choices);
  const description = describeEntry(body);
  if (description) schema.description = description;
  for (const [name, keyword] of [
    ['min', 'minimum'],
    ['max', 'maximum'],
  ]) {
    const bound = number(elements(body, name)[0]?.body);
    if (bound !== undefined && numeric(schema)) schema[keyword] = bound;
  }
  const value = defaultValue(body, type, choices, schema);
  if (value !== undefined) schema.default = value;
  return schema;
}

// Two files may declare the same key. What they disagree on is widened or left out.
function merge(a, b) {
  if (!a) return b;
  const description = a.description || b.description;
  if (JSON.stringify(a.type) !== JSON.stringify(b.type) || !a.enum !== !b.enum)
    return description ? { description } : {};
  const out = { ...b, ...a, ...(description && { description }) };
  if (a.enum) out.enum = [...new Set([...a.enum, ...b.enum])];
  for (const [keyword, pick] of [
    ['minimum', Math.min],
    ['maximum', Math.max],
  ]) {
    if (a[keyword] !== undefined && b[keyword] !== undefined) out[keyword] = pick(a[keyword], b[keyword]);
    else delete out[keyword];
  }
  return out;
}

const bool = { type: 'boolean' };
const string = { type: 'string' };
const list = { type: ['array', 'string'], items: string };

// The file dialog stores its settings in whichever application's file opened it.
const DIALOG = 'kio/src/filewidgets/kdiroperator.cpp';
const DEFAULTS = 'kio/src/filewidgets/defaults-kfile.h';
const dialog = [
  ['Show Inline Previews', bool, DIALOG],
  ['Show hidden files', bool, DIALOG],
  ['Sort by', { enum: ['Name', 'Size', 'Date', 'Type'] }, DIALOG],
  ['Sort directories first', bool, DIALOG],
  ['View Style', { enum: ['Simple', 'Detail', 'Tree', 'DetailTree'] }, DIALOG],
  ['Show Speedbar', bool, DEFAULTS],
  ['Places Icons Auto-resize', bool, DEFAULTS],
  ['Places Icons Static Size', { type: 'integer' }, DEFAULTS],
];
const switcher = 'plasma-workspace/libklookandfeel/klookandfeelmanifest.cpp';
const FAVORITES = 'plasma-workspace/applets/kicker/kastatsfavoritesmodel.cpp';
const ACTIVITIES = 'plasma-desktop/imports/activitymanager/switcherbackend.cpp';

// [rc file, group path, key, schema, the file that reads it]. A path part starting with `^` matches group names.
const DECLARED = [
  ...['kdeglobals', 'dolphinrc'].flatMap(rc =>
    dialog.map(([key, schema, file]) => [rc, ['KFileDialog Settings'], key, schema, file]),
  ),
  [
    'kdeglobals',
    ['General'],
    'BrowserApplication',
    { ...string, description: 'Read by KDE Frameworks 5; Frameworks 6 uses the MIME associations.', deprecated: true },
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
const CPP = {
  bool,
  quint32: { type: 'integer', minimum: 0 },
  qreal: { type: 'number' },
  QString: { type: ['number', 'string'] },
};

// The object a group path names, made on the way there.
function group(node, parts) {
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
function deviceKeys(text) {
  const rows = [...text.matchAll(DEVICE_ROW)];
  const keys = Object.fromEntries(rows.filter(([, type]) => CPP[type]).map(([, type, key]) => [key, CPP[type]]));
  if (!keys.NaturalScroll || !keys.PointerAcceleration) throw new Error(`Incomplete device table in ${DEVICE}`);
  keys.PointerAcceleration = { ...keys.PointerAcceleration, minimum: -1, maximum: 1 };
  return keys;
}

// [Libinput][vendor][product][name]; [Libinput][Defaults] holds the fallbacks.
function libinputSchema(keys) {
  const device = { type: 'object', additionalProperties: { type: 'object', properties: keys } };
  return {
    type: 'object',
    properties: { Defaults: { type: 'object' } },
    additionalProperties: { type: 'object', additionalProperties: device },
  };
}

// Adds what kcfg files do not declare. `read` returns the text of a file, failing when there is none.
function declare(files, read) {
  const at = (rc, parts) => {
    files[rc] ||= { $schema: DIALECT, title: rc, type: 'object', properties: {} };
    return group(files[rc], parts);
  };
  for (const [rc, parts, key, schema, file] of DECLARED) {
    if (!read(file).includes(`"${key}"`)) throw new Error(`${file} no longer names "${key}"`);
    at(rc, parts).properties[key] = schema;
  }
  const wallpaper = at('kscreenlockerrc', ['Greeter', 'Wallpaper', 'org.kde.image', 'General']);
  for (const entry of elements(read(WALLPAPER), 'entry')) wallpaper.properties[entry.name] = property(entry);
  if (!wallpaper.properties.Image) throw new Error(`No Image in ${WALLPAPER}`);

  const keys = deviceKeys(read(DEVICE));
  at('kcminputrc', []).properties.Libinput = libinputSchema(keys);
  return files;
}

const XML_COMMENT = /<!--[\s\S]*?-->/g;
// `<include>…</include>` and `<code>…</code>` hold C++, which may look like markup.
const CPP_ELEMENT = /<(include|code)(?=[\s>])[\s\S]*?<\/\1>/g;
// The kcfg files of KWin and its effects.
const KWIN_FILE = /^kwin\/src\/(kwin\.kcfg$|plugins\/)/;

// The rc file a kcfg declares, or undefined when it names none.
function rcName(target, file) {
  if (target.name) return target.name;
  // KWin and its effects are handed kwinrc at run time.
  if (target.arg === 'true' && KWIN_FILE.test(file)) return 'kwinrc';
}

// Adds the entries of one file to `groups`, a Map of group to Map of key to schema.
function addGroups(groups, xml) {
  for (const group of elements(xml, 'group')) {
    // A nested group is written `[Parent][Child]`.
    const id = [group.parentGroupName, group.name].filter(Boolean).join('][');
    // `$(…)` stands for one group per screen, rule, script…: not knowable here.
    if (!id || id.includes('$(')) continue;
    for (const entry of elements(group.body, 'entry')) {
      const key = entry.key || entry.name;
      if (!key || key.includes('$(')) continue;
      if (!groups.has(id)) groups.set(id, new Map());
      const keys = groups.get(id);
      keys.set(key, merge(keys.get(key), property(entry)));
    }
  }
}

function rcSchema(name, groups) {
  const schema = { $schema: DIALECT, title: name, type: 'object', properties: {} };
  for (const [id, keys] of groups) {
    const node = group(schema, id.split(']['));
    for (const [key, value] of keys) node.properties[key] = value;
  }
  return schema;
}

// sources: [{ file, text }], `file` being `repository/path`. Returns { rcName: schema }.
function convert(sources) {
  const found = new Map();
  for (const { file, text } of sources) {
    const xml = text.replace(XML_COMMENT, '').replace(CPP_ELEMENT, '');
    const target = elements(xml, 'kcfgfile')[0];
    if (!target || target.stateConfig === 'true') continue;
    const name = rcName(target, file);
    if (!Object.hasOwn(FILES, name)) continue;
    if (!found.has(name)) found.set(name, new Map());
    addGroups(found.get(name), xml);
  }
  return Object.fromEntries([...found].map(([name, groups]) => [name, rcSchema(name, groups)]));
}

// A version tag such as `v6.4.0`.
const TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
// [6, 4, 0], or undefined for another tag.
const parts = tag => tag.match(TAG)?.slice(1).map(Number);
// Betas and release candidates are numbered x.y.80 and up (Plasma, Gear).
const prerelease = tag => {
  const [, minor, patch] = parts(tag);
  return patch >= 80 || minor >= 80;
};
const newestFirst = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
};
// Version tags of a KDE repository, newest first.
const tags = async repository =>
  (await github(`KDE/${repository}/tags?per_page=100`))
    .map(tag => tag.name)
    .filter(parts)
    .sort(newestFirst);
const date = async (repository, tag) =>
  Date.parse((await github(`KDE/${repository}/commits/${tag}`)).commit.committer.date);

async function recent(since) {
  const all = await tags(PLASMA);
  const found = [];
  // Older branches get patch releases after newer ones start, so a single old tag does not end the search.
  for (let i = 0, old = 0; i < all.length && old < 6; i++) {
    if ((await date(PLASMA, all[i])) >= since) found.push({ version: all[i], prerelease: prerelease(all[i]) });
    else old++;
  }
  if (found.length) return found;
  return [{ version: all.find(tag => !prerelease(tag)), prerelease: false }];
}

// The tag of a repository that goes with a Plasma version, released at `until`.
async function releaseOf(repository, version, until) {
  if (repository === PLASMA) return version;
  const all = await tags(repository);
  // Plasma repositories share the version.
  if (all.includes(version)) return version;
  for (const tag of all) {
    if (!prerelease(tag) && (await date(repository, tag)) <= until) return tag;
  }
  throw new Error(`No release of ${repository} for Plasma ${version}`);
}

// The kcfg files of a repository at a tag, tests left out.
async function kcfgSources(repository, tag) {
  const { tree, truncated } = await github(`KDE/${repository}/git/trees/${tag}?recursive=1`);
  if (truncated) throw new Error(`Truncated file list of ${repository} ${tag}`);
  const sources = [];
  for (const { path: file } of tree) {
    const test = /(^|\/)(auto)?tests?\//.test(file);
    if (!file.endsWith('.kcfg') || test) continue;
    const text = await download(`https://raw.githubusercontent.com/KDE/${repository}/${tag}/${file}`);
    sources.push({ file: `${repository}/${file}`, text });
  }
  return sources;
}

// `repository/path`, or `repository@tag/path`.
const PINNED_PATH = /^([^/@]+)(?:@([^/]+))?\/(.*)$/;

// The text of each file the hand-declared keys are read from, at its repository's release or at the tag its name
// pins, as in `kio@v5.116.0/src/gui/openurljob.cpp`.
async function declaringTexts(releases) {
  const texts = new Map();
  for (const file of new Set([...DECLARED.map(entry => entry[4]), WALLPAPER, DEVICE])) {
    const [, repository, pinned, rest] = file.match(PINNED_PATH);
    const url = `https://raw.githubusercontent.com/KDE/${repository}/${pinned || releases[repository]}/${rest}`;
    texts.set(file, await download(url));
  }
  return texts;
}

// How many keys a schema declares, in groups of any depth.
const count = schema =>
  Object.values(schema?.properties || {}).reduce((sum, child) => sum + (child.properties ? count(child) : 1), 0);

async function main(version, out = path.join(__dirname, '../kde')) {
  version ||= (await tags(PLASMA)).find(tag => !prerelease(tag));
  const until = await date(PLASMA, version);
  const releases = {};
  const sources = [];
  for (const repository of REPOSITORIES) {
    const tag = await releaseOf(repository, version, until);
    releases[repository] = tag;
    sources.push(...(await kcfgSources(repository, tag)));
  }
  const texts = await declaringTexts(releases);
  const schemas = declare(convert(sources), file => texts.get(file));
  for (const [name, expected] of Object.entries(FILES)) {
    if (name === 'kwalletrc' && !sources.some(source => source.file.startsWith('kwallet/'))) {
      console.log(`kde: kwallet ${releases.kwallet} has no kcfg, skipping kwalletrc`);
    } else if (count(schemas[name]) < expected)
      throw new Error(`Incomplete ${name} parse: ${count(schemas[name])} keys`);
  }
  emit(out, { schemas, version, source: `https://github.com/KDE/kwin/tree/${version}`, releases });
  const summary = Object.entries(schemas).map(([name, schema]) => `${name} ${count(schema)}`);
  console.log(`kde ${version}: ${summary.join(', ')}`);
}
module.exports = { convert, declare, main, recent };
if (require.main === module) main(process.argv[2]);
