// Apple publishes YAML schemas of configuration profiles and declarative management (apple/device-management), and the
// source of the launchd.plist(5) manual. Schemas describe the JSON view of a property list. Needs `tar`.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isAlias, isMap, isSeq, parseDocument } = require('yaml');
const { DIALECT, emit } = require('../../lib/emit.ts');
const { download, github, save } = require('../../lib/upstream.ts');

const REPOSITORY = 'apple/device-management';
// The newest open-source launchd; later macOS releases add keys it does not list, so unknown keys are allowed.
const LAUNCHD =
  'https://raw.githubusercontent.com/apple-oss-distributions/launchd/launchd-842.92.1/man/launchd.plist.5';

const TYPES = {
  '<string>': { type: 'string' },
  '<integer>': { type: 'integer' },
  '<real>': { type: 'number' },
  '<boolean>': { type: 'boolean' },
  '<date>': { type: 'string' },
  '<data>': { type: 'string', contentEncoding: 'base64' },
  '<array>': { type: 'array' },
  '<dictionary>': { type: 'object' },
  '<any>': {},
};

// Deprecation or removal is stated per operating system.
function gone(supported = {}) {
  return Object.entries(supported).flatMap(([name, os_]) =>
    ['deprecated', 'removed'].filter(state => os_?.[state]).map(state => `${state} in ${name} ${os_[state]}`),
  );
}

function value(key) {
  if (!(key.type in TYPES)) throw new Error(`Unknown type ${key.type} of ${key.key}`);
  const out = { ...TYPES[key.type] };
  const subkeys = key.subkeys || [];
  if (out.type === 'array' && subkeys.length) out.items = value(subkeys[0]);
  if (out.type === 'object' && subkeys.length) Object.assign(out, members(subkeys));
  if (key.rangelist) out.enum = key.rangelist;
  if (key.range?.min !== undefined) out.minimum = key.range.min;
  if (key.range?.max !== undefined) out.maximum = key.range.max;
  if (key.default !== undefined) out.default = key.default;
  if (key.title) out.title = key.title;
  const notes = gone(key.supportedOS);
  const description = [key.content?.trim(), notes.length && `Apple: ${notes.join(', ')}.`].filter(Boolean).join('\n\n');
  if (description) out.description = description;
  if (notes.length) out.deprecated = true;
  return out;
}

// The members of a dictionary. A key spelled ANY… stands for every other name.
function members(keys) {
  const named = keys.filter(key => !/^ANY\b|^ANY[_ ]/.test(key.key));
  const any = keys.find(key => !named.includes(key));
  const required = named.filter(key => key.presence === 'required').map(key => key.key);
  return {
    properties: Object.fromEntries(named.map(key => [key.key, value(key)])),
    ...(required.length && { required }),
    ...(any && { additionalProperties: value(any) }),
  };
}

// Several files may describe one type: their keys add up, and only what all of them require is required.
function byType(documents, field) {
  const found = new Map();
  for (const document of documents) {
    const type = document.payload?.[field];
    if (!type) continue;
    const part = members(document.payloadkeys || []);
    const known = found.get(type);
    if (!known)
      found.set(type, {
        ...part,
        title: document.title,
        description: document.description,
        notes: gone(document.payload.supportedOS),
      });
    else {
      Object.assign(known.properties, part.properties);
      known.required = (known.required || []).filter(key => part.required?.includes(key));
    }
  }
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1));
}

const when = (key, type, then) => ({ if: { properties: { [key]: { const: type } }, required: [key] }, then });
const names = (types, description) => ({ anyOf: [{ enum: types }, { type: 'string' }], description });
const body = ({ properties, required }) => ({ properties, ...(required?.length && { required }) });

function profile(documents) {
  const one = name => {
    const found = documents.find(document => document.payload?.payloadtype === name);
    if (!found) throw new Error(`No ${name} in mdm/profiles`);
    return members(found.payloadkeys);
  };
  const top = one('TopLevel'),
    common = one('CommonPayloadKeys');
  const types = byType(
    documents.filter(d => !['TopLevel', 'CommonPayloadKeys'].includes(d.payload?.payloadtype)),
    'payloadtype',
  );
  common.properties.PayloadType = names(
    types.map(([type]) => type),
    common.properties.PayloadType?.description,
  );
  top.properties.PayloadContent = {
    ...top.properties.PayloadContent,
    type: 'array',
    items: {
      type: 'object',
      ...common,
      allOf: types.map(([type, keys]) =>
        when('PayloadType', type, {
          title: keys.title,
          description: keys.description,
          ...body(keys),
          ...(keys.notes.length && { deprecated: true }),
        }),
      ),
    },
  };
  return { $schema: DIALECT, title: '*.mobileconfig', type: 'object', ...top };
}

