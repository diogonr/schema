// Podman Quadlet publishes no schema. quadlet.go lists the keys each unit type supports and reads some of them as booleans
// or integers; the man pages describe them. A schema describes the JSON view of the file: { Section: { Key: value(s) } }.
const fs = require('node:fs');
const path = require('node:path');
const { DIALECT, download, github, release, write, metadata } = require('../../lib/schema.cjs');

const REPOSITORY = 'containers/podman';
// Unit type to the fewest keys its section may have.
const TYPES = { container: 70, network: 12, volume: 10, image: 12, build: 18, pod: 20, kube: 8, artifact: 3 };
// Read as text before it is read as a boolean.
const MIXED = { 'Container.Notify': ['boolean', 'string'] };
const title = name => name[0].toUpperCase() + name.slice(1);

// The supported keys and the typed ones, per section.
function keys(source) {
  const constants = new Map(),
    deprecated = new Set();
  for (const [, id, name, comment] of source.matchAll(/^\s*(Key\w+)\s*=\s*"(\w+)"(.*)$/gm)) {
    constants.set(id, name);
    if (/\/\/\s*deprecated/i.test(comment)) deprecated.add(name);
  }
  const names = body =>
    [...body.matchAll(/\b(Key\w+):/g)].map(([, id]) => {
      if (!constants.has(id)) throw new Error(`Unknown key constant: ${id}`);
      return constants.get(id);
    });
  const sections = new Map();
  for (const [, group, body] of source.matchAll(
    /\b(\w+)Group: \{\s*GroupName:[^\n]*\s*XGroupName:[^\n]*\s*SupportedKeys: map\[string\]bool\{([^}]*)\}/g,
  )) {
    sections.set(group, names(body));
  }
  const quadlet = source.match(/supportedQuadletKeys = map\[string\]bool\{([^}]*)\}/);
  if (quadlet) sections.set('Quadlet', names(quadlet[1]));

  const types = new Map(); // "Group.Key" -> type; "*" where shared code reads the key for any group.
  const typed = (group, key, type) => types.set(`${group}.${constants.get(key) || key.replaceAll('"', '')}`, type);
  const group = id => id.match(/^([A-Z]\w*)Group$/)?.[1] || '*';
  for (const [, method, id, key] of source.matchAll(
    /\.Lookup(Boolean|BooleanWithDefault|Int|Uint32)\((\w+), (Key\w+|"\w+")/g,
  )) {
    typed(group(id), key, method.startsWith('Boolean') ? 'boolean' : method === 'Int' ? 'integer' : 'unsigned');
  }
  for (const [, body, id] of source.matchAll(
    /boolKeys := map\[string\]string\{([^}]*)\}\s*lookupAndAddBoolean\(\w+, (\w+),/g,
  )) {
    for (const [, key] of body.matchAll(/\b(Key\w+):/g)) typed(group(id), key, 'boolean');
  }
  return { sections, types, deprecated };
}

// Resolves the templating of the option files for Quadlet.
function render(text, unit) {
  const stack = [];
  return text
    .replace(/^####>.*\n/gm, '')
    .replace(/<<\s*'((?:[^'\\]|\\.)*)'\s+if\s+is_quadlet\s+else\s+'(?:[^'\\]|\\.)*'\s*>>/g, '$1')
    .split(/(<<\s*(?:if\b[^>]*|else|endif)\s*>>)/)
    .map(part => {
      const tag = part.match(/^<<\s*(if|else|endif)\b([^>]*?)\s*>>$/);
      if (!tag) return stack.every(Boolean) ? part : '';
      if (tag[1] === 'if') stack.push(/\bis_quadlet\b/.test(tag[2]) && !/\bnot\s+is_quadlet\b/.test(tag[2]));
      else if (tag[1] === 'else') stack.push(!stack.pop());
      else stack.pop();
      return '';
    })
    .join('')
    .replace(/<<([\w ]+)\|([\w ]+)>>/g, (_, container, pod) => (unit === 'pod' ? pod : container));
}

// Key to the first paragraphs under its "### `Key=`" heading, `@@option` files included.
function describe(markdown, options, unit) {
  const text = render(
    markdown.replace(/^@@option quadlet:(\S+)\s*$/gm, (_, name) => options[name] || '### -'),
    unit,
  );
  const found = new Map();
  for (const block of text.split(/^(?=#{1,3} )/m)) {
    const heading = block.match(/^### `(\w+)=.*\n/);
    if (!heading) continue;
    const description = block
      .slice(heading[0].length)
      .split(/\n\s*\n/)
      .map(p => p.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join('\n\n');
    if (description && !found.has(heading[1])) found.set(heading[1], description);
  }
  return found;
}

// `source` is quadlet.go, `docs` maps a unit type (or `quadlet`) to markdown, `options` an option name to its file.
function convert(source, docs = {}, options = {}) {
  const { sections, types, deprecated } = keys(source);
  const extension = { '^X-': {} };
  const section = (name, described) => ({
    type: 'object',
    additionalProperties: false,
    patternProperties: extension,
    properties: Object.fromEntries(
      sections.get(name).map(key => {
        // A key read as text may hold a number or a boolean.
        const type = MIXED[`${name}.${key}`] ||
          types.get(`${name}.${key}`) ||
          types.get(`*.${key}`) || ['string', 'number', 'boolean'];
        const value = type === 'unsigned' ? { type: 'integer', minimum: 0 } : { type };
        const description = described.get(key);
        return [
          key,
          {
            anyOf: [value, { type: 'array', items: value }],
            ...(description && { description }),
            ...(deprecated.has(key) && { deprecated: true }),
          },
        ];
      }),
    ),
  });
  const shared = describe(docs.quadlet || '', options, 'quadlet');
  // These three are copied into the generated service, so systemd decides what they accept.
  const systemd = { type: 'object' };
  return Object.fromEntries(
    Object.keys(TYPES)
      .filter(type => sections.has(title(type)))
      .map(type => [
        type,
        {
          $schema: DIALECT,
          title: `*.${type}`,
          type: 'object',
          additionalProperties: false,
          patternProperties: extension,
          properties: {
            [title(type)]: section(title(type), describe(docs[type] || '', options, type)),
            ...(sections.has('Quadlet') && { Quadlet: section('Quadlet', shared) }),
            Unit: systemd,
            Service: systemd,
            Install: systemd,
          },
        },
      ]),
  );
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
  fs.rmSync(out, { recursive: true, force: true });
  const files = Object.entries(schemas).flatMap(([name, schema]) => write(out, name, new Map([[name, schema]])));
  metadata(out, { version, source: `${base}/pkg/systemd/quadlet/quadlet.go`, files: files.sort() });
  console.log(`quadlet ${version}: ${counts.join(', ')} keys`);
}
module.exports = { convert, main, recent };
if (require.main === module)
  main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
