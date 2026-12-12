// TeamCity has no public source, but its CLI ships the schemas of the two files a repository keeps for it: the pipeline
// YAML (.teamcity.yml) and teamcity.toml.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, download, github, emit, newestStable, releasedSince } = require('../../lib/schema.cjs');

const REPOSITORY = 'JetBrains/teamcity-cli';
const FILES = { pipeline: 'schemas/pipeline.json', teamcity: 'schemas/teamcity.toml.json' };

// teamcity.toml's schema is draft 2020-12 but uses nothing draft 7 lacks, apart from the name `$defs`.
function convert(texts) {
  return Object.fromEntries(
    Object.entries(texts).map(([name, text]) => {
      const { $schema, $id, $defs, ...schema } = JSON.parse(text.replaceAll('"#/$defs/', '"#/definitions/'));
      return [name, { $schema: DIALECT, ...schema, ...($defs && { definitions: $defs }) }];
    }),
  );
}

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
const recent = async since => releasedSince(await releases(), since, 'teamcity-cli');

async function main(version, out = path.join(__dirname, '../../jetbrains/teamcity')) {
  version ||= newestStable(await releases(), 'teamcity-cli');
  const raw = file => `https://raw.githubusercontent.com/${REPOSITORY}/${version}/${file}`;
  const texts = {};
  for (const [name, file] of Object.entries(FILES)) texts[name] = await download(raw(file));
  const schemas = convert(texts);
  const steps = Object.keys(schemas.pipeline.properties);
  if (!steps.includes('jobs') || !schemas.teamcity.properties.server)
    throw new Error(`Incomplete TeamCity schemas: ${steps.join(', ')}`);
  emit(out, {
    schemas,
    license: await download(raw('LICENSE')),
    version,
    source: `https://github.com/${REPOSITORY}/tree/${version}/schemas`,
  });
  console.log(`teamcity-cli ${version}: ${Object.keys(schemas).join(', ')}`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
