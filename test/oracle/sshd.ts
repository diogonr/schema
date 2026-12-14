// Checks sshd_config.format.json against the sshd on this machine: generate/openssh/oracle.ts asks it how each
// keyword's lines combine and whether it may stand in a Match block, as the build asks the release it generates.
// `node test/oracle/sshd.ts` generates the format file of this sshd's version (from GitHub) and checks it;
// `node test/oracle/sshd.ts FORMAT` checks that file, with its schema beside it. It prints the mismatches and exits 1
// when there is one; without sshd it skips. Keywords this sshd does not know, and those whose values it prints the
// same way, are left out.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as oracle from '../../generate/openssh/oracle.ts';
import openssh from '../../generate/openssh.ts';
import { generate } from '../../lib/generator.ts';

// The format file generated for a version, in a new directory.
async function generated(version: string): Promise<string> {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sshd-format-'));
  await generate(openssh, version, out);
  return path.join(out, 'sshd_config.format.json');
}

export async function check(file: string) {
  const format: { keys: Record<string, oracle.Rule> } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const schema = JSON.parse(fs.readFileSync(file.replace(/\.format\.json$/, '.schema.json'), 'utf8'));
  const sshd = oracle.local();
  if (!sshd) throw new Error('No sshd');
  let seen: oracle.Observation;
  try {
    seen = await oracle.observe(sshd, schema);
  } finally {
    sshd.stop();
  }
  const mismatches: string[] = [];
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

async function main(file?: string) {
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

if (import.meta.main) {
  main(process.argv[2] ? path.resolve(process.argv[2]) : undefined).then(result => {
    if ('skipped' in result) return console.log(`Skipped: ${result.skipped}`);
    console.log(
      `sshd ${result.version} on ${result.file}: ${result.checked.repeat} repeat rules, ${result.checked.scope} scopes ` +
        `and ${result.checked.join} joins checked, ${result.omitted.length} keywords left out (${result.omitted.join(', ')})`,
    );
    for (const mismatch of result.mismatches) console.log(mismatch);
    if (result.mismatches.length) process.exitCode = 1;
  });
}
