// The 1Password SCIM bridge Helm chart publishes no values.schema.json. Its `redis` values go to Bitnami's chart.
const path = require('node:path');
const { chart } = require('./chart.cjs');

const generator = chart({
  repository: '1Password/op-scim-helm',
  directory: 'charts/op-scim-bridge',
  prefix: 'op-scim-bridge-',
  title: '1Password SCIM bridge',
  out: path.join(__dirname, '../../1password/scim-bridge'),
});
module.exports = generator;
if (require.main === module)
  generator.main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
