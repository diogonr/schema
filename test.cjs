const { test } = require('node:test');
const assert = require('node:assert/strict');
const { minimize, fold } = require('./lib/minimize.cjs');
const { bundle, openInstalled, roots } = require('./generate/vscode/extension/index.cjs');
const ghostty = require('./generate/ghostty.cjs');
const topgrade = require('./generate/topgrade.cjs');
const containers = require('./generate/podman/containers.cjs');
const chromium = require('./generate/chromium.cjs');
const { flag } = require('./lib/schema.cjs');
const { describe: topgradeDescribe } = require('./generate/topgrade.cjs');
const systemd = require('./generate/systemd.cjs');
const quadlet = require('./generate/podman/quadlet.cjs');
const sysctl = require('./generate/sysctl.cjs');
const openssh = require('./generate/openssh.cjs');
const tmux = require('./generate/tmux.cjs');
const gitConfig = require('./generate/git.cjs');
const readline = require('./generate/readline.cjs');
const sanoid = require('./generate/sanoid.cjs');
const kde = require('./generate/kde.cjs');
const mimir = require('./generate/grafana/mimir.cjs');
const { tag, tagName } = require('./publish.cjs');
const jetbrains = require('./generate/jetbrains.cjs');
const { validate, equivalent, resolve } = require('./lib/verify.cjs');
const { published } = require('./lib/corpus.cjs');
const { APPS: CATALOG, DIRECT, catalog, describe } = require('./lib/catalog.cjs');
const releases = require('./lib/index.cjs');
const { diff } = require('./lib/diff.cjs');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Ajv = require('ajv');

const long = {
  type: 'object',
  properties: { alpha: { type: 'string', description: 'a fairly long description of alpha' } },
};
const documents = new Map([
  [
    'root.json',
    {
      type: 'object',
      properties: {
        b: { $ref: 'dep.json#/definitions/long', section: 'x', markdownDescription: '**b**', description: 'b' },
        a: long,
        scope: { type: 'string', default: { section: 'data, not a keyword' } },
      },
    },
  ],
  ['dep.json', { definitions: { long, unused: { type: 'null' } } }],
]);

test('minimize: shares repeated subschemas in one self-contained document', () => {
  const out = minimize(documents, 'root.json');
  assert.deepEqual(Object.keys(out.properties), ['a', 'b', 'scope']);
  assert.deepEqual(Object.keys(out.definitions), ['0']);
  assert.deepEqual(out.properties.a, { $ref: '#/definitions/0' });
  assert.deepEqual(out.properties.b, { allOf: [{ $ref: '#/definitions/0' }], description: '**b**' });
  assert.deepEqual(out.properties.scope.default, { section: 'data, not a keyword' });
});
test('minimize: leaves documentation out on request', () => {
  assert.doesNotMatch(JSON.stringify(minimize(documents, 'root.json', { docs: false })), /description|default/);
});
test('minimize: drops repeated enum values with their descriptions', () => {
  const out = minimize(new Map([['r.json', { enum: ['a', 'b', 'a'], enumDescriptions: ['1', '2', '3'] }]]), 'r.json');
  assert.deepEqual(
    [out.enum, out.enumDescriptions],
    [
      ['a', 'b'],
      ['1', '2'],
    ],
  );
});
test('minimize: writes an empty enum as matching nothing', () => {
  const out = minimize(new Map([['r.json', { items: { enum: [] } }]]), 'r.json');
  assert.deepEqual(out.items, { not: {} });
});
test('minimize: keeps cycles as references', () => {
  const out = minimize(new Map([['r.json', { properties: { self: { $ref: 'r.json' } } }]]), 'r.json');
  assert.deepEqual(out.properties.self, { $ref: '#' });
  const inner = minimize(
    new Map([
      [
        'r.json',
        { properties: { n: { $ref: '#/definitions/n' } }, definitions: { n: { items: { $ref: '#/definitions/n' } } } },
      ],
    ]),
    'r.json',
  );
  assert.equal(inner.definitions[inner.properties.n.$ref.split('/').pop()].items.$ref, inner.properties.n.$ref);
});
test('minimize: folds value-only branches, but not overlapping oneOf ones', () => {
  assert.deepEqual(fold([{ const: 'a' }, { enum: ['b'] }], false), [{ enum: ['a', 'b'] }]);
  assert.equal(fold([{ enum: [1, 2] }, { enum: [2] }], true).length, 2);
  assert.equal(fold([{ const: 'a', description: 'x' }, { const: 'b' }], false).length, 2);
});

const internal = 'vscode://schemas/settings/resourceLanguage';
const data = Object.fromEntries(Array.from({ length: 105 }, (_, i) => [`setting.${i}`, { type: 'string' }]));
test('vscode: bundles every scope, rewrites references, and preserves default data', async () => {
  const files = await bundle(async uri =>
    JSON.stringify(
      roots.has(uri)
        ? {
            type: 'object',
            $id: uri,
            properties: {
              ...data,
              '[javascript]': { $ref: `${internal}#/definitions/example` },
              example: { default: { $ref: internal } },
            },
          }
        : {
            definitions: {
              example: { type: 'object', properties: { cycle: { $ref: 'vscode://schemas/settings/user' } } },
            },
          },
    ),
  );
  assert.equal(files.size, 7);
  const user = files.get('user.schema.json');
  assert.equal(user.$id, undefined);
  assert.equal(user.properties.example.default.$ref, internal);
  const [name, fragment] = user.properties['[javascript]'].$ref.split('#');
  assert.equal(fragment, '/definitions/example');
  assert.equal(files.get(name).definitions.example.properties.cycle.$ref, 'user.schema.json');
});
test('vscode: rejects incomplete schemas and unresolvable dependencies', async () => {
  await assert.rejects(
    bundle(async () => '{}'),
    /Incomplete/,
  );
  await assert.rejects(
    bundle(async uri => {
      if (uri === internal) throw new Error('missing');
      return JSON.stringify({ properties: { ...data, example: { $ref: internal } } });
    }),
    /missing/,
  );
});
test('vscode: lets installed-extension enums take other values', () => {
  const files = openInstalled(
    new Map([
      [
        'user.schema.json',
        {
          properties: { 'editor.defaultFormatter': { $ref: '#/$defs/f' } },
          $defs: { f: { type: ['string', 'null'], enum: [null, 'a'] } },
        },
      ],
    ]),
  );
  assert.deepEqual(files.get('user.schema.json').$defs.f, {
    anyOf: [{ enum: [null, 'a'] }, { type: ['string', 'null'] }],
  });
});

