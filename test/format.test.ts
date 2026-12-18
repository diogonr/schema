import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as sshdOracle from '../generate/openssh/oracle.ts';
import type { Evidence } from '../generate/podman/probes.ts';
import * as quadletOracle from '../generate/podman/quadlet.ts';
import * as systemdOracle from '../generate/systemd/oracle.ts';
import { emit } from '../lib/emit.ts';
import { verifyExamples, verifyFormat } from '../lib/format.ts';
import { holds } from '../lib/tag.ts';
import { generator } from './load.ts';

const openssh = await generator('openssh');

const ROOT = path.join(import.meta.dirname, '..');
const load = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('format: every format file follows format.schema.json and names only keys its schema has', () => {
  const files = fs.globSync(['*/*.format.json', '*/*/*.format.json'], { cwd: ROOT, exclude: ['node_modules/**'] });
  assert.ok(files.includes('openssh/sshd_config.format.json'));
  for (const file of files) {
    const schema = load(path.join(ROOT, file.replace(/\.format\.json$/, '.schema.json')));
    verifyFormat(load(path.join(ROOT, file)), schema, file);
    // The release lists it.
    assert.ok(load(path.join(ROOT, path.dirname(file), 'metadata.json')).files.includes(path.basename(file)), file);
  }
});

test('format: published examples follow their schema and format and are listed in metadata', () => {
  const files = fs.globSync(['*/*.format.json', '*/*/*.format.json'], { cwd: ROOT, exclude: ['node_modules/**'] });
  const companions: string[] = [];
  for (const file of files) {
    const format = load(path.join(ROOT, file));
    const schema = load(path.join(ROOT, file.replace(/\.format\.json$/, '.schema.json')));
    const version = format.upstream.version;
    const recordFile = (directory: string) => path.join(ROOT, 'generate', directory, `${version}.json`);
    const record = (directory: string) => load(recordFile(directory));
    const quadletRecord = recordFile('podman/repeat');
    const expected =
      format.syntax === 'openssh'
        ? sshdOracle.examples(schema, format.keys, record('openssh/observed').observed)
        : format.syntax === 'systemd'
          ? systemdOracle.examples(schema, format, record('systemd/repeat').observed)
          : quadletOracle.examples(schema, format, fs.existsSync(quadletRecord) ? load(quadletRecord) : undefined);
    const companion = file.replace(/\.format\.json$/, '.format.examples.json');
    if (!expected.length) {
      assert.ok(!fs.existsSync(path.join(ROOT, companion)), companion);
      continue;
    }
    companions.push(companion);
    const document = load(path.join(ROOT, companion));
    assert.deepEqual(document, { examples: expected }, companion);
    verifyExamples(document, format, schema, companion);
    assert.ok(load(path.join(ROOT, path.dirname(file), 'metadata.json')).files.includes(path.basename(companion)));
  }
  assert.deepEqual(
    fs
      .globSync(['*/*.format.examples.json', '*/*/*.format.examples.json'], { cwd: ROOT, exclude: ['node_modules/**'] })
      .sort(),
    companions.sort(),
  );
});

test('format: examples refuse invalid values, unknown directives and wrong sections', () => {
  const schema = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    properties: {
      Service: { type: 'object', properties: { ExecStart: { type: 'string' } } },
      Unit: { type: 'object', properties: { Description: { type: 'string' } } },
    },
  };
  const format = { syntax: 'systemd', keys: { ExecStart: { repeat: 'append', scope: ['Service'] } } };
  const check = (input: unknown, output: unknown = '[Service]\nExecStart=/bin/true\n') =>
    verifyExamples({ examples: [{ input, output }] }, format, schema, 'example');
  check({ Service: { ExecStart: '/bin/true' } });
  assert.throws(() => check({ Service: { ExecStart: 1 } }), /must be string/);
  assert.throws(() => check({ Service: { Unknown: 'x' } }), /Service.Unknown/);
  assert.throws(() => check({ Unit: { ExecStart: 'x' } }), /Unit.ExecStart/);
  assert.throws(() => check({ ExecStart: 'x' }), /no format rule/);
  assert.throws(() => check({ Service: { ExecStart: '/bin/true' } }, ''), /native output string/);
  assert.throws(() => check({ Service: { ExecStart: '/bin/true' } }, 'ExecStart=/bin/true'), /newline/);
  assert.throws(
    () => check({ Service: { ExecStart: '/bin/true' } }, 'ExecStart=/bin/true\n'),
    /missing output section/,
  );
});

