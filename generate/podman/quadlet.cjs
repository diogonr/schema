// Podman Quadlet publishes no schema. quadlet.go lists the keys each unit type supports and reads some of them as booleans
// or integers; the man pages describe them. A schema describes the JSON view of the file: { Section: { Key: value(s) } }.
const path = require('node:path');
const { DIALECT, download, emit, github, release } = require('../../lib/schema.cjs');
const { parse, matches, match, string } = require('../../lib/source.cjs');

const REPOSITORY = 'containers/podman';
// Unit type to the fewest keys its section may have.
const TYPES = { container: 70, network: 12, volume: 10, image: 12, build: 18, pod: 20, kube: 8, artifact: 3 };
// Read as text before it is read as a boolean.
const MIXED = { 'Container.Notify': ['boolean', 'string'] };
const title = name => name[0].toUpperCase() + name.slice(1);

// `KeyImage = "Image"`: the Go constant and the key.
const KEY_CONSTANT = `(const_spec
  name: (identifier) @id (#match? @id "^Key")
  value: (expression_list . (interpreted_string_literal) @name .))`;
// `ContainerGroup: { …, SupportedKeys: map[string]bool{…} }` in the table of groups: the group and its keys.
const GROUP = `(keyed_element
  key: (literal_element (identifier) @group (#match? @group "Group$"))
  value: (literal_element (literal_value (keyed_element
    key: (literal_element (identifier) @field (#eq? @field "SupportedKeys"))
    value: (literal_element (composite_literal body: (literal_value) @keys))))))`;
// `supportedQuadletKeys = map[string]bool{…}`.
const QUADLET_KEYS = `(var_spec
  name: (identifier) @name (#eq? @name "supportedQuadletKeys")
  value: (expression_list (composite_literal body: (literal_value) @keys)))`;
// The keys of a map literal that are key constants: `KeyImage: true`.
const KEY_ENTRY = '(keyed_element key: (literal_element (identifier) @id (#match? @id "^Key")))';
// `.LookupBoolean(ContainerGroup, KeyNotify`: how the value is read, the group argument and the key.
const TYPED_LOOKUP = `(call_expression
  function: (selector_expression
    field: (field_identifier) @method (#match? @method "^Lookup(Boolean|BooleanWithDefault|Int|Uint32)$"))
  arguments: (argument_list . (identifier) @group . [(identifier) (interpreted_string_literal)] @key))`;
// `boolKeys := map[string]string{…}`, which the next statement passes to `lookupAndAddBoolean(unit, ContainerGroup,`.
const BOOLEAN_KEYS = `(short_var_declaration
  left: (expression_list (identifier) @name (#eq? @name "boolKeys"))
  right: (expression_list (composite_literal body: (literal_value) @keys))) @declaration`;

// The key constants, and those a comment on their line deprecates.
function keyConstants(root) {
  const constants = new Map(),
    deprecated = new Set();
  for (const { id, name } of matches(root, KEY_CONSTANT)) {
    const key = string(name);
    if (!/^\w+$/.test(key)) continue;
    constants.set(id.text, key);
    const comment = id.parent.nextSibling;
    if (
      comment?.type === 'comment' &&
      comment.startPosition.row === id.endPosition.row &&
      /^\/\/\s*deprecated/i.test(comment.text)
    )
      deprecated.add(key);
  }
  return { constants, deprecated };
}

// The constants of the keys of a map literal.
const entries = keys => matches(keys, KEY_ENTRY).map(({ id }) => id.text);

// Section to its supported keys.
function supportedKeys(root, constants) {
  const names = keys =>
    entries(keys).map(id => {
      if (!constants.has(id)) throw new Error(`Unknown key constant: ${id}`);
      return constants.get(id);
    });
  const sections = new Map();
  for (const { group, keys } of matches(root, GROUP)) sections.set(group.text.replace(/Group$/, ''), names(keys));
  const quadlet = match(root, QUADLET_KEYS);
  if (quadlet) sections.set('Quadlet', names(quadlet.keys));
  return sections;
}

const lookupType = method => {
  if (method.startsWith('Boolean')) return 'boolean';
  return method === 'Int' ? 'integer' : 'unsigned';
};

// "Group.Key" to type; the group is "*" where shared code reads the key for any group.
function keyTypes(root, constants) {
  const types = new Map();
  // `key` is a constant or a key's name.
  const typed = (group, key, type) => types.set(`${group}.${constants.get(key) || key}`, type);
  const groupOf = id => id.match(/^([A-Z]\w*)Group$/)?.[1] || '*';
  for (const { method, group, key } of matches(root, TYPED_LOOKUP)) {
    const name = key.type === 'identifier' ? key.text : string(key);
    if (key.type === 'identifier' ? !/^Key/.test(name) : !/^\w+$/.test(name)) continue;
    typed(groupOf(group.text), name, lookupType(method.text.slice('Lookup'.length)));
  }
  for (const { keys, declaration } of matches(root, BOOLEAN_KEYS)) {
    const call = declaration.nextNamedSibling?.namedChild(0);
    if (call?.type !== 'call_expression' || call.childForFieldName('function').text !== 'lookupAndAddBoolean') continue;
    const group = call.childForFieldName('arguments').namedChild(1);
    if (group?.type !== 'identifier') continue;
    for (const id of entries(keys)) typed(groupOf(group.text), id, 'boolean');
  }
  return types;
}

// The supported keys and the typed ones, per section.
async function keys(source) {
  const root = await parse('go', source);
  const { constants, deprecated } = keyConstants(root);
  const sections = supportedKeys(root, constants);
  const types = keyTypes(root, constants);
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
async function convert(source, docs = {}, options = {}) {
  const parsed = await keys(source);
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
  const schemas = await convert(source, docs, options);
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