test('ghostty: reads options, enums and renamed keys from Config.zig', () => {
  const { properties } = ghostty.convert(`/// Size.
/// In points.
@"font-size": f32 = 13,
style: Style = .block,
limit: ?u32 = null,
pub const Style = enum {
    block,
    @"two-words",
};
    .{ "old-size", cli.compatibilityRenamed(Config, "font-size") },
`);
  assert.deepEqual(properties['font-size'], { type: 'number', description: 'Size.\nIn points.', default: 13 });
  assert.deepEqual(properties.style, { type: 'string', enum: ['block', 'two-words'], default: 'block' });
  assert.equal(properties.limit.type, 'integer');
  assert.equal(properties['old-size'].deprecated, true);
});
test('topgrade: reads tables from serde structs', () => {
  const { definitions } = topgrade.convert(
    `#[derive(Deserialize)]
pub struct ConfigFile {
    misc: Option<Misc>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Misc {
    /// Which to skip.
    disable: Option<Vec<Step>>,
}
`,
    `#[serde(rename_all = "snake_case")]
pub enum Step {
    AM,
    AndroidStudio,
}
`,
  );
  assert.deepEqual(definitions.Step.enum, ['a_m', 'android_studio']);
  assert.equal(definitions.Misc.additionalProperties, false);
  assert.equal(definitions.Misc.properties.disable.description, 'Which to skip.');
});
test('containers: reads commented options from an annotated TOML file', () => {
  const { properties } = containers.convert(
    `[engine]
# Capabilities.
#
#caps = [
#  "CHOWN",
#]
#retry = 3

#[engine.runtimes]
#crun = ["/usr/bin/crun"]
`,
    'x',
  );
  assert.deepEqual(properties.engine.properties.caps, {
    type: 'array',
    items: { type: 'string' },
    description: 'Capabilities.',
  });
  assert.equal(properties.engine.properties.retry.type, 'integer');
  assert.equal(properties.engine.properties.runtimes.properties.crun.type, 'array');
});
test('chromium: keeps desktop policies, resolves named schemas and strips placeholders', () => {
  const on = {
    supported_on: ['chrome.*:8-'],
    caption: 'C',
    desc: '<ph name="PRODUCT_NAME">$1<ex>Google Chrome</ex></ph> opens.',
  };
  const { properties, definitions } = chromium.convert(
    {
      Mode: { ...on, schema: { type: 'integer', enum: [1] }, items: [{ value: 1, caption: 'One' }] },
      List: { ...on, schema: { type: 'array', items: { $ref: 'Url' } } },
      Gone: { ...on, supported_on: ['chrome.*:8-90'], schema: { type: 'string' } },
      Phone: { ...on, supported_on: ['android:8-'], schema: { type: 'string' } },
    },
    { Url: { type: 'string' } },
    't',
  );
  assert.deepEqual(Object.keys(properties), ['List', 'Mode', '3rdparty']);
  assert.equal(properties.Mode.description, 'opens.');
  assert.deepEqual(properties.Mode.enumDescriptions, ['One']);
  assert.deepEqual(definitions.Url, { type: 'string' });
});
test('publish: tags each new version on its own and keeps the newest stable one current', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
  const dist = path.join(root, 'dist');
  for (const [version, prerelease] of [
    ['v1.9.0', false],
    ['v1.10.0', false],
    ['v1.11.0', true],
    ['v1.8.0', false],
  ]) {
    fs.mkdirSync(path.join(dist, 'brave', version), { recursive: true });
    fs.writeFileSync(path.join(dist, 'brave', version, 'metadata.json'), JSON.stringify({ version, prerelease }));
  }
  const commands = [];
  const run = args => {
    commands.push(args.join(' '));
    return args[0] === 'tag' && args[1] === '--list' ? 'brave/v1.8.0' : 'abc';
  };
  const made = tag({ dist, root, run, push: true });
  assert.deepEqual(made.sort(), ['brave/v1.10.0', 'brave/v1.11.0', 'brave/v1.9.0']);
  assert.match(commands.at(-1), /^push origin refs\/tags\/brave\//);
  assert.ok(!commands.some(command => /^(commit|checkout|add) /.test(command)), 'the branch is not touched');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'brave/metadata.json'))).version, 'v1.10.0');
  assert.equal(tagName('containers', 'common/v0.70.0'), 'containers/v0.70.0');
  fs.rmSync(root, { recursive: true, force: true });
});
test('jetbrains: types registry keys and settings from their defaults', () => {
  const out = jetbrains.convert({
    registry: new Map([
      ['a.limit', '100'],
      ['a.limit.description', 'Max'],
      ['a.mode', '[x|y*]'],
    ]),
    keys: [{ key: 'b.on', defaultValue: 'false' }],
    settings: [{ id: 's', default: 'ONE', enumClass: 'E' }],
    messages: new Map([['advanced.setting.s', 'Label']]),
  });
  assert.deepEqual(out.registry.properties['a.limit'], { type: 'integer', default: 100, description: 'Max' });
  assert.deepEqual(out.registry.properties['a.mode'], { type: 'string', enum: ['x', 'y'], default: 'y' });
  assert.equal(out.registry.properties['b.on'].type, 'boolean');
  assert.deepEqual(out['advanced-settings'].properties.s, { type: 'string', default: 'ONE', title: 'Label' });
});
test('systemd: reads keys and types from gperf tables and descriptions from man pages', () => {
  const { service } = systemd.convert(
    `{%- macro KILL(type) -%}
{{type}}.SendSIGHUP, config_parse_bool, 0, 0
{%- endmacro -%}
Service.ExecStart, config_parse_exec, 0, 0
{{ KILL('Service') }}
`,
    {
      'systemd.service':
        '<varlistentry><term><varname>ExecStart=</varname></term><listitem><para>Runs <command>it</command>.</para></listitem></varlistentry>',
    },
  );
  const { properties, additionalProperties } = service.properties.Service;
  assert.equal(additionalProperties, false);
  assert.equal(properties.ExecStart.description, 'Runs it.');
  assert.deepEqual(properties.SendSIGHUP.anyOf[0], { type: 'boolean' });
});
test('quadlet: reads supported keys, types and descriptions', () => {
  const { container } = quadlet.convert(
    `const (
	KeyImage    = "Image"
	KeyReadOnly = "ReadOnly"
)
	ContainerGroup: {
		GroupName:  ContainerGroup,
		XGroupName: XContainerGroup,
		SupportedKeys: map[string]bool{
			KeyImage:    true,
			KeyReadOnly: true,
		},
	},
	readOnly, ok := container.LookupBoolean(ContainerGroup, KeyReadOnly)
`,
    { container: '@@option quadlet:image\n' },
    { image: '<< if is_quadlet >>\n### `Image=name`\n<< else >>\n#### --image\n<< endif >>\n\nThe image.\n' },
  );
  const { properties } = container.properties.Container;
  assert.equal(properties.Image.description, 'The image.');
  assert.deepEqual(properties.ReadOnly.anyOf[0], { type: 'boolean' });
});
test('sysctl: reads headings and networking entries, with per-interface patterns', () => {
  const { properties, patternProperties } = sysctl.convert({
    'vm.rst': 'swappiness\n==========\n\nHow eagerly to swap.\n',
    'ip-sysctl.rst':
      '/proc/sys/net/ipv4/* Variables\n==============================\n\nip_forward - BOOLEAN\n\tForward.\n\n``conf/interface/*``\n\tPer interface.\n\nsend_redirects - BOOLEAN\n\tSend.\n',
  });
  assert.deepEqual(properties['vm.swappiness'], { description: 'How eagerly to swap.' });
  assert.equal(properties['net.ipv4.ip_forward'].type, 'integer');
  assert.equal(patternProperties['^net\\.ipv4\\.conf\\.[^.]+\\.send_redirects$'].type, 'integer');
});
test('openssh: types keywords from the parser and describes them from the manual', () => {
  const { properties, additionalProperties } = openssh.convert(
    `static const struct multistate multistate_flag[] = {
	{ "yes",			1 },
	{ "no",				0 },
	{ NULL, -1 }
};
} keywords[] = {
	{ "usedns", sUseDNS, SSHCFG_GLOBAL },
	{ "allowusers", sAllowUsers, SSHCFG_ALL },
	{ "protocol", sIgnore, SSHCFG_GLOBAL },
};
process_server_config_line_depth(void)
{
	switch (opcode) {
	case sUseDNS:
		intptr = &options->use_dns;
		goto parse_flag;
	case sAllowUsers:
		while ((arg = argv_next(&ac, &av)) != NULL) {
		}
		break;
	default:
		break;
	}
}
`,
    '.Nm sshd_config\n.Bl -tag\n.It Cm AllowUsers\nUser patterns.\n.It Cm UseDNS\nLook up\n.Cm yes .\n.El\n',
    'sshd_config',
  );
  assert.deepEqual(properties.UseDNS, { type: 'string', enum: ['yes', 'no'], description: 'Look up yes.' });
  assert.equal(properties.AllowUsers.anyOf[1].type, 'array');
  assert.deepEqual(Object.keys(properties), ['AllowUsers', 'UseDNS']);
  assert.equal(additionalProperties, false);
});
test('tmux: reads options, choices and hooks from options-table.c', () => {
  const { properties, patternProperties } = tmux.convert(`static const char *keys_list[] = { "emacs", "vi", NULL };
const struct options_table_entry options_table[] = {
	{ .name = "mode-keys", .type = OPTIONS_TABLE_CHOICE, .choices = keys_list, .default_num = 1, .text = "Keys." },
	{ .name = "limit", .type = OPTIONS_TABLE_NUMBER, .minimum = 0, .maximum = INT_MAX, .default_num = 5,
	  .text = "Lines " /* note */ "kept." },
	OPTIONS_TABLE_AFTER_HOOK("new-window"),
	{ .name = NULL }
};`);
  assert.deepEqual(properties['mode-keys'], {
    type: 'string',
    enum: ['emacs', 'vi'],
    description: 'Keys.',
    default: 'vi',
  });
  assert.deepEqual(properties.limit, {
    type: 'integer',
    minimum: 0,
    maximum: 2147483647,
    description: 'Lines kept.',
    default: 5,
  });
  assert.equal(properties['after-new-window'].anyOf.length, 2);
  assert.ok('^@' in patternProperties);
});
test('git: reads keys, placeholders, sub-lists and stated types', () => {
  const { properties, patternProperties } = gitConfig.convert([
    `core.bare::
\`core.other\`::
	A boolean to do it.

branch.<name>.remote::
	The remote.

advice.*::
	Messages.
+
--
	detachedHead::
		Shown when detached.
--
`,
  ]);
  assert.deepEqual(properties['core.bare'], { type: 'boolean', description: 'A boolean to do it.' });
  assert.equal(properties['core.other'].type, 'boolean');
  assert.equal(properties['advice.detachedHead'].description, 'Shown when detached.');
  assert.deepEqual(Object.keys(patternProperties), ['^branch\\..+\\.remote$']);
});
test('readline: types the variables of bind.c and describes them from the manual', () => {
  const { properties } = readline.convert(
    `boolean_varlist [] = {
  { "mark-directories",	&a, 0 },
};
string_varlist[] = {
  { "keyseq-timeout",	V_INT,	sv_seqtimeout },
  { "keymap",	V_STRING,	sv_keymap },
};
builtin_keymap_names[] = {
  { "emacs", e },
};`,
    `@item mark-directories
If set to @samp{on} (the default), a slash is added.
@item keyseq-timeout
The default value is @code{500}.
@end table`,
  );
  assert.equal(properties['mark-directories'].default, true);
  assert.equal(properties['keyseq-timeout'].type, 'integer');
  assert.equal(properties['keyseq-timeout'].default, 500);
  assert.deepEqual(properties.keymap.enum, ['emacs']);
});
test('sanoid: takes the settings of template_default and the script toggles', () => {
  const { definitions } = sanoid.convert(
    `[template_default]
# Where.
path =
autosnap = 1
# Age.
hourly_warn = 90m
hourly = 48
`,
    `my @toggles = ('autosnap');
my @istrue=(1,"yes");
my @isfalse=(0,"no");`,
  );
  const { properties, additionalProperties } = definitions.section;
  assert.equal(additionalProperties, false);
  assert.deepEqual(properties.path, { type: 'string', description: 'Where.' });
  assert.deepEqual(properties.autosnap.anyOf[2].enum, ['0', '1', 'yes', 'no']);
  assert.deepEqual(properties.hourly, { type: 'integer', minimum: 0, description: 'Age.', default: 48 });
});
test('kde: reads groups and keys from kcfg files', () => {
  const { kwinrc } = kde.convert([
    {
      file: 'kwin/src/kwin.kcfg',
      text: `<kcfg><kcfgfile arg="true"/>
<group name="Windows">
  <entry name="Placement" type="Enum"><label>Where &amp; how</label>
    <choices><choice name="PlacementSmart" value="Smart"/><choice name="PlacementCentered" value="Centered"/></choices>
    <default>PlacementCentered</default></entry>
  <entry name="level" key="Level" type="Int"><default>1</default><min>0</min><max>4</max></entry>
</group>
<group name="$(Screen)"><entry name="x" type="Bool"/></group></kcfg>`,
    },
  ]);
  assert.deepEqual(Object.keys(kwinrc.properties), ['Windows']);
  assert.deepEqual(kwinrc.properties.Windows.properties.Placement, {
    type: 'string',
    enum: ['Smart', 'Centered'],
    description: 'Where & how',
    default: 'Centered',
  });
  assert.deepEqual(kwinrc.properties.Windows.properties.Level, { type: 'integer', minimum: 0, maximum: 4, default: 1 });
});
test('mimir: nests the config descriptor and rejects unknown keys', () => {
  const field = (name, fieldType, fieldDefaultValue) => ({
    kind: 'field',
    name,
    fieldType,
    fieldDefaultValue,
    desc: '',
  });
  const block = (name, blockEntries, kind = 'block') => ({ kind, name, blockEntries, desc: '' });
  const out = mimir.convert(
    block('', [
      block('server', [field('timeout', 'duration', 90e9)]),
      {
        kind: 'map',
        name: 'trackers',
        fieldType: 'string',
        fieldElement: block('trackers', [field('internal', 'boolean', false)]),
      },
    ]),
  );
  assert.equal(out.additionalProperties, false);
  assert.deepEqual(out.properties.server.properties.timeout, { type: ['string', 'integer'], default: '1m30s' });
  assert.equal(out.properties.trackers.additionalProperties.properties.internal.type, 'boolean');
  assert.throws(() => mimir.convert(block('', [field('x', 'new type', null)])), /new type/);
});
test('jetbrains: reads idea.properties and the reference table', () => {
  const rows = jetbrains.reference(
    '<tr><td><p><code>idea.a.b</code></p></td><td><code>true</code></td><td>Does &amp; so.</td></tr>',
  );
  const { properties } = jetbrains.platform(
    '# ----- \n# Size.\n# -----\nidea.max=10\n\n# idea.config.path=${user.home}/x\n',
    rows,
  );
  assert.deepEqual(properties['idea.a.b'], { type: 'boolean', default: true, description: 'Does & so.' });
  assert.deepEqual(properties['idea.max'], { type: 'integer', default: 10, description: 'Size.' });
  assert.deepEqual(properties['idea.config.path'], { type: 'string' });
});
test('write helpers: flag deprecation stated in upstream text', () => {
  const schema = {
    properties: {
      a: { description: 'DEPRECATED: use b.' },
      b: { description: 'This option is deprecated.' },
      c: { markdownDeprecationMessage: 'Gone' },
      d: { description: 'Removes deprecated entries.' },
    },
  };
  flag(schema);
  assert.deepEqual(
    Object.values(schema.properties).map(p => Boolean(p.deprecated)),
    [true, true, true, false],
  );
});
test('topgrade: describes keys from the example file', () => {
  const schema = {
    definitions: {
      ConfigFile: { properties: { misc: { $ref: '#/definitions/Misc' } } },
      Misc: { properties: { pre_sudo: {} } },
    },
  };
  topgradeDescribe(schema, '[misc]\n# Cache credentials.\n# pre_sudo = false\n');
  assert.equal(schema.definitions.Misc.properties.pre_sudo.description, 'Cache credentials.');
});

