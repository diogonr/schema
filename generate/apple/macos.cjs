// Apple publishes no schema of the `defaults` domains. Four sources declare some of their keys, and are read statically,
// the first to name a key winning: nix-darwin's `system.defaults` options, Home Manager's `targets.darwin` options and
// Apple's configuration profile payloads, whose types name the domains they manage, and ProfileManifests. That last one
// states no license, so only its domain, key and type facts are taken, none of its text. { domain: { key: value } }.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, github, emit, save } = require('../../lib/schema.cjs');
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

// `userDefaultsToList "com.apple.dock" cfg.dock` or `defaultsToList "…" cfg."com.apple.x"`: domain and option group.
const WRITE = /(?:userD|d)efaultsToList "([^"]+)" cfg\.("[^"]+"|\w+)/g;
// The dock's options are written through a filtered copy: `userDefaultsToList "com.apple.dock" dockFiltered`.
const DOCK_WRITE = /userDefaultsToList "([^"]+)" dockFiltered/g;

// A Nix attribute name without its quotes.
const unquoted = name => name.replaceAll('"', '');

// Option group to the domains `defaults-write.nix` writes it to.
function domains(writer) {
  const found = new Map();
  for (const [, target, quotedGroup] of writer.matchAll(WRITE)) {
    // `-g` is the global domain; a path such as `/Library/Preferences/com.apple.x` ends in the domain.
    const domain = target === '-g' ? 'NSGlobalDomain' : target.split('/').at(-1);
    let group = unquoted(quotedGroup);
    if (group === 'dockFiltered') group = 'dock';
    found.set(group, [...(found.get(group) || []), domain]);
  }
  for (const [, domain] of writer.matchAll(DOCK_WRITE)) found.set('dock', [domain]);
  return found;
}

