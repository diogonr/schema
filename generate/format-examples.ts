// A few writer examples of rules exercised by the upstream oracles. The native text is a literal expectation,
// including the empty assignment and final newline. Publish a case only while its rule is observed in the release.
import type { Format, FormatExample } from '../lib/format.ts';

interface Case extends FormatExample {
  key: string;
  repeat: string;
  join?: string;
}

const cases: Record<string, Case[]> = {
  // generate/openssh/observed/V_10_6_P2.json: the Port and AuthorizedKeysFile pairs.
  'openssh/sshd_config': [
    {
      key: 'Port',
      repeat: 'append',
      input: { Port: [2222, 2223] },
      output: 'Port 2222\nPort 2223\n',
    },
    {
      key: 'AuthorizedKeysFile',
      repeat: 'first-wins',
      join: ' ',
      input: { AuthorizedKeysFile: ['/a', '/b'] },
      output: 'AuthorizedKeysFile /a /b\n',
    },
  ],
  // generate/systemd/repeat/v262.2.json: the ExecStart reset and Environment same-name probes.
  'systemd/service': [
    {
      key: 'ExecStart',
      repeat: 'append-empty-resets',
      input: { Service: { ExecStart: ['/bin/true a', '', '/bin/true b'] } },
      output: '[Service]\nExecStart=/bin/true a\nExecStart=\nExecStart=/bin/true b\n',
    },
    {
      key: 'Environment',
      repeat: 'keyed-last-wins',
      input: { Service: { Environment: ['A=1', 'A=2'] } },
      output: '[Service]\nEnvironment=A=1\nEnvironment=A=2\n',
    },
  ],
  // test/oracle/quadlet.ts: Container.Volume with the same base image and reset as its dry-run probe.
  'quadlet/container': [
    {
      key: 'Volume',
      repeat: 'append-empty-resets',
      input: { Container: { Image: 'localhost/base', Volume: ['/tmp/first:/first', '', '/tmp/second:/second'] } },
      output: '[Container]\nImage=localhost/base\nVolume=/tmp/first:/first\nVolume=\nVolume=/tmp/second:/second\n',
    },
  ],
};

export function examplesFor(name: string, format: Format): FormatExample[] {
  return (cases[`${format.syntax}/${name}`] ?? [])
    .filter(({ key, repeat, join }) => {
      const rule = format.keys[key];
      return rule?.['x-source'] === 'observed' && rule.repeat === repeat && rule.join === join;
    })
    .map(({ input, output }) => ({ input, output }));
}