function declarations(documents) {
  const base = documents.find(document => document.payload?.declarationtype === 'any');
  if (!base) throw new Error('No declarationbase');
  const common = members(base.payloadkeys);
  const types = byType(
    documents.filter(d => d !== base),
    'declarationtype',
  );
  common.properties.Type = names(
    types.map(([type]) => type),
    common.properties.Type?.description,
  );
  return {
    $schema: DIALECT,
    title: 'Declaration',
    type: 'object',
    ...common,
    allOf: types.map(([type, keys]) =>
      when('Type', type, {
        title: keys.title,
        description: keys.description,
        properties: { Payload: { type: 'object', ...body(keys) } },
      }),
    ),
  };
}

// A macro line of the manual, its dot gone, as text.
const macroText = line =>
  line
    // `Xr ssh 1` is ssh(1).
    .replace(/\bXr (\S+) (\d)/g, '$1($2)')
    // A bare `Nm` is the name of the program.
    .replace(/^Nm\b|\bNm\b/, 'launchd')
    // A macro name on its own is dropped, its arguments are the text.
    .replace(/(^| )(It|Sy|Li|Ar|Pa|Ev|Cm|Em|Va|Dv|Fl|Ic|Sx|Nm)(?= |$)/g, '')
    // Punctuation is its own argument.
    .replace(/ ([.,;:)])(?= |$)/g, '$1')
    .trim();