// Independent native byte expectations using synthetic observations. They stay stable as release recordings change.
const string = { type: 'string' };
const array = { type: 'array', items: string };
const object = (properties: Record<string, unknown>) => ({ type: 'object', properties });
const schemaOf = (properties: Record<string, unknown>) => ({
  $schema: 'http://json-schema.org/draft-07/schema#',
  ...object(properties),
});
const rule = (repeat: string, scope?: string) => ({ repeat, 'x-source': 'observed', ...(scope && { scope: [scope] }) });
const upstream = { url: 'u', version: 'v' };

test('openssh: examples keep joined words, repeated lines and the named probe in native order', () => {
  const schema = schemaOf({
    AuthorizedKeysFile: array,
    Port: { type: 'array', items: { type: 'integer' } },
    Subsystem: array,
  });
  const keys = {
    AuthorizedKeysFile: { ...rule('first-wins'), join: ' ' },
    Port: rule('append'),
    Subsystem: rule('keyed-first-wins'),
  };
  const seen = {
    AuthorizedKeysFile: { repeat: 'first-wins', join: ' ', pair: ['/a', '/b'] },
    Port: { repeat: 'append', pair: ['2222', '2223'] },
    Subsystem: { repeat: 'keyed-first-wins', pair: ['/bin/a', '/bin/b'] },
  };
  assert.deepEqual(sshdOracle.examples(schema, keys, seen), [
    { input: { AuthorizedKeysFile: ['/a', '/b'] }, output: 'AuthorizedKeysFile /a /b\n' },
    { input: { Port: [2222, 2223] }, output: 'Port 2222\nPort 2223\n' },
    {
      input: { Subsystem: ['x /bin/a', 'x /bin/b', 'y /bin/b'] },
      output: 'Subsystem x /bin/a\nSubsystem x /bin/b\nSubsystem y /bin/b\n',
    },
  ]);
  keys.Port['x-source'] = 'source';
  keys.AuthorizedKeysFile.join = ',';
  assert.equal(sshdOracle.examples(schema, keys, seen).length, 1);
});

test('systemd: examples keep exact section headers, reset lines, keyed replacements and winning scalars', () => {
  const schema = schemaOf({
    Service: object({
      ExecStart: array,
      Environment: array,
      Type: string,
      Toggle: { type: 'boolean' },
      Number: { type: 'integer' },
    }),
  });
  const format = {
    syntax: 'systemd',
    upstream,
    keys: {
      ExecStart: rule('append-empty-resets', 'Service'),
      Environment: rule('keyed-last-wins', 'Service'),
      Type: rule('last-wins', 'Service'),
      Toggle: rule('last-wins', 'Service'),
      Number: rule('append-empty-resets', 'Service'),
    },
  };
  const seen: Record<string, systemdOracle.Observed> = {
    'Service.ExecStart': { repeat: 'append', resets: true, pair: ['/bin/a', '/bin/b'] },
    'Service.Environment': { repeat: 'append', resets: true, keyed: 'last-wins', pair: ['A=1', 'B=2'] },
    'Service.Type': { repeat: 'last-wins', pair: ['simple', 'oneshot'] },
    'Service.Toggle': { repeat: 'last-wins', pair: ['yes', 'no'] },
    'Service.Number': { repeat: 'append', resets: true, pair: ['1', '2'] },
  };
  assert.deepEqual(systemdOracle.examples(schema, format, seen), [
    { input: { Service: { Environment: ['A=1', 'A=2'] } }, output: '[Service]\nEnvironment=A=1\nEnvironment=A=2\n' },
    {
      input: { Service: { ExecStart: ['/bin/a', '', '/bin/b'] } },
      output: '[Service]\nExecStart=/bin/a\nExecStart=\nExecStart=/bin/b\n',
    },
    { input: { Service: { Toggle: false } }, output: '[Service]\nToggle=no\n' },
    { input: { Service: { Type: 'oneshot' } }, output: '[Service]\nType=oneshot\n' },
  ]);
});

