// git publishes no schema of its configuration. Documentation/config/*.adoc describes every variable, and git's C source
// says how each value is read: `x-origin` is `source` where a key was found there. The pager Delta keeps its options in
// git config too; its source declares them.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, emit } = require('../lib/emit.ts');
const { download, github, record } = require('../lib/upstream.ts');
const { newestTag } = require('../lib/versions.ts');
const { parse, matches, match, string } = require('../lib/source.ts');
const { read: readSource, schemaOf } = require('./git/source.cjs');

const REPOSITORY = 'git/git';
const DELTA = 'dandavison/delta';
// `v2.47.0` or `v2.48.0-rc1`.
const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-rc(\d+))?$/;

// [major, minor, patch, candidate]; a final release sorts after its candidates.
function versionKey(version) {
  const [, major, minor, patch, candidate] = version.match(TAG);
  return [+major, +minor, +patch, candidate === undefined ? Infinity : +candidate];
}

function compare(a, b) {
  const x = versionKey(a);
  const y = versionKey(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// `ifdef::git-add[]` opens a block that is only for that manual page.
const PAGE_BLOCK = /^ifdef::.*\[\]$/;
// Inside one, `ifndef::git-add[]` nests as well.
const NESTED_BLOCK = /^ifn?def::.*\[\]$/;

// The lines that are for every page, `+` continuations as blank lines, without their indentation.
function commonLines(lines) {
  const out = [];
  let skip = 0;
  for (const line of lines) {
    if (PAGE_BLOCK.test(line) || (skip && NESTED_BLOCK.test(line))) skip++;
    else if (/^endif::/.test(line)) skip = Math.max(0, skip - 1);
    else if (!skip && !/^(ifndef|include)::/.test(line) && line !== '--')
      out.push(line === '+' ? '' : line.replace(/^\t/, ''));
  }
  return out;
}

// The text of an entry without AsciiDoc markup.
function prose(lines) {
  return (
    commonLines(lines)
      .join('\n')
      .replaceAll('{litdd}', '--')
      // `linkgit:git-add[1]` is git-add(1).
      .replace(/linkgit:([\w.-]+)\[(\d)\]/g, '$1($2)')
      // `_<name>_` is an emphasised placeholder.
      .replace(/_(<[^>\n]+>)_/g, '$1')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

// A leading note such as `(Windows only)` or `[DEPRECATED]`.
const LEADING_NOTE = /^(\([^)]*\)|\[[^\]]*\]) /;
// "A boolean …", "If this boolean …", "positive integer …", but not "boolean or …" or "boolean value, or …".
const STATED_TYPE = /^(?:(?:A|An|This|If this) )?(?:positive )?(boolean|integer)\b(?!(?: value)?,? or\b)/i;
// A quoted word that a boolean also takes, such as `auto`.
const BOOLEAN_WORD = /[`"'](auto|always|never|whenAble)[`"']/;

// Only a type the first words of the text name, and not when they also allow something else.
function stated(description) {
  const start = description.replace(/\s+/g, ' ').replace(LEADING_NOTE, '');
  const type = start.match(STATED_TYPE)?.[1].toLowerCase();
  // Some booleans also take words.
  return type === 'boolean' && BOOLEAN_WORD.test(description) ? ['boolean', 'string'] : type;
}

// A variable's term, such as `core.bare::`, `branch.<name>.remote::` or `` `a.b` (deprecated):: ``. Group 2 is the key.
const TERM = /^(`?)([A-Za-z][\w-]*\.[^\s`]+?)\1( \(deprecated\))?::$/;
// Names listed under a `section.*` term: indented and ending in `::`, or ending in `:::`.
const INDENTED_NAME = /^\t([A-Za-z][\w-]*)::$/;
const COLON_NAME = /^([A-Za-z][\w-]*):::$/;
// The key `advice.*`, which introduces a list; group 1 is the section.
const SECTION_LIST = /^([\w-]+)\.\*$/;

// `section.name` entries, sub-lists such as `advice.*` included: [{ key, description }].
function read(text) {
  const entries = [];
  // The keys that share the text being collected, and the section whose names are listed below it.
  let terms = [],
    body = [],
    parent;
  const flush = () => {
    if (terms.length) {
      const description = prose(body);
      for (const key of terms) entries.push({ key, description });
    }
    terms = [];
    body = [];
  };
  for (const line of text.split('\n').map(line => line.trimEnd())) {
    const top = line.match(TERM);
    // `advice.*` lists its names indented, `extensions.*` with a third colon.
    const sub = parent && (line.match(INDENTED_NAME) || line.match(COLON_NAME));
    if (top || sub) {
      // Terms with no text between them share the text that follows.
      if (body.some(line => line)) flush();
      if (top) parent = top[2].match(SECTION_LIST)?.[1];
      terms.push(top ? top[2] : `${parent}.${sub[1]}`);
    } else if (terms.length) body.push(line);
  }
  flush();
  return entries;
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A part of a key that the user names: `<name>` or `*`.
const PLACEHOLDER = /<[^>]*>|\*/;
const EVERY_PLACEHOLDER = new RegExp(PLACEHOLDER, 'g');

// `branch.<name>.remote` as `^branch\..+\.remote$`.
const keyPattern = key => `^${key.split(EVERY_PLACEHOLDER).map(escape).join('.+')}$`;
// A key that a pattern built by keyPattern matches: `branch.x.remote`.
const sampleKey = pattern => pattern.slice(1, -1).replace(/\\/g, '').replaceAll('.+', 'x');

// The sections whose names are written out as keys of their own.
function listedSections(entries) {
  const written = entries.map(({ key }) => key).filter(key => !/[<*]/.test(key));
  return new Set(written.map(key => key.split('.')[0]));
}

// What a schema says about values.
const CONSTRAINTS = ['type', 'enum', 'pattern', 'minimum', 'maximum'];
const constraints = schema => JSON.stringify(CONSTRAINTS.map(name => schema[name]));
const unconstrain = schema => {
  for (const name of CONSTRAINTS) delete schema[name];
};

// A pattern also applies to the plain keys it matches, so it may not contradict them.
function dropContradictingTypes(properties, patternProperties) {
  for (const [pattern, schema] of Object.entries(patternProperties)) {
    const expression = new RegExp(pattern);
    const otherPatterns = Object.entries(patternProperties)
      .filter(([other]) => other !== pattern)
      .map(([other, s]) => [sampleKey(other), s]);
    const others = [...Object.entries(properties), ...otherPatterns];
    if (
      schema.type &&
      others.some(([key, other]) => expression.test(key) && constraints(other) !== constraints(schema))
    )
      unconstrain(schema);
  }
}

// Types of named aliases and diff drivers, whose text does not open by naming one.
const NAMED_TYPES = {
  'alias.*': 'string',
  'alias.*.command': 'string',
  'diff.<driver>.binary': 'boolean',
  'diff.<driver>.cachetextconv': 'boolean',
  'diff.<driver>.command': 'string',
  'diff.<driver>.textconv': 'string',
  'diff.<driver>.wordRegex': 'string',
  'diff.<driver>.xfuncname': 'string',
  'diff.<driver>.algorithm': 'string',
};
// gitattributes(5), not the configuration documents, names a driver's own algorithm.
const DRIVER_ALGORITHM = `diff.<driver>.algorithm::
	The diff algorithm of a diff driver. See gitattributes(5).
`;

// Where the source reads `key`, a documented one with `*` for the parts the user names: under its own name, else under a
// prefix that takes any name, else under the names the source spells out.
function lookup(key, source) {
  const name = key.toLowerCase().replace(EVERY_PLACEHOLDER, '*');
  if (source.has(name)) return [source.get(name)];
  const matching = (pattern, candidate) =>
    new RegExp(`^${pattern.split('*').map(escape).join('[^.]+')}$`).test(candidate);
  const general = [...source].filter(([other]) => other.includes('*') && matching(other, name));
  if (general.length) return general.map(([, entry]) => entry);
  return name.includes('*') ? [...source].filter(([other]) => matching(name, other)).map(([, entry]) => entry) : [];
}

// git stores these as text and reads them later: numbers that another command parses, and a word list in which `false`
// is one. "string" would refuse what a writer may well put there, so they stay untyped.
const READ_LATER = new Set(
  [
    'apply.ignoreWhitespace',
    'repack.cruftDepth',
    'repack.cruftThreads',
    'repack.cruftWindow',
    'repack.cruftWindowMemory',
  ].map(key => key.toLowerCase()),
);

// The type the source gives a key, unless all it says is "text" and the documentation says more.
function typed(key, source, documented) {
  const found = lookup(key, source).map(schemaOf);
  const strong = found.filter(entry => entry.strong);
  const chosen = strong.length ? strong : documented || READ_LATER.has(key.toLowerCase()) ? [] : found;
  if (!chosen.length) return { ...(documented && { type: documented }) };
  // Names that are read differently share nothing.
  return chosen.every(entry => constraints(entry.schema) === constraints(chosen[0].schema)) ? chosen[0].schema : {};
}

// `bool`, `usize` and so on as JSON types. git writes every value as text, so a number held in a string may be either.
// `settings` are those of the field's `#[arg(…)]`.
function deltaType(type, settings, field) {
  const bare =
    type.type === 'generic_type' && type.childForFieldName('type').text === 'Option'
      ? type.childForFieldName('type_arguments').namedChild(0).text
      : type.text;
  if (bare === 'bool') return 'boolean';
  if (bare === 'usize') return 'integer';
  if (bare === 'f64') return 'number';
  // `side-by-side` takes a switch, `hunk` or a width.
  if (bare === 'SideBySide') return ['boolean', 'integer', 'string'];
  if (bare !== 'String') throw new Error(`Unknown type of Delta's ${field}: ${type.text}`);
  const preset = settings.get('default_value')?.match(/^\d+(\.\d+)?$/);
  if (preset) return [preset[1] ? 'number' : 'integer', 'string'];
  return settings.get('value_name') === 'N' ? ['integer', 'string'] : 'string';
}

// `set_options!([a, b, …], …)`: the fields it sets from git config.
const SET_OPTIONS = `(macro_invocation macro: (identifier) @macro (#eq? @macro "set_options")
  (token_tree . (token_tree) @fields))`;
// `pub struct Opt { … }`: the fields of the command line.
const OPT = '(struct_item name: (type_identifier) @name (#eq? @name "Opt") body: (field_declaration_list) @fields)';

// The `name = "value"` settings of attributes such as `#[arg(long = "tabs", value_name = "N")]`; the first of a name.
function attributeSettings(attributes) {
  const settings = new Map();
  for (const attribute of attributes) {
    for (const { arguments: list } of matches(attribute, '(attribute arguments: (token_tree) @arguments)')) {
      for (const token of list.namedChildren) {
        const value = token.nextSibling?.text === '=' && token.nextSibling.nextSibling;
        if (token.type === 'identifier' && value?.type === 'string_literal' && !settings.has(token.text))
          settings.set(token.text, string(value));
      }
    }
  }
  return settings;
}

// The options Delta reads from git config, as { name: schema }: the fields `set_options!` lists in options/set.rs, and
// the builtin features that have a flag, each named and typed by its declaration in cli.rs.
async function deltaOptions(cli, set) {
  const listed = matches(await parse('rust', set), SET_OPTIONS).flatMap(({ fields }) =>
    fields.namedChildren.filter(token => token.type === 'identifier').map(token => token.text),
  );
  const read = new Set([...listed, 'features', 'diff_highlight', 'diff_so_fancy']);
  const options = {};
  // The attributes and documentation that come before a field are its own.
  let attributes = [],
    docs = [];
  for (const item of match(await parse('rust', cli), OPT)?.fields.namedChildren ?? []) {
    if (item.type === 'attribute_item') attributes.push(item);
    else if (item.type === 'line_comment' && item.childForFieldName('doc')) {
      docs.push(item.childForFieldName('doc').text.replace(/\n$/, '').replace(/^ /, ''));
    } else if (item.type === 'field_declaration') {
      const field = item.childForFieldName('name').text;
      const settings = attributeSettings(attributes);
      const description = docs.join('\n').split('\n\n')[0].trim();
      attributes = [];
      docs = [];
      if (!read.delete(field)) continue;
      const name = settings.get('long');
      if (!name) throw new Error(`No name of Delta's ${field}`);
      options[name] = {
        type: deltaType(item.childForFieldName('type'), settings, field),
        ...(description && { description }),
      };
    }
  }
  if (read.size) throw new Error(`Delta options without a declaration: ${[...read].join(', ')}`);
  return options;
}

const undocumented = ({ description, ...schema }) => schema;

// What the nested view adds for names the user chooses: `alias.<name>`, `diff.<driver>.*` and Delta's own features,
// `delta.<feature>.*`. Only the alias has a type of its own; elsewhere a plain value under another spelling passes.
function nesting({ properties, patternProperties }) {
  const members = (section, pattern) =>
    Object.fromEntries(
      Object.entries(patternProperties).flatMap(([key, schema]) => {
        const name = key.match(pattern)?.[1];
        return name && key.startsWith(`^${section}\\.`) ? [[name, schema]] : [];
      }),
    );
  const command = patternProperties['^alias\\..+\\.command$'];
  const delta = Object.entries(properties).filter(([key]) => key.startsWith('delta.'));
  return {
    ignoreCase: true,
    sections: {
      alias: {
        ...patternProperties['^alias\\..+$'],
        type: ['string', 'object'],
        ...(command && { properties: { command: undocumented(command) } }),
      },
      diff: { properties: members('diff', /\.\+\\\.(\w+)\$$/) },
      ...(delta.length && {
        delta: {
          properties: Object.fromEntries(delta.map(([key, schema]) => [key.slice(6), undocumented(schema)])),
        },
      }),
    },
  };
}

function convert(texts, delta = {}, source = new Map()) {
  const entries = texts.flatMap(read);
  // A `section.*` entry that lists its names only introduces them.
  const listed = listedSections(entries);
  const properties = {},
    patternProperties = {};
  for (const { key, description } of entries) {
    if (/^(advice|extensions)\.\*$/.test(key) && listed.has(key.split('.')[0])) continue;
    const documented = NAMED_TYPES[key] || stated(description);
    const schema = {
      ...typed(key, source, documented),
      ...(description && { description }),
      'x-origin': lookup(key, source).length ? 'source' : 'documentation',
    };
    const isPattern = PLACEHOLDER.test(key);
    const target = isPattern ? patternProperties : properties;
    const name = isPattern ? keyPattern(key) : key;
    const known = target[name];
    if (!known) target[name] = schema;
    else if (constraints(known) !== constraints(schema)) unconstrain(known); // Two entries that share a pattern.
  }
  for (const [name, schema] of Object.entries(delta)) properties[`delta.${name}`] = { ...schema, 'x-origin': 'source' };
  dropContradictingTypes(properties, patternProperties);
  return {
    $schema: DIALECT,
    title: 'git config',
    type: 'object',
    properties,
    patternProperties,
    additionalProperties: true,
  };
}

// The newest page of version tags, newest first.
async function tags() {
  const found = (await github(`${REPOSITORY}/tags?per_page=100`)).map(tag => tag.name).filter(name => TAG.test(name));
  if (!found.length) throw new Error(`No release tag in ${REPOSITORY}`);
  return found.sort((a, b) => compare(b, a));
}
// git publishes no GitHub releases; the date is that of the annotated tag.
async function date(tag) {
  const { object } = await github(`${REPOSITORY}/git/ref/tags/${tag}`);
  const data = await github(`${REPOSITORY}/git/${object.type}s/${object.sha}`);
  return Date.parse((data.tagger || data.committer).date);
}
async function recent(since) {
  const all = await tags();
  const found = [];
  // A maintenance release of an old line can be newer than a higher version, so a few old ones are not the end.
  let old = 0;
  for (const version of all) {
    if ((await date(version)) >= since) found.push(version);
    else if (++old === 5) break;
  }
  if (!found.length) found.push(all.find(version => !/-rc/.test(version)));
  return found.map(version => ({ version, prerelease: /-rc/.test(version) }));
}

// git's own C source, without its tests and contributions, at a tag: { commit, files }.
function checkout(version) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'git-'));
  try {
    const git = (...args) =>
      execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    git(
      '-c',
      'advice.detachedHead=false',
      'clone',
      '-q',
      '--depth=1',
      `--branch=${version}`,
      `https://github.com/${REPOSITORY}.git`,
      '.',
    );
    const files = {};
    for (const file of git('ls-files', '*.c', '*.h').split('\n').sort()) {
      if (file && !/^(t|contrib|oss-fuzz)\//.test(file)) {
        files[file] = fs.readFileSync(path.join(directory, file), 'utf8');
      }
    }
    return { commit: git('rev-parse', 'HEAD').trim(), files };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function main(version, out = path.join(__dirname, '../git')) {
  version ||= (await tags()).find(tag => !/-rc/.test(tag));
  const listing = await github(`${REPOSITORY}/contents/Documentation/config?ref=${version}`);
  const names = listing
    .map(file => file.name)
    .filter(name => /\.(adoc|txt)$/.test(name))
    .sort();
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}/Documentation/config`;
  const texts = [];
  // Eight downloads at a time.
  for (let i = 0; i < names.length; i += 8) {
    const batch = names.slice(i, i + 8);
    texts.push(...(await Promise.all(batch.map(name => download(`${base}/${name}`)))));
  }
  const attributes = await download(
    `https://raw.githubusercontent.com/${REPOSITORY}/${version}/Documentation/gitattributes.adoc`,
  );
  if (attributes.includes('diff.<name>.algorithm')) texts.push(DRIVER_ALGORITHM);
  const delta = await newestTag(DELTA, { prefix: '' });
  const deltaSource = file => download(`https://raw.githubusercontent.com/${DELTA}/${delta}/src/${file}`);
  const options = await deltaOptions(await deltaSource('cli.rs'), await deltaSource('options/set.rs'));
  const { commit, files } = checkout(version);
  const source = await readSource(files);
  for (const file of new Set([...source.values()].flatMap(entry => [...entry.files]))) {
    record(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/${file}`, files[file]);
  }
  const schema = convert(texts, options, source);
  const keys = Object.keys(schema.properties).length,
    patterns = Object.keys(schema.patternProperties).length;
  if (keys < 500 || patterns < 50 || !schema.properties['core.bare'])
    throw new Error(`Incomplete git config parse: ${keys} keys, ${patterns} patterns`);
  for (const [key, type] of [
    ['core.bigFileThreshold', 'integer'],
    ['pack.window', 'integer'],
    ['push.default', 'string'],
    ['core.fileMode', 'boolean'],
  ]) {
    if (![schema.properties[key]?.type].flat().includes(type)) throw new Error(`Incomplete git source parse: ${key}`);
  }
  if (source.size < 500) throw new Error(`Incomplete git source parse: ${source.size} keys`);
  const all = [...Object.values(schema.properties), ...Object.values(schema.patternProperties)];
  const counts = {
    source: all.filter(value => value['x-origin'] === 'source').length,
    typed: all.filter(value => value.type).length,
    enums: all.filter(value => value.enum).length,
  };
  emit(out, {
    schemas: { config: schema },
    nesting: { config: nesting(schema) },
    version,
    delta,
    commit,
    keys: counts,
    source: `https://github.com/${REPOSITORY}/tree/${version}`,
  });
  console.log(`git ${version}: ${keys} keys, ${patterns} patterns, ${names.length} files, ${JSON.stringify(counts)}`);
}
module.exports = { convert, deltaOptions, nesting, main, recent };
if (require.main === module) main(process.argv[2]);
