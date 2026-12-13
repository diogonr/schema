// Read the Zod input declarations as text. Never execute the downloaded server code.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, download, emit, github, release, releasedSince } = require('../lib/schema.cjs');

const repository = 'openchamber/openchamber';

async function recent(since) {
  const versions = (await github(`${repository}/releases?per_page=100`))
    .filter(r => !r.draft && semver.valid(r.tag_name) && semver.gte(r.tag_name, '2.8.2'))
    .map(r => ({ version: r.tag_name, prerelease: r.prerelease, published: Date.parse(r.published_at) }));
  return releasedSince(versions, since, 'OpenChamber');
}

function convert(source, modes = '') {
  // The two enum lists live in the policy module and its imported permission modes module.
  const values = name => {
    const list = `${source}\n${modes}`.match(new RegExp(`const ${name}[^=]*= *\\[([^\\]]+)\\]`))?.[1];
    if (!list) throw new Error(`Missing OpenChamber enum ${name}`);
    return [...list.matchAll(/'([^']+)'/g)].map(([, value]) => value);
  };

  function field(expression) {
    if (expression === 'optionalText') return { type: 'string' };
    if (expression === 'z.boolean().optional()') return { type: 'boolean' };
    const extensions = expression.match(/^z\.array\(z\.string\(\)\.trim\(\)\.min\(1\)\)\.max\((\d+)\)\.optional\(\)$/);
    if (extensions)
      return { type: 'array', items: { type: 'string', pattern: '\\S' }, maxItems: Number(extensions[1]) };
    const enumeration = expression.match(/^z\.enum\((\w+)\)\.optional\(\)$/);
    if (enumeration) return { type: 'string', enum: values(enumeration[1]) };
    const options = expression.match(/^z\.array\(z\.enum\((\w+)\)\)\.min\((\d+)\)\.optional\(\)$/);
    if (options) return { type: 'array', items: { enum: values(options[1]) }, minItems: Number(options[2]) };
    const nested = expression.match(/^z\.object\(\{([^{}]*)\}\)\.optional\(\)$/);
    if (nested) return object(nested[1]);
    throw new Error(`Unknown OpenChamber policy declaration ${expression}`);
  }

  function object(body) {
    const properties = {};
    // Each field is optional. Only nested object literals contain internal commas.
    for (const entry of body
      .trim()
      .replace(/,$/, '')
      .split(/,(?![^{}]*\})/)) {
      const [, name, expression] = entry.trim().match(/^(\w+):\s*([\s\S]+)$/) ?? [];
      if (!name) throw new Error(`Invalid OpenChamber field ${entry}`);
      properties[name] = field(expression);
    }
    return { type: 'object', properties, additionalProperties: false };
  }

  const body = source.match(/const policyFileSchema = z\.object\(\{([\s\S]*?)^\}\)\.refine/m)?.[1];
  if (!body || !source.includes('!policy.jev || policy.jev.url ||'))
    throw new Error('Missing OpenChamber policy or JEV refinement');
  const schema = object(body);
  const { jev, permissionDefaultMode } = schema.properties;
  // optionalText trims whitespace and treats blank strings as absent.
  const nonempty = name => ({ required: [name], properties: { [name]: { pattern: '\\S' } } });
  jev.if = {
    anyOf: Object.keys(jev.properties)
      .filter(name => name !== 'url')
      .map(nonempty),
  };
  // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional
  jev.then = nonempty('url');
  if (permissionDefaultMode) {
    schema.allOf = permissionDefaultMode.enum
      .filter(value => value !== 'ask')
      .map(value => ({
        if: { required: ['permissionDefaultMode'], properties: { permissionDefaultMode: { const: value } } },
        // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional
        then: { properties: { permissionModes: { contains: { const: value } } } },
      }));
  }
  return { $schema: DIALECT, title: 'OpenChamber enterprise policy', ...schema };
}

async function main(version, out = path.join(__dirname, '../openchamber')) {
  version ||= await release(repository);
  const base = `https://raw.githubusercontent.com/${repository}/${version}/packages/web/server/lib`;
  const source = `${base}/enterprise-mode.ts`;
  const text = await download(source);
  const modes = text.includes('z.enum(PERMISSION_MODES)')
    ? await download(`${base}/permission-auto-accept/modes.ts`)
    : '';
  const policy = convert(text, modes);
  emit(out, { schemas: { policy }, version, source });
  console.log(`OpenChamber ${version}: ${Object.keys(policy.properties).length} policy fields`);
}

module.exports = { main, recent, convert };
if (require.main === module) main(process.argv[2]);