test('quadlet: examples preserve the recorded setup, reset order and keyed replacement', () => {
  const schema = schemaOf({ Container: object({ Image: string, Volume: array, Environment: array }) });
  const format = {
    syntax: 'quadlet',
    upstream,
    keys: {
      Image: rule('last-wins', 'Container'),
      Volume: rule('append-empty-resets', 'Container'),
      Environment: rule('keyed-last-wins', 'Container'),
    },
  };
  const base = { Image: 'localhost/base' };
  const evidence: Evidence = {
    version: 'v',
    observed: {
      'Container.Image': 'last-wins',
      'Container.Volume': 'append-empty-resets',
      'Container.Environment': 'keyed-last-wins',
    },
    samples: {
      'Container.Image': { pair: ['localhost/a', 'localhost/b'], base },
      'Container.Volume': { pair: ['/a:/a', '/b:/b'], base },
      'Container.Environment': { pair: ['A=1', 'B=2'], base, replacement: 'A=3' },
    },
  };
  assert.deepEqual(quadletOracle.examples(schema, format, evidence), [
    {
      input: { Container: { Image: 'localhost/base', Environment: ['A=1', 'B=2', 'A=3'] } },
      output: '[Container]\nImage=localhost/base\nEnvironment=A=1\nEnvironment=B=2\nEnvironment=A=3\n',
    },
    { input: { Container: { Image: 'localhost/b' } }, output: '[Container]\nImage=localhost/b\n' },
    {
      input: { Container: { Image: 'localhost/base', Volume: ['/a:/a', '', '/b:/b'] } },
      output: '[Container]\nImage=localhost/base\nVolume=/a:/a\nVolume=\nVolume=/b:/b\n',
    },
  ]);
  assert.deepEqual(quadletOracle.examples(schema, format, { version: 'v', observed: evidence.observed }), []);
});

test('format: refuses an unknown word and a key the schema does not have', () => {
  const schema = { type: 'object', properties: { Port: {} }, patternProperties: { '^X-': {} } };
  const format = (keys: Record<string, unknown>) => ({
    $schema: 's',
    syntax: 'openssh',
    upstream: { url: 'u', version: 'v' },
    keys,
  });
  verifyFormat(format({ Port: { repeat: 'append' }, 'X-a': { repeat: 'last-wins' } }), schema);
  assert.throws(() => verifyFormat(format({ Port: { repeat: 'append', 'x-value': 'socket' } }), schema), /x-value/);
  assert.throws(() => verifyFormat(format({ Port: { repeat: 'sometimes' } }), schema), /repeat/);
  assert.throws(() => verifyFormat(format({ Gone: { repeat: 'append' } }), schema), /Gone/);
  assert.throws(() => verifyFormat({ ...format({}), origin: { url: 'u', version: 'v' } }, schema), /origin/);
});

test('format: emit writes the format file beside its schema and lists it', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'format-'));
  const schemas = { x: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { A: {} } } };
  const upstream = { url: 'u', version: '1' };
  emit(out, {
    schemas,
    formats: {
      x: {
        syntax: 's',
        upstream,
        keys: { A: { repeat: 'append' } },
        examples: () => [{ input: { A: ['a', 'b'] }, output: 'A=a\nA=b\n' }],
      },
    },
    version: '1',
  });
  assert.deepEqual(load(path.join(out, 'x.format.json')).keys, { A: { repeat: 'append' } });
  assert.ok(load(path.join(out, 'metadata.json')).files.includes('x.format.json'));
  assert.deepEqual(load(path.join(out, 'x.format.examples.json')), {
    examples: [{ input: { A: ['a', 'b'] }, output: 'A=a\nA=b\n' }],
  });
  assert.ok(load(path.join(out, 'metadata.json')).files.includes('x.format.examples.json'));
  assert.throws(
    () => emit(out, { schemas, formats: { x: { syntax: 's', upstream, keys: { B: { repeat: 'append' } } } } }),
    /B/,
  );
  fs.rmSync(out, { recursive: true, force: true });
});

