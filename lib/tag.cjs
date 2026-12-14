// Tags each generated release as a commit of its own, and keeps the newest stable one in the app folder.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { RAW, APPS: CATALOG, describe, folder } = require('./catalog.cjs');
const releases_ = require('./index.cjs');
const { diff } = require('./diff.cjs');
const { git } = require('./git.cjs');
const { load } = require('./json.cjs');
const ROOT = path.join(__dirname, '..');

const tagName = (app, version) => `${app}/${version.replace(/^.*\//, '')}`;
const newer = (a, b) => a.localeCompare(b, undefined, { numeric: true }) > 0;

const SCHEMA = /\.schema\.json$/;
const unnamed = ({ $id, ...schema }) => schema;
const schemaFiles = directory =>
  fs
    .readdirSync(directory)
    .filter(file => SCHEMA.test(file))
    .sort();

// What a tag is compared on: the schemas and their format files.
const PUBLISHED = /\.(schema|format)\.json$/;

// Whether a tag holds the schemas and format files of `directory`, their `$id` aside.
function holds(tag, directory, run) {
  const files = fs
    .readdirSync(directory)
    .filter(file => PUBLISHED.test(file))
    .sort();
  const tagged = run(['ls-tree', '--name-only', tag])
    .split('\n')
    .filter(file => PUBLISHED.test(file))
    .sort();
  return (
    files.join() === tagged.join() &&
    files.every(file =>
      isDeepStrictEqual(
        unnamed(JSON.parse(run(['show', `${tag}:${file}`]))),
        unnamed(load(path.join(directory, file))),
      ),
    )
  );
}

// changes.json against the newest tag of an older version, with sizes that grew by a quarter and more than 4 KB.
function changes(app, version, tags, directory, run) {
  const older = [...tags]
    .filter(tag => tag.startsWith(`${app}/`))
    .map(tag => ({ tag, ...releases_.parseTag(tag) }))
    .filter(release => releases_.order(release.version, version) < 0)
    .sort((a, b) => releases_.order(a.version, b.version))
    .at(-1);
  if (!older) return;
  const before = new Set(
    run(['ls-tree', '--name-only', older.tag])
      .split('\n')
      .filter(file => SCHEMA.test(file)),
  );
  const out = { previous: older.tag, schemas: {}, grown: [] };
  for (const file of schemaFiles(directory)) {
    if (!before.delete(file)) continue;
    const text = run(['show', `${older.tag}:${file}`]);
    const size = fs.statSync(path.join(directory, file)).size;
    if (size - text.length > Math.max(4096, text.length / 4))
      out.grown.push({ file, before: text.length, after: size });
    if (/^[^.]+\.schema\.json$/.test(file))
      out.schemas[file] = diff(JSON.parse(text), load(path.join(directory, file)));
  }
  out.removedSchemas = [...before].sort();
  for (const { file, before, after } of out.grown)
    console.warn(`${app} ${version}: ${file} grew from ${before} to ${after} bytes`);
  return out;
}

// Names the release in each schema and in metadata.json.
function stamp(app, tag, directory) {
  for (const file of schemaFiles(directory)) {
    const { $id, ...schema } = load(path.join(directory, file));
    fs.writeFileSync(
      path.join(directory, file),
      `${JSON.stringify({ $id: `${RAW}refs/tags/${tag}/${file}`, ...schema })}\n`,
    );
  }
  const names = [...new Set(schemaFiles(directory).map(file => file.split('.')[0]))];
  const file = path.join(directory, 'metadata.json');
  const read = load(file);
  const metadata = {
    ...read,
    app,
    generator: { ...read.generator, method: CATALOG[app].method },
    ...(names.length && { schemas: Object.fromEntries(names.map(name => [name, describe(app, name)])) }),
  };
  fs.writeFileSync(file, `${JSON.stringify(metadata, null, 2)}\n`);
}

// `run` is git, replaceable in tests.
function tag({ push = false, dist = path.join(ROOT, 'dist'), root = ROOT, run = git } = {}) {
  const tagged = new Set(run(['tag', '--list']).split('\n'));
  const made = [];
  const index = path.join(os.tmpdir(), `schema-index-${process.pid}`);
  for (const app of fs.existsSync(dist) ? fs.readdirSync(dist) : []) {
    let latest;
    for (const version of fs.readdirSync(path.join(dist, app)).filter(name => !name.startsWith('.'))) {
      const directory = path.join(dist, app, version);
      const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'metadata.json'), 'utf8'));
      const name = `${app}/${version}`;
      const released = tagged.has(name);
      const same = released && holds(name, directory, run);
      if (!metadata.prerelease && (!latest || newer(metadata.version, latest.version)))
        latest = { version: metadata.version, directory, same };
      if (same) continue;
      // Some apps' output depends on where it was generated: only what CI's platform generated is released.
      if (metadata.platform && metadata.platform !== 'linux')
        throw new Error(`${name} was generated on ${metadata.platform}; releases are generated on linux`);
      stamp(app, name, directory);
      const report = changes(app, version, tagged, directory, run);
      if (report) fs.writeFileSync(path.join(directory, 'changes.json'), `${JSON.stringify(report)}\n`);
      // An index of its own, so the checkout and its branch are left alone.
      const env = { GIT_INDEX_FILE: index };
      run(['read-tree', '--empty'], env);
      run([`--work-tree=${directory}`, 'add', '--all', '--force'], env);
      // Other output for a released version moves its tag to a child commit: the old one stays reachable by its hash.
      const parent = released ? ['-p', run(['rev-parse', `${name}^{commit}`])] : [];
      const commit = run(['commit-tree', run(['write-tree'], env), ...parent, '-m', `${app} ${metadata.version}`]);
      run(['tag', '--no-sign', '--force', name, commit]); // generated tags match CI's, whatever tag.gpgSign says
      made.push(name);
    }
    // What a tag already holds is left as main has it.
    if (!latest || latest.same) continue;
    const current = path.join(root, folder(app));
    const file = path.join(current, 'metadata.json');
    if (fs.existsSync(file) && newer(JSON.parse(fs.readFileSync(file, 'utf8')).version, latest.version)) continue;
    fs.rmSync(current, { recursive: true, force: true });
    fs.cpSync(latest.directory, current, { recursive: true });
  }
  fs.rmSync(index, { force: true });
  // Forced: a tag that moved is not a fast-forward to git.
  if (push && made.length) run(['push', 'origin', ...made.map(name => `+refs/tags/${name}`)]);
  console.log(`${made.length} tags written`);
  return made;
}

module.exports = { tagName, holds, changes, stamp, tag };
