// Checks sshd_config.format.json against the sshd on this machine: generate/openssh/oracle.cjs asks it how each
// keyword's lines combine and whether it may stand in a Match block, as the build asks the release it generates.
// `node test/oracle/sshd.cjs` generates the format file of this sshd's version (from GitHub) and checks it;
// `node test/oracle/sshd.cjs FORMAT` checks that file, with its schema beside it. It prints the mismatches and exits 1
// when there is one; without sshd it skips. Keywords this sshd does not know, and those whose values it prints the
// same way, are left out.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const oracle = require('../../generate/openssh/oracle.cjs');

// The format file generated for a version, in a new directory.
async function generated(version) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sshd-format-'));
  await require('../../generate/openssh.cjs').main(version, out);
  return path.join(out, 'sshd_config.format.json');
}

async function check(file) {
  const format = JSON.parse(fs.readFileSync(file, 'utf8'));
  const schema = JSON.parse(fs.readFileSync(file.replace(/\.format\.json$/, '.schema.json'), 'utf8'));
  const sshd = oracle.local();
  let seen;
  try {
    seen = await oracle.observe(sshd, schema);
  } finally {
    sshd.stop();
  }
  const mismatches = [];
  const checked = { repeat: 0, scope: 0, join: 0 };
  for (const [name, rule] of Object.entries(format.keys)) {
    const shown = seen.observed[name];
    if (!shown) continue;
    checked.repeat++;
    if (shown.repeat !== rule.repeat) mismatches.push(`${name}: repeat says ${rule.repeat}, sshd ${shown.repeat}`);
    if (shown.match !== undefined) {
      checked.scope++;
      const expected = (rule.scope ?? []).includes('Match');
      if (expected !== shown.match) mismatches.push(`${name}: scope says Match ${expected}, sshd ${shown.match}`);
    }
    if (rule.join && shown.join !== undefined) {
      checked.join++;
      if (shown.join !== rule.join)
        mismatches.push(`${name}: join ${JSON.stringify(rule.join)} does not keep both values as items`);
    }
  }
  return { file, checked, omitted: seen.untested, mismatches: mismatches.sort() };
}

async function main(file) {
  const sshd = oracle.local();
  if (!sshd) return { skipped: 'no sshd' };
  const version = await oracle.version(sshd).finally(() => sshd.stop());
  if (file) return { ...(await check(file)), version };
  const made = await generated(version);
  try {
    return { ...(await check(made)), version };
  } finally {
    fs.rmSync(path.dirname(made), { recursive: true, force: true });
  }
}

module.exports = { check };
if (require.main === module) {
  main(process.argv[2] ? path.resolve(process.argv[2]) : undefined).then(result => {
    if (result.skipped) return console.log(`Skipped: ${result.skipped}`);
    console.log(
      `sshd ${result.version} on ${result.file}: ${result.checked.repeat} repeat rules, ${result.checked.scope} scopes ` +
        `and ${result.checked.join} joins checked, ${result.omitted.length} keywords left out (${result.omitted.join(', ')})`,
    );
    for (const mismatch of result.mismatches) console.log(mismatch);
    if (result.mismatches.length) process.exitCode = 1;
  });
}
