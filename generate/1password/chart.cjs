// The generator of a 1Password Helm chart that publishes no values.schema.json, from its values.yaml at a release tag.
const { emit } = require('../../lib/emit.ts');
const { download } = require('../../lib/upstream.ts');
const helm = require('./helm.cjs');

function chart({ repository, directory, prefix, title, out }) {
  const raw = (tag, file) => `https://raw.githubusercontent.com/${repository}/${tag}/${directory}/${file}`;
  async function main(version, target = out) {
    const all = await helm.releases(repository, prefix);
    const release = version ? all.find(r => r.version === version) : all.find(r => !r.prerelease) || all[0];
    if (!release) throw new Error(`No release ${version} of ${prefix} in ${repository}`);
    // A chart that starts publishing its own schema is dropped here.
    const own = await download(raw(release.tag, 'values.schema.json')).then(
      () => true,
      () => false,
    );
    if (own) throw new Error(`${repository} ${directory} publishes values.schema.json at ${release.tag}`);
    const schema = helm.values(await download(raw(release.tag, 'values.yaml')), `${title} Helm chart values`);
    const count = Object.keys(schema.properties || {}).length;
    if (!count) throw new Error(`No values in ${repository} ${directory}`);
    emit(target, {
      schemas: { values: schema },
      license: await download(`https://raw.githubusercontent.com/${repository}/${release.tag}/LICENSE`),
      version: release.version,
      source: `https://github.com/${repository}/tree/${release.tag}/${directory}`,
    });
    console.log(`${prefix}${release.version}: ${count} top-level values`);
  }
  const recent = since => helm.recent(repository, prefix, since);
  return { main, recent };
}

module.exports = { chart };
