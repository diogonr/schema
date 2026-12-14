// The 1Password Kubernetes Secrets Injector Helm chart publishes no values.schema.json.
import { cli } from '../../lib/generator.ts';
import { chart } from './chart.ts';

const generator = chart({
  app: '1password-secrets-injector',
  repository: '1Password/connect-helm-charts',
  directory: 'charts/secrets-injector',
  prefix: 'secrets-injector-',
  title: '1Password Secrets Injector',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
