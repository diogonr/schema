// Checks sshd_config.format.json against the sshd on this machine: for each keyword, `sshd -T` on a configuration
// that repeats it says how the lines combine, and one that puts it in a Match block says whether it may stand there.
// `node test/oracle/sshd.cjs` generates the format file of this sshd's version (from GitHub) and checks it;
// `node test/oracle/sshd.cjs FORMAT` checks that file, with its schema beside it. It prints the mismatches and exits 1
// when there is one; without sshd it skips. Keywords this sshd does not know, and those whose values it prints the
// same way, are left out.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFile } = require('node:child_process');

const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd', '/opt/homebrew/sbin/sshd'].find(file => fs.existsSync(file));

// Two values each for keywords whose values the schema does not list. Enums and numbers come from the schema.
const SAMPLES = {
  AcceptEnv: ['LANG', 'LC_TEST'],
  AgentSocketPath: ['shared:/a', 'shared:/b'],
  AllowGroups: ['a', 'b'],
  AllowUsers: ['a', 'b'],
  AuthenticationMethods: ['publickey', 'password'],
  AuthorizedKeysCommand: ['/bin/a', '/bin/b'],
  AuthorizedKeysCommandUser: ['nobody', 'root'],
  AuthorizedKeysFile: ['/a', '/b'],
  AuthorizedPrincipalsCommand: ['/bin/a', '/bin/b'],
  AuthorizedPrincipalsCommandUser: ['nobody', 'root'],
  AuthorizedPrincipalsFile: ['/a', '/b'],
  Banner: ['/a', '/b'],
  CASignatureAlgorithms: ['ssh-ed25519', 'rsa-sha2-512'],
  ChannelTimeout: ['session=1m', 'session=2m'],
  ChrootDirectory: ['/a', '/b'],
  Ciphers: ['aes128-ctr', 'aes256-ctr'],
  DenyGroups: ['a', 'b'],
  DenyUsers: ['a', 'b'],
  FingerprintHash: ['md5', 'sha256'],
  ForceCommand: ['/bin/a', '/bin/b'],
  HostBasedAcceptedKeyTypes: ['ssh-ed25519', 'rsa-sha2-512'],
  HostbasedAcceptedAlgorithms: ['ssh-ed25519', 'rsa-sha2-512'],
  HostKeyAgent: ['/a', '/b'],
  HostKeyAlgorithms: ['ssh-ed25519', 'rsa-sha2-512'],
  IPQoS: ['af11', 'af21'],
  KexAlgorithms: ['curve25519-sha256', 'diffie-hellman-group16-sha512'],
  ListenAddress: ['127.0.0.1', '127.0.0.2'],
  LogLevel: ['INFO', 'DEBUG'],
  LogVerbose: ['kex.c:*:1', 'packet.c:*:1'],
  MACs: ['hmac-sha2-256', 'hmac-sha2-512'],
  MaxStartups: ['10:30:100', '20:30:100'],
  ModuliFile: ['/a', '/b'],
  PAMServiceName: ['a', 'b'],
  PerSourceNetBlockSize: ['32:128', '24:64'],
  PerSourcePenalties: ['crash:10s', 'authfail:7s'],
  PerSourcePenaltyExemptList: ['10.0.0.0/8', '192.168.0.0/16'],
  PermitListen: ['1.2.3.4:5', '1.2.3.4:6'],
  PermitOpen: ['1.2.3.4:5', '1.2.3.4:6'],
  PermitTunnel: ['point-to-point', 'ethernet'],
  PermitUserEnvironment: ['yes', 'no'],
  PidFile: ['/a', '/b'],
  Port: ['2222', '2223'],
  PubkeyAcceptedAlgorithms: ['ssh-ed25519', 'rsa-sha2-512'],
  PubkeyAcceptedKeyTypes: ['ssh-ed25519', 'rsa-sha2-512'],
  PubkeyAuthOptions: ['touch-required', 'verify-required'],
  RDomain: ['%D', 'none'],
  RekeyLimit: ['1G', '2G'],
  RequiredRSASize: ['2048', '3072'],
  RevokedKeys: ['/a', '/b'],
  SecurityKeyProvider: ['/a', '/b'],
  SetEnv: ['A=1', 'B=2'],
  SshdAuthPath: ['/a', '/b'],
  SshdSessionPath: ['/a', '/b'],
  StreamLocalBindMask: ['0111', '0222'],
  Subsystem: ['/bin/a', '/bin/b'],
  SyslogFacility: ['AUTH', 'LOCAL0'],
  TrustedUserCAKeys: ['/a', '/b'],
  UnusedConnectionTimeout: ['1m', '2m'],
  VersionAddendum: ['a', 'b'],
  XAuthLocation: ['/a', '/b'],
};
// Keywords that open a block or read another file: lines of them do not repeat a value.
const STRUCTURE = new Set(['Match', 'Include']);
// What sshd needs beside a keyword to accept it.
const NEEDS = {
  AuthorizedKeysCommand: ['AuthorizedKeysCommandUser nobody'],
  AuthorizedPrincipalsCommand: ['AuthorizedPrincipalsCommandUser nobody'],
};
// A line of a keyword. Subsystem's value starts with the name it is keyed by.
const line = (name, value, key = 'x') => `${name} ${name === 'Subsystem' ? `${key} ` : ''}${value}`;

