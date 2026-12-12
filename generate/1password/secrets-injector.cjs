// The 1Password Kubernetes Secrets Injector Helm chart publishes no values.schema.json.
const path = require('node:path');
const { chart } = require('./chart.cjs');

const generator = chart({
  repository: '1Password/connect-helm-charts',
  directory: 'charts/secrets-injector',
  prefix: 'secrets-injector-',
  title: '1Password Secrets Injector',
  out: path.join(__dirname, '../../1password/secrets-injector'),
});
module.exports = generator;
if (require.main === module)
  generator.main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
