// The 1Password Kubernetes operator publishes its custom resources only as CRDs. Each kind becomes the schema of a
// manifest of it, from the CRDs under config/crd/bases at a release tag.
import type { Schema } from '../../lib/emit.ts';
import { cli, defineGenerator } from '../../lib/generator.ts';
import { tagged } from '../../lib/versions.ts';
import { type Crd, manifest, yaml } from './helm.ts';

const REPOSITORY = '1Password/onepassword-operator';
const BASES = 'config/crd/bases';

const generator = defineGenerator({
  app: '1password-operator',
  repository: REPOSITORY,
  ...tagged(REPOSITORY, 'v'),
  sources: {},
  async convert(_, { tree }) {
    const schemas: Record<string, Schema> = {};
    for (const text of (await tree(new RegExp(`^${BASES}/[^/]+\\.ya?ml$`))).values()) {
      const crd = yaml(text) as Crd | null;
      if (crd?.kind === 'CustomResourceDefinition') schemas[crd.spec.names.kind.toLowerCase()] = manifest(crd);
    }
    return { schemas };
  },
  expect: output => (Object.keys(output.schemas).length ? [] : [`no CRD in ${BASES}`]),
  license: 'LICENSE',
  source: ({ ref }) => `https://github.com/${REPOSITORY}/tree/${ref}/${BASES}`,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
