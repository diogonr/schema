// The 1Password SCIM bridge Helm chart publishes no values.schema.json. Its `redis` values go to Bitnami's chart.
import { cli } from '../../lib/generator.ts';
import { chart } from './chart.ts';

const generator = chart({
  app: '1password-scim-bridge',
  repository: '1Password/op-scim-helm',
  directory: 'charts/op-scim-bridge',
  prefix: 'op-scim-bridge-',
  title: '1Password SCIM bridge',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
