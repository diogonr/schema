// The JetStream stream and consumer configurations: the schemas nats-io/jsm.go publishes, already draft-07.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, download, github, releasedSince, emit, newestStable } = require('../../lib/schema.cjs');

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
const recent = async since => releasedSince(await releases(), since, 'jsm.go');

function convert(configurations) {
  return new Map(
    Object.entries(configurations).map(([name, text]) => {
      const schema = JSON.parse(text);
      if (schema.$schema !== DIALECT || /"\$ref"/.test(text))
        throw new Error(`Unexpected shape of ${name}_configuration.json`);
      // Upstream writes some integer defaults as strings.
      const typed = node => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'integer' && /^-?\d+$/.test(node.default)) node.default = Number(node.default);
        Object.values(node).forEach(typed);
      };
      typed(schema);
      return [name, schema];
    }),
  );
}

async function main(version, out = path.join(__dirname, '../../nats/jetstream')) {
  version ||= newestStable(await releases(), 'jsm.go');
  const raw = file => `https://raw.githubusercontent.com/${REPOSITORY}/${version}/${file}`;
  const configurations = {};
  for (const name of ['stream', 'consumer'])
    configurations[name] = await download(raw(`schemas/jetstream/api/v1/${name}_configuration.json`));
  const documents = convert(configurations);
  for (const [name, schema] of documents) {
    if (Object.keys(schema.properties).length < 30) throw new Error(`Incomplete ${name} configuration`);
  }
  const license = `${REPOSITORY} ${version}\n\n${await download(raw('LICENSE'))}`;
  emit(out, {
    schemas: Object.fromEntries(documents),
    license,
    version,
    source: `https://github.com/${REPOSITORY}/tree/${version}/schemas/jetstream/api/v1`,
  });
  console.log(`jsm.go ${version}: ${[...documents.keys()].join(', ')}`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
