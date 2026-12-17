// Run inside a disposable Linux container. Only inspect the generated commands, never the copied [X-...] input.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const quadlet = '/usr/libexec/podman/quadlet';
const version = `v${execFileSync(quadlet, ['-version'], { encoding: 'utf8' }).trim()}`;
const observed: Record<string, string> = {};
const base: Record<string, string> = {
  Container: 'Image=localhost/base',
  Build: 'File=/tmp/Containerfile\nImageTag=localhost/base',
  Kube: 'Yaml=/tmp/base.yml',
  Image: 'Image=localhost/base',
};

function probe(section: string, key: string, a: string, b: string, keyed = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quadlet-'));
  if (key === 'ImageTag' && section === 'Image')
    fs.writeFileSync(path.join(dir, 'client.container'), '[Container]\nImage=probe.image\n');
  const commands = (...values: string[]) => {
    const lines = [`[${section}]`, base[section] || '', ...values.map(value => `${key}=${value}`)];
    fs.writeFileSync(path.join(dir, `probe.${section.toLowerCase()}`), `${lines.join('\n')}\n`);
    return (
      execFileSync(quadlet, ['-dryrun'], {
        env: { ...process.env, QUADLET_UNIT_DIRS: dir },
        encoding: 'utf8',
      })
        .match(/^ExecStart(?:Pre|Post)?=.*$/gm)
        ?.join('\n') || ''
    );
  };
  try {
    assert.ok(commands(a).includes(a), key);
    const both = commands(a, b);
    assert.ok(both.includes(b), both);
    const reset = commands(a, '', b);
    assert.ok(!reset.includes(a) && reset.includes(b), reset);
    if (keyed) {
      const replaced = commands(a, b, 'A=updated');
      assert.ok(
        both.includes(a) && !replaced.includes(a) && replaced.includes('A=updated') && replaced.includes(b),
        replaced,
      );
    }
    observed[`${section}.${key}`] = keyed ? 'keyed-last-wins' : both.includes(a) ? 'append-empty-resets' : 'last-wins';
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

for (const section of ['Container', 'Pod']) {
  probe(section, 'Volume', '/tmp/first:/first', '/tmp/second:/second');
  probe(section, 'HostName', 'firsthost', 'secondhost');
}
for (const section of ['Container', 'Pod', 'Kube']) probe(section, 'PublishPort', '8011:81', '8022:82');
for (const section of ['Container', 'Build']) probe(section, 'Environment', 'A=first', 'B=second', true);
for (const section of ['Container', 'Image']) probe(section, 'Image', 'localhost/first', 'localhost/second');
for (const section of ['Build', 'Image']) probe(section, 'ImageTag', 'localhost/first', 'localhost/second');
probe('Container', 'EnvironmentFile', '/tmp/first.env', '/tmp/second.env');
probe('Container', 'Mount', 'type=bind,source=/tmp/first,dst=/first', 'type=bind,source=/tmp/second,dst=/second');
probe('Network', 'Options', 'A=first', 'B=second', true);
probe('Volume', 'Label', 'A=first', 'B=second', true);
console.log(JSON.stringify({ version, observed }, null, 2));
