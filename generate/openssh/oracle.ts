// How lines that repeat an sshd_config keyword combine, and whether it may stand in a Match block, asked of sshd
// itself. For each keyword, `sshd -T` prints the configuration it read from lines that set the keyword to one value,
// to another, and to both; and from a Match block that sets it, which sshd refuses for a keyword it allows only at
// the top. The release is built from its tag in a container, or the sshd on this machine is asked.
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Schema } from '../../lib/emit.ts';
import type { FormatExample } from '../../lib/format.ts';
import { schemaExamples } from '../format-examples.ts';

const IMAGE = 'schemas-openssh';
// The release, built from its tag over a distribution's OpenSSL.
export const DOCKERFILE = `FROM debian:trixie-slim
ARG VERSION
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends ca-certificates git build-essential \\
    autoconf automake zlib1g-dev libssl-dev && rm -rf /var/lib/apt/lists/*
RUN git clone -q --depth=1 --branch=\${VERSION} https://github.com/openssh/openssh-portable.git /src \\
 && cd /src && autoreconf && ./configure -q --prefix=/usr/local --sysconfdir=/etc/ssh --with-privsep-path=/var/empty \\
 && make -s -j"$(nproc)" && make -s install-nokeys && cd / && rm -rf /src \\
 && mkdir -p /var/empty && useradd -r -d /var/empty -s /usr/sbin/nologin sshd
`;

// A program's exit status and output.
interface Run {
  status: number | string;
  stdout: string;
  stderr: string;
}

// Where sshd runs: `host` is the directory its configurations are written to, `root` the same directory as sshd sees
// it, and sshd(args) and keygen(args) run the programs.
export interface Sshd {
  host: string;
  root: string;
  sshd(args: string[]): Promise<Run>;
  keygen(args: string[]): Promise<Run>;
  stop(): void;
}

// What sshd showed for a keyword. `match` is left out when sshd neither took nor refused it in a Match block, `join` when
// the keyword takes no array.
export interface Seen {
  repeat: string;
  match?: boolean;
  join?: string | false;
  pair?: string[];
}

// The answer of observe(): what sshd showed for each keyword, and the keywords it could not be asked about.
export interface Observation {
  version: string;
  observed: Record<string, Seen>;
  untested: string[];
}

// A rule of the format file's `keys`.
export type Rule = Schema;

export const available = (): boolean => spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

// Runs a program: its exit status and output.
const run = (file: string, args: string[]): Promise<Run> =>
  new Promise(resolve =>
    execFile(file, args, { encoding: 'utf8', maxBuffer: 1 << 26 }, (error, stdout, stderr) =>
      resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr }),
    ),
  );

// The image of a release, built once.
function image(version: string): string {
  const tag = `${IMAGE}:${version}`;
  if (spawnSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status !== 0)
    execFileSync('docker', ['build', '-q', '--build-arg', `VERSION=${version}`, '-t', tag, '-'], {
      input: DOCKERFILE,
      stdio: ['pipe', 'ignore', 'inherit'],
    });
  return tag;
}

// The release, in a container of its image that sees the directory at /work.
export function container(version: string): Sshd {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'sshd-oracle-'));
  const id = execFileSync('docker', ['run', '-d', '--rm', '-v', `${host}:/work`, image(version), 'sleep', 'infinity'], {
    encoding: 'utf8',
  }).trim();
  const exec = (program: string, args: string[]) => run('docker', ['exec', id, program, ...args]);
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
export function local(): Sshd | undefined {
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
export async function version(sshd: Sshd): Promise<string> {
  const found = (await sshd.sshd(['-V'])).stderr.match(/OpenSSH_(\d+)\.(\d+)p(\d+)/);
  if (!found) throw new Error('Unknown sshd version');
  return `V_${found[1]}_${found[2]}_P${found[3]}`;
}

// Two values each for keywords whose values the schema does not list. Enums and numbers come from the schema.
export const SAMPLES: Record<string, string[]> = {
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
const NEEDS: Record<string, string[]> = {
  AuthorizedKeysCommand: ['AuthorizedKeysCommandUser nobody'],
  AuthorizedPrincipalsCommand: ['AuthorizedPrincipalsCommandUser nobody'],
};
// A line of a keyword, with the name a named keyword's value starts with.
const line = (name: string, value: string, key = 'x'): string => `${name} ${NAMED.has(name) ? `${key} ` : ''}${value}`;

// A property's schema with its references and `allOf` followed.
function resolved(schema: Schema, node?: Schema): Schema {
  if (node?.$ref) return resolved(schema, schema.definitions[node.$ref.slice('#/definitions/'.length)]);
  if (node?.allOf)
    return Object.assign({}, ...node.allOf.map((part: Schema) => resolved(schema, part)), { allOf: undefined });
  return node || {};
}
// The alternatives of a property's schema, with references followed.
const alternatives = (schema: Schema, node?: Schema): Schema[] => {
  const found = resolved(schema, node);
  return [found, ...(found.anyOf ?? []).flatMap((part: Schema) => alternatives(schema, part))];
};
// Candidate values of a keyword: listed above, else its enum, else two numbers.
function candidates(schema: Schema, name: string, samples = SAMPLES): string[] {
  if (samples[name]) return samples[name];
  const all = alternatives(schema, schema.properties[name]);
  const listed = all.find(node => node.enum);
  if (listed) return listed.enum;
  if (all.some(node => [node.type].flat().includes('integer'))) return ['1', '2'];
  return [];
}
// Whether a keyword's schema takes an array: the values of one line.
const takesArray = (schema: Schema, name: string): boolean =>
  alternatives(schema, schema.properties[name]).some(node => [node.type].flat().includes('array'));

// Runs `work` on each item, `size` at a time.
async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (queue.length) await work(queue.shift() as T);
    }),
  );
}

