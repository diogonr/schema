// Apple publishes no schema of the `defaults` domains. Four sources declare some of their keys, and are read statically,
// the first to name a key winning: nix-darwin's `system.defaults` options, Home Manager's `targets.darwin` options and
// Apple's configuration profile payloads, whose types name the domains they manage, and ProfileManifests. That last one
// states no license, so only its domain, key and type facts are taken, none of its text. { domain: { key: value } }.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, emit } = require('../../lib/emit.ts');
const { github, save } = require('../../lib/upstream.ts');
const apple = require('./profiles.cjs');
const { parse: parseXml } = require('../../lib/xml.ts');
const { parse, matches, string } = require('../../lib/source.ts');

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

// The name of an attribute: `dock`, `"com.apple.dock"`.
const attribute = node => (node.type === 'identifier' ? node.text : string(node));
// The names of an attribute path: `system.defaults.dock` as ['system', 'defaults', 'dock'].
const attributes = attrpath => attrpath.childrenForFieldName('attr').map(attribute);

// A variable or a selection from one as a dotted name, `lib.types.nullOr`; undefined for any other expression.
function dotted(node) {
  if (node?.type === 'variable_expression') return node.text;
  if (node?.type !== 'select_expression' || node.childForFieldName('default')) return;
  const base = dotted(node.childForFieldName('expression'));
  return base && [base, ...attributes(node.childForFieldName('attrpath'))].join('.');
}

// A function application `f a b` as the function and its arguments.
function applied(node) {
  const values = [];
  while (node.type === 'apply_expression') {
    values.unshift(node.childForFieldName('argument'));
    node = node.childForFieldName('function');
  }
  return { name: dotted(node), values };
}

// Each binding of an attribute set by its name, a path of one attribute.
function bindings(attrset) {
  const found = new Map();
  for (const set of attrset.namedChildren.filter(child => child.type === 'binding_set'))
    for (const binding of set.childrenForFieldName('binding').filter(child => child.type === 'binding')) {
      const names = attributes(binding.childForFieldName('attrpath'));
      if (names.length === 1) found.set(names[0], binding.childForFieldName('expression'));
    }
  return found;
}

// The whole attribute path of a binding, through the attribute sets it is nested in: `options = { a.b = …; }` as
// ['options', 'a', 'b'].
function bindingPath(binding) {
  const names = attributes(binding.childForFieldName('attrpath'));
  const set = binding.parent?.parent;
  if (set?.type === 'attrset_expression' && set.parent?.type === 'binding')
    return [...bindingPath(set.parent), ...names];
  return names;
}

// `system.defaults.dock.tilesize = mkOption { … }` and the like: the whole path, maker and argument of each option
// declared with one of `makers`.
const DECLARATION = '(binding expression: (apply_expression function: (_) @maker argument: (_) @options)) @binding';
function declarations(root, makers) {
  return matches(root, DECLARATION)
    .filter(({ maker }) => makers.includes(dotted(maker)?.replace(/^lib\./, '')))
    .map(({ binding, maker, options }) => ({
      path: bindingPath(binding),
      maker: dotted(maker).replace(/^lib\./, ''),
      options,
    }));
}

// `userDefaultsToList "com.apple.dock" cfg.dock` or `defaultsToList "…" cfg."com.apple.x"`: domain and option group.
const WRITE = `(apply_expression
  function: (apply_expression
    function: (variable_expression) @writer
    argument: (string_expression) @domain)
  argument: (_) @group)`;
const WRITERS = ['defaultsToList', 'userDefaultsToList'];

// The option group a writer's argument holds: `cfg.dock`, or a variable bound to an expression of it, such as the
// dock's `dockFiltered = builtins.removeAttrs cfg.dock [ … ]`.
function group(node, root) {
  const name = dotted(node);
  if (name?.startsWith('cfg.')) return attribute(node.childForFieldName('attrpath').namedChild(0));
  if (node.type !== 'variable_expression') return;
  const binding = matches(root, '(binding attrpath: (attrpath) @path expression: (_) @value)').find(
    ({ path }) => attributes(path).join('.') === name,
  );
  const selection =
    binding &&
    matches(binding.value, '(select_expression) @selection').find(({ selection }) =>
      dotted(selection)?.startsWith('cfg.'),
    )?.selection;
  return selection && group(selection, root);
}

// Option group to the domains `defaults-write.nix` writes it to.
async function domains(writer) {
  const root = await parse('nix', writer);
  const found = new Map();
  for (const { writer: name, domain: target, group: argument } of matches(root, WRITE)) {
    const options = WRITERS.includes(name.text) && group(argument, root);
    if (!options) continue;
    // `-g` is the global domain; a path such as `/Library/Preferences/com.apple.x` ends in the domain.
    const written = string(target);
    const domain = written === '-g' ? 'NSGlobalDomain' : written.split('/').at(-1);
    found.set(options, [...(found.get(options) || []), domain]);
  }
  return found;
}

// `lib.mdDoc ''…''` and `literalMD "…"` mark a string as Markdown, which it is either way.
const MARKDOWN = /^(?:lib\.)?(?:mdDoc|literalMD)$/;

