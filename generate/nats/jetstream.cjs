// The JetStream stream and consumer configurations: the schemas nats-io/jsm.go publishes, already draft-07.
const fs = require('node:fs');
const path = require('node:path');
const semver = require('semver');
const { DIALECT, download, github, write, metadata } = require('../../lib/schema.cjs');

const REPOSITORY = 'nats-io/jsm.go';

// Releases, newest version first.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(item => !item.draft && semver.valid(item.tag_name))
    .map(item => ({
      version: item.tag_name,
      prerelease: item.prerelease || !!semver.prerelease(item.tag_name),
      published: Date.parse(item.published_at),
    }))
    .sort((a, b) => semver.rcompare(a.version, b.version));
}
async function recent(since) {
  const all = await releases();
  const found = all.filter(item => item.published >= since);
  const list = found.length ? found : all.filter(item => !item.prerelease).slice(0, 1);
  if (!list.length) throw new Error('No jsm.go release');
  return list.map(({ version, prerelease }) => ({ version, prerelease }));
}

function convert(configurations) {
  return new Map(
    Object.entries(configurations).map(([name, text]) => {
      const schema = JSON.parse(text);
      if (schema.$schema !== DIALECT || /"\$ref"/.test(text))
        throw new Error(`Unexpected shape of ${name}_configuration.json`);
      return [name, schema];
    }),
  );
}

async function main(version, out = path.join(__dirname, '../../nats/jetstream')) {
  version ||= (await releases()).find(item => !item.prerelease)?.version;
  if (!version) throw new Error('No jsm.go release');
  const raw = file => `https://raw.githubusercontent.com/${REPOSITORY}/${version}/${file}`;
  const configurations = {};
  for (const name of ['stream', 'consumer'])
    configurations[name] = await download(raw(`schemas/jetstream/api/v1/${name}_configuration.json`));
  const documents = convert(configurations);
  for (const [name, schema] of documents) {
    if (Object.keys(schema.properties).length < 30) throw new Error(`Incomplete ${name} configuration`);
  }
  const license = `${REPOSITORY} ${version}\n\n${await download(raw('LICENSE'))}`;
  fs.rmSync(out, { recursive: true, force: true });
  const files = [...documents].flatMap(([name, schema]) => write(out, name, new Map([[name, schema]])));
  fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), license);
  metadata(out, {
    version,
    source: `https://github.com/${REPOSITORY}/tree/${version}/schemas/jetstream/api/v1`,
    files,
  });
  console.log(`jsm.go ${version}: ${[...documents.keys()].join(', ')}`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
