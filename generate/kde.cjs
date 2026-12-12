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

const unescape = text =>
  text.replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>|&(#x?[\da-f]+|amp|lt|gt|quot|apos);/gi,
    (_, cdata, entity) =>
      cdata ??
      (entity[0] === '#'
        ? String.fromCodePoint(Number(entity.slice(1).replace(/^x/i, '0x')))
        : { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity.toLowerCase()]),
  );
const attributes = text =>
  Object.fromEntries(
    [...(text || '').matchAll(/([\w:]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, key, double, single]) => [
      key,
      unescape(double ?? single),
    ]),
  );
// Every <name …/> and <name …>body</name>. None of the elements read this way nests in itself.
const elements = (xml, name) =>
  [
    ...xml.matchAll(
      new RegExp(`<${name}(?=[\\s/>])((?:[^>"']|"[^"]*"|'[^']*')*?)(?:/>|>([\\s\\S]*?)</${name}\\s*>)`, 'g'),
    ),
  ].map(([, head, body = '']) => ({ ...attributes(head), body }));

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
const number = text => (text !== undefined && /^-?\d+(\.\d+)?$/.test(text.trim()) ? Number(text) : undefined);

function property(entry) {
  const type = (entry.type || 'String').toLowerCase();
  const choices = elements(entry.body, 'choices').flatMap(list => elements(list.body, 'choice'));
  const body = entry.body.replace(/<choices[\s>][\s\S]*?<\/choices>/g, '');
  const schema = structuredClone(TYPES[type] || {});
  if (type === 'enum') {
    // Without choices the enum is declared in C++, and the file may hold its name or its number.
    if (choices.length)
      Object.assign(schema, { type: 'string', enum: choices.map(choice => choice.value ?? choice.name) });
    else schema.type = ['string', 'integer'];
  }
  const text = name =>
    elements(body, name)
      .map(found => unescape(found.body).replace(/\s+/g, ' ').trim())
      .find(Boolean);
  const description = [...new Set([text('label'), text('whatsthis') || text('tooltip')].filter(Boolean))].join('\n');
  if (description) schema.description = description;
  for (const [name, keyword] of [
    ['min', 'minimum'],
    ['max', 'maximum'],
  ]) {
    const value = number(elements(body, name)[0]?.body);
    if (value !== undefined && (schema.type === 'integer' || schema.type === 'number')) schema[keyword] = value;
  }
  // A <default param="…"> belongs to one instance of a parameterised entry.
  const found = elements(body, 'default').find(found => found.param === undefined);
  if (!found) return schema;
  const code = found.code === 'true' || found.type === 'code';
  const value = unescape(found.body).trim();
  if (type === 'enum' && choices.length) {
    const last = value.split('::').pop();
    const choice =
      choices.find(choice => choice.name === last || choice.value === last) ||
      (number(value) !== undefined && choices[number(value)]);
    if (choice) schema.default = choice.value ?? choice.name;
  } else if (code) return schema;
  else if (schema.type === 'boolean') {
    if (/^(true|false)$/.test(value)) schema.default = value === 'true';
  } else if (schema.type === 'integer' || schema.type === 'number') {
    if (number(value) !== undefined) schema.default = number(value);
  } else if (schema.type === 'string') schema.default = value;
  else if (schema.items) {
    const items = value ? value.split(',') : [];
    schema.default = schema.items.type === 'integer' ? items.map(Number) : items;
  }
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

  const keys = Object.fromEntries(
    [...read(DEVICE).matchAll(/ConfigData<(\w+)>>\(QByteArrayLiteral\("(\w+)"\)/g)]
      .filter(([, type]) => CPP[type])
      .map(([, type, key]) => [key, CPP[type]]),
  );
  if (!keys.NaturalScroll || !keys.PointerAcceleration) throw new Error(`Incomplete device table in ${DEVICE}`);
  keys.PointerAcceleration = { ...keys.PointerAcceleration, minimum: -1, maximum: 1 };
  // [Libinput][vendor][product][name]; [Libinput][Defaults] holds the fallbacks.
  const device = { type: 'object', additionalProperties: { type: 'object', properties: keys } };
  at('kcminputrc', []).properties.Libinput = {
    type: 'object',
    properties: { Defaults: { type: 'object' } },
    additionalProperties: { type: 'object', additionalProperties: device },
  };
  return files;
}

// sources: [{ file, text }], `file` being `repository/path`. Returns { rcName: schema }.
function convert(sources) {
  const found = new Map();
  for (const { file, text } of sources) {
    const xml = text.replace(/<!--[\s\S]*?-->/g, '').replace(/<(include|code)(?=[\s>])[\s\S]*?<\/\1>/g, '');
    const target = elements(xml, 'kcfgfile')[0];
    if (!target || target.stateConfig === 'true') continue;
    // KWin and its effects are handed kwinrc at run time.
    const name =
      target.name || (target.arg === 'true' && /^kwin\/src\/(kwin\.kcfg$|plugins\/)/.test(file) ? 'kwinrc' : undefined);
    if (!Object.hasOwn(FILES, name)) continue;
    if (!found.has(name)) found.set(name, new Map());
    const groups = found.get(name);
    for (const group of elements(xml, 'group')) {
      const id = [group.parentGroupName, group.name].filter(Boolean).join('][');
      if (!id || id.includes('$(')) continue; // One group per screen, rule, script…: not knowable here.
      for (const entry of elements(group.body, 'entry')) {
        const key = entry.key || entry.name;
        if (!key || key.includes('$(')) continue;
        if (!groups.has(id)) groups.set(id, new Map());
        groups.get(id).set(key, merge(groups.get(id).get(key), property(entry)));
      }
    }
  }
  return Object.fromEntries(
    [...found].map(([name, groups]) => {
      const schema = { $schema: DIALECT, title: name, type: 'object', properties: {} };
      for (const [id, keys] of groups) {
        const node = group(schema, id.split(']['));
        for (const [key, value] of keys) node.properties[key] = value;
      }
      return [name, schema];
    }),
  );
}

// How many keys a schema declares, in groups of any depth.
const count = schema =>
  Object.values(schema?.properties || {}).reduce((sum, child) => sum + (child.properties ? count(child) : 1), 0);

const parts = tag =>
  tag
    .match(/^v(\d+)\.(\d+)\.(\d+)$/)
    ?.slice(1)
    .map(Number);
// Betas and release candidates are numbered x.y.80 and up (Plasma, Gear).
const prerelease = tag => parts(tag)[2] >= 80 || parts(tag)[1] >= 80;
// Version tags of a KDE repository, newest first.
const tags = async repository =>
  (await github(`KDE/${repository}/tags?per_page=100`))
    .map(tag => tag.name)
    .filter(parts)
    .sort((a, b) => parts(b)[0] - parts(a)[0] || parts(b)[1] - parts(a)[1] || parts(b)[2] - parts(a)[2]);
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

async function main(version, out = path.join(__dirname, '../kde')) {
  version ||= (await tags(PLASMA)).find(tag => !prerelease(tag));
  const until = await date(PLASMA, version);
  const releases = {};
  const sources = [];
  for (const repository of REPOSITORIES) {
    let tag = repository === PLASMA ? version : undefined;
    const all = tag ? [] : await tags(repository);
    // Plasma repositories share the version.
    if (!tag && all.includes(version)) tag = version;
    for (let i = 0; !tag && i < all.length; i++) {
      if (!prerelease(all[i]) && (await date(repository, all[i])) <= until) tag = all[i];
    }
    if (!tag) throw new Error(`No release of ${repository} for Plasma ${version}`);
    releases[repository] = tag;
    const { tree, truncated } = await github(`KDE/${repository}/git/trees/${tag}?recursive=1`);
    if (truncated) throw new Error(`Truncated file list of ${repository} ${tag}`);
    for (const { path: file } of tree) {
      if (!file.endsWith('.kcfg') || /(^|\/)(auto)?tests?\//.test(file)) continue;
      sources.push({
        file: `${repository}/${file}`,
        text: await download(`https://raw.githubusercontent.com/KDE/${repository}/${tag}/${file}`),
      });
    }
  }
  // Each file at its repository's release, or at the tag its name pins.
  const texts = new Map();
  for (const file of new Set([...DECLARED.map(entry => entry[4]), WALLPAPER, DEVICE])) {
    const [, repository, pinned, rest] = file.match(/^([^/@]+)(?:@([^/]+))?\/(.*)$/);
    texts.set(
      file,
      await download(`https://raw.githubusercontent.com/KDE/${repository}/${pinned || releases[repository]}/${rest}`),
    );
  }
  const schemas = declare(convert(sources), file => texts.get(file));
  for (const [name, expected] of Object.entries(FILES)) {
    if (name === 'kwalletrc' && !sources.some(source => source.file.startsWith('kwallet/'))) {
      console.log(`kde: kwallet ${releases.kwallet} has no kcfg, skipping kwalletrc`);
    } else if (count(schemas[name]) < expected)
      throw new Error(`Incomplete ${name} parse: ${count(schemas[name])} keys`);
  }
  emit(out, { schemas, version, source: `https://github.com/KDE/kwin/tree/${version}`, releases });
  console.log(
    `kde ${version}: ${Object.entries(schemas)
      .map(([name, schema]) => `${name} ${count(schema)}`)
      .join(', ')}`,
  );
}
module.exports = { convert, declare, main, recent };
if (require.main === module) main(process.argv[2]);