// A string at the start of `source`: `''…''` (group 1, where `'''`, `''$` and `''\` are escapes, not the end) or `"…"`
// (group 2).
const NIX_STRING = /^\s*(?:''([\s\S]*?)''(?!['$\\])|"((?:\\.|[^"\\])*)")/;

// The text of a `''…''` or `"…"` string, without its common indentation.
function text(source) {
  const match = source?.match(NIX_STRING);
  if (!match) return;
  const [, indented, quoted] = match;
  if (quoted !== undefined) return quoted.replace(/\\n/g, '\n').replace(/\\(.)/g, '$1').trim();
  const lines = indented.replaceAll("''${", '${').split('\n');
  const margins = lines.filter(line => line.trim()).map(line => line.match(/^ */)[0].length);
  const indent = Math.min(...margins);
  return (
    lines
      .map(line => line.slice(indent))
      .join('\n')
      // A role such as {option}`x` leaves the backticked name.
      .replace(/\{[a-z]+\}`/g, '`')
      .trim()
  );
}

// Option types that map to a schema as they are.
const NIX_TYPES = {
  bool: { type: 'boolean' },
  str: { type: 'string' },
  path: { type: 'string' },
  int: { type: 'integer' },
  float: { type: 'number' },
  floatWithDeprecationError: { type: 'number' },
  'ints.positive': { type: 'integer', minimum: 1 },
  'ints.unsigned': { type: 'integer', minimum: 0 },
};
// `ints.between 16 128`
const INT_RANGE = /^ints\.between (-?\d+) (-?\d+)$/;
// `enum [ "left" "right" ]` or `enum [ 0 1 2 ]`
const ENUM = /^enum\s*\[([^\]]*)\]$/;
// One value of an enum: a string or a whole number.
const ENUM_VALUE = /"([^"]*)"|(-?\d+)/g;
const NIX_TYPE_PREFIX = /^(?:lib\.)?types\./;

// `types.nullOr (types.ints.between 16 128)` as `ints.between 16 128`.
const innerType = type =>
  type
    .trim()
    .replace(/^(?:lib\.)?types\.nullOr\s+/, '')
    .replace(/^\((.*)\)$/s, '$1')
    .trim()
    .replace(NIX_TYPE_PREFIX, '');

// The schema of a Nix option type, {} where it is not a plain value.
function typed(type) {
  const inner = innerType(type);
  if (Object.hasOwn(NIX_TYPES, inner)) return { ...NIX_TYPES[inner] };
  const range = inner.match(INT_RANGE);
  if (range) return { type: 'integer', minimum: +range[1], maximum: +range[2] };
  const choice = inner.match(ENUM);
  if (choice) {
    const values = [...choice[1].matchAll(ENUM_VALUE)].map(([, string, number]) => string ?? Number(number));
    return { type: typeof values[0] === 'number' ? 'integer' : 'string', enum: values };
  }
  return {};
}

// The `type = …;` of an option.
const TYPE_ATTRIBUTE = /^\s*type\s*=\s*([^;]+);/m;
const DESCRIPTION_ATTRIBUTE = /\bdescription\s*=/;
const optionType = body => typed(body.match(TYPE_ATTRIBUTE)?.[1] || '');
const optionDescription = body => text(body.split(DESCRIPTION_ATTRIBUTE)[1]);

// Home Manager: the line that opens a domain, `    "com.apple.Safari" = {`.
const DOMAIN_OPENING = /^( +)("[^"]+"|NSGlobalDomain) = \{$/;
// A line that declares an option: indentation, key, how it is made and the rest of the line.
const OPTION = /^( +)("[^"]+"|[\w-]+) = (?:lib\.)?(mkNullableOption|mkNullableEnableOption)\b(.*)$/;

// `mkNullableEnableOption "autofill"`, the text possibly on the next line.
function enableOption(rest, nextLine) {
  const what = rest.match(/"([^"]*)"/)?.[1] || nextLine.match(/^\s*"([^"]*)"/)?.[1];
  return { type: 'boolean', ...(what && { description: `Whether to enable ${what}.` }) };
}

// `mkNullableOption {`: the option's attributes run to the `}` at its own indentation.
function nullableOption(lines, start, indent) {
  const end = lines.findIndex((line, at) => at > start && line.startsWith(`${indent}}`));
  const body = lines.slice(start + 1, end).join('\n');
  const description = optionDescription(body);
  return { ...optionType(body), ...(description && { description }) };
}

// Home Manager nests its options: `"domain" = {` and below it `key = mkNullableOption {`.
function home(files) {
  const found = {};
  for (const file of files) {
    let domain, depth;
    const lines = file.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const open = lines[i].match(DOMAIN_OPENING);
      if (open) {
        depth = open[1].length;
        domain = unquoted(open[2]);
        continue;
      }
      const option = domain && lines[i].match(OPTION);
      if (!option) continue;
      const [, indent, name, maker, rest] = option;
      // Only the direct attributes of the domain.
      if (indent.length !== depth + 2) continue;
      const schema =
        maker === 'mkNullableEnableOption' ? enableOption(rest, lines[i + 1]) : nullableOption(lines, i, indent);
      (found[domain] ||= {})[unquoted(name)] = schema;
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

// The tokens of a property list, one alternative each:
// `<dict/>`, `<array/>` (group 1); `<dict>`, `</array>` (2, 3); `<key>…</key>` and the other valued elements (4, 5);
// `<string/>` and the like (none); `<true/>`, `<false/>` (6).
const PLIST_TOKEN =
  /<(dict|array)\s*\/>|<(\/?)(dict|array)>|<(key|string|integer|real|date|data)>([\s\S]*?)<\/\4>|<(?:key|string|data)\s*\/>|<(true|false)\s*\/>/g;

// XML entities; `&amp;` last, so that `&amp;lt;` stays `&lt;`.
const decode = value =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

// The manifests are property lists; yq reads them as XML, so this reads the few elements needed instead.
function plist(xml) {
  const tokens = xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(PLIST_TOKEN);
  const root = [],
    stack = [{ value: root }];
  // Into the open array, or under the last key of the open dictionary.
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
    else if (tag === 'integer' || tag === 'real') add(Number(body));
    else if (tag) add(decode(body));
    else if (flag) add(flag === 'true');
    // An empty <string/> or <data/>; an empty <key/> names nothing.
    else if (!token.startsWith('<key')) add('');
  }
  return root[0];
}

// Before each `    system.defaults.…` of a module.
const OPTION_CHUNK = /^ {4}(?=system\.defaults\.)/m;
// `system.defaults.dock.tilesize = mkOption`: option group and key.
const DEFAULTS_OPTION = /^system\.defaults\.("[^"]+"|\w+)\.("[^"]+"|[\w-]+)\s*=\s*(?:lib\.)?mkOption/;
const APPLY_ATTRIBUTE = /^\s*apply\s*=/m;

// The group, key and schema of the option a chunk declares, or undefined.
function declared(chunk) {
  const option = chunk.match(DEFAULTS_OPTION);
  if (!option) return;
  const [group, key] = [option[1], option[2]].map(unquoted);
  const description = optionDescription(chunk);
  // `apply` rewrites the value before it is written, so the option's type is not the key's.
  const schema = APPLY_ATTRIBUTE.test(chunk) ? {} : optionType(chunk);
  return { group, key, schema: { ...schema, ...(description && { description }) } };
}

const domainSchema = () => ({ type: 'object', additionalProperties: true, properties: {} });

// `files` are the option modules, `writer` is defaults-write.nix.
function convert(files, writer) {
  const groups = domains(writer),
    properties = {};
  const chunks = files.flatMap(file => file.split(OPTION_CHUNK).slice(1));
  for (const { group, key, schema } of chunks.map(declared).filter(Boolean)) {
    if (!groups.has(group)) throw new Error(`Unknown defaults group: ${group}`);
    for (const domain of groups.get(group)) {
      properties[domain] ||= domainSchema();
      properties[domain].properties[key] = { ...schema };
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

// The Nix files of a directory, in the order the file system lists them.
function nixFiles(directory) {
  return fs
    .readdirSync(directory)
    .filter(file => file.endsWith('.nix'))
    .map(file => fs.readFileSync(path.join(directory, file), 'utf8'));
}

const keysOf = schema => Object.values(schema.properties).flatMap(domain => Object.values(domain.properties));

// nix-darwin's options of a checkout.
function nixDarwin(source) {
  const writer = fs.readFileSync(path.join(source, 'modules/system/defaults-write.nix'), 'utf8');
  const schema = convert(nixFiles(path.join(source, DEFAULTS)), writer);
  const count = keysOf(schema).length;
  if (count < 150) throw new Error(`Incomplete nix-darwin parse: ${count} keys`);
  return schema;
}

// Home Manager's options of a checkout.
function homeManager(manager) {
  const options = home(nixFiles(path.join(manager, DARWIN, 'user-defaults')));
  if (Object.keys(options).length < 3) throw new Error('Incomplete Home Manager parse');
  return options;
}

// Adds what the manifests of a checkout declare.
function addManifests(schema, manifests) {
  const files = fs
    .readdirSync(manifests, { recursive: true })
    .filter(file => file.endsWith('.plist'))
    .sort();
  let count = 0;
  for (const file of files) {
    const found = manifest(plist(fs.readFileSync(path.join(manifests, file), 'utf8')) || {});
    count += Object.keys(found).length;
    extend(schema, found);
  }
  if (count < 200) throw new Error(`Incomplete ProfileManifests read: ${count} manifests`);
}

// The licenses of the sources whose text is used, as [checkout, file].
const licenses = files => files.map(([directory, file]) => fs.readFileSync(path.join(directory, file), 'utf8'));

async function main(version, out = path.join(__dirname, '../../apple/macos')) {
  version ||= await newest();
  const date = version.slice(0, 10),
    nix = version.split('-').at(-1);
  // The other sources as they were on that day.
  const hm = (await commit(HOME, DARWIN, date)).sha;
  const community = (await commit(MANIFESTS, 'Manifests', date)).sha;
  const releases = await apple.releases();
  const endOfDay = Date.parse(`${date}T23:59:59Z`);
  const profile = releases.find(release => release.date <= endOfDay) || releases.at(-1);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'macos-'));
  try {
    const source = await checkout(work, REPOSITORY, nix);
    const schema = nixDarwin(source);
    const manager = await checkout(work, HOME, hm);
    extend(schema, homeManager(manager));
    const payloads = await checkout(work, 'apple/device-management', profile.sha);
    extend(schema, profiles(apple.profile(apple.documents(path.join(payloads, 'mdm/profiles')))));
    const manifests = path.join(await checkout(work, MANIFESTS, community), 'Manifests');
    addManifests(schema, manifests);
    const keys = keysOf(schema);
    const typedKeys = keys.filter(key => key.type).length;
    if (keys.length < 4000 || typedKeys < 3800) throw new Error(`Incomplete parse: ${keys.length} keys`);
    const texts = licenses([
      [source, 'LICENSE'],
      [manager, 'LICENSE'],
      [payloads, 'LICENSE.txt'],
    ]);
    emit(out, {
      schemas: { defaults: schema },
      license: texts.join('\n\n'),
      version,
      source: `https://github.com/${REPOSITORY}/tree/${nix}/${DEFAULTS}`,
      also: [
        `https://github.com/${HOME}/tree/${hm}/${DARWIN}`,
        `https://github.com/apple/device-management/tree/${profile.sha}/mdm/profiles`,
        `https://github.com/${MANIFESTS}/tree/${community}/Manifests`,
      ],
    });
    const described = keys.filter(k => k.description).length;
    console.log(
      `macos ${version}: ${Object.keys(schema.properties).length} domains, ${keys.length} keys, ${typedKeys} typed, ${described} described`,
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
