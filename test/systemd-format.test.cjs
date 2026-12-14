const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verifyFormat } = require('../lib/format.cjs');
const oracle = require('../generate/systemd/oracle.cjs');
const systemd = require('../generate/systemd.cjs');
const quadlet = require('../generate/podman/quadlet.cjs');

test('systemd oracle: tells the rules apart by what systemctl shows', () => {
  // `none`, `a`, `b`, `ab` (a then b), `aeb` (a, empty, b); `a2` is a's name with b's value, `aa2` a then a2.
  const shown = (ab, aeb, extra = {}) => oracle.classify({ none: '', a: 'A', b: 'B', ab, aeb, ...extra });
  assert.deepEqual(shown('A', 'A'), { repeat: 'first-wins' });
  assert.deepEqual(shown('B', 'B'), { repeat: 'last-wins' });
  assert.deepEqual(shown('A B', 'A B'), { repeat: 'append' });
  assert.deepEqual(shown('A B', 'B'), { repeat: 'append', resets: true });
  // An empty line that does something else, such as resetting to a default.
  assert.deepEqual(shown('A B', 'C'), { repeat: 'unclear' });
  // A list of named items: a later item of a name replaces the earlier one.
  assert.deepEqual(shown('A B', 'B', { a2: 'A2', aa2: 'A2' }), { repeat: 'append', resets: true, keyed: 'last-wins' });
  assert.deepEqual(shown('A B', 'A B', { a2: 'A2', aa2: 'A' }), { repeat: 'append', keyed: 'first-wins' });
  assert.deepEqual(shown('A B', 'B', { a2: 'A2', aa2: 'A A2' }), { repeat: 'append', resets: true });
  // A value systemd refused, or two it holds the same, decide nothing.
  assert.equal(oracle.classify({ none: '', a: '', b: 'B', ab: 'B', aeb: 'B' }), undefined);
  assert.equal(oracle.classify({ none: '', a: 'A', b: 'A', ab: 'A', aeb: 'A' }), undefined);

  // A value the schema lists may be the default, which shows as nothing set: `yes` and `no` of a boolean.
  const boolean = { none: '', a: 'A', b: '', ab: '', aeb: '' };
  assert.equal(oracle.classify(boolean), undefined);
  assert.deepEqual(oracle.classify(boolean, { valid: true }), { repeat: 'last-wins' });
  assert.deepEqual(oracle.classify({ ...boolean, ab: 'A' }, { valid: true }), { repeat: 'first-wins' });

  assert.equal(oracle.rule({ repeat: 'append', resets: true, keyed: 'last-wins' }), 'append-empty-resets');
  assert.equal(oracle.rule({ repeat: 'append', keyed: 'first-wins' }), 'keyed-first-wins');
  assert.equal(oracle.rule({ repeat: 'append' }), 'append');
  assert.equal(oracle.rule({ repeat: 'last-wins' }), 'last-wins');
});

test('systemd oracle: derives sample values from the schema and named items from a pair', () => {
  assert.deepEqual(oracle.schemaPairs({ type: 'boolean' }), [['yes', 'no']]);
  assert.deepEqual(oracle.schemaPairs({ enum: ['', 'simple', 'forking', 'oneshot'] }), [['simple', 'forking']]);
  assert.deepEqual(oracle.schemaPairs({ type: 'integer', minimum: -20, maximum: 19 }), [['-19', '-18']]);
  assert.deepEqual(oracle.schemaPairs({ anyOf: [{ type: 'integer', minimum: 1, maximum: 2 }, { enum: ['idle'] }] }), [
    ['2', 'idle'],
  ]);
  assert.equal(oracle.sameName('/dev/null 1M', '/dev/zero 2M'), '/dev/null 2M');
  assert.equal(oracle.sameName('A=1', 'B=2'), 'A=2');
  assert.equal(oracle.sameName('aa', 'bb'), undefined);
  assert.equal(oracle.sameName('A=1', 'A=2'), undefined);
});

