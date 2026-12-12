// KDE publishes no schema for its rc files. The KConfigXT (.kcfg) files that generate the settings classes declare
// most groups and keys; applications also write keys by hand, so unknown ones are allowed.
const fs = require('node:fs');
const path = require('node:path');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

// The smallest number of keys a complete parse of each file yields; kwalletrc has a kcfg only in newer releases.
const FILES = { kwinrc: 150, kdeglobals: 25, kscreenlockerrc: 4, kwalletrc: 8, dolphinrc: 60 };
// Plasma gives the version. Gear and Frameworks number their own: each takes its newest release of that time.
const PLASMA = 'kwin';
const REPOSITORIES = ['kwin', 'plasma-workspace', 'plasma-desktop', 'kscreenlocker', 'dolphin', 'kwallet'];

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
  stringlist: { type: 'array', items: { type: 'string' } },
  pathlist: { type: 'array', items: { type: 'string' } },
  urllist: { type: 'array', items: { type: 'string' } },
  intlist: { type: 'array', items: { type: 'integer' } },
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
  else if (schema.type === 'array') {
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
  const sorted = map => [...map].sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(
    sorted(found).map(([name, groups]) => [
      name,
      {
        $schema: DIALECT,
        title: name,
        type: 'object',
        properties: Object.fromEntries(
          sorted(groups).map(([group, keys]) => [
            group,
            { type: 'object', properties: Object.fromEntries(sorted(keys)) },
          ]),
        ),
      },
    ]),
  );
}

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
  const schemas = convert(sources);
  const count = schema =>
    Object.values(schema?.properties || {}).reduce((sum, group) => sum + Object.keys(group.properties).length, 0);
  for (const [name, expected] of Object.entries(FILES)) {
    if (name === 'kwalletrc' && !sources.some(source => source.file.startsWith('kwallet/'))) {
      console.log(`kde: kwallet ${releases.kwallet} has no kcfg, skipping kwalletrc`);
    } else if (count(schemas[name]) < expected)
      throw new Error(`Incomplete ${name} parse: ${count(schemas[name])} keys`);
  }
  fs.rmSync(out, { recursive: true, force: true });
  const files = Object.entries(schemas).flatMap(([name, schema]) => write(out, name, new Map([[name, schema]])));
  metadata(out, { version, source: `https://github.com/KDE/kwin/tree/${version}`, releases, files: files.sort() });
  console.log(
    `kde ${version}: ${Object.entries(schemas)
      .map(([name, schema]) => `${name} ${Object.keys(schema.properties).length} groups/${count(schema)} keys`)
      .join(', ')}`,
  );
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
