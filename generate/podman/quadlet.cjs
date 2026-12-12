// Podman Quadlet publishes no schema. quadlet.go lists the keys each unit type supports and reads some of them as booleans
// or integers; the man pages describe them. A schema describes the JSON view of the file: { Section: { Key: value(s) } }.
const path = require('node:path');
const { DIALECT, download, emit, github, release } = require('../../lib/schema.cjs');

const REPOSITORY = 'containers/podman';
// Unit type to the fewest keys its section may have.
const TYPES = { container: 70, network: 12, volume: 10, image: 12, build: 18, pod: 20, kube: 8, artifact: 3 };
// Read as text before it is read as a boolean.
const MIXED = { 'Container.Notify': ['boolean', 'string'] };
const title = name => name[0].toUpperCase() + name.slice(1);

// `KeyImage = "Image" // comment`: the Go constant, the key and the rest of the line.
const KEY_CONSTANT = /^\s*(Key\w+)\s*=\s*"(\w+)"(.*)$/gm;
// An entry of a set of keys, `KeyImage: true`.
const KEY_ENTRY = /\b(Key\w+):/g;
// `ContainerGroup: { GroupName: …, XGroupName: …, SupportedKeys: map[string]bool{…}`: the group and its keys.
const GROUP = /\b(\w+)Group: \{\s*GroupName:[^\n]*\s*XGroupName:[^\n]*\s*SupportedKeys: map\[string\]bool\{([^}]*)\}/g;
const QUADLET_KEYS = /supportedQuadletKeys = map\[string\]bool\{([^}]*)\}/;
// `.LookupBoolean(ContainerGroup, KeyNotify`: how the value is read, the group argument and the key.
const TYPED_LOOKUP = /\.Lookup(Boolean|BooleanWithDefault|Int|Uint32)\((\w+), (Key\w+|"\w+")/g;
// `boolKeys := map[string]string{…}` passed to `lookupAndAddBoolean(unit, ContainerGroup,`.
const BOOLEAN_KEYS = /boolKeys := map\[string\]string\{([^}]*)\}\s*lookupAndAddBoolean\(\w+, (\w+),/g;

// The key constants, and those a comment deprecates.
function keyConstants(source) {
  const constants = new Map(),
    deprecated = new Set();
  for (const [, id, name, comment] of source.matchAll(KEY_CONSTANT)) {
    constants.set(id, name);
    if (/\/\/\s*deprecated/i.test(comment)) deprecated.add(name);
  }
  return { constants, deprecated };
}

// Section to its supported keys.
function supportedKeys(source, constants) {
  const names = body =>
    [...body.matchAll(KEY_ENTRY)].map(([, id]) => {
      if (!constants.has(id)) throw new Error(`Unknown key constant: ${id}`);
      return constants.get(id);
    });
  const sections = new Map();
  for (const [, group, body] of source.matchAll(GROUP)) sections.set(group, names(body));
  const quadlet = source.match(QUADLET_KEYS);
  if (quadlet) sections.set('Quadlet', names(quadlet[1]));
  return sections;
}

const lookupType = method => {
  if (method.startsWith('Boolean')) return 'boolean';
  return method === 'Int' ? 'integer' : 'unsigned';
};

// "Group.Key" to type; the group is "*" where shared code reads the key for any group.
function keyTypes(source, constants) {
  const types = new Map();
  // `key` is a constant or a quoted name.
  const typed = (group, key, type) => types.set(`${group}.${constants.get(key) || key.replaceAll('"', '')}`, type);
  const groupOf = id => id.match(/^([A-Z]\w*)Group$/)?.[1] || '*';
  for (const [, method, id, key] of source.matchAll(TYPED_LOOKUP)) typed(groupOf(id), key, lookupType(method));
  for (const [, body, id] of source.matchAll(BOOLEAN_KEYS)) {
    for (const [, key] of body.matchAll(KEY_ENTRY)) typed(groupOf(id), key, 'boolean');
  }
  return types;
}

// The supported keys and the typed ones, per section.
function keys(source) {
  const { constants, deprecated } = keyConstants(source);
  const sections = supportedKeys(source, constants);
  const types = keyTypes(source, constants);
  return { sections, types, deprecated };
}

// Lines of the option files that only say where they are included.
const INCLUDE_NOTE = /^####>.*\n/gm;
// `<< 'quadlet text' if is_quadlet else 'other text' >>`: the first is kept.
const INLINE_CONDITION = /<<\s*'((?:[^'\\]|\\.)*)'\s+if\s+is_quadlet\s+else\s+'(?:[^'\\]|\\.)*'\s*>>/g;
// Splits at `<< if … >>`, `<< else >>` and `<< endif >>`, keeping them.
const BLOCK_TAG = /(<<\s*(?:if\b[^>]*|else|endif)\s*>>)/;
const BLOCK_TAG_PARTS = /^<<\s*(if|else|endif)\b([^>]*?)\s*>>$/;
// `<<container|pod>>`
const EITHER_UNIT = /<<([\w ]+)\|([\w ]+)>>/g;

// The text of the branches of `<< if >>` blocks that are for Quadlet.
function quadletBranches(text) {
  // Whether each open block is in a branch that is kept.
  const stack = [];
  const kept = part => {
    const tag = part.match(BLOCK_TAG_PARTS);
    if (!tag) return stack.every(Boolean) ? part : '';
    const [, word, condition] = tag;
    if (word === 'if') stack.push(/\bis_quadlet\b/.test(condition) && !/\bnot\s+is_quadlet\b/.test(condition));
    else if (word === 'else') stack.push(!stack.pop());
    else stack.pop();
    return '';
  };
  return text.split(BLOCK_TAG).map(kept).join('');
}

// Resolves the templating of the option files for Quadlet.
function render(text, unit) {
  const inlined = text.replace(INCLUDE_NOTE, '').replace(INLINE_CONDITION, '$1');
  return quadletBranches(inlined).replace(EITHER_UNIT, (_, container, pod) => (unit === 'pod' ? pod : container));
}

// `@@option quadlet:name` includes an option file.
const OPTION_INCLUDE = /^@@option quadlet:(\S+)\s*$/gm;
// The "### `Key=…`" heading of a key.
const KEY_HEADING = /^### `(\w+)=.*\n/;

const firstParagraphs = text =>
  text
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join('\n\n');

// Key to the first paragraphs under its "### `Key=`" heading, `@@option` files included.
function describe(markdown, options, unit) {
  // A missing option file leaves a heading that names no key.
  const included = markdown.replace(OPTION_INCLUDE, (_, name) => options[name] || '### -');
  const text = render(included, unit);
  const found = new Map();
  // Split before every heading of the first three levels.
  for (const block of text.split(/^(?=#{1,3} )/m)) {
    const heading = block.match(KEY_HEADING);
    if (!heading) continue;
    const description = firstParagraphs(block.slice(heading[0].length));
    if (description && !found.has(heading[1])) found.set(heading[1], description);
  }
  return found;
}

// Keys and sections starting with `X-` are ignored by systemd.
const EXTENSION = { '^X-': {} };
// These sections are copied into the generated service, so systemd decides what they accept.
const SYSTEMD_SECTION = { type: 'object' };

// The type of a key; one read as text may hold a number or a boolean.
function keyType(name, key, types) {
  return (
    MIXED[`${name}.${key}`] || types.get(`${name}.${key}`) || types.get(`*.${key}`) || ['string', 'number', 'boolean']
  );
}

// The schema of the Quadlet section `name`, its keys described by `described`.
function section(name, described, { sections, types, deprecated }) {
  const property = key => {
    const type = keyType(name, key, types);
    const value = type === 'unsigned' ? { type: 'integer', minimum: 0 } : { type };
    const description = described.get(key);
    return {
      anyOf: [value, { type: 'array', items: value }],
      ...(description && { description }),
      ...(deprecated.has(key) && { deprecated: true }),
    };
  };
  return {
    type: 'object',
    additionalProperties: false,
    patternProperties: EXTENSION,
    properties: Object.fromEntries(sections.get(name).map(key => [key, property(key)])),
  };
}

// `source` is quadlet.go, `docs` maps a unit type (or `quadlet`) to markdown, `options` an option name to its file.
function convert(source, docs = {}, options = {}) {
  const parsed = keys(source);
  const { sections } = parsed;
  const shared = describe(docs.quadlet || '', options, 'quadlet');
  const unitSchema = type => {
    const name = title(type);
    return {
      $schema: DIALECT,
      title: `*.${type}`,
      type: 'object',
      additionalProperties: false,
      patternProperties: EXTENSION,
      properties: {
        [name]: section(name, describe(docs[type] || '', options, type), parsed),
        ...(sections.has('Quadlet') && { Quadlet: section('Quadlet', shared, parsed) }),
        Unit: SYSTEMD_SECTION,
        Service: SYSTEMD_SECTION,
        Install: SYSTEMD_SECTION,
      },
    };
  };
  const present = Object.keys(TYPES).filter(type => sections.has(title(type)));
  return Object.fromEntries(present.map(type => [type, unitSchema(type)]));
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
    if (batch.length < 100 || Date.parse(batch.at(-1).published_at) < since) break;
  }
  return found.length ? found : [{ version: await release(REPOSITORY), prerelease: false }];
}

// Podman 6 has one page per unit type; before it, one page had a `## … [Type]` section for each.
async function pages(base) {
  const all = await download(`${base}/podman-systemd.unit.5.md`);
  const part = name => all.split(/^(?=## )/m).find(text => new RegExp(`^## .*\\[${name}\\]`).test(text)) || '';
  const docs = { quadlet: part('Quadlet') };
  for (const type of Object.keys(TYPES)) {
    docs[type] = part(title(type)) || (await download(`${base}/podman-${type}.unit.5.md.in`));
  }
  return docs;
}

async function main(version, out = path.join(__dirname, '../../podman/quadlet')) {
  version ||= await release(REPOSITORY);
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const source = await download(`${base}/pkg/systemd/quadlet/quadlet.go`);
  const markdown = `${base}/docs/source/markdown`;
  const docs = await pages(markdown);
  const names = new Set(
    Object.values(docs).flatMap(text => [...text.matchAll(/^@@option quadlet:(\S+)/gm)].map(match => match[1])),
  );
  const options = Object.fromEntries(
    await Promise.all([...names].map(async name => [name, await download(`${markdown}/options/${name}.md`)])),
  );
  const schemas = convert(source, docs, options);
  const counts = [];
  for (const [type, minimum] of Object.entries(TYPES)) {
    // Older releases lack the newer unit types.
    if (!schemas[type] && (type === 'kube' || type === 'artifact')) continue;
    const properties = Object.values(schemas[type]?.properties[title(type)].properties || {});
    if (properties.length < minimum)
      throw new Error(`Incomplete quadlet.go parse: ${properties.length} keys in [${title(type)}]`);
    const described = properties.filter(p => p.description).length;
    if (described < properties.length / 2)
      throw new Error(`Incomplete documentation parse: ${described} of ${properties.length} in [${title(type)}]`);
    counts.push(`${type} ${properties.length} (${described} described)`);
  }
  emit(out, { schemas, version, source: `${base}/pkg/systemd/quadlet/quadlet.go` });
  console.log(`quadlet ${version}: ${counts.join(', ')} keys`);
}
module.exports = { convert, main, recent };
if (require.main === module)
  main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