test('systemd: reads how lines combine from the parsers where systemd shows nothing', async () => {
  const { reader } = require('../generate/systemd/parsers.cjs');
  const read = await reader({
    'src/shared/conf-parser.c': `int config_parse_strv(const char *unit, const char *rvalue, void *data) {
        char ***sv = data;
        if (isempty(rvalue)) {
                *sv = strv_free(*sv);
                return 0;
        }
        return strv_extend(sv, rvalue);
}
int config_parse_string(const char *unit, const char *rvalue, void *data) {
        return free_and_strdup_warn(data, rvalue);
}
DEFINE_CONFIG_PARSE_ENUM(config_parse_kill_mode, kill_mode, KillMode);
`,
    'src/core/load-fragment.c': `int config_parse_unit_deps(const char *unit, const char *rvalue, void *data) {
        for (;;) {
                r = unit_add_dependency_by_name(u, d, k, true, UNIT_DEPENDENCY_FILE);
        }
        return 0;
}
int config_parse_alias(const char *unit, const char *rvalue, void *data) {
        return config_parse_strv(unit, rvalue, data);
}
`,
  });
  assert.equal(read.repeat('config_parse_strv'), 'append-empty-resets');
  assert.equal(read.repeat('config_parse_unit_deps'), 'append');
  assert.equal(read.repeat('config_parse_string'), 'last-wins');
  assert.equal(read.repeat('config_parse_kill_mode'), 'last-wins');
  assert.equal(read.repeat('config_parse_alias'), 'append-empty-resets');
  assert.equal(read.repeat('config_parse_missing'), undefined);
});

test('systemd: writes a format file per unit type from what systemd showed, else the source', () => {
  const rows = {
    Unit: [
      ['After', 'config_parse_unit_deps'],
      ['Description', 'config_parse_unit_string_printf'],
    ],
    Service: [
      ['ExecStart', 'config_parse_exec'],
      ['IOReadBandwidthMax', 'config_parse_io_limit'],
    ],
    Install: [['WantedBy', 'config_parse_strv']],
  };
  const table = Object.fromEntries(
    Object.entries(rows).map(([name, keys]) => [name, new Map(keys.map(([key, parser]) => [key, { parser }]))]),
  );
  const seen = {
    'Unit.After': { repeat: 'append', resets: true },
    'Unit.Description': { repeat: 'last-wins' },
    'Service.ExecStart': { repeat: 'append', resets: true },
    'Service.IOReadBandwidthMax': { repeat: 'append', resets: true, keyed: 'last-wins' },
  };
  const read = { repeat: parser => (parser === 'config_parse_strv' ? 'append-empty-resets' : 'last-wins') };
  const decided = systemd.rules(table, seen, read);
  assert.deepEqual(decided['Install.WantedBy'], {
    rule: 'append-empty-resets',
    decided: 'source',
    systemd: undefined,
    source: 'append-empty-resets',
  });
  assert.equal(decided['Unit.After'].decided, 'systemd');
  assert.equal(decided['Service.IOReadBandwidthMax'].rule, 'append-empty-resets');

  const property = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };
  const section = keys => ({ type: 'object', properties: Object.fromEntries(keys.map(key => [key, property])) });
  const schemas = {
    service: {
      type: 'object',
      properties: {
        Unit: section(['After', 'Description']),
        Service: section(['ExecStart', 'IOReadBandwidthMax']),
        Install: section(['WantedBy']),
      },
    },
  };
  const page = (keys, since = {}) =>
    Object.assign(new Map(keys.map(key => [key, 'Text.'])), { since: new Map(Object.entries(since)), volume: '5' });
  const pages = new Map([
    ['systemd.unit', page(['After', 'Description', 'WantedBy'], { After: 'v201' })],
    ['systemd.service', page(['ExecStart'])],
    ['systemd.resource-control', page(['IOReadBandwidthMax'])],
  ]);
  const { service } = systemd.unitFormats('v262.2', table, decided, pages, schemas);
  assert.equal(service.syntax, 'systemd');
  assert.deepEqual(service.upstream, { url: 'https://github.com/systemd/systemd/tree/v262.2', version: 'v262.2' });
  assert.deepEqual(service.keys.After, {
    repeat: 'append-empty-resets',
    scope: ['Unit'],
    'x-value': 'unit',
    'x-docs': 'systemd.unit(5)#After=',
    'x-since': ['v201'],
  });
  assert.equal(service.keys.ExecStart['x-value'], 'command');
  assert.equal(service.keys.ExecStart['x-docs'], 'systemd.service(5)#ExecStart=');
  assert.equal(service.keys.WantedBy['x-value'], 'unit');
  assert.equal(service.keys.Description['x-value'], undefined);
  assert.equal(service.keys.IOReadBandwidthMax['x-docs'], 'systemd.resource-control(5)#IOReadBandwidthMax=');
  verifyFormat({ $schema: 's', ...service, keys: service.keys }, schemas.service, 'service.format.json');
});