test('openssh: keeps Ignore* keywords and both spellings of HostName', () => {
  const source =
    'static struct {} keywords[] = {\n\t{ "ignorerhosts", sIgnoreRhosts },\n\t{ "gone", sIgnore },\n};\n' +
    'process_server_config_line_depth(void)\n{\n\tswitch (opcode) {\n\tcase sIgnoreRhosts:\n\t\tintptr = 1;\n\tdefault:\n';
  const schema = require('./generate/openssh.cjs').convert(source, '.Bl -tag\n.It Cm IgnoreRhosts\nText.\n.El\n', 'x');
  assert.deepEqual(Object.keys(schema.properties), ['IgnoreRhosts']);
});

test('nest: splits dotted keys and keeps a value that is also a parent under _', () => {
  const nested = require('./lib/schema.cjs').nest({
    type: 'object',
    additionalProperties: false,
    properties: { 'a.b': { type: 'boolean' }, 'a.b.c': { type: 'string' } },
  });
  const b = nested.properties.a.properties.b;
  assert.deepEqual(b.properties._, { type: 'boolean', 'x-path': 'a.b' });
  assert.deepEqual(b.properties.c, { type: 'string', 'x-path': 'a.b.c' });
});

test('apple: keys payloads by type and reads launchd items', () => {
  const apple = require('./generate/apple/profiles.cjs');
  const doc = (payloadtype, payloadkeys) => ({ title: payloadtype, payload: { payloadtype }, payloadkeys });
  const schema = apple.profile([
    doc('TopLevel', [{ key: 'PayloadContent', type: '<array>' }]),
    doc('CommonPayloadKeys', [{ key: 'PayloadType', type: '<string>' }]),
    doc('com.apple.dock', [{ key: 'tilesize', type: '<integer>', range: { min: 16 } }]),
  ]);
  assert.equal(schema.properties.PayloadContent.items.allOf[0].then.properties.tilesize.minimum, 16);
  const job = apple.launchd(
    '.Bl -ohang\n.It Sy Label <string>\nThe name.\n.It Sy KeepAlive <boolean or dictionary of stuff>\n.Bl -ohang\n.It Sy Crashed <boolean>\n.El\n.El\n',
  );
  assert.equal(job.properties.KeepAlive.anyOf[1].properties.Crashed.type, 'boolean');
  assert.equal(job.properties.Label.description, 'The name.');
});