// A servconf.c in small: each way a case stores its value.
const SERVCONF = `static struct {
	const char *name;
	ServerOpCodes opcode;
	u_int flags;
} keywords[] = {
	{ "allowusers", sAllowUsers, SSHCFG_ALL },
	{ "authenticationmethods", sAuthenticationMethods, SSHCFG_ALL },
	{ "authorizedkeysfile", sAuthorizedKeysFile, SSHCFG_ALL },
	{ "revokedkeys", sRevokedKeys, SSHCFG_ALL },
	{ "subsystem", sSubsystem, SSHCFG_ALL },
	{ "pidfile", sPidFile, SSHCFG_GLOBAL },
	{ "forcecommand", sForceCommand, SSHCFG_ALL },
	{ "fingerprinthash", sFingerprintHash, SSHCFG_GLOBAL },
	{ "pubkeyauthoptions", sPubkeyAuthOptions, SSHCFG_ALL },
	{ "match", sMatch, SSHCFG_ALL },
};
static int
process_server_config_line_depth(void)
{
	switch (opcode) {
	case sAllowUsers:
		while ((arg = argv_next(&ac, &av)) != NULL) {
			opt_array_append(filename, linenum, keyword, &options->allow_users, &options->num_allow_users, arg);
		}
		break;
	case sAuthenticationMethods:
		found = options->num_auth_methods == 0;
		while ((arg = argv_next(&ac, &av)) != NULL)
			opt_array_append(filename, linenum, keyword, &strs, &nstrs, arg);
		if (found && *activep) {
			options->auth_methods = strs;
			strs = NULL;
		}
		break;
	case sAuthorizedKeysFile:
		chararrayptr = &options->authorized_keys_files;
 parse_filenames:
		found = *uintptr == 0;
		while ((arg = argv_next(&ac, &av)) != NULL) {
			arg2 = tilde_expand_filename(arg, getuid());
			opt_array_append(filename, linenum, keyword, &strs, &nstrs, arg2);
		}
		if (found && *activep) {
			*chararrayptr = strs;
			strs = NULL;
		}
		break;
	case sRevokedKeys:
		chararrayptr = &options->revoked_keys_files;
		goto parse_filenames;
	case sSubsystem:
		options->subsystem_name[options->num_subsystems] = xstrdup(arg);
		options->subsystem_command[options->num_subsystems] = xstrdup(arg2);
		break;
	case sPidFile:
		charptr = &options->pid_file;
		arg = argv_next(&ac, &av);
		if (*activep && *charptr == NULL)
			*charptr = derelativise_path(arg);
		break;
	case sForceCommand:
		if (*activep && options->adm_forced_command == NULL)
			options->adm_forced_command = xstrdup(str + len);
		break;
	case sFingerprintHash:
		arg = argv_next(&ac, &av);
		if (*activep)
			options->fingerprint_hash = value;
		break;
	case sPubkeyAuthOptions:
		while ((arg = argv_next(&ac, &av)) != NULL) {
			value |= 1;
		}
		if (*activep && options->pubkey_auth_options == -1)
			options->pubkey_auth_options = value;
		break;
	case sMatch:
		break;
	default:
		break;
	}
}
`;
const PAGE = `.Nm sshd_config\n.Bl -tag\n${[
  'AllowUsers',
  'AuthenticationMethods',
  'AuthorizedKeysFile',
  'RevokedKeys',
  'Subsystem',
  'PidFile',
  'ForceCommand',
  'FingerprintHash',
  'PubkeyAuthOptions',
  'Match',
]
  .map(name => `.It Cm ${name}\nText.\n`)
  .join('')}.El\n`;