test('systemd: reads the release a key appeared in and the manual section from the page', () => {
  const page = systemd.describe(`<refentry><refmeta><manvolnum>5</manvolnum></refmeta><refsect1><variablelist>
<varlistentry><term><varname>Foo=</varname></term><listitem><para>Does foo.</para>
<xi:include href="version-info.xml" xpointer="v252"/></listitem></varlistentry>
<varlistentry><term><varname>Bar=</varname></term><listitem><para>Does bar.</para></listitem></varlistentry>
</variablelist></refsect1></refentry>`);
  assert.equal(page.get('Foo'), 'Does foo.');
  assert.equal(page.since.get('Foo'), 'v252');
  assert.equal(page.since.get('Bar'), undefined);
  assert.equal(page.volume, '5');
});

test('format: keys of an ini file stand under the sections their scope names', () => {
  const schema = {
    type: 'object',
    properties: {
      Unit: { type: 'object', properties: { After: {} } },
      Service: { anyOf: [{ $ref: '#/definitions/s' }, { type: 'array' }] },
    },
    definitions: { s: { type: 'object', properties: { ExecStart: {} }, patternProperties: { '^X-': {} } } },
  };
  const format = keys => ({ $schema: 's', syntax: 'systemd', upstream: { url: 'u', version: 'v' }, keys });
  verifyFormat(format({ After: { repeat: 'append', scope: ['Unit'] } }), schema);
  verifyFormat(
    format({ ExecStart: { repeat: 'append', scope: ['Service'] }, 'X-A': { repeat: 'last-wins', scope: ['Service'] } }),
    schema,
  );
  assert.throws(() => verifyFormat(format({ After: { repeat: 'append' } }), schema), /After/);
  assert.throws(() => verifyFormat(format({ After: { repeat: 'append', scope: ['Service'] } }), schema), /After/);
  assert.throws(() => verifyFormat(format({ After: { repeat: 'append', scope: ['Unit', 'Gone'] } }), schema), /After/);
});

// unitfile.go in small: how each Lookup reads the lines of a key.
const UNITFILE = `package parser
func (f *UnitFile) LookupLastRaw(groupName string, key string) (string, bool) {
	line := g.findLast(key)
	return line.value, true
}
func (f *UnitFile) Lookup(groupName string, key string) (string, bool) {
	v, ok := f.LookupLastRaw(groupName, key)
	return v, ok
}
func (f *UnitFile) LookupAllRaw(groupName string, key string) []string {
	values := make([]string, 0)
	for _, line := range g.lines {
		if line.isKey(key) {
			if len(line.value) == 0 {
				values = make([]string, 0)
			} else {
				values = append(values, line.value)
			}
		}
	}
	return values
}
func (f *UnitFile) LookupAll(groupName string, key string) []string {
	values := f.LookupAllRaw(groupName, key)
	for i, raw := range values {
		values[i] = raw
	}
	return values
}
func (f *UnitFile) LookupAllKeyVal(groupName string, key string) (map[string]*string, error) {
	res := make(map[string]*string)
	for _, keyvals := range f.LookupAll(groupName, key) {
		res[keyvals] = &keyvals
	}
	return res, nil
}
`;