test('jetbrains: views option components by the file that stores them', () => {
  const { properties } = require('./generate/jetbrains.cjs').options([
    { component: 'C', files: ['editor.xml'], options: { a: { type: 'boolean', default: false, deprecated: true } } },
  ]);
  assert.deepEqual(properties['editor.xml'].properties.C.properties.a, {
    type: 'boolean',
    deprecated: true,
    default: false,
  });
});

test('macos: reads options per domain and leaves rewritten values untyped', () => {
  const file =
    `    system.defaults.dock.tilesize = mkOption {\n      type = types.nullOr (types.ints.between 16 128);\n      description = "Size.";\n    };\n` +
    `    system.defaults.dock.spacer = lib.mkOption {\n      type = types.nullOr types.bool;\n      apply = x: 1;\n    };\n`;
  const { properties } = require('./generate/apple/macos.cjs').convert(
    [file],
    'userDefaultsToList "com.apple.dock" cfg.dock;',
  );
  assert.deepEqual(properties['com.apple.dock'].properties.tilesize, {
    type: 'integer',
    minimum: 16,
    maximum: 128,
    description: 'Size.',
  });
  assert.deepEqual(properties['com.apple.dock'].properties.spacer, {});
});

test('kitty: reads options, choices and deprecations from definition.py', () => {
  const { properties } = require('./generate/kitty.cjs').convert(
    `opt('allow', 'no', choices=('no', 'yes'), long_text='''
See :opt:\`size\`.
''')
opt('size', '11.0', option_type='to_font_size')
opt('+env', '', option_type='env')
definition.add_deprecation('deprecated_send_text', 'send_text')
`,
    '',
  );
  assert.deepEqual(properties.allow.enum, ['no', 'yes', true, false]);
  assert.deepEqual(properties.size, { type: 'number', description: 'See `size`.', default: 11 });
  assert.equal(properties.env.anyOf.length, 2);
  assert.equal(properties.send_text.deprecated, true);
});

