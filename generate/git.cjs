// git publishes no schema of its configuration. Documentation/config/*.adoc describes every variable. The pager Delta
// keeps its options in git config too; its source declares them.
const path = require('node:path');
const { DIALECT, download, github, release, emit } = require('../lib/schema.cjs');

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

// A pattern also applies to the plain keys it matches, so it may not contradict their type.
function dropContradictingTypes(properties, patternProperties) {
  for (const [pattern, schema] of Object.entries(patternProperties)) {
    const expression = new RegExp(pattern);
    const otherPatterns = Object.entries(patternProperties)
      .filter(([other]) => other !== pattern)
      .map(([other, s]) => [sampleKey(other), s]);
    const others = [...Object.entries(properties), ...otherPatterns];
    if (schema.type && others.some(([key, other]) => expression.test(key) && other.type !== schema.type))
      delete schema.type;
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

// `bool`, `usize` and so on as JSON types. git writes every value as text, so a number held in a string may be either.
function deltaType(type, attribute, field) {
  const bare = type.replace(/^Option<(.+)>$/, '$1');
  if (bare === 'bool') return 'boolean';
  if (bare === 'usize') return 'integer';
  if (bare === 'f64') return 'number';
  // `side-by-side` takes a switch, `hunk` or a width.
  if (bare === 'SideBySide') return ['boolean', 'integer', 'string'];
  if (bare !== 'String') throw new Error(`Unknown type of Delta's ${field}: ${type}`);
  const preset = attribute.match(/default_value = "(\d+(\.\d+)?)"/);
  if (preset) return [preset[2] ? 'number' : 'integer', 'string'];
  return /value_name = "N"/.test(attribute) ? ['integer', 'string'] : 'string';
}

// The options Delta reads from git config, as { name: schema }: the fields `set_options!` lists in options/set.rs, and
// the builtin features that have a flag, each named and typed by its declaration in cli.rs.
function deltaOptions(cli, set) {
  const listed = [...set.matchAll(/set_options!\(\s*\[([^\]]*)\]/g)].flatMap(
    match => match[1].replace(/\/\/.*$/gm, '').match(/\w+/g) || [],
  );
  const read = new Set([...listed, 'features', 'diff_highlight', 'diff_so_fancy']);
  const body = cli.match(/^pub struct Opt \{\n([\s\S]*?)^\}/m)?.[1] || '';
  const options = {};
  // Each piece is the attributes and documentation of one field, then its name and type.
  const pieces = body.split(/^ {4}pub (\w+): ([^\n]+),\n/m);
  for (let i = 1; i < pieces.length; i += 3) {
    const [attribute, field, type] = [pieces[i - 1], pieces[i], pieces[i + 1]];
    if (!read.delete(field)) continue;
    const name = attribute.match(/\blong = "([^"]+)"/)?.[1];
    if (!name) throw new Error(`No name of Delta's ${field}`);
    const docs = [...attribute.matchAll(/^ {4}\/\/\/ ?(.*)$/gm)].map(match => match[1]).join('\n');
    const description = docs.split('\n\n')[0].trim();
    options[name] = { type: deltaType(type, attribute, field), ...(description && { description }) };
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

function convert(texts, delta = {}) {
  const entries = texts.flatMap(read);
  // A `section.*` entry that lists its names only introduces them.
  const listed = listedSections(entries);
  const properties = {},
    patternProperties = {};
  for (const { key, description } of entries) {
    if (/^(advice|extensions)\.\*$/.test(key) && listed.has(key.split('.')[0])) continue;
    const type = NAMED_TYPES[key] || stated(description);
    const schema = { ...(type && { type }), ...(description && { description }) };
    const isPattern = PLACEHOLDER.test(key);
    const target = isPattern ? patternProperties : properties;
    const name = isPattern ? keyPattern(key) : key;
    const known = target[name];
    if (!known) target[name] = schema;
    else if (known.type !== schema.type) delete known.type; // Two entries that share a pattern.
  }
  for (const [name, schema] of Object.entries(delta)) properties[`delta.${name}`] = schema;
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
  const delta = await release(DELTA, { prefix: '' });
  const source = file => download(`https://raw.githubusercontent.com/${DELTA}/${delta}/src/${file}`);
  const schema = convert(texts, deltaOptions(await source('cli.rs'), await source('options/set.rs')));
  const keys = Object.keys(schema.properties).length,
    patterns = Object.keys(schema.patternProperties).length;
  if (keys < 500 || patterns < 50 || !schema.properties['core.bare'])
    throw new Error(`Incomplete git config parse: ${keys} keys, ${patterns} patterns`);
  emit(out, {
    schemas: { config: schema },
    nesting: { config: nesting(schema) },
    version,
    delta,
    source: `https://github.com/${REPOSITORY}/tree/${version}/Documentation/config`,
  });
  console.log(`git ${version}: ${keys} keys, ${patterns} patterns, ${names.length} files`);
}
module.exports = { convert, deltaOptions, nesting, main, recent };
if (require.main === module) main(process.argv[2]);
