// Apple publishes no schema of the `defaults` domains. Four sources declare some of their keys, and are read statically,
// the first to name a key winning: nix-darwin's `system.defaults` options, Home Manager's `targets.darwin` options and
// Apple's configuration profile payloads, whose types name the domains they manage, and ProfileManifests. That last one
// states no license, so only its domain, key and type facts are taken, none of its text. { domain: { key: value } }.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, save, github, write, metadata } = require('../../lib/schema.cjs');
const apple = require('./profiles.cjs');

const REPOSITORY = 'nix-darwin/nix-darwin';
const DEFAULTS = 'modules/system/defaults';
const HOME = 'nix-community/home-manager';
const DARWIN = 'modules/targets/darwin';
const MANIFESTS = 'ProfileManifests/ProfileManifests';
const PFM = {
  boolean: 'boolean',
  string: 'string',
  integer: 'integer',
  real: 'number',
  float: 'number',
  array: 'array',
  dictionary: 'object',
  data: 'string',
  date: 'string',
};

// Option group to the domains `defaults-write.nix` writes it to.
function domains(writer) {
  const found = new Map();
  for (const [, domain, group] of writer.matchAll(/(?:userD|d)efaultsToList "([^"]+)" cfg\.("[^"]+"|\w+)/g)) {
    const name = domain === '-g' ? 'NSGlobalDomain' : domain.split('/').at(-1);
    const key = group.replaceAll('"', '') === 'dockFiltered' ? 'dock' : group.replaceAll('"', '');
    found.set(key, [...(found.get(key) || []), name]);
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
  return lines
    .map(line => line.slice(indent))
    .join('\n')
    .replace(/\{[a-z]+\}`/g, '`')
    .trim();
}

// The schema of a Nix option type, {} where it is not a plain value.
function typed(type) {
  const inner = type
    .trim()
    .replace(/^(?:lib\.)?types\.nullOr\s+/, '')
    .replace(/^\((.*)\)$/s, '$1')
    .trim()
    .replace(/^(?:lib\.)?types\./, '');
  let match;
  if (inner === 'bool') return { type: 'boolean' };
  if (inner === 'str' || inner === 'path') return { type: 'string' };
  if (inner === 'int') return { type: 'integer' };
  if (inner === 'float' || inner === 'floatWithDeprecationError') return { type: 'number' };
  if (inner === 'ints.positive') return { type: 'integer', minimum: 1 };
  if (inner === 'ints.unsigned') return { type: 'integer', minimum: 0 };
  if ((match = inner.match(/^ints\.between (-?\d+) (-?\d+)$/)))
    return { type: 'integer', minimum: +match[1], maximum: +match[2] };
  if ((match = inner.match(/^enum\s*\[([^\]]*)\]$/))) {
    const values = [...match[1].matchAll(/"([^"]*)"|(-?\d+)/g)].map(([, string, number]) => string ?? Number(number));
    return { type: typeof values[0] === 'number' ? 'integer' : 'string', enum: values };
  }
  return {};
}