test('rabbitmq: maps cuttlefish keys and placeholders', () => {
  const out = require('./generate/rabbitmq.cjs').convert(
    new Map([
      [
        'a.schema',
        '%% @doc Port.\n{mapping, "a.$name", "x.a", [{datatype, [{atom, infinity}, integer]}]}.\n{mapping, "a.b", "x.b", [{default, on}, {datatype, flag}]}.\n',
      ],
    ]),
  );
  assert.deepEqual(out.properties['a.b'], { type: 'string', enum: ['on', 'off'], default: 'on' });
  const [[pattern, value]] = Object.entries(out.patternProperties);
  assert.ok(new RegExp(pattern).test('a.c') && !new RegExp(pattern).test('a.b'));
  assert.equal(value.description, 'Port.');
});

test('neovim: reads options.lua without running it', () => {
  const { properties: p } = require('./generate/neovim.cjs').convert(`local options = {
  options = {
    { abbreviation = 'cb', full_name = 'clipboard', list = 'onecomma', scope = { 'global' }, type = 'string',
      validation_cb = 'validate_str_generic', schema = { flags = { 'unnamed' } }, defaults = '' },
    { full_name = 'terse', short_desc = N_('Deprecated'), scope = { 'global' }, type = 'boolean',
      defaults = { condition = 'MSWIN', if_true = true } },
  },
}`);
  assert.equal(p.cb, p.clipboard);
  assert.deepEqual(p.cb.anyOf[1], { type: 'array', items: { type: 'string', enum: ['unnamed'] } });
  assert.deepEqual(p.terse, { type: 'boolean', description: 'Deprecated.', deprecated: true });
});

test('firefox: keeps conditional defaults out', () => {
  const files = [
    ['- name: c.d\n  type: int32_t\n#ifdef XP_WIN\n  value: 1\n#else\n  value: 2\n#endif\n', 'yaml'],
    ['pref("a.b", false);\n#ifdef X\npref("g.h", "x");\n#endif\n', 'js'],
  ];
  const { prefs } = require('./generate/firefox.cjs').convert({ files, schema: '{"properties":{}}' });
  assert.equal(prefs.properties['a.b'].default, false);
  assert.equal('default' in prefs.properties['c.d'], false);
  assert.equal('default' in prefs.properties['g.h'], false);
});

test('nest: a closed schema with patterns is opened when they are dropped', () => {
  const nested = require('./lib/schema.cjs').nest({
    type: 'object',
    additionalProperties: false,
    patternProperties: { '^a\\.x': {} },
    properties: { 'a.b': { type: 'boolean' }, 'a.c': { type: 'boolean' } },
  });
  assert.equal(nested.additionalProperties, true);
});

test('freedesktop: reads desktop entry tables and environment defaults', () => {
  const freedesktop = require('./generate/freedesktop.cjs');
  const table = rows =>
    `<tgroup><row><entry>Key</entry><entry>Description</entry><entry>Value Type</entry></row>${rows
      .map(
        ([key, type]) =>
          `<row><entry><varname>${key}</varname></entry><entry>Text.</entry><entry>${type}</entry><entry>NO</entry></row>`,
      )
      .join('')}</tgroup>`;
  const schema = freedesktop.convert(
    table([
      ['Exec', 'string'],
      ['Name', 'localestring'],
      ['OnlyShowIn, NotShowIn', 'string(s)'],
    ]) + table([['Exec', 'string']]),
  );
  const entry = schema.properties['Desktop Entry'];
  assert.ok(entry.properties.NotShowIn.anyOf && entry.properties.OnlyShowIn.anyOf);
  assert.ok(Object.keys(entry.patternProperties).some(pattern => new RegExp(pattern).test('Name[pt_PT]')));
  const environment = freedesktop.environment(
    ['DATA', 'CONFIG', 'STATE', 'CACHE', 'DATA_X', 'CONFIG_X']
      .map(
        name =>
          `<para>If <literal>$XDG_${name}_HOME</literal> is unset, a default equal to <literal>$HOME</literal>/x should be used.</para>`,
      )
      .join(''),
  );
  assert.equal(environment.properties.XDG_DATA_HOME.default, '$HOME/x');
});

test('nats: reads types and strictness from the parser', () => {
  const source = `
func parseServiceLatency(v any) {
	v, ok := latency["subject"]
}
func (o *Options) processConfigFileLine(k string, v any) {
	switch strings.ToLower(k) {
	case "port":
		o.Port = int(v.(int64))
	default:
		err := &unknownConfigFieldErr{}
	}
}
`;
  const schema = require('./generate/nats/server.cjs').convert([source]).get('server');
  assert.deepEqual(schema.properties.port, { type: 'integer' });
  assert.equal(schema.additionalProperties, false);
});