test('quadlet: reads how lines combine from the Lookup that reads each key', async () => {
  const rules = await quadlet.lookupRules(UNITFILE);
  assert.deepEqual(rules.get('Lookup'), { repeat: 'last-wins' });
  assert.deepEqual(rules.get('LookupAll'), { repeat: 'append-empty-resets' });
  assert.deepEqual(rules.get('LookupAllKeyVal'), { repeat: 'append-empty-resets', keyed: 'last-wins' });

  const source = `package quadlet
const (
	ContainerGroup = "Container"
	KeyImage       = "Image"
	KeyVolume      = "Volume"
	KeyEnvironment = "Environment"
	KeyHealthCmd   = "HealthCmd"
	KeyDNS         = "DNS"
)
var groupsInfo = map[string]*GroupInfo{
	ContainerGroup: {
		SupportedKeys: map[string]bool{
			KeyImage: true, KeyVolume: true, KeyEnvironment: true, KeyHealthCmd: true, KeyDNS: true,
		},
	},
}
func ConvertContainer(container *parser.UnitFile) {
	image, _ := container.Lookup(ContainerGroup, KeyImage)
	addVolumes(container, ContainerGroup)
	keyValKeys := map[string]string{
		KeyEnvironment: "--env",
	}
	lookupAndAddKeyVals(container, ContainerGroup, keyValKeys)
	handleHealth(container, ContainerGroup)
	lookupAndAddAllStrings(container, ContainerGroup, map[string]string{KeyDNS: "--dns"})
}
func addVolumes(unit *parser.UnitFile, groupName string) {
	for _, volume := range unit.LookupAll(groupName, KeyVolume) {
	}
}
func lookupAndAddKeyVals(unit *parser.UnitFile, group string, keys map[string]string) {
	for key, flag := range keys {
		keyVals, _ := unit.LookupAllKeyVal(group, key)
	}
}
func lookupAndAddAllStrings(unit *parser.UnitFile, group string, keys map[string]string) {
	for key, flag := range keys {
		values := unit.LookupAll(group, key)
	}
}
func handleHealth(unitFile *parser.UnitFile, groupName string) {
	keyArgMap := [][2]string{
		{KeyHealthCmd, "cmd"},
	}
	for _, keyArg := range keyArgMap {
		val, found := unitFile.Lookup(groupName, keyArg[0])
	}
}
`;
  const parsed = await quadlet.keys(source);
  const found = (await quadlet.repeats(source, UNITFILE, parsed.sections, parsed.constants)).get('Container');
  assert.deepEqual(Object.fromEntries(found), {
    Image: { repeat: 'last-wins' },
    Volume: { repeat: 'append-empty-resets' },
    Environment: { repeat: 'append-empty-resets', keyed: 'last-wins' },
    HealthCmd: { repeat: 'last-wins' },
    DNS: { repeat: 'append-empty-resets' },
  });
  const docs = { container: '### `Image=`\n\nThe image.\n\n### `Volume=`\n\nA volume.\n' };
  const { container } = await quadlet.quadletFormats(
    'v6.2.1',
    source,
    UNITFILE,
    docs,
    {},
    { container: 'podman-container.unit' },
  );
  assert.deepEqual(container.keys.Image, {
    repeat: 'last-wins',
    scope: ['Container'],
    'x-value': 'image',
    'x-docs': 'podman-container.unit(5)#Image=',
  });
  assert.deepEqual(container.keys.HealthCmd, { repeat: 'last-wins', scope: ['Container'], 'x-value': 'command' });
  assert.deepEqual(container.upstream, { url: 'https://github.com/containers/podman/tree/v6.2.1', version: 'v6.2.1' });
});