// Home Manager nests its options: `"domain" = {` and below it `key = mkNullableOption {`.
function home(files) {
  const found = {};
  for (const file of files) {
    let domain, indent;
    const lines = file.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const open = lines[i].match(/^( +)("[^"]+"|NSGlobalDomain) = \{$/);
      if (open) {
        indent = open[1].length;
        domain = open[2].replaceAll('"', '');
        continue;
      }
      const option =
        domain && lines[i].match(/^( +)("[^"]+"|[\w-]+) = (?:lib\.)?(mkNullableOption|mkNullableEnableOption)\b(.*)$/);
      if (!option || option[1].length !== indent + 2) continue;
      const key = option[2].replaceAll('"', '');
      let schema;
      if (option[3] === 'mkNullableEnableOption') {
        const what = option[4].match(/"([^"]*)"/)?.[1] || lines[i + 1].match(/^\s*"([^"]*)"/)?.[1];
        schema = { type: 'boolean', ...(what && { description: `Whether to enable ${what}.` }) };
      } else {
        const end = lines.findIndex((line, at) => at > i && line.startsWith(`${option[1]}}`));
        const body = lines.slice(i + 1, end).join('\n');
        const description = text(body.split(/\bdescription\s*=/)[1]);
        schema = { ...typed(body.match(/^\s*type\s*=\s*([^;]+);/m)?.[1] || ''), ...(description && { description }) };
      }
      (found[domain] ||= {})[key] = schema;
    }
  }
  return found;
}

// The keys of the profile payloads, one domain per payload type.
function profiles(profile) {
  return Object.fromEntries(
    profile.properties.PayloadContent.items.allOf.map(({ if: when, then }) => [
      when.properties.PayloadType.const,
      then.properties,
    ]),
  );
}

// Adds the domains and keys `schema` lacks: what a source declared first stays.
function extend(schema, domains) {
  for (const [domain, keys] of Object.entries(domains)) {
    if (!Object.keys(keys).length) continue;
    const known = (schema.properties[domain] ||= { type: 'object', additionalProperties: true, properties: {} });
    for (const [key, value] of Object.entries(keys)) known.properties[key] ||= value;
  }
  schema.properties = Object.fromEntries(Object.entries(schema.properties).sort(([a], [b]) => (a < b ? -1 : 1)));
  return schema;
}

// One parsed manifest to { domain: { key: { type } } }.
function manifest({ pfm_domain: domain, pfm_subkeys: keys }) {
  if (!domain || !Array.isArray(keys)) return {};
  return {
    [domain]: Object.fromEntries(
      keys
        .filter(key => /^(?!Payload|PFC_)\S/.test(key.pfm_name || ''))
        .map(key => [key.pfm_name, PFM[key.pfm_type] ? { type: PFM[key.pfm_type] } : {}]),
    ),
  };
}

// The manifests are property lists; yq reads them as XML, so this reads the few elements needed instead.
function plist(xml) {
  const tokens = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .matchAll(
      /<(dict|array)\s*\/>|<(\/?)(dict|array)>|<(key|string|integer|real|date|data)>([\s\S]*?)<\/\4>|<(?:key|string|data)\s*\/>|<(true|false)\s*\/>/g,
    );
  const decode = value =>
    value
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  const root = [],
    stack = [{ value: root }];
  const add = value => {
    const top = stack.at(-1);
    if (Array.isArray(top.value)) top.value.push(value);
    else top.value[top.key] = value;
  };
  for (const [token, empty, close, container, tag, body, flag] of tokens) {
    if (empty) add(empty === 'dict' ? {} : []);
    else if (container && close) stack.pop();
    else if (container) {
      const value = container === 'dict' ? {} : [];
      add(value);
      stack.push({ value });
    } else if (tag === 'key') stack.at(-1).key = decode(body);
    else if (tag) add(tag === 'integer' || tag === 'real' ? Number(body) : decode(body));
    else if (flag) add(flag === 'true');
    else if (!token.startsWith('<key')) add('');
  }
  return root[0];
}

// `files` are the option modules, `writer` is defaults-write.nix.
function convert(files, writer) {
  const groups = domains(writer),
    properties = {};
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
  const sorted = Object.fromEntries(Object.entries(properties).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { $schema: DIALECT, title: 'macOS defaults', type: 'object', properties: sorted };
}

// Neither Nix project tags releases: a version is the day the newest source changed and nix-darwin's commit.
const commit = async (repository, directory, until) =>
  (await github(`${repository}/commits?path=${directory}&per_page=1${until ? `&until=${until}T23:59:59Z` : ''}`))[0];
// ProfileManifests changes daily, so its date does not make a new version.
async function newest() {
  const [nix, hm, [profile]] = [await commit(REPOSITORY, DEFAULTS), await commit(HOME, DARWIN), await apple.releases()];
  const date = [nix.commit.committer.date, hm.commit.committer.date, new Date(profile.date).toISOString()]
    .sort()
    .at(-1)
    .slice(0, 10);
  return `${date}-${nix.sha.slice(0, 10)}`;
}
const recent = async () => [{ version: await newest(), prerelease: false }];

// Downloads one commit of a repository into a new directory under `work`.
async function checkout(work, repository, sha) {
  const directory = fs.mkdtempSync(path.join(work, 'source-')),
    archive = `${directory}.tar.gz`;
  await save(`https://codeload.github.com/${repository}/tar.gz/${sha}`, archive);
  execFileSync('tar', ['-xzf', archive, '-C', directory, '--strip-components=1']);
  return directory;
}

async function main(version, out = path.join(__dirname, '../../apple/macos')) {
  version ||= await newest();
  const date = version.slice(0, 10),
    nix = version.split('-').at(-1);
  // The other sources as they were on that day.
  const hm = (await commit(HOME, DARWIN, date)).sha;
  const community = (await commit(MANIFESTS, 'Manifests', date)).sha;
  const releases = await apple.releases();
  const profile = releases.find(release => release.date <= Date.parse(`${date}T23:59:59Z`)) || releases.at(-1);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'macos-'));
  try {
    const source = await checkout(work, REPOSITORY, nix);
    const read = file => fs.readFileSync(path.join(source, file), 'utf8');
    const files = fs
      .readdirSync(path.join(source, DEFAULTS))
      .filter(file => file.endsWith('.nix'))
      .map(file => read(`${DEFAULTS}/${file}`));
    const schema = convert(files, read('modules/system/defaults-write.nix'));
    const declared = Object.values(schema.properties).reduce(
      (sum, domain) => sum + Object.keys(domain.properties).length,
      0,
    );
    if (declared < 150) throw new Error(`Incomplete nix-darwin parse: ${declared} keys`);
    const manager = await checkout(work, HOME, hm);
    const options = home(
      fs
        .readdirSync(path.join(manager, DARWIN, 'user-defaults'))
        .filter(file => file.endsWith('.nix'))
        .map(file => fs.readFileSync(path.join(manager, DARWIN, 'user-defaults', file), 'utf8')),
    );
    if (Object.keys(options).length < 3) throw new Error('Incomplete Home Manager parse');
    extend(schema, options);
    const payloads = await checkout(work, 'apple/device-management', profile.sha);
    extend(schema, profiles(apple.profile(apple.documents(path.join(payloads, 'mdm/profiles')))));
    const manifests = path.join(await checkout(work, MANIFESTS, community), 'Manifests');
    let count = 0;
    for (const file of fs
      .readdirSync(manifests, { recursive: true })
      .filter(file => file.endsWith('.plist'))
      .sort()) {
      const found = manifest(plist(fs.readFileSync(path.join(manifests, file), 'utf8')) || {});
      count += Object.keys(found).length;
      extend(schema, found);
    }
    if (count < 200) throw new Error(`Incomplete ProfileManifests read: ${count} manifests`);
    const keys = Object.values(schema.properties).flatMap(domain => Object.values(domain.properties));
    if (keys.length < 4000 || keys.filter(key => key.type).length < 3800)
      throw new Error(`Incomplete parse: ${keys.length} keys`);
    fs.rmSync(out, { recursive: true, force: true });
    const written = write(out, 'defaults', new Map([['defaults', schema]]));
    fs.writeFileSync(
      path.join(out, 'UPSTREAM-LICENSE.txt'),
      [
        read('LICENSE'),
        ...[
          [manager, 'LICENSE'],
          [payloads, 'LICENSE.txt'],
        ].map(([directory, file]) => fs.readFileSync(path.join(directory, file), 'utf8')),
      ].join('\n\n'),
    );
    metadata(out, {
      version,
      source: `https://github.com/${REPOSITORY}/tree/${nix}/${DEFAULTS}`,
      also: [
        `https://github.com/${HOME}/tree/${hm}/${DARWIN}`,
        `https://github.com/apple/device-management/tree/${profile.sha}/mdm/profiles`,
        `https://github.com/${MANIFESTS}/tree/${community}/Manifests`,
      ],
      files: [...written, 'UPSTREAM-LICENSE.txt'].sort(),
    });
    console.log(
      `macos ${version}: ${Object.keys(schema.properties).length} domains, ${keys.length} keys, ${keys.filter(k => k.type).length} typed, ${keys.filter(k => k.description).length} described`,
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
module.exports = { convert, main, recent, home, extend, manifest, plist };
if (require.main === module)
  main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