test('temporal: types a setting and keeps unknown keys', () => {
  const validate = new Ajv({ strict: false }).compile(
    require('./generate/temporal.cjs').convert('A = NewNamespaceDurationSetting("a.b", time.Minute, `A`)'),
  );
  assert.ok(validate({ 'a.b': [{ value: '1d', constraints: { Namespace: 'x' } }], other: [{ value: 1 }] }));
  assert.ok(!validate({ 'a.b': [{ value: true }] }));
});

test('valkey: booleans are yes/no or JSON booleans', () => {
  const validate = new Ajv({ strict: false }).compile(
    require('./generate/valkey.cjs').convert(
      'standardConfig static_configs[] = { createBoolConfig("appendonly", NULL, M, s.a, 0, NULL, NULL), {NULL}};',
    ),
  );
  assert.ok(validate({ appendonly: false, 'module.x': 'y' }) && validate({ appendonly: 'YES' }));
  assert.ok(!validate({ appendonly: 'maybe' }));
});

test('postgres: units and names in any case', () => {
  const schema = require('./generate/postgres.cjs').convert(
    new Map([
      ['src/backend/utils/misc/guc.c', '{"kB", GUC_UNIT_KB, 1.0},'],
      [
        'src/backend/utils/misc/guc_parameters.dat',
        "{ name => 'work_mem', type => 'int', context => 'PGC_USERSET', flags => 'GUC_UNIT_KB', boot_val => '4096', min => '64', max => '99999' }, # x",
      ],
    ]),
  );
  const validate = new Ajv({ strict: false }).compile(schema);
  assert.ok(validate({ Work_Mem: '64 kB', 'auto_explain.log_timing': 'off' }));
  assert.ok(!validate({ work_mem: '64kb' }));
});

test('systemd: reads C tables, section descriptions and repeatable sections', () => {
  const out = require('./generate/systemd.cjs').convert(
    {
      network: 'Network.DNS, config_parse_dns, 0, 0\nRoute.Metric, config_parse_uint32, 0, 0\n',
      sleep: '{ "Sleep", "AllowSuspend", config_parse_tristate, 0, &x },\n',
    },
    {
      'systemd.network':
        '<refsect1><title>[Route] Section Options</title><varlistentry><term><varname>Metric=</varname></term><listitem><para>Cost.</para></listitem></varlistentry></refsect1>',
    },
  );
  const [one, many] = out.network.properties.Route.anyOf;
  assert.equal(one.properties.Metric.description, 'Cost.');
  assert.equal(many.type, 'array');
  assert.deepEqual(out.sleep.properties.Sleep.properties.AllowSuspend.anyOf[0], { type: 'boolean' });
});

test('macos: later sources add domains and keys without replacing any', () => {
  const macos = require('./generate/apple/macos.cjs');
  const options = macos.home([
    `    "com.apple.Safari" = {\n      AutoFill = mkNullableEnableOption "autofill";\n    };\n`,
  ]);
  assert.deepEqual(options['com.apple.Safari'].AutoFill, {
    type: 'boolean',
    description: 'Whether to enable autofill.',
  });
  const schema = macos.extend(
    { properties: { d: { properties: { k: { type: 'integer' } } } } },
    { d: { k: { type: 'string' }, n: {} }, e: {} },
  );
  assert.deepEqual(schema.properties.d.properties, { k: { type: 'integer' }, n: {} });
  assert.equal('e' in schema.properties, false);
});

test('macos: takes only keys and types from a preference manifest', () => {
  const macos = require('./generate/apple/macos.cjs');
  const parsed = macos.plist(
    '<plist><dict><key>pfm_domain</key><string>d</string><key>pfm_subkeys</key><array>' +
      '<dict><key>pfm_name</key><string>A &amp; B</string><key>pfm_type</key><string>real</string><key>pfm_title</key><string>T</string></dict>' +
      '<dict><key>pfm_name</key><string>PayloadUUID</string></dict></array><key>x</key><false/></dict></plist>',
  );
  assert.deepEqual(macos.manifest(parsed), { d: { 'A & B': { type: 'number' } } });
});

test('grafana: typed defaults, expansions, dynamic sections', () => {
  const grafana = require('./generate/grafana/grafana.cjs');
  const s = name => `type ${name} struct {\n\tName values.StringValue \`yaml:"name"\`\n}\n`;
  const schema = grafana
    .convert({
      ini: '[server]\nhttp_port = 3000\n',
      datasourceSample: '',
      dashboardSample: '',
      datasourceTypes: s('upsertDataSourceFromConfigV1') + s('deleteDatasourceConfigV1'),
      dashboardTypes: s('configs'),
    })
    .get('grafana');
  const validate = new Ajv({ strict: false }).compile(schema);
  assert.ok(validate({ server: { http_port: '${PORT}' }, 'auth.x': { a: 'b' } }));
  assert.ok(!validate({ server: { http_port: 'many' } }));
});

test('clickhouse: reads setting tables and enums', () => {
  const { users } = require('./generate/clickhouse.cjs').convert({
    settings: `DECLARE_WITH_ALIAS(Mode, mode, Mode::FAST, "Mode.", 0, speed)\n MAKE_OBSOLETE(M, Bool, old, true)`,
    enums: 'IMPLEMENT_SETTING_ENUM(Mode, X, {{"fast", Mode::FAST}, {"slow", Mode::SLOW}})',
  });
  const { speed, old } = users.definitions.profile.properties;
  assert.equal(speed.default, 'fast');
  assert.equal(old.deprecated, true);
  const validate = new Ajv({ strict: false }).compile(users);
  assert.ok(validate({ profiles: { a: { mode: 'slow' } } }));
  assert.ok(!validate({ profiles: { a: { mode: 'medium' } } }));
});

