// The 1Password Kubernetes operator publishes its custom resources only as CRDs. Each kind becomes the schema of a
// manifest of it, from the CRDs under config/crd/bases at a release tag.
const path = require('node:path');
const { emit } = require('../../lib/emit.ts');
const { download, github } = require('../../lib/upstream.ts');
const helm = require('./helm.cjs');

const REPOSITORY = '1Password/onepassword-operator';
const BASES = 'config/crd/bases';

async function main(version, out = path.join(__dirname, '../../1password/operator')) {
  const all = await helm.releases(REPOSITORY, 'v');
  const release = version
    ? all.find(r => r.version === version.replace(/^v/, ''))
    : all.find(r => !r.prerelease) || all[0];
  if (!release) throw new Error(`No release ${version} in ${REPOSITORY}`);
  const files = (await github(`${REPOSITORY}/contents/${BASES}?ref=${release.tag}`)).filter(file =>
    /\.ya?ml$/.test(file.name),
  );
  const schemas = {};
  for (const file of files) {
    const crd = helm.yaml(
      await download(`https://raw.githubusercontent.com/${REPOSITORY}/${release.tag}/${BASES}/${file.name}`),
    );
    if (crd?.kind !== 'CustomResourceDefinition') continue;
    schemas[crd.spec.names.kind.toLowerCase()] = helm.manifest(crd);
  }
  if (!Object.keys(schemas).length) throw new Error(`No CRD in ${REPOSITORY} ${BASES} at ${release.tag}`);
  emit(out, {
    schemas,
    license: await download(`https://raw.githubusercontent.com/${REPOSITORY}/${release.tag}/LICENSE`),
    version: release.version,
    source: `https://github.com/${REPOSITORY}/tree/${release.tag}/${BASES}`,
  });
  console.log(`operator ${release.version}: ${Object.keys(schemas).join(', ')}`);
}
const recent = since => helm.recent(REPOSITORY, 'v', since);
module.exports = { main, recent };
if (require.main === module)
  main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