// Lines of mdoc as one line of plain text.
const roff = text =>
  text
    // The zero-width `\&`, the minus `\-` and font changes such as `\fB`.
    .replace(/\\&/g, '')
    .replace(/\\-/g, '-')
    .replace(/\\f[BIRP]/g, '')
    .split('\n')
    // Macros that only lay out the page.
    .filter(line => !/^\.(Pp|sp|Bd|Ed|Bl|El)\b/.test(line))
    .map(line => (line.startsWith('.') ? macroText(line.slice(1)) : line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

// `.It Sy Key <type>`
const LAUNCHD_ITEM = /^\.It Sy (\S+) <(.+)>\s*$/;

// The keys of the manual as a tree of { key, type, lines, children }.
function launchdItems(manual) {
  const root = [],
    // The list each open `.Bl` adds to.
    stack = [root];
  // The item the following lines describe.
  let last;
  for (const line of manual.split('\n')) {
    const item = line.match(LAUNCHD_ITEM);
    if (item) {
      last = { key: item[1], type: item[2], lines: [], children: [] };
      stack.at(-1).push(last);
    } else if (line.startsWith('.Bl')) stack.push(last ? last.children : root);
    else if (line.startsWith('.El')) {
      stack.pop();
      last = undefined;
    } else if (line.startsWith('.Sh ')) last = undefined;
    else last?.lines.push(line);
  }
  return root;
}

const many = schema => ({ anyOf: [schema, { type: 'array', items: schema }] });
const scalar = name => ({ type: { string: 'string', boolean: 'boolean', integer: 'integer' }[name] });

// The schema of a type as the manual words it; `dictionary` is that of the item's own dictionary.
function launchdType(type, dictionary) {
  const single = type.match(/^(string|boolean|integer)$/);
  if (single) return scalar(single[1]);
  const list = type.match(/^array of (string|integer)s$/);
  if (list) return { type: 'array', items: scalar(list[1]) };
  const map = type.match(/^dictionary of (string|boolean|integer)s$/);
  if (map) return { type: 'object', additionalProperties: scalar(map[1]) };
  if (/^boolean or /.test(type)) return { anyOf: [{ type: 'boolean' }, dictionary] };
  if (/^dictionary of integers or array/.test(type)) return many(dictionary);
  if (/^dictionary of booleans or/.test(type))
    return { type: 'object', additionalProperties: { anyOf: [{ type: 'boolean' }, dictionary] } };
  if (/^dictionary of dictionaries/.test(type)) return { type: 'object', additionalProperties: many(dictionary) };
  if (/^dictionary/.test(type)) return dictionary;
  throw new Error(`Unknown launchd type: ${type}`);
}

const launchdProperties = items => Object.fromEntries(items.map(item => [item.key, launchdProperty(item)]));

function launchdProperty({ type, lines, children }) {
  const dictionary = children.length ? { type: 'object', properties: launchdProperties(children) } : { type: 'object' };
  const schema = launchdType(type, dictionary);
  const description = roff(lines.join('\n'));
  return { ...schema, ...(description && { description }) };
}

// Two keys may share the list that follows the second one.
const SHARED_LISTS = [
  ['SoftResourceLimits', 'HardResourceLimits'],
  ['HardResourceLimits', 'SoftResourceLimits'],
];

// `.It Sy Key <type>` items, a nested list holding the members of the item above it.
function launchd(manual) {
  const root = launchdItems(manual);
  for (const [first, second] of SHARED_LISTS) {
    const a = root.find(item => item.key === first),
      b = root.find(item => item.key === second);
    if (a && b && !a.children.length) a.children = b.children;
  }
  return {
    $schema: DIALECT,
    title: 'launchd.plist',
    type: 'object',
    required: ['Label'],
    properties: launchdProperties(root),
  };
}

// Upstream releases are commits on the `release` branch titled `Release-vX.Y`.
async function releases() {
  const commits = await github(`${REPOSITORY}/commits?sha=release&per_page=100`);
  const found = commits.flatMap(({ sha, commit }) => {
    const version = commit.message.match(/^Release-(v\d+(?:\.\d+)+)/)?.[1];
    return version ? [{ version, sha, date: Date.parse(commit.committer.date) }] : [];
  });
  if (!found.length) throw new Error(`No release commit in ${REPOSITORY}`);
  return found;
}

async function recent(since) {
  const all = await releases();
  const found = all.filter(release => release.date >= since);
  return (found.length ? found : all.slice(0, 1)).map(({ version }) => ({ version, prerelease: false }));
}

// The value of a YAML node with every alias replaced by a copy of what it names, as yq's `explode` does it. Apple's
// profiles describe recursive structures (an icon holds pages, pages hold icons) with aliases that refer back to an
// enclosing anchor. Reading in order, an alias to a finished anchor is a copy of its value; an alias inside the anchor
// it names is expanded once more, and a second one inside that is an empty collection. `<<` merge keys are not used
// upstream and not supported.
function expand(root, document) {
  const finished = new Map();
  const open = new Map();
  function value(node) {
    if (isAlias(node)) {
      const target = node.resolve(document);
      const name = node.source;
      if (finished.has(name)) return structuredClone(finished.get(name));
      if ((open.get(name) ?? 0) >= 2) return isSeq(target) ? [] : {};
      return value(target);
    }
    const name = node?.anchor;
    if (name) open.set(name, (open.get(name) ?? 0) + 1);
    const result = content(node);
    if (name) {
      open.set(name, open.get(name) - 1);
      finished.set(name, result);
    }
    return result;
  }
  function content(node) {
    if (isSeq(node)) return node.items.map(value);
    if (!isMap(node)) return node?.value ?? null;
    return Object.fromEntries(
      node.items.map(pair => {
        if (pair.key.value === '<<') throw new Error('Merge keys are not supported');
        return [pair.key.value, value(pair.value)];
      }),
    );
  }
  return value(root);
}

// Every YAML file under `directory`, aliases expanded.
function documents(directory) {
  return fs
    .readdirSync(directory, { recursive: true })
    .filter(file => file.endsWith('.yaml'))
    .sort()
    .map(file => {
      const document = parseDocument(fs.readFileSync(path.join(directory, file), 'utf8'));
      if (document.errors.length) throw document.errors[0];
      return expand(document.contents, document);
    });
}

async function main(version, out = path.join(__dirname, '../../apple/profiles')) {
  const all = await releases();
  const release = version ? all.find(release => release.version === version) : all[0];
  if (!release) throw new Error(`No release ${version} in ${REPOSITORY}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'apple-'));
  try {
    const archive = path.join(work, 'source.tar.gz'),
      source = path.join(work, 'source');
    await save(`https://codeload.github.com/${REPOSITORY}/tar.gz/${release.sha}`, archive);
    fs.mkdirSync(source);
    execFileSync('tar', ['-xzf', archive, '-C', source, '--strip-components=1']);
    const schemas = {
      mobileconfig: profile(documents(path.join(source, 'mdm/profiles'))),
      declaration: declarations(documents(path.join(source, 'declarative/declarations'))),
      launchd: launchd(await download(LAUNCHD)),
    };
    const payloads = schemas.mobileconfig.properties.PayloadContent.items.allOf.length;
    const declared = schemas.declaration.allOf.length;
    const jobs = Object.keys(schemas.launchd.properties).length;
    if (payloads < 80 || declared < 30 || jobs < 40)
      throw new Error(`Incomplete parse: ${payloads} payloads, ${declared} declarations, ${jobs} launchd keys`);
    emit(out, {
      schemas,
      license: await download(`https://raw.githubusercontent.com/${REPOSITORY}/${release.sha}/LICENSE.txt`),
      version: release.version,
      source: `https://github.com/${REPOSITORY}/tree/${release.sha}`,
      launchd: LAUNCHD,
    });
    console.log(
      `apple ${release.version}: ${payloads} payload types, ${declared} declaration types, ${jobs} launchd keys`,
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
module.exports = { releases, documents, main, recent, profile, declarations, launchd };
if (require.main === module)
  main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
