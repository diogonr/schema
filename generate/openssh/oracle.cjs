// How lines that repeat an sshd_config keyword combine, and whether it may stand in a Match block, asked of sshd
// itself. For each keyword, `sshd -T` prints the configuration it read from lines that set the keyword to one value,
// to another, and to both; and from a Match block that sets it, which sshd refuses for a keyword it allows only at
// the top. The release is built from its tag in a container, or the sshd on this machine is asked.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync, spawnSync } = require('node:child_process');

const IMAGE = 'schemas-openssh';
// The release, built from its tag over a distribution's OpenSSL.
const DOCKERFILE = `FROM debian:trixie-slim
ARG VERSION
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends ca-certificates git build-essential \\
    autoconf automake zlib1g-dev libssl-dev && rm -rf /var/lib/apt/lists/*
RUN git clone -q --depth=1 --branch=\${VERSION} https://github.com/openssh/openssh-portable.git /src \\
 && cd /src && autoreconf && ./configure -q --prefix=/usr/local --sysconfdir=/etc/ssh --with-privsep-path=/var/empty \\
 && make -s -j"$(nproc)" && make -s install-nokeys && cd / && rm -rf /src \\
 && mkdir -p /var/empty && useradd -r -d /var/empty -s /usr/sbin/nologin sshd
`;

const available = () => spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

// Runs a program: its exit status and output.
const run = (file, args) =>
  new Promise(resolve =>
    execFile(file, args, { encoding: 'utf8', maxBuffer: 1 << 26 }, (error, stdout, stderr) =>
      resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr }),
    ),
  );

// The image of a release, built once.
function image(version) {
  const tag = `${IMAGE}:${version}`;
  if (spawnSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status !== 0)
    execFileSync('docker', ['build', '-q', '--build-arg', `VERSION=${version}`, '-t', tag, '-'], {
      input: DOCKERFILE,
      stdio: ['pipe', 'ignore', 'inherit'],
    });
  return tag;
}

// Where sshd runs: `host` is the directory its configurations are written to, `root` the same directory as sshd sees
// it, and sshd(args) and keygen(args) run the programs.

// The release, in a container of its image that sees the directory at /work.
function container(version) {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'sshd-oracle-'));
  const id = execFileSync('docker', ['run', '-d', '--rm', '-v', `${host}:/work`, image(version), 'sleep', 'infinity'], {
    encoding: 'utf8',
  }).trim();
  const exec = (program, args) => run('docker', ['exec', id, program, ...args]);
  return {
    host,
    root: '/work',
    sshd: args => exec('/usr/local/sbin/sshd', args),
    keygen: args => exec('/usr/local/bin/ssh-keygen', args),
    stop: () => {
      spawnSync('docker', ['kill', id], { stdio: 'ignore' });
      fs.rmSync(host, { recursive: true, force: true });
    },
  };
}

// The sshd on this machine, if there is one.
const LOCAL = ['/usr/sbin/sshd', '/usr/local/sbin/sshd', '/opt/homebrew/sbin/sshd'].find(file => fs.existsSync(file));
function local() {
  if (!LOCAL) return;
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'sshd-oracle-'));
  return {
    host,
    root: host,
    sshd: args => run(LOCAL, args),
    keygen: args => run('ssh-keygen', args),
    stop: () => fs.rmSync(host, { recursive: true, force: true }),
  };
}

// The release tag of an sshd, as `V_10_5_P1`, from `sshd -V`, which prints `OpenSSH_10.5p1, …`.
async function version(sshd) {
  const found = (await sshd.sshd(['-V'])).stderr.match(/OpenSSH_(\d+)\.(\d+)p(\d+)/);
  if (!found) throw new Error('Unknown sshd version');
  return `V_${found[1]}_${found[2]}_P${found[3]}`;
}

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
// Keywords whose value starts with a name the lines are keyed by.
const NAMED = new Set(['Subsystem']);
// What sshd needs beside a keyword to accept it.
const NEEDS = {
  AuthorizedKeysCommand: ['AuthorizedKeysCommandUser nobody'],
  AuthorizedPrincipalsCommand: ['AuthorizedPrincipalsCommandUser nobody'],
};
// A line of a keyword, with the name a named keyword's value starts with.
const line = (name, value, key = 'x') => `${name} ${NAMED.has(name) ? `${key} ` : ''}${value}`;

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
function candidates(schema, name, samples = SAMPLES) {
  if (samples[name]) return samples[name];
  const all = alternatives(schema, schema.properties[name]);
  const listed = all.find(node => node.enum);
  if (listed) return listed.enum;
  if (all.some(node => [node.type].flat().includes('integer'))) return ['1', '2'];
  return [];
}
// Whether a keyword's schema takes an array: the values of one line.
const takesArray = (schema, name) =>
  alternatives(schema, schema.properties[name]).some(node => [node.type].flat().includes('array'));

// Runs `work` on each item, `size` at a time.
async function pool(items, size, work) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (queue.length) await work(queue.shift());
    }),
  );
}