// The text of a `''…''` or `"…"` string node, without its common indentation.
function text(node) {
  if (node?.type === 'apply_expression' && MARKDOWN.test(dotted(node.childForFieldName('function'))))
    return text(node.childForFieldName('argument'));
  if (node?.type === 'parenthesized_expression') return text(node.childForFieldName('expression'));
  if (node?.type === 'string_expression')
    return node.text.slice(1, -1).replace(/\\n/g, '\n').replace(/\\(.)/g, '$1').trim();
  if (node?.type !== 'indented_string_expression') return;
  const lines = node.text.slice(2, -2).replaceAll("''${", '${').split('\n');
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
// `types.bool` or `lib.types.bool` as `bool`.
const typeName = node => dotted(node)?.replace(/^(?:lib\.)?types\./, '');

// A whole number or string literal of an option type, `16` or `"left"`; undefined for anything else.
function literal(node) {
  if (node.type === 'string_expression') return string(node);
  if (node.type === 'integer_expression') return Number(node.text);
  if (node.type === 'unary_expression' && node.text.startsWith('-')) {
    const value = literal(node.childForFieldName('argument'));
    return typeof value === 'number' ? -value : undefined;
  }
}

// The schema of a Nix option type, {} where it is not a plain value.
function typed(node) {
  if (!node) return {};
  if (node.type === 'parenthesized_expression') return typed(node.childForFieldName('expression'));
  // `with types; bool`
  if (node.type === 'with_expression') return typed(node.childForFieldName('body'));
  const name = typeName(node);
  if (name && Object.hasOwn(NIX_TYPES, name)) return { ...NIX_TYPES[name] };
  const { name: maker, values } = applied(node);
  const made = maker?.replace(/^(?:lib\.)?types\./, '');
  // `types.nullOr (types.ints.between 16 128)`: null is what an unset option is, not a value of the key.
  if (made === 'nullOr' && values.length === 1) return typed(values[0]);
  if (made === 'ints.between' && values.length === 2) {
    const [minimum, maximum] = values.map(literal);
    if (typeof minimum === 'number' && typeof maximum === 'number') return { type: 'integer', minimum, maximum };
  }
  // `enum [ "left" "right" ]` or `enum [ 0 1 2 ]`
  if (made === 'enum' && values.length === 1 && values[0].type === 'list_expression') {
    const choices = values[0]
      .childrenForFieldName('element')
      .map(literal)
      .filter(value => value !== undefined);
    return { type: typeof choices[0] === 'number' ? 'integer' : 'string', enum: choices };
  }
  return {};
}

// The type and description of an option's `{ type = …; description = …; }`.
function described(options) {
  const description = text(options.get('description'));
  return { ...typed(options.get('type')), ...(description && { description }) };
}

// Home Manager declares `"domain" = { key = mkNullableOption { … }; }` or `"domain".key = …` under `options`, through
// two helpers of its own: mkNullableOption, whose type the helper makes nullable, and mkNullableEnableOption, whose
// argument names what a boolean enables.
async function home(files) {
  const found = {};
  for (const file of files) {
    const root = await parse('nix', file);
    for (const { path, maker, options } of declarations(root, ['mkNullableOption', 'mkNullableEnableOption'])) {
      // Only the direct attributes of a domain.
      if (path.length !== 3 || path[0] !== 'options') continue;
      const [, domain, key] = path;
      let schema;
      if (maker === 'mkNullableEnableOption') {
        const what = text(options);
        schema = { type: 'boolean', ...(what && { description: `Whether to enable ${what}.` }) };
      } else if (options.type === 'attrset_expression') schema = described(bindings(options));
      else continue;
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

// The value of a property list element: `<dict>` holds `<key>` and value pairs, `<array>` values; `<string/>` and
// the like are empty text.
function value(element) {
  const children = element.children.filter(child => typeof child !== 'string');
  switch (element.name) {
    case 'dict': {
      const out = {};
      for (let i = 0; i + 1 < children.length; i += 2) out[children[i].text] = value(children[i + 1]);
      return out;
    }
    case 'array':
      return children.map(value);
    case 'integer':
    case 'real':
      return Number(element.text);
    case 'true':
    case 'false':
      return element.name === 'true';
    default:
      return element.text;
  }
}

// The manifests are property lists: the value inside `<plist>`.
function plist(xml) {
  const root = parseXml(xml);
  const top = root.name === 'plist' ? root.children.find(child => typeof child !== 'string') : root;
  return top && value(top);
}

// `system.defaults.dock.tilesize = mkOption { … }`: option group, key and schema of each option of a module.
async function declared(file) {
  const root = await parse('nix', file);
  return declarations(root, ['mkOption'])
    .map(({ path, options }) => ({ path: path[0] === 'options' ? path.slice(1) : path, options }))
    .filter(
      ({ path, options }) =>
        path.length === 4 && path[0] === 'system' && path[1] === 'defaults' && options.type === 'attrset_expression',
    )
    .map(({ path: [, , group, key], options }) => {
      const attributes = bindings(options);
      // `apply` rewrites the value before it is written, so the option's type is not the key's.
      const { description, ...schema } = described(attributes);
      return {
        group,
        key,
        schema: { ...(attributes.has('apply') ? {} : schema), ...(description && { description }) },
      };
    });
}

const domainSchema = () => ({ type: 'object', additionalProperties: true, properties: {} });

// `files` are the option modules, `writer` is defaults-write.nix.
async function convert(files, writer) {
  const groups = await domains(writer),
    properties = {};
  const options = (await Promise.all(files.map(declared))).flat();
  for (const { group, key, schema } of options) {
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
async function nixDarwin(source) {
  const writer = fs.readFileSync(path.join(source, 'modules/system/defaults-write.nix'), 'utf8');
  const schema = await convert(nixFiles(path.join(source, DEFAULTS)), writer);
  const count = keysOf(schema).length;
  if (count < 150) throw new Error(`Incomplete nix-darwin parse: ${count} keys`);
  return schema;
}

// Home Manager's options of a checkout.
async function homeManager(manager) {
  const options = await home(nixFiles(path.join(manager, DARWIN, 'user-defaults')));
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
    const schema = await nixDarwin(source);
    const manager = await checkout(work, HOME, hm);
    extend(schema, await homeManager(manager));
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
