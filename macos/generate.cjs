// Apple publishes no schema of the `defaults` domains. nix-darwin's `system.defaults` options declare their keys, types
// and descriptions; this reads them statically. A schema describes { domain: { key: value } }.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, download, save, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'nix-darwin/nix-darwin';
const DEFAULTS = 'modules/system/defaults';

// Option group to the domains `defaults-write.nix` writes it to.
function domains(writer) {
  const found = new Map();
  for (const [, domain, group] of writer.matchAll(/(?:userD|d)efaultsToList "([^"]+)" cfg\.("[^"]+"|\w+)/g)) {
    const name = domain === '-g' ? 'NSGlobalDomain' : domain.split('/').at(-1);
    const key = group.replaceAll('"', '') === 'dockFiltered' ? 'dock' : group.replaceAll('"', '');
    found.set(key, [...found.get(key) || [], name]);
  }
  for (const [, domain] of writer.matchAll(/userDefaultsToList "([^"]+)" dockFiltered/g)) found.set('dock', [domain]);
  return found;
}

// The text of a `''…''` or `"…"` string, without its common indentation.
function text(source) {
  const match = source?.match(/^\s*(?:''([\s\S]*?)''(?!['$\\])|"((?:\\.|[^"\\])*)")/);
  if (!match) return;
  if (match[2] !== undefined) return match[2].replace(/\\n/g, '\n').replace(/\\(.)/g, '$1').trim();
  const lines = match[1].replaceAll("''${", '${').split('\n');
  const indent = Math.min(...lines.filter(line => line.trim()).map(line => line.match(/^ */)[0].length));
  return lines.map(line => line.slice(indent)).join('\n').replace(/\{[a-z]+\}`/g, '`').trim();
}

// The schema of a Nix option type, {} where it is not a plain value.
function typed(type) {
  const inner = type.trim().replace(/^(?:lib\.)?types\.nullOr\s+/, '').replace(/^\((.*)\)$/s, '$1').trim().replace(/^(?:lib\.)?types\./, '');
  let match;
  if (inner === 'bool') return { type: 'boolean' };
  if (inner === 'str' || inner === 'path') return { type: 'string' };
  if (inner === 'int') return { type: 'integer' };
  if (inner === 'float' || inner === 'floatWithDeprecationError') return { type: 'number' };
  if (inner === 'ints.positive') return { type: 'integer', minimum: 1 };
  if (inner === 'ints.unsigned') return { type: 'integer', minimum: 0 };
  if ((match = inner.match(/^ints\.between (-?\d+) (-?\d+)$/))) return { type: 'integer', minimum: +match[1], maximum: +match[2] };
  if ((match = inner.match(/^enum\s*\[([^\]]*)\]$/))) {
    const values = [...match[1].matchAll(/"([^"]*)"|(-?\d+)/g)].map(([, string, number]) => string ?? Number(number));
    return { type: typeof values[0] === 'number' ? 'integer' : 'string', enum: values };
  }
  return {};
}

// `files` are the option modules, `writer` is defaults-write.nix.
function convert(files, writer) {
  const groups = domains(writer), properties = {};
  for (const file of files) {
    for (const chunk of file.split(/^ {4}(?=system\.defaults\.)/m).slice(1)) {
      const option = chunk.match(/^system\.defaults\.("[^"]+"|\w+)\.("[^"]+"|[\w-]+)\s*=\s*(?:lib\.)?mkOption/);
      if (!option) continue;
      const [group, key] = [option[1], option[2]].map(name => name.replaceAll('"', ''));
      if (!groups.has(group)) throw new Error(`Unknown defaults group: ${group}`);
      const description = text(chunk.split(/\bdescription\s*=/)[1]);
      // `apply` rewrites the value before it is written, so the option's type is not the key's.
      const schema = /^\s*apply\s*=/m.test(chunk) ? {} : typed(chunk.match(/^\s*type\s*=\s*([^;]+);/m)?.[1] || '');
      for (const domain of groups.get(group)) {
        properties[domain] ||= { type: 'object', additionalProperties: true, properties: {} };
        properties[domain].properties[key] = { ...schema, ...(description && { description }) };
      }
    }
  }
  const sorted = Object.fromEntries(Object.entries(properties).sort(([a], [b]) => a < b ? -1 : 1));
  return { $schema: DIALECT, title: 'macOS defaults', type: 'object', properties: sorted };
}

// nix-darwin tags no releases: a version is the newest commit that touched the options.
async function newest() {
  const [{ sha, commit }] = await github(`${REPOSITORY}/commits?path=${DEFAULTS}&per_page=1`);
  return `${commit.committer.date.slice(0, 10)}-${sha.slice(0, 10)}`;
}
const recent = async () => [{ version: await newest(), prerelease: false }];

async function main(version, out = path.join(__dirname, 'schemas')) {
  version ||= await newest();
  const commit = version.split('-').at(-1);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'macos-'));
  try {
    const archive = path.join(work, 'source.tar.gz'), source = path.join(work, 'source');
    await save(`https://codeload.github.com/${REPOSITORY}/tar.gz/${commit}`, archive);
    fs.mkdirSync(source);
    execFileSync('tar', ['-xzf', archive, '-C', source, '--strip-components=1']);
    const read = file => fs.readFileSync(path.join(source, file), 'utf8');
    const files = fs.readdirSync(path.join(source, DEFAULTS)).filter(file => file.endsWith('.nix')).map(file => read(`${DEFAULTS}/${file}`));
    const schema = convert(files, read('modules/system/defaults-write.nix'));
    const keys = Object.values(schema.properties).flatMap(domain => Object.values(domain.properties));
    if (keys.length < 150 || keys.filter(key => key.type).length < 130) throw new Error(`Incomplete parse: ${keys.length} keys`);
    fs.rmSync(out, { recursive: true, force: true });
    const written = write(out, 'defaults', new Map([['defaults', schema]]));
    fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), read('LICENSE'));
    metadata(out, { version, source: `https://github.com/${REPOSITORY}/tree/${commit}/${DEFAULTS}`, files: [...written, 'UPSTREAM-LICENSE.txt'].sort() });
    console.log(`macos ${version}: ${Object.keys(schema.properties).length} domains, ${keys.length} keys, ${keys.filter(k => k.type).length} typed, ${keys.filter(k => k.description).length} described`);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
