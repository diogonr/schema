// Chromium's managed policies, the JSON files it reads from policies/managed (or recommended).
// Each policy is one YAML file with the schema of its value. Needs `tar` and mikefarah's `yq`.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, download, bytes, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'https://chromium.googlesource.com/chromium/src';
const TEMPLATES = 'components/policy/resources/templates';

// Every YAML file under `directory`, as {file name without extension: document}. yq, not an npm parser: a few
// upstream files wrap quoted strings onto unindented lines, which only lenient parsers accept.
function read(directory) {
  const files = fs
    .readdirSync(directory, { recursive: true })
    .filter(file => file.endsWith('.yaml') && !path.basename(file).startsWith('.'));
  const paths = files.map(file => path.join(directory, file));
  // One JSON line per file: [its name, its document].
  const output = execFileSync('yq', ['-o=json', '-I=0', '[filename, .]', ...paths], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  const lines = output.split('\n').filter(Boolean);
  return Object.fromEntries(lines.map(JSON.parse).map(([file, document]) => [path.basename(file, '.yaml'), document]));
}

async function templates(version) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'chromium-policies-'));
  try {
    fs.writeFileSync(
      path.join(work, 'templates.tar.gz'),
      await bytes(`${REPOSITORY}/+archive/refs/tags/${version}/${TEMPLATES}.tar.gz`),
    );
    fs.mkdirSync(path.join(work, 'src'));
    execFileSync('tar', ['-xzf', path.join(work, 'templates.tar.gz'), '-C', path.join(work, 'src')]);
    return {
      policies: read(path.join(work, 'src/policy_definitions')),
      common: read(path.join(work, 'src')).common_schemas,
    };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// Descriptions mark placeholders as <ph name="X">shown text<ex>example</ex></ph>.
const plain = text =>
  String(text)
    .replace(/<ex>[\s\S]*?<\/ex>/g, '')
    .replace(/<\/?ph\b[^>]*>/g, '')
    .replace(/\$\d/g, '')
    .trim();
// A policy applies to a desktop browser while one of its platform ranges is still open.
const desktop = policy => (policy.supported_on || []).some(range => /^chrome\.(\*|linux|mac|win):\d*-$/.test(range));

function convert(policies, common, title) {
  const definitions = {};
  const properties = {};
  // Schemas refer to each other by `id` or by a common schema's name.
  const named = { ...common };
  const collect = node => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.id === 'string') named[node.id] = node;
    Object.values(node).forEach(collect);
  };
  Object.values(policies).forEach(policy => collect(policy.schema));
  const convertSchema = node => {
    if (Array.isArray(node)) return node.map(convertSchema);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === 'id' || key === 'sensitiveValue') continue;
      if (key === '$ref') {
        if (!named[value]) throw new Error(`Unknown schema reference: ${value}`);
        if (!definitions[value]) {
          definitions[value] = {};
          Object.assign(definitions[value], convertSchema(named[value]));
        }
        out.$ref = `#/definitions/${value}`;
      } else if (key === 'properties' || key === 'patternProperties') {
        out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, convertSchema(child)]));
      } else if (key === 'enum' || key === 'required') out[key] = value;
      else if (key === 'description') out[key] = plain(value);
      else out[key] = convertSchema(value);
    }
    return out;
  };
  for (const [name, policy] of Object.entries(policies).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!policy.schema || !desktop(policy)) continue;
    const schema = convertSchema(policy.schema);
    // Enumerated policies name each value in `items`.
    if (schema.enum && policy.items) {
      schema.enumDescriptions = schema.enum.map(value =>
        plain(policy.items.find(item => item.value === value)?.caption || ''),
      );
    }
    properties[name] = {
      ...schema,
      title: plain(policy.caption),
      description: plain(policy.desc),
      ...(policy.deprecated && { deprecated: true }),
    };
  }
  // Extensions' own policies sit under `3rdparty`; the browser ignores, and warns about, any other unknown key.
  properties['3rdparty'] = { type: 'object', description: 'Policies of extensions, by extension ID.' };
  return { $schema: DIALECT, title, type: 'object', additionalProperties: false, properties, definitions };
}

// Writes `<directory>/schemas/policies*.json`.
function publish(out, schema, source) {
  const count = Object.keys(schema.properties).length;
  if (count < 300) throw new Error(`Incomplete policy set: ${count}`);
  metadata(out, { ...source, files: write(out, 'policies', new Map([['policies', schema]])) });
  console.log(`${schema.title} ${source.version}: ${count - 1} policies`);
}

async function main(version, out = path.join(__dirname, '../chromium')) {
  version ||= JSON.parse(
    await download(
      'https://versionhistory.googleapis.com/v1/chrome/platforms/linux/channels/stable/versions?pageSize=1',
    ),
  ).versions[0].version;
  const { policies, common } = await templates(version);
  publish(out, convert(policies, common, 'Chromium policies'), {
    version,
    source: `${REPOSITORY}/+/refs/tags/${version}/${TEMPLATES}`,
  });
}
module.exports = { templates, read, convert, publish, main };
if (require.main === module) main(process.argv[2]);
