// Checks the unit files' format files against systemd: the release in systemd/metadata.json runs as PID 1 in a
// container (generate/systemd/oracle.cjs builds it), and each key a pair of values shows a rule for is compared with
// the file. `node test/oracle/systemd.cjs [DIRECTORY]` checks the format files in DIRECTORY (systemd/ by default),
// with their schemas beside them. It prints the mismatches and exits 1 when there is one; without Docker it skips.
// [Install] keys, which systemctl does not show, and scopes, which are never read from a file, are left out.
const fs = require('node:fs');
const path = require('node:path');
const oracle = require('../../generate/systemd/oracle.cjs');

// The schema of a key's value, with its references followed.
function valueSchema(schema, node) {
  if (node?.$ref) return valueSchema(schema, schema.definitions[node.$ref.slice('#/definitions/'.length)]);
  if (node?.allOf) return Object.assign({}, ...node.allOf.map(part => valueSchema(schema, part)));
  return node?.anyOf ? valueSchema(schema, node.anyOf[0]) : node || {};
}

// The keys of the format files that systemd can show, once each: [Unit] in a service, a type's own section in it.
function cases(directory) {
  const out = new Map();
  for (const file of fs
    .readdirSync(directory)
    .filter(name => name.endsWith('.format.json'))
    .sort()) {
    const type = file.slice(0, -'.format.json'.length);
    const format = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
    const schema = JSON.parse(fs.readFileSync(path.join(directory, `${type}.schema.json`), 'utf8'));
    for (const [key, rule] of Object.entries(format.keys))
      for (const section of rule.scope || []) {
        if (section === 'Install' || section === 'Scope' || (section === 'Unit' && type !== 'service')) continue;
        const id = `${type}.${section}.${key}`;
        const node = schema.properties[section]?.properties?.[key];
        out.set(id, { id, type, section, key, parser: key, schema: valueSchema(schema, node), expected: rule.repeat });
      }
  }
  return [...out.values()];
}

async function check(directory = path.join(__dirname, '../../systemd')) {
  if (!oracle.available()) return { skipped: 'no Docker' };
  const { version } = JSON.parse(fs.readFileSync(path.join(directory, 'metadata.json'), 'utf8'));
  const all = cases(directory);
  if (!all.length) return { skipped: `no format files in ${directory}` };
  const found = await oracle.observe(version, all);
  const mismatches = [];
  const untested = [];
  let checked = 0;
  for (const item of all) {
    const shown = found.get(item.id);
    if (!shown || shown.repeat === 'unclear') {
      untested.push(item.id);
      continue;
    }
    checked++;
    const seen = oracle.rule(shown);
    if (seen !== item.expected) mismatches.push(`${item.id}: format says ${item.expected}, systemd ${seen}`);
  }
  return { version, checked, untested: untested.sort(), mismatches: mismatches.sort() };
}

module.exports = { check, cases };
if (require.main === module)
  check(process.argv[2] && path.resolve(process.argv[2])).then(result => {
    if (result.skipped) return console.log(`Skipped: ${result.skipped}`);
    console.log(
      `systemd ${result.version}: ${result.checked} repeat rules checked, ${result.untested.length} keys no value ` +
        'showed a rule for',
    );
    for (const mismatch of result.mismatches) console.log(mismatch);
    if (result.mismatches.length) process.exitCode = 1;
  });
