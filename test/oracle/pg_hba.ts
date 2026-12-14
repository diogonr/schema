// Checks pg_hba.schema.json against a real PostgreSQL in Docker: many records go into one pg_hba.conf, and
// `pg_hba_file_rules` says for each line whether the server can read it. The schema must accept a record exactly when
// the server does. `node test/oracle/pg_hba.ts [SCHEMA]` checks that schema, or the published one; it prints the
// mismatches and exits 1 when there is one. Without Docker it skips.
//
// Left out, as a schema of SchemaStore keeps them open for later releases: types, methods, options and values that the
// release does not list. What depends on the build of the server is skipped by its own error, and what no schema can
// see (a regular expression that does not compile, a file that is missing) is not generated.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Ajv } from 'ajv';
import { load, ROOT } from '../../lib/repo.ts';

const IMAGE = () =>
  `postgres:${load(path.join(ROOT, 'postgres/metadata.json')).version.slice('REL_'.length).replace('_', '.')}`;

const TYPES = ['local', 'host', 'hostssl', 'hostnossl', 'hostgssenc', 'hostnogssenc'];
const METHODS = [
  'trust',
  'reject',
  'md5',
  'password',
  'scram-sha-256',
  'ident',
  'peer',
  'ldap',
  'cert',
  'oauth',
  'gss',
  'sspi',
  'pam',
  'bsd',
];
const ADDRESSES = [
  undefined,
  'all',
  'samehost',
  'samenet',
  'localhost',
  '.example.com',
  '127.0.0.1',
  '127.0.0.1/32',
  '10.0.0.0/8',
  '10.0.0.0/33',
  '::1',
  '::1/128',
  'fe80::/129',
  'localhost/24',
];
const NETMASKS = [undefined, '255.0.0.0', 'ffff::', 'nothing'];
const LDAP = { ldapserver: 'ldap.example.com', ldapbasedn: 'dc=example' };
const OPTIONS: (Record<string, string> | undefined)[] = [
  undefined,
  { map: 'm' },
  { clientcert: 'verify-ca' },
  { clientcert: 'verify-full' },
  { clientname: 'DN' },
  { pamservice: 'postgresql' },
  { krb_realm: 'R' },
  { include_realm: '0' },
  { compat_realm: '1' },
  { upn_username: '1' },
  { ldapserver: 'ldap.example.com' },
  LDAP,
  { ...LDAP, ldapport: '389' },
  { ...LDAP, ldapport: '0' },
  { ...LDAP, ldapscheme: 'ldaps', ldaptls: '1' },
  { ...LDAP, ldapsearchattribute: 'uid' },
  { ...LDAP, ldapsearchfilter: '(uid=$username)' },
  { ...LDAP, ldapsearchattribute: 'uid', ldapsearchfilter: '(uid=$username)' },
  { ldapserver: 'ldap.example.com', ldapprefix: 'uid=' },
  { ...LDAP, ldapprefix: 'uid=' },
  { ldapserver: 'ldap.example.com', ldapsuffix: ',dc=x', ldapbinddn: 'cn=x' },
  { issuer: 'https://example.com', scope: 'openid' },
  { issuer: 'https://example.com' },
  { issuer: 'https://example.com', scope: 'openid', map: 'm' },
  { issuer: 'https://example.com', scope: 'openid', delegate_ident_mapping: '1' },
  { issuer: 'https://example.com', scope: 'openid', map: 'm', delegate_ident_mapping: '1' },
  { issuer: 'https://example.com', scope: 'openid', 'validator.foo': 'bar' },
];
const NAMES: (string | string[])[] = ['all', 'sameuser', 'replication', '+group', '/^db\\d+$', ['a', 'b']];

// One record of the file, as the schema reads it.
type Name = string | string[];
interface HbaRecord {
  type: string;
  database: Name;
  user: Name;
  address?: string;
  netmask?: string;
  method: string;
  options?: Options;
}
type Options = Record<string, string>;

// Every type and method with every option, every type with every address, and every name form.
export function* records(): Generator<HbaRecord> {
  const record = (
    type: string,
    method: string,
    address?: string,
    netmask?: string,
    options?: Options,
    database: Name = 'all',
    user: Name = 'all',
  ): HbaRecord => ({
    type,
    database,
    user,
    ...(address !== undefined && { address }),
    ...(netmask !== undefined && { netmask }),
    method,
    ...(options && { options }),
  });
  for (const type of TYPES)
    for (const method of METHODS)
      for (const options of OPTIONS)
        yield record(type, method, type === 'local' ? undefined : '127.0.0.1/32', undefined, options);
  // Without an address, a netmask would be read as one.
  for (const type of TYPES)
    for (const address of ADDRESSES)
      for (const netmask of address === undefined ? [undefined] : NETMASKS)
        yield record(type, 'trust', address, netmask);
  for (const name of NAMES) yield record('local', 'trust', undefined, undefined, undefined, name, name);
}