test('openssh: reads how repeated lines combine, where keywords may stand and what values are', async () => {
  const { keys, schema } = await openssh.read(SERVCONF, PAGE, 'sshd_config');
  const repeat = Object.fromEntries(
    Object.entries(keys).map(([name, rule]) => [name, (rule as { repeat: string }).repeat]),
  );
  assert.deepEqual(repeat, {
    AllowUsers: 'append',
    // Several values on a line, but only the first line counts.
    AuthenticationMethods: 'first-wins',
    AuthorizedKeysFile: 'first-wins',
    RevokedKeys: 'first-wins',
    Subsystem: 'keyed-first-wins',
    PidFile: 'first-wins',
    ForceCommand: 'first-wins',
    FingerprintHash: 'last-wins',
    PubkeyAuthOptions: 'first-wins',
    Match: 'append',
  });
  // An array is one line's values where lines do not add up, and one line per item where they do.
  assert.equal(keys.AuthenticationMethods.join, ' ');
  assert.equal(keys.AuthorizedKeysFile.join, ' ');
  assert.equal(keys.AllowUsers.join, undefined);
  assert.equal(keys.Subsystem.join, undefined);
  assert.equal(keys.FingerprintHash.join, undefined);
  assert.deepEqual(keys.AllowUsers.scope, ['Match']);
  assert.equal(keys.PidFile.scope, undefined);
  assert.equal(keys.PidFile['x-value'], 'path');
  assert.equal(keys.RevokedKeys['x-value'], 'path');
  assert.equal(keys.ForceCommand['x-value'], 'command');
  assert.equal(keys.Subsystem['x-value'], undefined);
  assert.equal(keys.AllowUsers['x-value'], undefined);
  assert.equal(keys.PidFile['x-docs'], 'sshd_config(5)#PidFile');
  assert.deepEqual(Object.keys(keys).sort(), Object.keys(schema.properties).sort());
});

test('openssh: reads where keywords may stand from the macros of servconf.h', async () => {
  const source = `static struct { const char *name; ServerOpCodes opcode; u_int flags; } keywords[] = {
	SSHD_CONFIG_ENTRIES
};
static int
process_server_config_line_depth(void)
{
	switch (opcode) {
	case sPidFile:
		if (*activep && options->pid_file == NULL)
			options->pid_file = derelativise_path(arg);
		break;
	case sAllowUsers:
		while ((arg = argv_next(&ac, &av)) != NULL)
			opt_array_append(filename, linenum, keyword, &options->allow_users, &options->num_allow_users, arg);
		break;
	default:
		break;
	}
}
`;
  const header = `#define SSHD_CONFIG_ENTRIES \\
SSHCONF_STRING(pid_file, PidFile, SSHCFG_GLOBAL, SSHCFG_COPY_NONE) \\
SSHCONF_STRARRAY(allow_users, num_allow_users, AllowUsers, SSHCFG_ALL, SSHCFG_COPY_MATCH)
`;
  const { keys } = await openssh.read(source, PAGE, 'sshd_config', header);
  assert.deepEqual(keys.PidFile, {
    repeat: 'first-wins',
    'x-source': 'source',
    'x-value': 'path',
    'x-docs': 'sshd_config(5)#PidFile',
  });
  assert.deepEqual(keys.AllowUsers, {
    repeat: 'append',
    'x-source': 'source',
    scope: ['Match'],
    'x-docs': 'sshd_config(5)#AllowUsers',
  });
});

