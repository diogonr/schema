import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as oracle from '../generate/systemd/oracle.ts';
import { reader } from '../generate/systemd/parsers.ts';
import * as systemd from '../generate/systemd.ts';
import { verifyFormat } from '../lib/format.ts';

test('systemd oracle: tells the rules apart by what systemctl shows', () => {
  // `none`, `a`, `b`, `ab` (a then b), `aeb` (a, empty, b); `a2` is a's name with b's value, `aa2` a then a2.
  const shown = (ab: string, aeb: string, extra = {}) =>
    oracle.classify({ none: '', a: 'A', b: 'B', ab, aeb, ...extra });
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

  assert.equal(oracle.rule({ repeat: 'append', resets: true, keyed: 'last-wins' }), 'keyed-last-wins');
  assert.equal(oracle.rule({ repeat: 'append', keyed: 'last-wins' }), 'append');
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
  const read = { repeat: (parser: string) => (parser === 'config_parse_strv' ? 'append-empty-resets' : 'last-wins') };
  const decided = systemd.rules(table, seen, read);
  assert.deepEqual(decided['Install.WantedBy'], {
    rule: 'append-empty-resets',
    decided: 'source',
    systemd: undefined,
    source: 'append-empty-resets',
  });
  assert.equal(decided['Unit.After'].decided, 'systemd');
  assert.equal(decided['Service.IOReadBandwidthMax'].rule, 'keyed-last-wins');

  const property = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };
  const section = (keys: string[]) => ({
    type: 'object',
    properties: Object.fromEntries(keys.map(key => [key, property])),
  });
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
  const page = (keys: string[], since: Record<string, string> = {}): systemd.Page =>
    Object.assign(new Map(keys.map((key): [string, string] => [key, 'Text.'])), {
      since: new Map(Object.entries(since)),
      volume: '5',
    });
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
    'x-source': 'observed',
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
  assert.equal(service.keys.IOReadBandwidthMax.repeat, 'keyed-last-wins');
  assert.equal(service.keys.WantedBy['x-source'], 'source');
  verifyFormat({ $schema: 's', ...service, keys: service.keys }, schemas.service, 'service.format.json');
});

test('systemd: a key that keeps one line takes one value, only where systemd showed it', () => {
  const value = { type: 'string' };
  const property = (description: string) => ({ anyOf: [value, { type: 'array', items: value }], description });
  const schemas = {
    service: {
      properties: {
        Service: {
          properties: {
            Type: property('Type'),
            ExecStart: property('ExecStart'),
            KillMode: property('KillMode'),
            User: property('User'),
          },
        },
        Unit: { properties: { Description: property('Description') } },
      },
    },
  };
  const keys: Record<string, { repeat: string; 'x-source': 'source' | 'observed'; scope: string[] }> = {
    Type: { repeat: 'last-wins', 'x-source': 'observed', scope: ['Service'] },
    ExecStart: { repeat: 'append-empty-resets', 'x-source': 'observed', scope: ['Service'] },
    KillMode: { repeat: 'first-wins', 'x-source': 'observed', scope: ['Service'] },
    User: { repeat: 'last-wins', 'x-source': 'source', scope: ['Service'] },
    Description: { repeat: 'last-wins', 'x-source': 'observed', scope: ['Unit'] },
  };
  const kept = systemd.narrow(schemas, { service: { keys } });
  const { Service, Unit } = schemas.service.properties;
  assert.deepEqual(Service.properties.Type, { type: 'string', description: 'Type' });
  assert.deepEqual(Service.properties.KillMode, { type: 'string', description: 'KillMode' });
  assert.deepEqual(Unit.properties.Description, { type: 'string', description: 'Description' });
  assert.deepEqual(Service.properties.ExecStart, property('ExecStart'));
  assert.deepEqual(Service.properties.User, property('User'));
  assert.deepEqual(kept, ['service [Service] User']);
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
  const format = (keys: Record<string, unknown>) => ({
    $schema: 's',
    syntax: 'systemd',
    upstream: { url: 'u', version: 'v' },
    keys,
  });
  verifyFormat(format({ After: { repeat: 'append', scope: ['Unit'] } }), schema);
  verifyFormat(
    format({ ExecStart: { repeat: 'append', scope: ['Service'] }, 'X-A': { repeat: 'last-wins', scope: ['Service'] } }),
    schema,
  );
  assert.throws(() => verifyFormat(format({ After: { repeat: 'append' } }), schema), /After/);
  assert.throws(() => verifyFormat(format({ After: { repeat: 'append', scope: ['Service'] } }), schema), /After/);
  assert.throws(() => verifyFormat(format({ After: { repeat: 'append', scope: ['Unit', 'Gone'] } }), schema), /After/);
});
