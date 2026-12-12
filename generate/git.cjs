// git publishes no schema of its configuration. Documentation/config/*.adoc describes every variable.
const path = require('node:path');
const fs = require('node:fs');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'git/git';
const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-rc(\d+))?$/;
function compare(a, b) {
  const key = version => {
    const m = version.match(TAG);
    return [+m[1], +m[2], +m[3], m[4] === undefined ? Infinity : +m[4]];
  };
  const x = key(a),
    y = key(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// The text of an entry without AsciiDoc markup. `ifdef::git-add[]` text is only for that manual page.
function prose(lines) {
  const out = [];
  let skip = 0;
  for (const line of lines) {
    if (/^ifdef::.*\[\]$/.test(line) || (skip && /^ifn?def::.*\[\]$/.test(line))) skip++;
    else if (/^endif::/.test(line)) skip = Math.max(0, skip - 1);
    else if (!skip && !/^(ifndef|include)::/.test(line) && line !== '--')
      out.push(line === '+' ? '' : line.replace(/^\t/, ''));
  }
  return out
    .join('\n')
    .replaceAll('{litdd}', '--')
    .replace(/linkgit:([\w.-]+)\[(\d)\]/g, '$1($2)')
    .replace(/_(<[^>\n]+>)_/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Only a type the first words of the text name, and not when they also allow something else.
function stated(description) {
  const start = description.replace(/\s+/g, ' ').replace(/^(\([^)]*\)|\[[^\]]*\]) /, '');
  const match = start.match(/^(?:(?:A|An|This|If this) )?(?:positive )?(boolean|integer)\b(?!(?: value)?,? or\b)/i);
  const type = match?.[1].toLowerCase();
  // Some booleans also take words.
  return type === 'boolean' && /[`"'](auto|always|never|whenAble)[`"']/.test(description)
    ? ['boolean', 'string']
    : type;
}

// `section.name` entries, sub-lists such as `advice.*` included: [{ key, description }].
function read(text) {
  const entries = [];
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
    const top = line.match(/^(`?)([A-Za-z][\w-]*\.[^\s`]+?)\1( \(deprecated\))?::$/);
    // `advice.*` lists its names indented, `extensions.*` with a third colon.
    const sub = parent && (line.match(/^\t([A-Za-z][\w-]*)::$/) || line.match(/^([A-Za-z][\w-]*):::$/));
    if (top || sub) {
      if (body.some(line => line)) flush();
      if (top) parent = top[2].match(/^([\w-]+)\.\*$/)?.[1];
      terms.push(top ? top[2] : `${parent}.${sub[1]}`);
    } else if (terms.length) body.push(line);
  }
  flush();
  return entries;
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function convert(texts) {
  const entries = texts.flatMap(read);
  // A `section.*` entry that lists its names only introduces them.
  const listed = new Set(
    entries
      .map(({ key }) => key)
      .filter(key => !/[<*]/.test(key))
      .map(key => key.split('.')[0]),
  );
  const properties = {},
    patternProperties = {};
  for (const { key, description } of entries) {
    if (/^(advice|extensions)\.\*$/.test(key) && listed.has(key.split('.')[0])) continue;
    const type = stated(description);
    const schema = { ...(type && { type }), ...(description && { description }) };
    const placeholder = /<[^>]*>|\*/;
    const [target, name] = placeholder.test(key)
      ? [
          patternProperties,
          `^${key
            .split(/<[^>]*>|\*/)
            .map(escape)
            .join('.+')}$`,
        ]
      : [properties, key];
    const known = target[name];
    if (!known) target[name] = schema;
    else if (known.type !== schema.type) delete known.type; // Two entries that share a pattern.
  }
  // A pattern also applies to the plain keys it matches, so it may not contradict their type.
  for (const [pattern, schema] of Object.entries(patternProperties)) {
    const expression = new RegExp(pattern);
    const others = [
      ...Object.entries(properties),
      ...Object.entries(patternProperties)
        .filter(([other]) => other !== pattern)
        .map(([other, s]) => [other.slice(1, -1).replace(/\\/g, '').replaceAll('.+', 'x'), s]),
    ];
    if (schema.type && others.some(([key, other]) => expression.test(key) && other.type !== schema.type))
      delete schema.type;
  }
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
  const texts = [];
  for (let i = 0; i < names.length; i += 8) {
    texts.push(
      ...(await Promise.all(
        names
          .slice(i, i + 8)
          .map(name =>
            download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/Documentation/config/${name}`),
          ),
      )),
    );
  }
  const schema = convert(texts);
  const keys = Object.keys(schema.properties).length,
    patterns = Object.keys(schema.patternProperties).length;
  if (keys < 500 || patterns < 50 || !schema.properties['core.bare'])
    throw new Error(`Incomplete git config parse: ${keys} keys, ${patterns} patterns`);
  fs.rmSync(out, { recursive: true, force: true });
  const files = write(out, 'config', new Map([['config', schema]]));
  metadata(out, { version, source: `https://github.com/${REPOSITORY}/tree/${version}/Documentation/config`, files });
  console.log(`git ${version}: ${keys} keys, ${patterns} patterns, ${names.length} files`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