test('litellm: typed keys take os.environ references', () => {
  const stub = (name, body = 'x: int') => `class ${name}:\n    ${body}\n`;
  const files = {
    'litellm/proxy/proxy_server.py': '\n',
    'litellm/__init__.py': '\n',
    'litellm/proxy/_types.py': stub('ConfigGeneralSettings', 'port: int'),
    'litellm/types/router.py': [
      'LiteLLM_Params',
      'LiteLLMParamsTypedDict',
      'ModelInfo',
      'UpdateRouterConfig',
      'SearchToolLiteLLMParams',
    ]
      .map(name => stub(name))
      .join(''),
    'litellm/types/utils.py': stub('ModelInfo'),
    'litellm/types/guardrails.py': stub('SupportedGuardrailIntegrations', 'A = "a"') + stub('LitellmParams'),
    'litellm/router.py': 'def _router_init(self):\n    pass\n',
    'litellm/caching/caching.py': 'class Cache:\n    def __init__(\n        self,\n    ):\n        pass\n',
  };
  const validate = new Ajv({ strict: false }).compile(require('./generate/litellm.cjs').convert(file => files[file]));
  assert.ok(validate({ general_settings: { port: 'os.environ/PORT' } }));
  assert.ok(!validate({ general_settings: { port: 'eighty' } }));
});

test('minimize: inlines the metaschema, and refuses other references out of the file', () => {
  const out = minimize(
    new Map([
      [
        'r',
        {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          properties: { schema: { $ref: 'http://json-schema.org/draft-07/schema#' } },
        },
      ],
    ]),
    'r',
  );
  validate(out);
  const accepts = new Ajv({ strict: false }).compile(out);
  assert.equal(accepts({ schema: { type: 'string' } }), true);
  assert.equal(accepts({ schema: { type: 'nothing' } }), false);
  for (const $ref of ['https://example.com/a.json', 'missing.json#/a', 'r#anchor']) {
    assert.throws(() => minimize(new Map([['r', { properties: { a: { $ref } } }]]), 'r'), /reference/i);
  }
});

test('verify: rejects invalid schemas, dangling references and variants that disagree', () => {
  const $schema = 'http://json-schema.org/draft-07/schema#';
  assert.throws(() => validate({ $schema, type: 'text' }), /Invalid schema/);
  assert.throws(() => validate({ $schema, properties: { a: { $ref: '#/definitions/a' } } }), /Unresolved/);
  assert.throws(() => validate({ $schema, $ref: 'b.json' }), /local/);
  assert.throws(() => validate({ type: 'string' }), /dialect/);
  const full = { $schema, properties: { a: { anyOf: [{ enum: ['x'], description: 'x' }, { enum: ['y'] }] } } };
  equivalent(full, { $schema, properties: { a: { anyOf: [{ enum: ['x', 'y'] }] } } });
  assert.throws(
    () => equivalent(full, { $schema, properties: { a: { anyOf: [{ enum: ['x'] }] } } }),
    /differ|different/,
  );
  assert.throws(() => equivalent(full, { $schema, properties: {} }), /different/);
});

test('published schemas: valid offline, and each lean variant accepts what its full one does', () => {
  const all = published(__dirname);
  assert.ok(all.length > 50);
  for (const { app, name, variants } of all) {
    const load = variant => JSON.parse(fs.readFileSync(variants[variant], 'utf8'));
    try {
      for (const variant of Object.keys(variants)) validate(load(variant));
      equivalent(load('full'), load('lean'));
      if (variants.nested) {
        const full = load('full');
        const walk = node => {
          if (node['x-path'] !== undefined) {
            const value = resolve(
              full,
              `#/properties/${encodeURIComponent(node['x-path'].replace(/~/g, '~0').replace(/\//g, '~1'))}`,
            );
            const { 'x-path': key, ...rest } = node;
            assert.deepEqual(rest, value.$ref ? { allOf: [value] } : value, key);
          } else for (const child of Object.values(node.properties || {})) walk(child);
        };
        const paths = [];
        const collect = node =>
          node['x-path'] !== undefined
            ? paths.push(node['x-path'])
            : Object.values(node.properties || {}).forEach(collect);
        walk(load('nested'));
        collect(load('nested'));
        assert.deepEqual(paths.sort(), Object.keys(full.properties).sort());
      }
    } catch (error) {
      error.message = `${app}/${name}: ${error.message}`;
      throw error;
    }
  }
});

test('releases: a tag is never moved, other output gets a revision, and the index follows the tags', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'releases-'));
  const run = (args, env) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } }).trim();
  run(['init', '-q']);
  run(['config', 'user.name', 'test']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'commit.gpgSign', 'false']);
  const dist = path.join(root, 'dist');
  const release = (version, properties) => {
    const directory = path.join(dist, 'brave', version);
    fs.rmSync(dist, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'policies.schema.json'),
      `${JSON.stringify({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties })}\n`,
    );
    fs.writeFileSync(path.join(directory, 'metadata.json'), JSON.stringify({ version }));
    return tag({ dist, root, run });
  };
  assert.deepEqual(release('v1', { a: { type: 'string' }, b: {} }), ['brave/v1']);
  const first = releases.index(root);
  assert.deepEqual(release('v1', { a: { type: 'string' }, b: {} }), []);
  assert.deepEqual(release('v1', { a: { type: 'integer' } }), ['brave/v1-r2']);
  assert.deepEqual(release('v2', { a: { type: 'integer' } }), ['brave/v2']);

  const current = JSON.parse(fs.readFileSync(path.join(root, 'brave/policies.schema.json')));
  assert.equal(
    current.$id,
    'https://raw.githubusercontent.com/diogonr/schemas/refs/tags/brave/v2/policies.schema.json',
  );
  assert.equal(JSON.parse(run(['show', 'brave/v2:changes.json'])).previous, 'brave/v1-r2');

  const entries = releases.index(root);
  releases.preserved(first, entries);
  assert.throws(() => releases.preserved(entries, first), /changed or vanished/);
  assert.deepEqual(
    entries.map(e => [e.version, e.revision]),
    [
      ['v1', 1],
      ['v1', 2],
      ['v2', 1],
    ],
  );
  assert.ok(entries.every(e => /\/[0-9a-f]{40,64}\/policies\.schema\.json$/.test(e.url)));
  const served = url => {
    const entry = entries.find(e => e.url === url);
    const content = `${run(['show', `${url.split('/').at(-2)}:policies.schema.json`])}\n`;
    return Promise.resolve(new Response(content, { status: entry ? 200 : 404 }));
  };
  await releases.verify(entries, served);
  const listed = catalog([{ app: 'brave', name: 'policies' }], entries).schemas[0];
  assert.equal(listed.versions.v1, entries[1].url);
  fs.rmSync(root, { recursive: true, force: true });
});