// What sshd shows for each keyword of `schema`, by its configurations. Answers
// { version, observed: { Keyword: { repeat, match, join, pair } }, untested: [Keyword] }: `match` is whether it may
// stand in a Match block, left out when sshd neither took nor refused it there; `join` is the separator one line of
// two values takes, false when sshd does not keep both, left out for a keyword with no array. A keyword is untested
// when no two values its schema or SAMPLES give are ones sshd takes and prints differently.
async function observe(sshd, schema, { log = () => {} } = {}) {
  const samples = { ...SAMPLES };
  const needs = { ...NEEDS };
  const [host, root] = [sshd.host, sshd.root];
  const keys = ['a', 'b'].map(name => `${root}/host_${name}`);
  for (const key of keys) {
    const made = await sshd.keygen(['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    if (made.status !== 0) throw new Error(`ssh-keygen: ${made.stderr}`);
  }
  samples.HostKey = samples.HostDSAKey = keys;
  // Host certificates, signed by a CA of their own, for both host keys.
  await sshd.keygen(['-q', '-t', 'ed25519', '-N', '', '-f', `${root}/ca`]);
  for (const key of keys)
    await sshd.keygen(['-q', '-s', `${root}/ca`, '-I', 'oracle', '-h', '-n', 'host', `${key}.pub`]);
  samples.HostCertificate = keys.map(key => `${key}-cert.pub`);
  needs.HostCertificate = keys.map(key => `HostKey ${key}`);

  // `sshd -T` on these lines, after a host key unless the lines name one and after what the keyword needs: the lines
  // it prints, or the error.
  let count = 0;
  const test = async (lines, name, extra = []) => {
    const file = `sshd_config_${count++}`;
    const hostKey = lines.some(text => /^\s*Host(DSA)?Key\s/.test(text)) ? [] : [`HostKey ${keys[0]}`];
    fs.writeFileSync(path.join(host, file), `${[...hostKey, ...(needs[name] ?? []), ...lines].join('\n')}\n`);
    const { status, stdout, stderr } = await sshd.sshd(['-T', '-f', `${root}/${file}`, ...extra]);
    return status === 0 ? { lines: new Set(stdout.split('\n')) } : { error: stderr.trim() || `exit ${status}` };
  };
  const same = (a, b) => a.size === b.size && [...a].every(text => b.has(text));
  const bare = await test([]);
  if (bare.error) throw new Error(`sshd -T fails on a bare configuration: ${bare.error}`);

  const observed = {};
  const untested = [];
  const names = Object.keys(schema.properties);

  // Every Match line opens a block that applies: each of two Match blocks sets the value its user sees.
  if (names.includes('Match')) {
    const lines = ['Match User one', '  Banner /one', 'Match User two', '  Banner /two'];
    const banner = async user =>
      [...((await test(lines, 'Match', ['-C', `user=${user},host=h,addr=127.0.0.1`])).lines ?? [])].find(text =>
        /^banner /i.test(text),
      );
    const both = /\/one$/.test((await banner('one')) ?? '') && /\/two$/.test((await banner('two')) ?? '');
    observed.Match = { repeat: both ? 'append' : 'not append' };
    // A Match line in a Match block opens the next block.
    if (!(await test(['Match User nobody', '  Match User one'], 'Match')).error) observed.Match.match = true;
  }
  // Every Include line reads its file: users allowed in two included files are both allowed.
  if (names.includes('Include')) {
    for (const user of ['a', 'b']) fs.writeFileSync(path.join(host, `include_${user}`), `AllowUsers ${user}\n`);
    const result = await test(
      ['a', 'b'].map(user => `Include ${root}/include_${user}`),
      'Include',
    );
    // Newer sshd prints keywords as the manual spells them, older ones in lowercase.
    const shown = new Set([...(result.lines ?? [])].map(text => text.toLowerCase()));
    const both = ['a', 'b'].every(user => shown.has(`allowusers ${user}`));
    observed.Include = { repeat: both ? 'append' : 'not append' };
    // Include may stand in a Match block: it reads the file there.
    const matched = await test(['Match User nobody', `  Include ${root}/include_a`], 'Include');
    if (!matched.error) observed.Include.match = true;
  }

  let done = 0;
  await pool(
    names.filter(name => !STRUCTURE.has(name)),
    8,
    async name => {
      // Two values sshd accepts and prints differently.
      const values = candidates(schema, name, samples);
      let pair;
      for (let i = 0; i < values.length && !pair; i++) {
        const first = await test([line(name, values[i])], name);
        if (first.error) continue;
        for (let j = i + 1; j < values.length && !pair; j++) {
          const second = await test([line(name, values[j])], name);
          if (!second.error && !same(first.lines, second.lines)) pair = [values[i], values[j], first, second];
        }
      }
      if (!pair) {
        untested.push(name);
        return;
      }
      const [a, b, first, second] = pair;
      const seen = {};

      const both = await test([line(name, a), line(name, b)], name);
      if (both.error) seen.repeat = `error: ${both.error}`;
      else if (same(both.lines, first.lines)) seen.repeat = 'first-wins';
      else if (same(both.lines, second.lines)) seen.repeat = 'last-wins';
      else seen.repeat = 'append';
      // A named keyword whose first line of a name wins, and whose lines of other names add up.
      if (NAMED.has(name) && seen.repeat === 'first-wins') {
        const named = await test([line(name, a), line(name, b), line(name, b, 'y')], name);
        const has = text => [...(named.lines ?? [])].some(shown => shown.endsWith(text));
        if (has(`x ${a}`) && !has(`x ${b}`) && has(`y ${b}`)) seen.repeat = 'keyed-first-wins';
      }

      // In a Match block it parses, or sshd says it may not stand there.
      const matched = await test(['Match User nobody', `  ${line(name, a)}`], name);
      if (!matched.error) seen.match = true;
      else if (/not allowed within a Match block/.test(matched.error)) seen.match = false;

      // An array written on one line: sshd prints each value as an item of its own, as it prints them alone. A
      // wrong separator makes one other value, such as `publickey,password`.
      if (takesArray(schema, name) && ['first-wins', 'last-wins'].includes(seen.repeat)) {
        const joined = await test([line(name, `${a} ${b}`)], name);
        // The words sshd prints after the keyword.
        const items = result =>
          new Set(
            [...result.lines]
              .filter(text => text.split(' ')[0].toLowerCase() === name.toLowerCase())
              .flatMap(text => text.split(' ').slice(1)),
          );
        const got = !joined.error && items(joined);
        seen.join = Boolean(got) && [...items(first), ...items(second)].every(item => got.has(item)) && ' ';
      }
      observed[name] = { ...seen, pair: [a, b] };
      if (++done % 25 === 0) log(`${done} keywords tried`);
    },
  );
  const sorted = Object.fromEntries(Object.entries(observed).sort(([x], [y]) => (x < y ? -1 : 1)));
  return { version: await version(sshd), observed: sorted, untested: untested.sort() };
}

// What `sshd -T` showed for each keyword of sshd_config, as observe() answers it. Read from the release's record, a
// file kept because building and running the release takes a while, else asked of the release built in a container
// and recorded there.
async function observed(version, schema, record, { observe: ask = observe } = {}) {
  if (fs.existsSync(record)) return JSON.parse(fs.readFileSync(record, 'utf8'));
  if (ask === observe && !available())
    throw new Error(`No ${path.relative(process.cwd(), record)} and no Docker to run sshd ${version} in`);
  const sshd = ask === observe ? container(version) : { stop() {} };
  let found;
  try {
    found = await ask(sshd, schema, { log: message => console.log(`sshd ${version}: ${message}`) });
  } finally {
    sshd.stop();
  }
  if (found.version !== version) throw new Error(`Asked sshd ${version}, but ${found.version} answered`);
  if (ask === observe) {
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, `${JSON.stringify(found, null, 2)}\n`);
  }
  return found;
}

// The rules each repeat may be.
const REPEATS = new Set(['first-wins', 'last-wins', 'append', 'keyed-first-wins']);

// The keys of sshd_config with what sshd showed in place of what servconf.c reads, and `x-source: observed`, where sshd
// showed both how lines combine and whether the keyword may stand in a Match block, and kept both values of a line
// that joins them. The rest keep servconf.c's. Answers { keys, contradicted }: the keywords where sshd showed
// otherwise, with what changed.
function confirm(keys, seen = {}) {
  const contradicted = {};
  const out = {};
  for (const [name, entry] of Object.entries(keys)) {
    const shown = seen[name];
    if (!shown || !REPEATS.has(shown.repeat) || shown.match === undefined || shown.join === false) {
      out[name] = entry;
      continue;
    }
    const { repeat, 'x-source': _, scope, join, ...rest } = entry;
    out[name] = {
      repeat: shown.repeat,
      'x-source': 'observed',
      ...(shown.match && { scope: ['Match'] }),
      ...(shown.join && { join: shown.join }),
      ...rest,
    };
    const changes = [];
    if (repeat !== shown.repeat) changes.push(`repeat ${repeat} -> ${shown.repeat}`);
    if (Boolean(scope?.includes('Match')) !== shown.match) changes.push(`Match ${!shown.match} -> ${shown.match}`);
    if ((join ?? false) !== (shown.join ?? false))
      changes.push(`join ${JSON.stringify(join ?? null)} -> ${JSON.stringify(shown.join ?? null)}`);
    if (changes.length) contradicted[name] = changes.join(', ');
  }
  return { keys: out, contradicted };
}

// The keys servconf.c gave, decided by what the release's sshd showed, with the keywords where it showed otherwise
// logged.
async function decide(version, keys, schema, record) {
  const { keys: out, contradicted } = confirm(keys, (await observed(version, schema, record)).observed);
  for (const [keyword, change] of Object.entries(contradicted))
    console.log(`openssh ${version}: sshd -T shows ${keyword} otherwise than servconf.c: ${change}`);
  return out;
}

module.exports = { available, container, local, observe, observed, confirm, decide, version, DOCKERFILE, SAMPLES };
