// Brave's managed policies: those of the Chromium it is built on, and its own, defined the same way in brave-core.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { templates, read, convert, publish } = require('./chromium.cjs');
const { download, github } = require('../lib/upstream.ts');

const OWN = 'components/policy/resources/templates/policy_definitions/BraveSoftware';

async function main(version, out = path.join(__dirname, '../brave')) {
  // brave-core also tags beta and nightly builds; the browser's latest release is the stable one.
  version ||= (await github('brave/brave-browser/releases/latest')).tag_name;
  const raw = `https://raw.githubusercontent.com/brave/brave-core/${version}`;
  const chromium = JSON.parse(await download(`${raw}/package.json`)).config.projects.chrome.tag;
  const listing = await github(`brave/brave-core/contents/${OWN}?ref=${version}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'brave-policies-'));
  let own;
  try {
    for (const { name } of listing) {
      if (/^\w+\.yaml$/.test(name)) fs.writeFileSync(path.join(work, name), await download(`${raw}/${OWN}/${name}`));
    }
    own = read(work);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  const { policies, common } = await templates(chromium);
  publish(out, convert({ ...policies, ...own }, common, 'Brave policies'), {
    version,
    chromium,
    source: `https://github.com/brave/brave-core/tree/${version}/${OWN}`,
  });
}
module.exports = { main };
if (require.main === module) main(process.argv[2]);