// What sshd shows for each keyword of `schema`, by its configurations. Answers
// { version, observed: { Keyword: { repeat, match, join, pair } }, untested: [Keyword] }: `match` is whether it may
// stand in a Match block, left out when sshd neither took nor refused it there; `join` is the separator one line of
// two values takes, false when sshd does not keep both, left out for a keyword with no array. A keyword is untested
// when no two values its schema or SAMPLES give are ones sshd takes and prints differently.
export async function observe(
  sshd: Sshd,
  schema: Schema,
  { log = (_message: string) => {} } = {},
): Promise<Observation> {
  const samples = { ...SAMPLES };
  const needs: Record<string, string[]> = { ...NEEDS };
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
  const test = async (
    lines: string[],
    name: string,
    extra: string[] = [],
  ): Promise<{ lines?: Set<string>; error?: string }> => {
    const file = `sshd_config_${count++}`;
    const hostKey = lines.some(text => /^\s*Host(DSA)?Key\s/.test(text)) ? [] : [`HostKey ${keys[0]}`];
    fs.writeFileSync(path.join(host, file), `${[...hostKey, ...(needs[name] ?? []), ...lines].join('\n')}\n`);
    const { status, stdout, stderr } = await sshd.sshd(['-T', '-f', `${root}/${file}`, ...extra]);
    return status === 0 ? { lines: new Set(stdout.split('\n')) } : { error: stderr.trim() || `exit ${status}` };
  };
  const same = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every(text => b.has(text));
  const bare = await test([], '');
  if (bare.error) throw new Error(`sshd -T fails on a bare configuration: ${bare.error}`);

  const observed: Record<string, Seen> = {};
  const untested: string[] = [];
  const names = Object.keys(schema.properties);

  // Every Match line opens a block that applies: each of two Match blocks sets the value its user sees.
  if (names.includes('Match')) {
    const lines = ['Match User one', '  Banner /one', 'Match User two', '  Banner /two'];
    const banner = async (user: string) =>
      [...((await test(lines, 'Match', ['-C', `user=${user},host=h,addr=127.0.0.1`])).lines ?? [])].find(text =>
        /^banner /i.test(text),
      );
    const both = /\/one$/.test((await banner('one')) ?? '') && /\/two$/.test((await banner('two')) ?? '');
    const match: Seen = { repeat: both ? 'append' : 'not append' };
    observed.Match = match;
    // A Match line in a Match block opens the next block.
    if (!(await test(['Match User nobody', '  Match User one'], 'Match')).error) match.match = true;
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
    const include: Seen = { repeat: both ? 'append' : 'not append' };
    observed.Include = include;
    // Include may stand in a Match block: it reads the file there.
    const matched = await test(['Match User nobody', `  Include ${root}/include_a`], 'Include');
    if (!matched.error) include.match = true;
  }

  let done = 0;
  await pool(
    names.filter(name => !STRUCTURE.has(name)),
    8,
    async name => {
      // Two values sshd accepts and prints differently.
      const values = candidates(schema, name, samples);
      let pair: [string, string, { lines?: Set<string> }, { lines?: Set<string> }] | undefined;
      for (let i = 0; i < values.length && !pair; i++) {
        const first = await test([line(name, values[i])], name);
        if (first.error) continue;
        for (let j = i + 1; j < values.length && !pair; j++) {
          const second = await test([line(name, values[j])], name);
          if (!second.error && first.lines && second.lines && !same(first.lines, second.lines))
            pair = [values[i], values[j], first, second];
        }
      }
      if (!pair) {
        untested.push(name);
        return;
      }
      const [a, b, first, second] = pair;
      const seen: Seen = { repeat: '' };

      const both = await test([line(name, a), line(name, b)], name);
      if (both.error) seen.repeat = `error: ${both.error}`;
      else if (same(both.lines as Set<string>, first.lines as Set<string>)) seen.repeat = 'first-wins';
      else if (same(both.lines as Set<string>, second.lines as Set<string>)) seen.repeat = 'last-wins';
      else seen.repeat = 'append';
      // A named keyword whose first line of a name wins, and whose lines of other names add up.
      if (NAMED.has(name) && seen.repeat === 'first-wins') {
        const named = await test([line(name, a), line(name, b), line(name, b, 'y')], name);
        const has = (text: string) => [...(named.lines ?? [])].some(shown => shown.endsWith(text));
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
        const items = (result: { lines?: Set<string> }) =>
          new Set(
            [...(result.lines ?? [])]
              .filter(text => text.split(' ')[0].toLowerCase() === name.toLowerCase())
              .flatMap(text => text.split(' ').slice(1)),
          );
        const got = joined.error ? undefined : items(joined);
        seen.join = got !== undefined && [...items(first), ...items(second)].every(item => got.has(item)) && ' ';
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
export async function observed(
  version: string,
  schema: Schema,
  record: string,
  { observe: ask = observe }: { observe?: typeof observe } = {},
): Promise<Observation> {
  if (fs.existsSync(record)) return JSON.parse(fs.readFileSync(record, 'utf8'));
  if (ask === observe && !available())
    throw new Error(`No ${path.relative(process.cwd(), record)} and no Docker to run sshd ${version} in`);
  const sshd = (ask === observe ? container(version) : { stop() {} }) as Sshd;
  let found: Observation;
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
export function confirm(
  keys: Record<string, Rule>,
  seen: Record<string, Seen> = {},
): { keys: Record<string, Rule>; contradicted: Record<string, string> } {
  const contradicted: Record<string, string> = {};
  const out: Record<string, Rule> = {};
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
    const changes: string[] = [];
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
export async function decide(
  version: string,
  keys: Record<string, Rule>,
  schema: Schema,
  record: string,
): Promise<{ keys: Record<string, Rule>; seen: Record<string, Seen> }> {
  const { observed: seen } = await observed(version, schema, record);
  const { keys: out, contradicted } = confirm(keys, seen);
  for (const [keyword, change] of Object.entries(contradicted))
    console.log(`openssh ${version}: sshd -T shows ${keyword} otherwise than servconf.c: ${change}`);
  return { keys: out, seen };
}

// Use the very lines that observe() tried. Single-valued directives have only their winning value in the JSON view.
export function examples(schema: Schema, keys: Record<string, Rule>, seen: Record<string, Seen>): FormatExample[] {
  const probes: FormatExample[] = [];
  for (const name of Object.keys(keys).sort()) {
    const rule = keys[name];
    const shown = seen[name];
    if (rule['x-source'] !== 'observed' || !shown?.pair || shown.repeat !== rule.repeat || shown.join !== rule.join)
      continue;
    const [a, b] = shown.pair;
    let input: string | string[];
    let lines: string[];
    if (rule.repeat === 'keyed-first-wins' && NAMED.has(name)) {
      input = [`x ${a}`, `x ${b}`, `y ${b}`];
      lines = [line(name, a), line(name, b), line(name, b, 'y')];
    } else if (rule.repeat === 'append') {
      input = [a, b];
      lines = [line(name, a), line(name, b)];
    } else if (rule.join) {
      input = [a, b];
      lines = [line(name, `${a}${rule.join}${b}`)];
    } else if (rule.repeat === 'first-wins' || rule.repeat === 'last-wins') {
      input = rule.repeat === 'first-wins' ? a : b;
      lines = [line(name, input)];
    } else continue;
    probes.push({ input: { [name]: input }, output: `${lines.join('\n')}\n` });
  }
  return schemaExamples(schema, probes);
}