const quoted = (value: string): string =>
  /[\s",#=]/.test(value) && !/^"/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
const list = (value: Name): string => [value].flat().map(quoted).join(',');
export function line({ type, database, user, address, netmask, method, options }: HbaRecord): string {
  const given = Object.entries(options ?? {}).map(([name, value]) => `${name}=${quoted(String(value))}`);
  return [type, list(database), list(user), address, netmask, method, ...given].filter(Boolean).join(' ');
}

const docker = (args: string[], input?: string) =>
  spawnSync('docker', args, { encoding: 'utf8', input, maxBuffer: 1 << 26 });
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);

// Line number to the server's error, or null, for the lines of one file.
function server(lines: string[]): { skipped: string } | { errors: Map<number, string | null> } {
  const started = docker([
    'run',
    '--detach',
    '--rm',
    '--env',
    'POSTGRES_HOST_AUTH_METHOD=trust',
    IMAGE(),
    '-c',
    'ssl=on',
    '-c',
    'ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem',
    '-c',
    'ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key',
    '-c',
    'ssl_ca_file=/etc/ssl/certs/ssl-cert-snakeoil.pem',
    '-c',
    'oauth_validator_libraries=oracle',
  ]);
  if (started.status !== 0) return { skipped: `docker run: ${started.stderr.trim()}` };
  const id = started.stdout.trim();
  try {
    const psql = (sql: string) =>
      docker(['exec', id, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-At', '-F', '\t', '-c', sql]);
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++, pause()) ready = psql('select 1').status === 0;
    if (!ready) return { skipped: 'PostgreSQL did not start' };
    const written = docker(['exec', '-i', id, 'sh', '-c', 'cat > "$PGDATA/pg_hba.conf"'], `${lines.join('\n')}\n`);
    if (written.status !== 0) throw new Error(written.stderr);
    // The view reads the file as it is, without a reload: the connection above is already allowed.
    const rows = docker([
      'exec',
      id,
      'psql',
      '-U',
      'postgres',
      '-At',
      '-F',
      '\t',
      '-c',
      "select line_number, coalesce(replace(error, chr(10), ' '), '') from pg_hba_file_rules order by rule_number",
    ]);
    if (rows.status !== 0) throw new Error(rows.stderr);
    return {
      errors: new Map(
        rows.stdout
          .trim()
          .split('\n')
          .map(row => row.split('\t'))
          .map(([number, error]) => [Number(number), error || null]),
      ),
    };
  } finally {
    docker(['rm', '--force', id]);
  }
}

// Errors of the build and of the server's settings, not of the record.
const ENVIRONMENT = /not supported by this build|oauth_validator_libraries|not supported on this platform/;

export function oracle(file = path.join(ROOT, 'postgres/pg_hba.schema.json')) {
  if (docker(['info']).status !== 0) return { skipped: 'no Docker' };
  const all = [...records()];
  const served = server(all.map(line));
  if ('skipped' in served) return served;
  const { errors } = served;
  const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
  const validate = new Ajv({ strict: false, logger: false }).compile(schema);
  const mismatches: string[] = [];
  let checked = 0,
    rejected = 0;
  for (const [i, record] of all.entries()) {
    if (!errors.has(i + 1)) throw new Error(`No rule of line ${i + 1}: ${line(record)}`);
    const error = errors.get(i + 1);
    if (error && ENVIRONMENT.test(error)) continue;
    checked++;
    if (error) rejected++;
    if (validate([record]) === Boolean(error))
      mismatches.push(`${line(record)}: ${error ? `server: ${error}` : 'the server takes it, the schema does not'}`);
  }
  return { image: IMAGE(), file, checked, rejected, mismatches };
}

if (import.meta.main) {
  const result = oracle(process.argv[2] && path.resolve(process.argv[2]));
  if ('skipped' in result) console.log(`Skipped: ${result.skipped}`);
  else {
    console.log(`${result.image} on ${result.file}: ${result.checked} records checked, ${result.rejected} rejected`);
    for (const mismatch of result.mismatches.slice(0, 100)) console.log(mismatch);
    if (result.mismatches.length) console.log(`${result.mismatches.length} mismatches`);
    if (result.mismatches.length) process.exitCode = 1;
  }
}