// A property's schema with its references and `allOf` followed.
function resolved(schema, node) {
  if (node?.$ref) return resolved(schema, schema.definitions[node.$ref.slice('#/definitions/'.length)]);
  if (node?.allOf) return Object.assign({}, ...node.allOf.map(part => resolved(schema, part)), { allOf: undefined });
  return node || {};
}
// The alternatives of a property's schema, with references followed.
const alternatives = (schema, node) => {
  const found = resolved(schema, node);
  return [found, ...(found.anyOf ?? []).flatMap(part => alternatives(schema, part))];
};
// Candidate values of a keyword: listed above, else its enum, else two numbers.
function candidates(schema, name) {
  if (SAMPLES[name]) return SAMPLES[name];
  const all = alternatives(schema, schema.properties[name]);
  const listed = all.find(node => node.enum);
  if (listed) return listed.enum;
  if (all.some(node => [node.type].flat().includes('integer'))) return ['1', '2'];
  return [];
}

// Runs `work` on each item, `size` at a time.
async function pool(items, size, work) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (queue.length) await work(queue.shift());
    }),
  );
}

// The release tag of this sshd, as `V_10_5_P1`, from `sshd -V`, which prints `OpenSSH_10.5p1, …`.
function version() {
  const found = spawnSync(SSHD, ['-V'], { encoding: 'utf8' }).stderr.match(/OpenSSH_(\d+)\.(\d+)p(\d+)/);
  if (!found) throw new Error('Unknown sshd version');
  return `V_${found[1]}_${found[2]}_P${found[3]}`;
}

// The format file generated for this sshd's version, in a new directory.
async function generated() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sshd-format-'));
  await require('../../generate/openssh.cjs').main(version(), out);
  return path.join(out, 'sshd_config.format.json');
}