test('catalog: describes every published schema and every app publishing runs', () => {
  for (const { app, name } of published(__dirname)) assert.ok(describe(app, name).format);
  for (const app of fs.readdirSync(__dirname).filter(app => fs.existsSync(path.join(__dirname, app, 'metadata.json'))))
    assert.ok(CATALOG[app], app);
  const patterns = [];
  for (const entry of catalog(published(__dirname), []).schemas) {
    if (entry.fileMatch) assert.ok(entry.description.endsWith(' file'), entry.name);
    // SchemaStore's catalog rules.
    for (const text of [entry.name, entry.description]) assert.ok(!/schema|\n|^[,. \t-]|[,. \t-]$/i.test(text), text);
    for (const pattern of entry.fileMatch ?? []) {
      assert.ok(!pattern.includes('/') || pattern.startsWith('**/'), pattern);
      patterns.push(pattern);
    }
  }
  assert.deepEqual(patterns, [...new Set(patterns)]);
  assert.ok(!DIRECT.has(describe('git', 'config').format));
});

test('diff: reports changes and flags those that reject what was valid', () => {
  const schema = (properties, extra) => ({
    type: 'object',
    properties,
    ...extra,
    definitions: { x: { type: 'string' } },
  });
  const out = diff(
    schema({
      a: { type: ['string', 'number'] },
      b: { enum: ['x', 'y'] },
      c: {},
      d: { maximum: 9 },
      e: { type: 'integer' },
      f: { $ref: '#/definitions/x' },
    }),
    schema(
      {
        a: { type: 'string' },
        b: { enum: ['x'] },
        d: { maximum: 5 },
        e: { type: 'number' },
        f: { type: 'string' },
        g: { deprecated: true },
      },
      { required: ['b'] },
    ),
  );
  assert.deepEqual(out.added, ['/g']);
  assert.deepEqual(out.removed, ['/c']);
  assert.deepEqual(out.breaking.map(b => `${b.path} ${b.reason}`).sort(), [
    '/ new required property',
    '/a narrowed type',
    '/b removed enum value',
    '/d stricter maximum',
  ]);
  assert.ok(!out.modified.includes('/f'), 'a moved definition is not a change');
});

test('nest: every key is reachable by its x-path, prefixes, `_` segments, slashes and empty segments included', () => {
  const keys = ['a', 'a._', 'a.__', 'a.b', 'c/d.e~f', 'g..h', 'i.j'];
  const nested = require('./lib/schema.cjs').nest({
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(keys.map(key => [key, { const: key }])),
  });
  const found = {};
  const walk = node =>
    node['x-path'] !== undefined ? (found[node['x-path']] = node.const) : Object.values(node.properties).forEach(walk);
  walk(nested);
  assert.deepEqual(found, Object.fromEntries(keys.map(key => [key, key])));
  assert.equal(nested.properties.a.properties.___['x-path'], 'a');
});

test('write: the same input in another order gives the same bytes, and annotations survive', () => {
  const { write, metadata } = require('./lib/schema.cjs');
  const property = {
    type: 'integer',
    description: 'd',
    default: 1,
    examples: [2],
    deprecated: true,
    minimum: 0,
    maximum: 9,
  };
  const make = keys =>
    new Map([
      [
        'r',
        {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          properties: Object.fromEntries(keys.map(key => [key, { ...property, title: key }])),
        },
      ],
    ]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'write-'));
  write(path.join(root, 'x'), 'r', make(['a.b', 'a.c']));
  write(path.join(root, 'y'), 'r', make(['a.c', 'a.b']));
  for (const file of fs.readdirSync(path.join(root, 'x'))) {
    assert.equal(
      fs.readFileSync(path.join(root, 'x', file), 'utf8'),
      fs.readFileSync(path.join(root, 'y', file), 'utf8'),
      file,
    );
  }
  const load = file => JSON.parse(fs.readFileSync(path.join(root, 'x', file)));
  assert.deepEqual(load('r.schema.json').properties['a.b'], { ...property, title: 'a.b' });
  assert.deepEqual(resolve(load('r.lean.schema.json'), load('r.lean.schema.json').properties['a.b'].$ref), {
    deprecated: true,
    maximum: 9,
    minimum: 0,
    type: 'integer',
  });
  metadata(path.join(root, 'x'), { version: '1', source: 's', release: 'r', files: [] });
  const written = load('metadata.json');
  validate(JSON.parse(fs.readFileSync(path.join(__dirname, 'metadata.schema.json'))));
  assert.ok(
    new Ajv({ strict: false }).validate(
      JSON.parse(fs.readFileSync(path.join(__dirname, 'metadata.schema.json'))),
      written,
    ),
  );
  assert.deepEqual(written.details, { release: 'r' });
  assert.equal(written.coverage.r.properties, 2);
  fs.rmSync(root, { recursive: true, force: true });
});

test('metadata: every committed metadata.json follows metadata.schema.json', () => {
  const ajv = new Ajv({ strict: false });
  const check = ajv.compile(JSON.parse(fs.readFileSync(path.join(__dirname, 'metadata.schema.json'))));
  for (const file of fs.globSync(['*/metadata.json', '*/*/metadata.json'], {
    cwd: __dirname,
    exclude: ['node_modules/**'],
  })) {
    assert.ok(
      check(JSON.parse(fs.readFileSync(path.join(__dirname, file)))),
      `${file}: ${ajv.errorsText(check.errors)}`,
    );
  }
});

test('versions: every versions.json follows versions.schema.json and its metadata names it', () => {
  const ajv = new Ajv({ strict: false });
  const check = ajv.compile(JSON.parse(fs.readFileSync(path.join(__dirname, 'versions.schema.json'))));
  const files = fs.globSync('{*,*/*}/versions.json', { cwd: __dirname, exclude: ['node_modules/**'] });
  assert.ok(files.length > 20);
  for (const file of files) {
    assert.ok(
      check(JSON.parse(fs.readFileSync(path.join(__dirname, file)))),
      `${file}: ${ajv.errorsText(check.errors)}`,
    );
    const metadata = JSON.parse(fs.readFileSync(path.join(__dirname, path.dirname(file), 'metadata.json')));
    assert.equal(
      metadata.versions,
      `https://raw.githubusercontent.com/diogonr/schemas/main/${path.dirname(file)}/versions.json`,
    );
  }
});