test('openssh: what sshd -T showed decides a keyword, and marks it observed', () => {
  const keys: Record<string, Record<string, unknown>> = {
    PidFile: { repeat: 'first-wins', 'x-source': 'source', 'x-value': 'path', 'x-docs': 'sshd_config(5)#PidFile' },
    AllowUsers: { repeat: 'append', 'x-source': 'source', scope: ['Match'] },
    AuthenticationMethods: { repeat: 'first-wins', 'x-source': 'source', scope: ['Match'], join: ' ' },
    StreamLocalBindMask: { repeat: 'last-wins', 'x-source': 'source', scope: ['Match'] },
    UsePAM: { repeat: 'first-wins', 'x-source': 'source' },
    Banner: { repeat: 'first-wins', 'x-source': 'source', scope: ['Match'] },
    Include: { repeat: 'append', 'x-source': 'source', scope: ['Match'] },
  };
  const { keys: out, contradicted } = sshdOracle.confirm(keys, {
    PidFile: { repeat: 'first-wins', match: false, pair: ['/a', '/b'] },
    AllowUsers: { repeat: 'append', match: true, pair: ['a', 'b'] },
    AuthenticationMethods: { repeat: 'first-wins', match: true, join: ' ', pair: ['publickey', 'password'] },
    // sshd showed otherwise: what it showed wins.
    StreamLocalBindMask: { repeat: 'first-wins', match: true, pair: ['0111', '0222'] },
    // Neither taken nor refused in a Match block: the scope is untested.
    Banner: { repeat: 'first-wins', pair: ['/a', '/b'] },
    // Not a rule a format file has.
    Include: { repeat: 'not append', match: true },
  });
  assert.deepEqual(out.PidFile, {
    repeat: 'first-wins',
    'x-source': 'observed',
    'x-value': 'path',
    'x-docs': 'sshd_config(5)#PidFile',
  });
  assert.deepEqual(out.AllowUsers, { repeat: 'append', 'x-source': 'observed', scope: ['Match'] });
  assert.deepEqual(out.AuthenticationMethods, {
    repeat: 'first-wins',
    'x-source': 'observed',
    scope: ['Match'],
    join: ' ',
  });
  assert.deepEqual(out.StreamLocalBindMask, { repeat: 'first-wins', 'x-source': 'observed', scope: ['Match'] });
  // Keywords sshd could not show keep what servconf.c reads.
  for (const name of ['UsePAM', 'Banner', 'Include']) assert.deepEqual(out[name], keys[name]);
  assert.deepEqual(contradicted, { StreamLocalBindMask: 'repeat last-wins -> first-wins' });
});

test('openssh: reads what sshd -T showed from the release record, and asks only without one', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sshd-record-'));
  const record = path.join(directory, 'V_1_0_P1.json');
  const answer = { version: 'V_1_0_P1', observed: { PidFile: { repeat: 'first-wins', match: false } }, untested: [] };
  let asked = 0;
  const observe = async () => {
    asked++;
    return answer;
  };
  // An injected oracle is not recorded.
  assert.deepEqual(await sshdOracle.observed('V_1_0_P1', {}, record, { observe }), answer);
  assert.equal(asked, 1);
  assert.ok(!fs.existsSync(record));
  fs.writeFileSync(record, JSON.stringify(answer));
  assert.deepEqual(await sshdOracle.observed('V_1_0_P1', {}, record, { observe }), answer);
  assert.equal(asked, 1);
  // A record names the release it was asked of.
  await assert.rejects(sshdOracle.observed('V_2_0_P1', {}, path.join(directory, 'x.json'), { observe }));
  fs.rmSync(directory, { recursive: true, force: true });
});

test('openssh: the record of the published release confirms most sshd keywords', () => {
  const published = load(path.join(ROOT, 'openssh/versions.json')).versions[0].version;
  const file = path.join(ROOT, 'generate/openssh/observed', `${published}.json`);
  assert.ok(fs.existsSync(file), `no record of sshd ${published}`);
  const { version, observed } = load(file);
  assert.equal(version, published);
  assert.ok(Object.keys(observed).length > 90);
});

test('format: a release whose format file changed is not the one its tag holds', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'holds-'));
  const files: Record<string, string> = {
    'x.schema.json': '{"type":"object"}',
    'x.format.json': '{"keys":{"A":{"repeat":"append"}}}',
    'x.format.examples.json': '{"examples":[{"input":{"A":"a"},"output":"A=a"}]}',
  };
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(directory, file), text);
  const tagged = { ...files };
  const run = ([command, ...args]: string[]) =>
    command === 'ls-tree' ? Object.keys(tagged).join('\n') : tagged[args[0].slice(args[0].indexOf(':') + 1)];
  assert.ok(holds('app/1', directory, run));
  tagged['x.format.examples.json'] = '{"examples":[]}';
  assert.ok(!holds('app/1', directory, run));
  delete tagged['x.format.examples.json'];
  assert.ok(!holds('app/1', directory, run));
  tagged['x.format.examples.json'] = files['x.format.examples.json'];
  tagged['x.format.json'] = '{"keys":{"A":{"repeat":"first-wins"}}}';
  assert.ok(!holds('app/1', directory, run));
  delete tagged['x.format.json'];
  assert.ok(!holds('app/1', directory, run));
  fs.rmSync(directory, { recursive: true, force: true });
});