async function oracle(file) {
  if (!SSHD) return { skipped: 'no sshd' };
  if (!file) {
    const made = await generated();
    try {
      return await oracle(made);
    } finally {
      fs.rmSync(path.dirname(made), { recursive: true, force: true });
    }
  }
  const format = JSON.parse(fs.readFileSync(file, 'utf8'));
  const schema = JSON.parse(fs.readFileSync(file.replace(/\.format\.json$/, '.schema.json'), 'utf8'));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sshd-oracle-'));
  try {
    const keys = ['a', 'b'].map(name => path.join(directory, `host_${name}`));
    for (const key of keys) {
      const made = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
      if (made.status !== 0) return { skipped: `ssh-keygen: ${made.stderr}` };
    }
    SAMPLES.HostKey = SAMPLES.HostDSAKey = keys;
    // Host certificates, signed by a CA of their own, for both host keys.
    const ca = path.join(directory, 'ca');
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', ca]);
    for (const key of keys) spawnSync('ssh-keygen', ['-q', '-s', ca, '-I', 'oracle', '-h', '-n', 'host', `${key}.pub`]);
    SAMPLES.HostCertificate = keys.map(key => `${key}-cert.pub`);
    NEEDS.HostCertificate = keys.map(key => `HostKey ${key}`);
    // `sshd -T` on these lines, after a host key unless the lines name one and after what the keyword needs: the
    // lines it prints, or the error.
    let count = 0;
    const run = (lines, name) => {
      const config = path.join(directory, `sshd_config_${count++}`);
      const hostKey = lines.some(line => /^\s*Host(DSA)?Key\s/.test(line)) ? [] : [`HostKey ${keys[0]}`];
      fs.writeFileSync(config, `${[...hostKey, ...(NEEDS[name] ?? []), ...lines].join('\n')}\n`);
      return new Promise(resolve =>
        execFile(SSHD, ['-T', '-f', config], { encoding: 'utf8' }, (error, stdout, stderr) =>
          resolve(error ? { error: stderr.trim() || error.message } : { lines: new Set(stdout.split('\n')) }),
        ),
      );
    };
    const same = (a, b) => a.size === b.size && [...a].every(line => b.has(line));
    const bare = await run([]);
    if (bare.error) return { skipped: `sshd -T fails on a bare configuration: ${bare.error}` };

    const mismatches = [];
    const checked = { repeat: 0, scope: 0, join: 0, blocks: 0 };

    // Every Match line opens a block that applies: each of two Match blocks sets the value its user sees.
    if (format.keys.Match) {
      const lines = ['Match User one', '  Banner /one', 'Match User two', '  Banner /two'];
      const seen = user => {
        const config = path.join(directory, `sshd_config_match_${user}`);
        fs.writeFileSync(config, `HostKey ${keys[0]}\n${lines.join('\n')}\n`);
        const out = spawnSync(SSHD, ['-T', '-f', config, '-C', `user=${user},host=h,addr=127.0.0.1`], {
          encoding: 'utf8',
        });
        return out.stdout.split('\n').find(line => /^banner /i.test(line));
      };
      const both = /\/one$/.test(seen('one') ?? '') && /\/two$/.test(seen('two') ?? '');
      checked.blocks++;
      if ((format.keys.Match.repeat === 'append') !== both)
        mismatches.push(`Match: repeat says ${format.keys.Match.repeat}, sshd ${both ? 'append' : 'not append'}`);
    }
    // Every Include line reads its file: users allowed in two included files are both allowed.
    if (format.keys.Include) {
      const included = ['a', 'b'].map(user => {
        const file = path.join(directory, `include_${user}`);
        fs.writeFileSync(file, `AllowUsers ${user}\n`);
        return file;
      });
      const result = await run(
        included.map(file => `Include ${file}`),
        'Include',
      );
      const both = ['a', 'b'].every(
        user => result.lines?.has(`allowusers ${user}`) || result.lines?.has(`AllowUsers ${user}`),
      );
      checked.blocks++;
      if ((format.keys.Include.repeat === 'append') !== both)
        mismatches.push(`Include: repeat says ${format.keys.Include.repeat}, sshd ${both ? 'append' : 'not append'}`);
    }
    const omitted = [];
    await pool(Object.entries(format.keys), 8, async ([name, rule]) => {
      if (STRUCTURE.has(name)) return;
      // Two values sshd accepts and prints differently.
      const values = candidates(schema, name);
      let pair;
      for (let i = 0; i < values.length && !pair; i++) {
        const first = await run([line(name, values[i])], name);
        if (first.error) continue;
        for (let j = i + 1; j < values.length && !pair; j++) {
          const second = await run([line(name, values[j])], name);
          if (!second.error && !same(first.lines, second.lines)) pair = [values[i], values[j], first, second];
        }
      }
      if (!pair) {
        omitted.push(name);
        return;
      }
      const [a, b, first, second] = pair;

      // The scope: in a Match block it parses, or sshd says it may not stand there.
      const matched = await run(['Match User nobody', `  ${line(name, a)}`], name);
      const forbidden = /not allowed within a Match block/.test(matched.error ?? '');
      if (!matched.error || forbidden) {
        checked.scope++;
        const expected = (rule.scope ?? []).includes('Match');
        if (expected !== !forbidden) mismatches.push(`${name}: scope says Match ${expected}, sshd ${!forbidden}`);
      }

      let seen;
      if (rule.repeat === 'keyed-first-wins') {
        const both = await run([line(name, a), line(name, b), line(name, b, 'y')], name);
        const has = text => [...(both.lines ?? [])].some(line => line.endsWith(text));
        if (both.error) seen = `error: ${both.error}`;
        else if (has(`x ${a}`) && !has(`x ${b}`) && has(`y ${b}`)) seen = 'keyed-first-wins';
        else seen = 'not keyed-first-wins';
      } else {
        const both = await run([line(name, a), line(name, b)], name);
        if (both.error) seen = `error: ${both.error}`;
        else if (same(both.lines, first.lines)) seen = 'first-wins';
        else if (same(both.lines, second.lines)) seen = 'last-wins';
        else seen = 'append';
      }
      checked.repeat++;

      // An array written on one line with `join`: sshd prints each value as an item of its own, as it prints them
      // alone. A wrong separator makes one other value, such as `publickey,password`.
      if (rule.join) {
        const joined = await run([line(name, `${a}${rule.join}${b}`)], name);
        // The words sshd prints after the keyword.
        const items = result =>
          new Set(
            [...result.lines]
              .filter(text => text.split(' ')[0].toLowerCase() === name.toLowerCase())
              .flatMap(text => text.split(' ').slice(1)),
          );
        checked.join++;
        if (joined.error) mismatches.push(`${name}: join ${JSON.stringify(rule.join)} fails: ${joined.error}`);
        else {
          const got = items(joined);
          if (![...items(first), ...items(second)].every(item => got.has(item)))
            mismatches.push(`${name}: join ${JSON.stringify(rule.join)} does not keep both values as items`);
        }
      }
      if (seen !== rule.repeat) mismatches.push(`${name}: repeat says ${rule.repeat}, sshd ${seen}`);
    });
    return { sshd: SSHD, file, checked, omitted: omitted.sort(), mismatches: mismatches.sort() };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

module.exports = { oracle };
if (require.main === module) {
  oracle(process.argv[2] ? path.resolve(process.argv[2]) : undefined).then(result => {
    if (result.skipped) return console.log(`Skipped: ${result.skipped}`);
    console.log(
      `${result.sshd} on ${result.file}: ${result.checked.repeat} repeat rules, ${result.checked.scope} scopes, ` +
        `${result.checked.join} joins and ${result.checked.blocks} block keywords checked, ` +
        `${result.omitted.length} keywords left out (${result.omitted.join(', ')})`,
    );
    for (const mismatch of result.mismatches) console.log(mismatch);
    if (result.mismatches.length) process.exitCode = 1;
  });
}
