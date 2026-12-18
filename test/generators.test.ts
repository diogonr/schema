import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import { choices } from '../generate/podman/choices.ts';
import { nest, type Schema } from '../lib/emit.ts';
import { minimize } from '../lib/minimize.ts';
import { generator } from './load.ts';

const appleMacos = await generator('apple/macos');
const kitty = await generator('kitty');
const rabbitmq = await generator('rabbitmq');
const neovim = await generator('neovim');
const firefox = await generator('firefox');
const natsServer = await generator('nats/server');
const temporal = await generator('temporal');
const valkey = await generator('valkey');
const postgres = await generator('postgres');
const clickhouse = await generator('clickhouse');
const litellm = await generator('litellm');
const postgresFiles = await generator('postgres/files');
const pgbouncerGenerator = await generator('pgbouncer');
const appleProfiles = await generator('apple/profiles');
const freedesktop = await generator('freedesktop');
const systemdParsers = await generator('systemd/parsers');
const grafanaGrafana = await generator('grafana/grafana');
const onePasswordApp = await generator('1password/app');
const onePasswordHelm = await generator('1password/helm');
const sysctlCtlTable = await generator('sysctl/ctl-table');
const gitSource = await generator('git/source');

const { bundle, openInstalled, roots } = await generator('vscode/extension/index');
const ghostty = await generator('ghostty');
const topgrade = await generator('topgrade');
const containers = await generator('podman/containers');
const chromium = await generator('chromium');
const { describe: topgradeDescribe } = await generator('topgrade');
const systemd = await generator('systemd');
const quadlet = await generator('podman/quadlet');
const sysctl = await generator('sysctl');
const openssh = await generator('openssh');
const tmux = await generator('tmux');
const gitConfig = await generator('git');
const readline = await generator('readline');
const sanoid = await generator('sanoid');
const kde = await generator('kde');
const mimir = await generator('grafana/mimir');
const jetbrains = await generator('jetbrains');

const internal = 'vscode://schemas/settings/resourceLanguage';
const data = Object.fromEntries(Array.from({ length: 105 }, (_, i) => [`setting.${i}`, { type: 'string' }]));
test('vscode: bundles every scope, rewrites references, and preserves default data', async () => {
  const files = await bundle(async (uri: string) =>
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
    bundle(async (uri: string) => {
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

test('ghostty: reads options, enums and renamed keys from Config.zig', async () => {
  const { properties } = await ghostty.convert(`/// Size.
/// In points.
@"font-size": f32 = 13,
style: Style = .block,
limit: ?u32 = null,
pub const Style = enum {
    block,
    @"two-words",
};
const compatibility = std.StaticStringMap(cli.CompatibilityHandler(Config)).initComptime(&.{
    .{ "old-size", cli.compatibilityRenamed(Config, "font-size") },
});
`);
  assert.deepEqual(properties['font-size'], { type: 'number', description: 'Size.\nIn points.', default: 13 });
  assert.deepEqual(properties.style, { type: 'string', enum: ['block', 'two-words'], default: 'block' });
  assert.equal(properties.limit.type, 'integer');
  assert.equal(properties['old-size'].deprecated, true);
});
test('topgrade: reads tables from serde structs', async () => {
  const { definitions } = await topgrade.convert(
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
test('quadlet: reads supported keys, types and descriptions', async () => {
  const {
    schemas: { container },
    formats: {
      container: { keys },
    },
  } = await quadlet.convert(
    `const (
	KeyVolume = "Volume"
	KeyEnvironment = "Environment"
	KeyImage    = "Image"
	KeyReadOnly = "ReadOnly"
)
var groupsInfo = map[string]*GroupInfo{
	ContainerGroup: {
		GroupName:  ContainerGroup,
		XGroupName: XContainerGroup,
		SupportedKeys: map[string]bool{
			KeyVolume: true,
			KeyEnvironment: true,
			KeyImage:    true,
			KeyReadOnly: true,
		},
	},
}
func convert() {
	unit.LookupAll(groupName, KeyVolume)
	keyValKeys := map[string]string{KeyEnvironment: "--env"}
	warn = lookupAndAddKeyVals(container, ContainerGroup, keyValKeys, podman)
	readOnly, ok := container.LookupBoolean(ContainerGroup, KeyReadOnly)
}
`,
    { container: '@@option quadlet:image\n' },
    { image: '<< if is_quadlet >>\n### `Image=name`\n<< else >>\n#### --image\n<< endif >>\n\nThe image.\n' },
  );
  const { properties } = container.properties.Container;
  assert.equal(properties.Image.description, 'The image.');
  assert.equal(keys.Volume.repeat, 'append-empty-resets');
  assert.equal(keys.Environment.repeat, 'keyed-last-wins');
  assert.deepEqual(keys.Image, { repeat: 'last-wins', scope: ['Container'], 'x-source': 'source', 'x-value': 'image' });
  assert.equal(properties.Image.anyOf[1].type, 'array');
  assert.deepEqual(properties.ReadOnly.anyOf[0], { type: 'boolean' });
});
test('quadlet: reads the value sets of keys Podman takes from a closed list', async () => {
  const files = new Map([
    ['go.mod', 'module github.com/containers/podman/v6\n'],
    [
      'cmd/podman/common/completion.go',
      `package common
import (
\t"github.com/containers/podman/v6/libpod/define"
\t"go.podman.io/common/libnetwork/types"
)
func AutocompletePullOption() ([]string, int) {
\tpullOptions := []string{"always", "missing", "never", "newer"}
\treturn pullOptions, 0
}
func AutocompleteLogDriver() ([]string, int) {
\tlogDrivers := []string{define.JournaldLogging, define.NoLogging}
\tlogDrivers = append(logDrivers, define.PassthroughLogging)
\treturn logDrivers, 0
}
func AutocompleteHealthOnFailure() ([]string, int) { return define.SupportedHealthCheckOnFailureActions, 0 }
func AutocompleteNetworkIPAMDriver() ([]string, int) {
\treturn []string{types.HostLocalIPAMDriver, types.DHCPIPAMDriver}, 0
}
func AutocompleteCgroupMode() ([]string, int) { return []string{"enabled", "split"}, 0 }
func AutocompleteImageVolume() ([]string, int) { return []string{"anonymous", "ignore"}, 0 }
`,
    ],
    [
      'libpod/define/config.go',
      'package define\nconst (\n\tJournaldLogging = "journald"\n\tNoLogging = "none"\n\tPassthroughLogging = "passthrough"\n)\n',
    ],
    [
      'libpod/define/healthchecks.go',
      'package define\nconst strNone = "none"\nvar SupportedHealthCheckOnFailureActions = []string{strNone, "kill"}\n',
    ],
    [
      'libpod/define/exit_code_propagation.go',
      'package define\nconst (\n\tstrKubeECPNone = "none"\n\tstrKubeECPAll = "all"\n\tstrKubeECPAny = "any"\n)\n',
    ],
    [
      'pkg/autoupdate/autoupdate.go',
      'package autoupdate\ntype Policy string\nconst (\n\tPolicyDefault Policy = "disabled"\n\tPolicyRegistryImage = "registry"\n\tPolicyLocalImage = "local"\n)\n',
    ],
    [
      'vendor/go.podman.io/common/libnetwork/types/const.go',
      'package types\nconst (\n\tHostLocalIPAMDriver = "host-local"\n\tDHCPIPAMDriver = "dhcp"\n)\n',
    ],
  ]);
  const recorded: string[] = [];
  const read = await choices({
    files: include => new Map([...files].filter(([file]) => (typeof include === 'function' ? include(file) : true))),
    record: file => recorded.push(file),
  });
  assert.deepEqual(read['Build.Pull'], ['always', 'missing', 'never', 'newer']);
  assert.deepEqual(read['Kube.LogDriver'], ['journald', 'none', 'passthrough']);
  assert.deepEqual(read['Container.HealthOnFailure'], ['none', 'kill']);
  assert.deepEqual(read['Network.IPAMDriver'], ['host-local', 'dhcp']);
  assert.deepEqual(read['Container.AutoUpdate'], ['disabled', 'registry', 'local']);
  assert.deepEqual(read['Kube.ExitCodePropagation'], ['none', 'all', 'any']);
  assert.ok(recorded.includes('vendor/go.podman.io/common/libnetwork/types/const.go'));
  const { schemas } = await quadlet.convert(
    'const (\n\tKeyPull = "Pull"\n)\nvar groupsInfo = map[string]*GroupInfo{\n\tContainerGroup: {\n\t\tSupportedKeys: map[string]bool{\n\t\t\tKeyPull: true,\n\t\t},\n\t},\n}\n',
    {},
    {},
    '',
    read,
  );
  assert.deepEqual(schemas.container.properties.Container.properties.Pull.anyOf[0], {
    enum: ['always', 'missing', 'never', 'newer'],
  });
});
test('sysctl: reads headings and networking entries, with per-interface patterns', () => {
  const { properties, patternProperties } = sysctl.convert({
    'vm.rst': 'swappiness\n==========\n\nHow eagerly to swap.\n',
    'ip-sysctl.rst':
      '/proc/sys/net/ipv4/* Variables\n==============================\n\nip_forward - BOOLEAN\n\tForward.\n\n``conf/interface/*``\n\tPer interface.\n\nsend_redirects - BOOLEAN\n\tSend.\n',
  });
  assert.deepEqual(properties['vm.swappiness'], { description: 'How eagerly to swap.', 'x-origin': 'documentation' });
  assert.equal(properties['net.ipv4.ip_forward'].type, 'integer');
  assert.equal(patternProperties['^net\\.ipv4\\.conf\\.[^.]+\\.send_redirects$'].type, 'integer');
});
test('openssh: types keywords from the parser and describes them from the manual', async () => {
  const { properties, additionalProperties } = await openssh.convert(
    `static const struct multistate multistate_flag[] = {
	{ "yes",			1 },
	{ "no",				0 },
	{ NULL, -1 }
};
static struct {
	const char *name;
	ServerOpCodes opcode;
	u_int flags;
} keywords[] = {
	{ "usedns", sUseDNS, SSHCFG_GLOBAL },
	{ "allowusers", sAllowUsers, SSHCFG_ALL },
	{ "protocol", sIgnore, SSHCFG_GLOBAL },
};
static int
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
test('tmux: reads options, choices and hooks from options-table.c', async () => {
  const { properties, patternProperties } =
    await tmux.convert(`static const char *keys_list[] = { "emacs", "vi", NULL };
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
test('containers: the Go structs add missing keys and move those upstream shows under the wrong table', async () => {
  const schema = containers.convert(
    `[engine]

# [engine.destinations]
# Directory of volumes.
#volume_path = "/volumes"
`,
    'x',
  );
  const source = `type Config struct {
	Engine EngineConfig \`toml:"engine"\`
}

type EngineConfig struct {
	VolumePath string \`toml:"volume_path,omitempty"\`
	Destinations map[string]Destination \`toml:"destinations,omitempty"\`
	// Locks.
	Locks uint32 \`toml:"locks,omitempty"\`
}

type Destination struct {
	URI string \`toml:"uri"\`
}
`;
  const { engine } = (await containers.merge(schema, source, 'Config')).properties;
  assert.deepEqual(engine.properties.volume_path, { type: 'string', description: 'Directory of volumes.' });
  assert.deepEqual(engine.properties.locks, { type: 'integer', description: 'Locks.' });
  assert.deepEqual(engine.properties.destinations.properties, {});
  assert.deepEqual(engine.properties.destinations.additionalProperties.properties, { uri: { type: 'string' } });
});

test('git: the nested view types aliases, diff drivers and Delta, in either case', async () => {
  const delta = await gitConfig.deltaOptions(
    `pub struct Opt {
    #[arg(long = "line-numbers")]
    /// Show line numbers.
    ///
    /// More.
    pub line_numbers: bool,

    #[arg(long = "tabs", default_value = "8")]
    pub tab_width: usize,

    #[arg(long = "features")]
    pub features: Option<String>,

    #[arg(long = "diff-highlight")]
    pub diff_highlight: bool,

    #[arg(long = "diff-so-fancy")]
    pub diff_so_fancy: bool,

    #[arg(long = "show-config")]
    pub show_config: bool,
}
`,
    'fn set() {\n set_options!(\n [\n // Note.\n line_numbers,\n tab_width\n ],\n opt\n );\n}',
  );
  assert.deepEqual(delta['line-numbers'], { type: 'boolean', description: 'Show line numbers.' });
  assert.equal(delta.tabs.type, 'integer');
  assert.equal(delta['show-config'], undefined);
  const schema = gitConfig.convert(
    [
      `alias.*::
alias.*.command::
	Aliases.

diff.<driver>.textconv::
	The command.

help.autoCorrect::
	Correct.
`,
    ],
    delta,
  );
  const nested = nest(schema, gitConfig.nesting(schema)) ?? {};
  const accepts = new Ajv({ strict: false }).compile(nested);
  assert.equal(
    accepts({
      alias: { st: 'status', x: { command: 'log' } },
      diff: { json: { textconv: 'jq -S .' } },
      delta: { 'line-numbers': true, mine: { tabs: 4 } },
      help: { autocorrect: 'prompt' },
    }),
    true,
  );
  assert.equal(accepts({ alias: { st: true } }), false);
  assert.equal(accepts({ diff: { json: { textconv: 1 } } }), false);
  assert.equal(accepts({ delta: { mine: { 'line-numbers': 'x' } } }), false);
  assert.equal(nested.properties.help.properties.autocorrect.description, undefined);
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
  assert.deepEqual(properties['core.bare'], {
    type: 'boolean',
    description: 'A boolean to do it.',
    'x-origin': 'documentation',
  });
  assert.equal(properties['core.other'].type, 'boolean');
  assert.equal(properties['advice.detachedHead'].description, 'Shown when detached.');
  assert.deepEqual(Object.keys(patternProperties), ['^branch\\..+\\.remote$']);
});
test('readline: types the variables of bind.c and describes them from the manual', async () => {
  const { properties } = await readline.convert(
    `static const struct { const char * const name; int *value; int flags; } boolean_varlist [] = {
  { "mark-directories",	&a, 0 },
};
static const struct { const char * const name; int flags; _rl_sv_func_t *set_func; } string_varlist[] = {
  { "keyseq-timeout",	V_INT,	sv_seqtimeout },
  { "keymap",	V_STRING,	sv_keymap },
};
static struct name_and_keymap builtin_keymap_names[] = {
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
  const field = (name: string, fieldType: string, fieldDefaultValue: unknown) => ({
    kind: 'field',
    name,
    fieldType,
    fieldDefaultValue,
    desc: '',
  });
  const block = (name: string, blockEntries: unknown[], kind = 'block') => ({ kind, name, blockEntries, desc: '' });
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
    '<body><table><tr><td><p><code>idea.a.b</code></p></td><td><code>true</code></td><td>Does &amp; so.</td></tr></table></body>',
  );
  const { properties } = jetbrains.platform(
    '# ----- \n# Size.\n# -----\nidea.max=10\n\n# idea.config.path=${user.home}/x\n',
    rows,
  );
  assert.deepEqual(properties['idea.a.b'], { type: 'boolean', default: true, description: 'Does & so.' });
  assert.deepEqual(properties['idea.max'], { type: 'integer', default: 10, description: 'Size.' });
  assert.deepEqual(properties['idea.config.path'], { type: 'string' });
});
test('topgrade: describes keys from the example file', () => {
  const schema: Schema = {
    definitions: {
      ConfigFile: { properties: { misc: { $ref: '#/definitions/Misc' } } },
      Misc: { properties: { pre_sudo: {} } },
    },
  };
  topgradeDescribe(schema, '[misc]\n# Cache credentials.\n# pre_sudo = false\n');
  assert.equal(schema.definitions.Misc.properties.pre_sudo.description, 'Cache credentials.');
});

test('openssh: keeps Ignore* keywords and both spellings of HostName', async () => {
  const source =
    'static struct { const char *name; int opcode; } keywords[] = {\n\t{ "ignorerhosts", sIgnoreRhosts },\n\t{ "gone", sIgnore },\n};\n' +
    'static int\nprocess_server_config_line_depth(void)\n{\n\tswitch (opcode) {\n\tcase sIgnoreRhosts:\n\t\tintptr = 1;\n\tdefault:\n\t\tbreak;\n\t}\n}\n';
  const schema = await openssh.convert(source, '.Bl -tag\n.It Cm IgnoreRhosts\nText.\n.El\n', 'x');
  assert.deepEqual(Object.keys(schema.properties), ['IgnoreRhosts']);
});

test('apple: keys payloads by type and reads launchd items', () => {
  const apple = appleProfiles;
  const doc = (payloadtype: string, payloadkeys: { key: string; type: string; range?: { min: number } }[]) => ({
    title: payloadtype,
    payload: { payloadtype },
    payloadkeys,
  });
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
  const { properties } = jetbrains.options([
    { component: 'C', files: ['editor.xml'], options: { a: { type: 'boolean', default: false, deprecated: true } } },
  ]);
  assert.deepEqual(properties['editor.xml'].properties.C.properties.a, {
    type: 'boolean',
    deprecated: true,
    default: false,
  });
});

test('macos: reads options per domain and leaves rewritten values untyped', async () => {
  const file =
    `{ lib, ... }: {\n  options = {\n` +
    `    system.defaults.dock.tilesize = mkOption {\n      type = types.nullOr (types.ints.between 16 128);\n      description = "Size.";\n    };\n` +
    `    system.defaults.dock.spacer = lib.mkOption {\n      type = types.nullOr types.bool;\n      apply = x: 1;\n    };\n` +
    `  };\n}\n`;
  const { properties } = await appleMacos.convert([file], '{ dock = userDefaultsToList "com.apple.dock" cfg.dock; }');
  assert.deepEqual(properties['com.apple.dock'].properties.tilesize, {
    type: 'integer',
    minimum: 16,
    maximum: 128,
    description: 'Size.',
  });
  assert.deepEqual(properties['com.apple.dock'].properties.spacer, {});
});

test('kitty: reads options, choices and deprecations from definition.py', async () => {
  const { properties } = await kitty.convert(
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

test('rabbitmq: maps cuttlefish keys and placeholders', async () => {
  const out = await rabbitmq.convert(
    new Map([
      [
        'a.schema',
        '%% @doc Port.\n{mapping, "a.$name", "x.a", [{datatype, [{atom, infinity}, integer]}]}.\n{mapping, "a.b", "x.b", [{default, on}, {datatype, flag}]}.\n',
      ],
    ]),
  );
  assert.deepEqual(out.properties['a.b'], { type: 'string', enum: ['on', 'off'], default: 'on' });
  const [[pattern, value]] = Object.entries<Schema>(out.patternProperties);
  assert.ok(new RegExp(pattern).test('a.c') && !new RegExp(pattern).test('a.b'));
  assert.equal(value.description, 'Port.');
});

test('neovim: reads options.lua without running it', async () => {
  const { properties: p } = await neovim.convert(`local options = {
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
  const { prefs } = firefox.convert({ files, schema: '{"properties":{}}' });
  assert.equal(prefs.properties['a.b'].default, false);
  assert.equal('default' in prefs.properties['c.d'], false);
  assert.equal('default' in prefs.properties['g.h'], false);
});

test('freedesktop: reads desktop entry tables and environment defaults', () => {
  const table = (rows: [string, string][]) =>
    `<tgroup><row><entry>Key</entry><entry>Description</entry><entry>Value Type</entry></row>${rows
      .map(
        ([key, type]) =>
          `<row><entry><varname>${key}</varname></entry><entry>Text.</entry><entry>${type}</entry><entry>NO</entry></row>`,
      )
      .join('')}</tgroup>`;
  const schema = freedesktop.convert(
    `<book>${
      table([
        ['Exec', 'string'],
        ['Name', 'localestring'],
        ['OnlyShowIn, NotShowIn', 'string(s)'],
      ]) + table([['Exec', 'string']])
    }</book>`,
  );
  const entry = schema.properties['Desktop Entry'];
  assert.ok(entry.properties.NotShowIn.anyOf && entry.properties.OnlyShowIn.anyOf);
  assert.ok(Object.keys(entry.patternProperties).some(pattern => new RegExp(pattern).test('Name[pt_PT]')));
  const environment = freedesktop.environment(
    `<section>${['DATA', 'CONFIG', 'STATE', 'CACHE', 'DATA_X', 'CONFIG_X']
      .map(
        name =>
          `<para>If <literal>$XDG_${name}_HOME</literal> is unset, a default equal to <literal>$HOME</literal>/x should be used.</para>`,
      )
      .join('')}</section>`,
  );
  assert.equal(environment.properties.XDG_DATA_HOME.default, '$HOME/x');
});

test('nats: reads types and strictness from the parser', async () => {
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
  const schema = await natsServer.convert([source]);
  assert.deepEqual(schema.properties.port, { type: 'integer' });
  assert.equal(schema.additionalProperties, false);
});

test('temporal: types a setting and keeps unknown keys', async () => {
  const validate = new Ajv({ strict: false }).compile(
    await temporal.convert('A = NewNamespaceDurationSetting("a.b", time.Minute, `A`)'),
  );
  assert.ok(validate({ 'a.b': [{ value: '1d', constraints: { Namespace: 'x' } }], other: [{ value: 1 }] }));
  assert.ok(!validate({ 'a.b': [{ value: true }] }));
});

test('valkey: booleans are yes/no or JSON booleans', async () => {
  const validate = new Ajv({ strict: false }).compile(
    await valkey.convert(
      'standardConfig static_configs[] = { createBoolConfig("appendonly", NULL, M, s.a, 0, NULL, NULL), {NULL}};',
    ),
  );
  assert.ok(validate({ appendonly: false, 'module.x': 'y' }) && validate({ appendonly: 'YES' }));
  assert.ok(!validate({ appendonly: 'maybe' }));
});

test('postgres: units and names in any case', async () => {
  const schema = await postgres.convert(
    new Map([
      ['src/backend/utils/misc/guc.c', 'static const unit_conversion memory[] = {\n\t{"kB", GUC_UNIT_KB, 1.0},\n};'],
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

test('systemd: reads C tables, section descriptions and repeatable sections', async () => {
  const { tableItems } = systemdParsers;
  const out = systemd.convert(
    {
      network: 'Network.DNS, config_parse_dns, 0, 0\nRoute.Metric, config_parse_uint32, 0, 0\n',
      sleep: await tableItems(`static const ConfigTableItem items[] = {
        { "Sleep", "AllowSuspend", /* legacy */ config_parse_tristate, 0, &x },
        {}
};`),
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

test('macos: later sources add domains and keys without replacing any', async () => {
  const macos = appleMacos;
  const options = await macos.home([
    `{\n  options = {\n    "com.apple.Safari" = {\n      AutoFill = mkNullableEnableOption "autofill";\n    };\n  };\n}\n`,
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
  const macos = appleMacos;
  const parsed = macos.plist(
    '<plist><dict><key>pfm_domain</key><string>d</string><key>pfm_subkeys</key><array>' +
      '<dict><key>pfm_name</key><string>A &amp; B</string><key>pfm_type</key><string>real</string><key>pfm_title</key><string>T</string></dict>' +
      '<dict><key>pfm_name</key><string>PayloadUUID</string></dict></array><key>x</key><false/></dict></plist>',
  );
  assert.deepEqual(macos.manifest(parsed), { d: { 'A & B': { type: 'number' } } });
});

test('grafana: typed defaults, expansions, dynamic sections', async () => {
  const grafana = grafanaGrafana;
  const s = (name: string) => `type ${name} struct {\n\tName values.StringValue \`yaml:"name"\`\n}\n`;
  const { grafana: schema } = await grafana.convert({
    ini: '[server]\nhttp_port = 3000\n',
    datasourceSample: '',
    dashboardSample: '',
    datasourceTypes: s('upsertDataSourceFromConfigV1') + s('deleteDatasourceConfigV1'),
    dashboardTypes: s('configs'),
  });
  const validate = new Ajv({ strict: false }).compile(schema);
  assert.ok(validate({ server: { http_port: '${PORT}' }, 'auth.x': { a: 'b' } }));
  assert.ok(!validate({ server: { http_port: 'many' } }));
});

test('clickhouse: reads setting tables and enums', async () => {
  const { users } = await clickhouse.convert({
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

test('litellm: typed keys take os.environ references', async () => {
  const stub = (name: string, body = 'x: int') => `class ${name}:\n    ${body}\n`;
  const files: Record<string, string> = {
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
  const validate = new Ajv({ strict: false }).compile(await litellm.convert((file: string) => files[file]));
  assert.ok(validate({ general_settings: { port: 'os.environ/PORT' } }));
  assert.ok(!validate({ general_settings: { port: 'eighty' } }));
});

test('kde: nests groups, adds hand-read keys and takes a one-value list', () => {
  const source = (text: string) => ({ file: 'kwin/src/kwin.kcfg', text: `<kcfg><kcfgfile arg="true"/>${text}</kcfg>` });
  const found = kde.convert([
    source(
      '<group name="Effect-overview"><entry name="BorderActivate" type="IntList"><default>7</default></entry></group>',
    ),
    source('<group name="a" parentGroupName="b"><entry name="c" type="Bool"/></group>'),
  ]);
  const schemas = kde.declare(found, (file: string) =>
    file.endsWith('main.xml')
      ? '<kcfg><entry name="Image" type="String"/></kcfg>'
      : file.endsWith('device.cpp')
        ? 'ConfigData<bool>>(QByteArrayLiteral("NaturalScroll") ConfigData<QString>>(QByteArrayLiteral("PointerAcceleration")'
        : '"Show Inline Previews" "Show hidden files" "Sort by" "Sort directories first" "View Style" "Show Speedbar" "Places Icons Auto-resize" "Places Icons Static Size" "BrowserApplication" "MenuBar" "LayoutName" "autoload" "next activity" "previous activity" "IgnoreDefaults" "Prepend" "Append"',
  );
  const valid = (name: string, value: unknown) => new Ajv({ strict: false }).validate(schemas[name], value);
  assert.ok(schemas.kwinrc.properties.b.properties.a.properties.c);
  assert.ok(valid('kwinrc', { 'Effect-overview': { BorderActivate: 9 } }));
  assert.ok(!valid('kwinrc', { 'Effect-overview': { BorderActivate: 'x' } }));
  assert.ok(valid('kded5rc', { 'Module-x': { autoload: false } }));
  assert.ok(!valid('kded5rc', { 'Module-x': { autoload: 'no' } }));
  assert.ok(
    valid('kcminputrc', { Libinput: { 1: { 2: { Mouse: { PointerAcceleration: '-0.200', NaturalScroll: true } } } } }),
  );
  assert.ok(!valid('kcminputrc', { Libinput: { 1: { 2: { Mouse: { NaturalScroll: 1 } } } } }));
});

test('minimize: drops a default its schema rejects, keeps null, and writes portable patterns', () => {
  const out = minimize(
    new Map([
      [
        'a',
        {
          type: 'object',
          properties: {
            bad: { type: 'string', enum: ['x'], default: 'y' },
            unset: { type: 'string', default: null },
            color: { type: 'string', pattern: '^(?<hex>#)(?<=#)$' },
          },
        },
      ],
    ]),
    'a',
  );
  assert.ok(!('default' in out.properties.bad));
  assert.equal(out.properties.unset.default, null);
  assert.equal(out.properties.color.pattern, '^(?:#)(?<=#)$');
});

test('postgres: reads records and per-method options of pg_hba.conf, and service parameters', async () => {
  const hba = `static HbaLine *
parse_hba_line(void)
{
	if (strcmp(token->string, "local") == 0)
		parsedline->conntype = ctLocal;
	else if (strcmp(token->string, "host") == 0)
		parsedline->conntype = ctHost;
	if (strcmp(token->string, "trust") == 0)
		parsedline->auth_method = uaTrust;
	else if (strcmp(token->string, "md5") == 0)
	{
		check();
		parsedline->auth_method = uaMD5;
	}
	else if (strcmp(token->string, "peer") == 0)
		parsedline->auth_method = uaPeer;
	if (parsedline->conntype != ctLocal &&
		parsedline->auth_method == uaPeer)
	{
		ereport(elevel);
	}
}
static bool
parse_hba_auth_opt(char *name)
{
	if (strcmp(name, "map") == 0)
	{
		if (hbaline->auth_method != uaPeer)
			INVALID_AUTH_OPTION("map", "peer");
	}
}
`;
  const entry = (name: string) =>
    `<term><literal>${name}</literal></term><listitem><para>About ${name}.</para></listitem>`;
  const auth = `<sect1 id="auth-pg-hba-conf">${entry('trust')}
<para>a method-independent authentication option <literal>clientcert</literal></para>
<para>the <literal>clientname</literal> option</para>
<para>The file or directory can be a relative or absolute path.</para>
</sect1>
<sect1 id="auth-username-maps">
<para>The <replaceable>map-name</replaceable> is an arbitrary name.</para>
<para>If the <replaceable>system-username</replaceable> field starts with a slash, it is a pattern.</para>
<para>The connection will be allowed if there is any map entry that pairs the user name</para>
</sect1>`;
  const libpq = `static const internalPQconninfoOption PQconninfoOptions[] = {
	{"service", "PGSERVICE", NULL, NULL,
		"Database-Service", "", 20,
	offsetof(struct pg_conn, pgservice)},
	{"sslmode", "PGSSLMODE", DefaultSSLMode, NULL,
		"SSL-Mode", "", 12,
	offsetof(struct pg_conn, sslmode)},
	/* Terminating entry */
	{NULL, NULL, NULL, NULL, NULL, NULL, 0}
};
static bool
connectOptions2(PGconn *conn)
{
	if (strcmp(conn->sslmode, "disable") != 0)
		libpq_append_conn_error(conn, "invalid %s value: \\"%s\\"", "sslmode", conn->sslmode);
}
static bool
sslVerifyProtocolVersion(const char *version)
{
}
`;
  const manual = `<sect2 id="libpq-paramkeywords"><varlistentry id="libpq-connect-sslmode">
<term><literal>sslmode</literal></term><listitem><para>The mode.</para></listitem></varlistentry></sect2>`;
  const ifaddr = `int
pg_sockaddr_cidr_mask(void)
{
	if (bits > 32)
		return -1;
	if (bits > 128)
		return -1;
}
`;
  const schemas = await postgresFiles.convert({ hba, ifaddr, libpq, auth, manual });
  const ajv = new Ajv({ strict: false });
  const record = { type: 'local', database: ['a', 'b'], user: 'all', method: 'peer', options: { map: 'm' } };
  const rules = ajv.compile(schemas.pg_hba);
  assert.ok(rules([record, { ...record, method: 'md5', options: {} }]));
  assert.ok(!rules([{ ...record, method: 'trust' }]));
  assert.ok(!rules([{ ...record, type: 'host', address: 'all' }]));
  assert.ok(!rules([{ ...record, address: 'all' }]));
  assert.deepEqual(schemas.pg_service.definitions.service.properties, {
    sslmode: { type: 'string', enum: ['disable'], description: 'The mode.' },
  });
  assert.equal(schemas.pg_ident.items.properties.map.description, 'The map-name is an arbitrary name.');
});

test('pgbouncer: types settings from the table and connection parameters from the parsers', async () => {
  const main = `const struct CfLookup pool_mode_map[] = {
	{ "session", POOL_SESSION },
	{ NULL }
};
static const struct CfKey bouncer_params [] = {
	CF_ABS("listen_port", CF_INT, cf_listen_port, CF_NO_RELOAD, "6432"),
	CF_ABS("pool_mode", CF_LOOKUP(pool_mode_map), cf_pool_mode, 0, "session"),
	CF_ABS("unix_socket_mode", CF_INT, cf_unix_socket_mode, 0, "0777"),
	{NULL}
};
`;
  const parser = (name: string, key: string) => `bool ${name}(void *base)
{
	if (strcmp("${key}", key) == 0) {
		port = atoi(val);
	}
}
`;
  const loader = parser('parse_database', 'port') + parser('parse_user', 'pool_size') + parser('parse_peer', 'host');
  const markdown = '## Generic settings\n\n### listen_port\n\nThe [port](#x).\n';
  const schema = await pgbouncerGenerator.convert({ main, loader, markdown });
  const { pgbouncer } = schema.properties;
  assert.equal(pgbouncer.properties.listen_port.description, 'The port.');
  assert.equal(pgbouncer.properties.listen_port.default, 6432);
  assert.equal(pgbouncer.properties.unix_socket_mode.default, '0777');
  const validate = new Ajv({ strict: false }).compile(schema);
  assert.ok(validate({ pgbouncer: { pool_mode: 'Session' }, databases: { a: 'host=x', b: { port: 5432 } } }));
  assert.ok(!validate({ databases: { a: { nope: 1 } } }));
  assert.ok(!validate({ peers: { x: 'host=y' } }));
});

test('1password: types policies from the ADMX template and settings.json only where certain', () => {
  const op = onePasswordApp;
  const switchPolicy = (name: string) =>
    `<policy name="${name}" class="Both" displayName="$(string.t)" explainText="$(string.e)" key="K" valueName="${name}"><enabledValue><decimal value="1"/></enabledValue><disabledValue><decimal value="0"/></disabledValue></policy>`;
  const definitions = `<policies>${switchPolicy('security.revealPasswords')}
<policy name="security.autolock.minutes" class="Both" displayName="$(string.m)" explainText="$(string.e)" key="K" presentation="p"><elements><decimal id="m" valueName="security.autolock.minutes" required="false" minValue="1" maxValue="1440"/></elements></policy>
<policy name="updates.updateChannel" class="Both" displayName="$(string.u)" explainText="$(string.e)" key="K" presentation="p"><elements><enum id="u" valueName="updates.updateChannel" required="true"><item displayName="$(string.b)"><value><string>&quot;BETA&quot;</string></value></item></enum></elements></policy>
<policy name="app.defaultVaultForSaving" class="Both" displayName="$(string.v)" explainText="$(string.e)" key="K" presentation="p"><elements><text id="v" valueName="app.defaultVaultForSaving"/></elements></policy>
<policy name="ManagedInstall" class="Both" displayName="$(string.i)" explainText="$(string.e)" key="K" presentation="p"><elements><enum id="i" valueName="ManagedInstall"><item displayName="$(string.b)"><value><string>1</string></value></item></enum></elements></policy></policies>`;
  const resources =
    '<resources><string id="t">Reveal</string><string id="m">Minutes</string><string id="u">Channel</string><string id="v">Vault</string><string id="i">Install</string><string id="b">Beta</string><string id="e">For information about this setting, visit https://x\n\nReference: k</string></resources>';
  const template = op.admx(definitions, resources);
  assert.deepEqual(
    template.map((p: Schema) => p.kind),
    ['boolean', 'integer', 'enum', 'string', 'enum'],
  );
  const row = (title: string, key: string, type: string) =>
    `<tr><th>${title}</th><td><code>${key}</code></td><td>${type}</td></tr>`;
  const html = Array.from({ length: 20 }, (_, i) => row(`S${i}`, `x.k${i}`, 'Boolean')).join('');
  const article = op.mdm(
    `<h2 id=security-opi8>Security</h2><table><tbody>${row('Auto-lock†', 'security.autolock.minutes', 'Integer')}${html}</tbody></table><p class=note>†&#8201;You can choose a number from <code>0</code> to <code>480</code>.</p>`,
  );
  const policies = op.policies(template, article);
  const accepts = new Ajv({ strict: false }).compile(policies);
  assert.ok(
    accepts({ 'security.revealPasswords': 1, 'security.autolock.minutes': 0, 'updates.updateChannel': 'BETA' }),
  );
  assert.ok(accepts({ 'updates.updateChannel': '"BETA"', 'security.revealPasswords': true }));
  assert.ok(!accepts({ 'updates.updateChannel': 'NIGHTLY' }));
  assert.ok(!accepts({ 'security.autolock.minutes': 1441 }));
  assert.match(policies.properties['security.autolock.minutes'].description, /^iOS: Auto-lock \(Integer\)/);
  const settings = op.settings(template);
  assert.equal(settings.properties.ManagedInstall, undefined);
  assert.equal(settings.properties['security.revealPasswords'].type, 'boolean');
  // The form of a text or enum value in settings.json is not documented.
  assert.equal(settings.properties['updates.updateChannel'].type, undefined);
  assert.equal(settings.properties['app.defaultVaultForSaving'].type, undefined);
  assert.ok(new Ajv({ strict: false }).validate(settings, { 'some.other.key': [1] }));
});

test('1password: agent.toml entries take only the documented keys', () => {
  const op = onePasswordApp;
  const page = '`[[ssh-keys]]` Keys must be lowercase and can be one or more of `item`, `vault`, or `account`. Values';
  const accepts = new Ajv({ strict: false }).compile(op.agent(page));
  assert.ok(accepts({ 'ssh-keys': [{ item: 'Git', vault: 'Work' }, { account: 'my.1password.com' }] }));
  assert.ok(!accepts({ 'ssh-keys': [{}] }));
  assert.ok(!accepts({ 'ssh-keys': [{ Item: 'Git' }] }));
  assert.throws(() => op.agent(page.replace('`account`', '`host`')), /changed/);
  const environments = op.environments('if [[ "$line" =~ ^mount_paths[[:space:]]*= ]]; then');
  assert.ok(new Ajv({ strict: false }).validate(environments, { mount_paths: ['.env'] }));
  assert.ok(!new Ajv({ strict: false }).validate(environments, { mount_paths: '.env' }));
});

test('1password: chart values from comments and defaults, CRDs as manifests', () => {
  const helm = onePasswordHelm;
  const source = `# -- The port
port: 443
image:
  # -- (string) Tag to pull
  tag:
  # storageClass for the volume
  # storageClass: fast
  pullPolicy: IfNotPresent
# -- Requests and limits
resources:
  requests:
    cpu: 125m
hosts:
  - host: a
    # not a path
    path: /
`;
  const schema = helm.values(source, 'x');
  const { port, image, resources, hosts } = schema.properties;
  assert.deepEqual(port, { type: 'integer', description: 'The port', default: 443 });
  assert.deepEqual(image.properties.tag, { type: 'string', description: 'Tag to pull' });
  assert.equal(image.properties.pullPolicy.description, undefined);
  assert.equal(resources.properties, undefined);
  assert.equal(hosts.type, 'array');
  const accepts = new Ajv({ strict: false }).compile(schema);
  assert.ok(accepts({ port: 8443, resources: { requests: { cpu: 1 } }, extra: true }));
  assert.ok(!accepts({ port: '443' }));
  const crd = {
    kind: 'CustomResourceDefinition',
    spec: {
      group: 'onepassword.com',
      names: { kind: 'OnePasswordItem' },
      versions: [
        {
          name: 'v1',
          served: true,
          schema: {
            openAPIV3Schema: {
              type: 'object',
              properties: {
                apiVersion: { type: 'string' },
                kind: { type: 'string' },
                metadata: { type: 'object' },
                spec: { type: 'object', properties: { itemPath: { type: 'string' } } },
                status: { type: 'object', required: ['conditions'] },
              },
            },
          },
        },
      ],
    },
  };
  const manifest = new Ajv({ strict: false }).compile(helm.manifest(crd));
  assert.ok(manifest({ apiVersion: 'onepassword.com/v1', kind: 'OnePasswordItem', spec: { itemPath: 'vaults/a' } }));
  assert.ok(!manifest({ apiVersion: 'onepassword.com/v2', kind: 'OnePasswordItem' }));
  assert.ok(!manifest({ kind: 'OnePasswordItem' }));
});
test('sysctl: takes types, limits and modes from ctl_table entries', async () => {
  const { read } = sysctlCtlTable;
  const keys = await read({
    'security/x.c': `static int max_scope = 3;
static int three[3];
#define ENTRY(name) { .procname = name, .maxlen = sizeof(long), .mode = 0644, .proc_handler = proc_doulongvec_minmax, }
static int scoped(const struct ctl_table *table, int write)
{
	struct ctl_table copy;
	copy = *table;
	return proc_dointvec_minmax(&copy, write);
}
static struct ctl_table x_table[] = {
	{ .procname = "scope", .maxlen = sizeof(int), .mode = 0644, .proc_handler = scoped,
	  .extra1 = SYSCTL_ZERO, .extra2 = &max_scope },
	{ .procname = "triple", .maxlen = sizeof(three), .mode = 0444, .proc_handler = proc_dointvec },
	{ .procname = "flag", .maxlen = sizeof(bool), .mode = 0644, .proc_handler = &proc_dobool },
	ENTRY("max_things"),
};
static void init(void) { register_sysctl("kernel/x", x_table); }`,
  });
  const entry = (name: string) => {
    const { file, ...schema } = keys.get(`kernel.x.${name}`);
    return schema;
  };
  assert.deepEqual(entry('scope'), { type: 'integer', minimum: 0, maximum: 3 });
  assert.deepEqual(entry('triple'), {
    type: 'string',
    pattern: '^\\s*-?\\d+(?:\\s+-?\\d+){0,2}\\s*$',
    readOnly: true,
  });
  assert.deepEqual(entry('flag'), { type: 'integer', minimum: 0, maximum: 1 });
  assert.deepEqual(entry('max_things'), { type: 'integer', minimum: 0 });
});
test('sysctl: types vectors of numbers by the count .maxlen gives', async () => {
  const { read } = sysctlCtlTable;
  const keys = await read({
    'include/net/x.h': `struct netns_x { int rmem[3]; int threshold[2]; };
extern long x_mem[3];`,
    'net/x/sysctl.c': `static int port_min[] = { 1, 1 };
static int port_max[] = { 65535, 65535 };
static unsigned long group_max[] = { 4294967294, 4294967294 };
static int pair_data[2];
static int x_port_range(const struct ctl_table *table, int write, void *buffer)
{
	int range[2];
	struct ctl_table tmp = {
		.data = &range,
		.maxlen = sizeof(range),
		.mode = table->mode,
		.extra1 = &port_min,
		.extra2 = &port_max,
	};
	return proc_dointvec_minmax(&tmp, write, buffer);
}
static int x_group_range(const struct ctl_table *table, int write, void *buffer)
{
	unsigned long urange[2];
	struct ctl_table tmp = {
		.data = &urange,
		.maxlen = sizeof(urange),
		.extra2 = &group_max,
	};
	return proc_doulongvec_minmax(&tmp, write, buffer);
}
static int x_threshold(const struct ctl_table *table, int write, void *buffer)
{
	int val[2];
	struct ctl_table tmp = { .data = &val, .maxlen = table->maxlen, .mode = table->mode };
	return proc_dointvec(&tmp, write, buffer);
}
static struct ctl_table x_table[] = {
	{ .procname = "pair", .data = &pair_data, .maxlen = sizeof(int) * 2, .mode = 0644, .proc_handler = proc_dointvec },
	{ .procname = "mem", .data = &x_mem, .maxlen = sizeof(x_mem), .mode = 0644, .proc_handler = proc_doulongvec_minmax },
	{ .procname = "rmem", .maxlen = sizeof(init_net.x.rmem), .mode = 0644, .proc_handler = proc_dointvec_minmax,
	  .extra1 = SYSCTL_ONE },
	{ .procname = "single", .maxlen = sizeof(u32), .mode = 0644, .proc_handler = proc_douintvec },
	{ .procname = "port_range", .maxlen = 0, .mode = 0644, .proc_handler = x_port_range },
	{ .procname = "group_range", .maxlen = sizeof(gid_t)*2, .mode = 0644, .proc_handler = x_group_range },
	{ .procname = "threshold", .maxlen = sizeof(((struct netns_x *)0)->threshold), .mode = 0644,
	  .proc_handler = x_threshold },
};
static void init(void) { register_net_sysctl(&init_net, "net/x", x_table); }`,
  });
  const entry = (name: string) => {
    const { file, ...schema } = keys.get(`net.x.${name}`);
    return schema;
  };
  const vector = (count: number, signed: boolean) => {
    const number = signed ? '-?\\d+' : '\\d+';
    return `^\\s*${number}(?:\\s+${number}){0,${count - 1}}\\s*$`;
  };
  assert.deepEqual(entry('pair'), { type: 'string', pattern: vector(2, true) });
  assert.deepEqual(entry('mem'), { type: 'string', pattern: vector(3, false) });
  assert.deepEqual(entry('rmem'), { type: 'string', pattern: vector(3, true), each: 'Each value: at least 1.' });
  assert.deepEqual(entry('single'), { type: 'integer', minimum: 0 });
  assert.deepEqual(entry('port_range'), { type: 'string', pattern: vector(2, true), each: 'Each value: 1–65535.' });
  assert.deepEqual(entry('group_range'), {
    type: 'string',
    pattern: vector(2, false),
    each: 'Each value: 0–4294967294.',
  });
  assert.deepEqual(entry('threshold'), { type: 'string', pattern: vector(2, true) });
  const pattern = new RegExp(entry('port_range').pattern);
  assert.ok(pattern.test('32768\t60999') && pattern.test('1024') && !pattern.test('1 2 3'));
  assert.ok(!new RegExp(entry('group_range').pattern).test('-1 0'));
  const { properties } = sysctl.convert({}, keys);
  assert.equal(properties['net.x.port_range'].description, 'UNDOCUMENTED.\n\nEach value: 1–65535.');
  assert.equal(properties['net.x.port_range'].each, undefined);
});
test('sysctl: marks where each key comes from and describes source keys from other documents', () => {
  const code = new Map([
    ['kernel.yama.ptrace_scope', { type: 'integer', file: 'x.c' }],
    ['net.ipv4.conf.*.rp_filter', { type: 'integer', file: 'y.c' }],
  ]);
  const { properties, patternProperties } = sysctl.convert({ 'vm.rst': 'gone\n====\n\nOld.\n' }, code, [
    'Yama\n====\n\nThe /proc/sys/kernel/yama/ptrace_scope setting:\n\n0 - classic.\n',
  ]);
  assert.equal(properties['kernel.yama.ptrace_scope']['x-origin'], 'source');
  assert.match(properties['kernel.yama.ptrace_scope'].description, /0 - classic/);
  assert.equal(properties['vm.gone']['x-origin'], 'documentation');
  assert.equal(patternProperties['^net\\.ipv4\\.conf\\.[^.]+\\.rp_filter$']['x-origin'], 'source');
});

test('systemd: takes enum choices and ranges from the parsers, and leaves the rest untyped', async () => {
  const { reader } = systemdParsers;
  const files = {
    'src/basic/parse-util.c': `int parse_boolean(const char *v) {
        if (STRCASE_IN_SET(v, "1", "yes"))
                return 1;
        if (STRCASE_IN_SET(v, "0", "no"))
                return 0;
        return -EINVAL;
}
int parse_nice(const char *s, int *ret) {
        int n, r;
        r = safe_atoi(s, &n);
        if (!nice_is_valid(n))
                return -ERANGE;
        return 0;
}
bool nice_is_valid(int n) {
        return n >= PRIO_MIN && n < PRIO_MAX;
}
`,
    'src/shared/weight.c': `#define WEIGHT_MIN UINT64_C(1)
#define WEIGHT_MAX UINT64_C(10000)
int cg_weight_parse(const char *s, uint64_t *ret) {
        uint64_t u;
        if (isempty(s))
                return 0;
        r = safe_atou64(s, &u);
        if (u < WEIGHT_MIN || u > WEIGHT_MAX)
                return -ERANGE;
        return 0;
}
int cg_cpu_weight_parse(const char *s, uint64_t *ret) {
        if (streq(s, "idle"))
                return 0;
        return cg_weight_parse(s, ret);
}
`,
    'src/core/namespace.c': `static const char *const protect_system_table[] = {
        [PROTECT_SYSTEM_NO]     = "no",
        [PROTECT_SYSTEM_FULL]   = "full",
};
DEFINE_STRING_TABLE_LOOKUP_WITH_BOOLEAN(protect_system, ProtectSystem, PROTECT_SYSTEM_YES);
static const char *const level_table[] = { "low", "high" };
DEFINE_STRING_TABLE_LOOKUP_WITH_FALLBACK(level, int, LOG_FAC(~0));
`,
    'src/core/load-fragment.c': `DEFINE_CONFIG_PARSE_ENUM(config_parse_protect_system, protect_system, ProtectSystem);
DEFINE_CONFIG_PARSE_PTR(config_parse_cg_cpu_weight, cg_cpu_weight_parse, uint64_t);
DEFINE_PARSER(uint8, uint8_t, safe_atou8);
int config_parse_level(const char *rvalue) {
        x = level_from_string(rvalue);
        if (x < 0)
                return log_syntax_parse_error(unit, filename, line, x, lvalue, rvalue);
        return 0;
}
int config_parse_nice(const char *rvalue) {
        if (isempty(rvalue))
                return 0;
        r = parse_nice(rvalue, &priority);
        if (r < 0)
                log_syntax(unit, LOG_WARNING, filename, line, r, "Out of range: %s", rvalue);
        return 0;
}
int config_parse_id(const char *rvalue, const char *lvalue) {
        r = safe_atou32(rvalue, &k);
        if (streq(lvalue, "VLANId")) {
                if (k > 4095)
                        return log_syntax(unit, LOG_WARNING, filename, line, 0, "Invalid");
        }
        return 0;
}
int config_parse_span(const char *rvalue) {
        if (isempty(rvalue))
                return 0;
        r = parse_sec(rvalue, &usec);
        return 0;
}
int parse_sec(const char *t, usec_t *usec) {
        return parse_time(t, usec, USEC_PER_SEC);
}
`,
  };
  const read = await reader(files);
  assert.deepEqual(read('config_parse_protect_system'), { enum: [false, true, 'no', 'full', '0', '1', 'yes'] });
  assert.deepEqual(read('config_parse_cg_cpu_weight'), {
    anyOf: [{ type: 'integer', minimum: 1, maximum: 10000 }, { enum: ['idle', ''] }],
  });
  assert.deepEqual(read('config_parse_nice'), {
    anyOf: [{ type: 'integer', minimum: -20, maximum: 19 }, { enum: [''] }],
  });
  assert.deepEqual(read('config_parse_level'), {
    anyOf: [{ type: 'integer', minimum: 0, maximum: 127 }, { enum: ['low', 'high'] }],
  });
  assert.deepEqual(read('config_parse_uint8'), { type: 'integer', minimum: 0, maximum: 255 });
  // A bound for one key of several does not hold for all of them.
  assert.deepEqual(read('config_parse_id'), { type: 'integer', minimum: 0, maximum: 4294967295 });
  assert.equal(read('config_parse_span'), undefined);
  assert.throws(() => read('config_parse_gone'), /Unknown parser/);

  // systemd's own labels type what the analysis leaves open.
  const dump = async (label: string) =>
    (
      await reader({
        'src/core/load-fragment.c': `void unit_dump_config_items(FILE *f) {
        static const struct {
                const ConfigParserCallback callback;
                const char *rvalue;
        } table[] = {
                { config_parse_x, "${label}" },
        };
}
int config_parse_x(const char *rvalue) {
        return 0;
}
`,
      })
    )('config_parse_x');
  assert.deepEqual(await dump('PATH'), { type: 'string' });
  assert.deepEqual(await dump('SECONDS'), { type: ['string', 'number'] });
  assert.equal(await dump('CONDITION'), undefined);
  await assert.rejects(dump('NEW'), /Unknown label/);

  const { service } = systemd.convert('Service.Nice, config_parse_nice, 0, 0\n', {}, read);
  assert.equal(service.properties.Service.properties.Nice.anyOf[0].anyOf[0].minimum, -20);
  assert.equal(service.properties.Service.properties.Nice.description, 'UNDOCUMENTED.');

  const enumOf = (table: string) => reader({ 'src/a.c': `DEFINE_CONFIG_PARSE_ENUM(config_parse_x, x, X);\n${table}` });
  const empty = await enumOf('');
  assert.throws(() => empty('config_parse_x'), /Unknown enum/);
  const computed = await enumOf(
    'static const char *const x_table[] = { name() };\nDEFINE_STRING_TABLE_LOOKUP(x, X);\n',
  );
  assert.throws(() => computed('config_parse_x'), /Unknown entry/);
});

test('git: takes types, values and ranges from the C source', async () => {
  const { read } = gitSource;
  const source = await read({
    'x.c': `#define BEST 9
static enum mode parse_mode(const char *value)
{
	if (!strcasecmp(value, "always"))
		return ALWAYS;
	else if (!strcmp(value, "gone"))
		die("removed");
	else if (!strcmp(value, "never"))
		return NEVER;
	die("unknown value");
}

static int config(const char *var, const char *value, const struct config_context *ctx, void *cb)
{
	const char *slot, *name, *key;
	size_t len;
	if (!strcmp(var, "pack.window")) {
		window = git_config_int(var, value, ctx->kvi);
		return 0;
	}
	if (!strcmp(var, "core.compression")) {
		int level = git_config_int(var, value, ctx->kvi);
		if (level == -1)
			level = 1;
		else if (level < 0 || level > BEST)
			die("bad level");
		return 0;
	}
	if (!strcmp(var, "core.autocrlf")) {
		if (value && !strcasecmp(value, "input"))
			return 0;
		crlf = git_config_bool(var, value);
		return 0;
	}
	if (!strcmp(var, "push.default")) {
		if (!value)
			return config_error_nonbool(var);
		else if (!strcmp(value, "simple"))
			push = SIMPLE;
		else if (!strcmp(value, "current"))
			push = CURRENT;
		else
			return error("must be simple or current");
		return 0;
	}
	/* A list of words, so no value is refused for not being one. */
	if (!strcmp(var, "core.whitespace")) {
		if (!strncmp(value, "-", 1) || !strcmp(value, "tab"))
			return 0;
		return error("x");
	}
	/* Unknown words only warn here, and another reader stores the text. */
	if (!strcmp(var, "commit.cleanup")) {
		if (!value)
			return config_error_nonbool(var);
		if (!strcmp(value, "strip"))
			strip = 1;
		else
			warning("x");
	}
	if (!strcmp(var, "commit.cleanup"))
		return git_config_string(&cleanup, var, value);
	/* Unknown words only warn, and are ignored. */
	if (!strcmp(var, "core.fsyncmethod")) {
		if (!strcmp(value, "batch"))
			batch = 1;
		else
			warning("x");
	}
	if (skip_prefix(var, "color.branch.", &slot))
		return color_parse(value, colors);
	if (parse_config_key(var, "branch", &name, &len, &key) >= 0) {
		if (!strcmp(key, "rebase"))
			rebase = git_config_bool(var, value);
	}
	if (parse_config_key(var, "url", &name, &len, &key) >= 0) {
		if (!strcmp(key, "insteadof"))
			return git_config_string(&instead, var, value);
	}
	return 0;
}

static void lookups(struct repository *r, const char *type)
{
	char *key = xstrfmt("protocol.%s.allow", type);
	char *value;
	repo_cfg_ulong(r, "core.bigfilethreshold", &big, 512);
	if (!repo_config_get_string(r, key, &value))
		allow = parse_mode(value);
	key = xstrfmt("submodule.%s.url", type);
	repo_config_get_string(r, key, &url);
	repo_config_get_bool(r, "Core.FileMode", &mode);
}
`,
  });
  const { properties, patternProperties } = gitConfig.convert(
    [
      `pack.window::
core.compression::
core.autocrlf::
push.default::
core.whitespace::
core.bigFileThreshold::
core.fileMode::
color.branch.<slot>::
branch.<name>.rebase::
url.<base>.insteadOf::
protocol.<name>.allow::
submodule.<name>.url::
	Text.

commit.cleanup::
core.fsyncMethod::
	Text.

gui.editor::
	A boolean.
`,
    ],
    {},
    source,
  );
  const schema = (key: string) => {
    const { description, 'x-origin': origin, ...rest } = properties[key] || patternProperties[key];
    return rest;
  };
  const integer = { type: ['integer', 'string'], pattern: '^[-+]?[0-9]+[kKmMgG]?$' };
  assert.deepEqual(schema('pack.window'), integer);
  assert.deepEqual(schema('core.compression'), { ...integer, minimum: -1, maximum: 9 });
  assert.deepEqual(schema('core.bigFileThreshold'), { ...integer, pattern: '^[+]?[0-9]+[kKmMgG]?$', minimum: 0 });
  assert.deepEqual(schema('core.autocrlf'), { type: ['boolean', 'string'], enum: [true, false, 'input'] });
  assert.deepEqual(schema('push.default'), { type: 'string', enum: ['current', 'simple'] });
  assert.deepEqual(schema('core.fileMode'), { type: 'boolean' });
  assert.deepEqual(schema('core.fsyncMethod'), { type: 'string', enum: ['batch'] });
  for (const key of ['core.whitespace', 'commit.cleanup', '^color\\.branch\\..+$', '^url\\..+\\.insteadOf$']) {
    assert.deepEqual(schema(key), { type: 'string' }, key);
  }
  assert.deepEqual(schema('^branch\\..+\\.rebase$'), { type: 'boolean' });
  assert.deepEqual(schema('^protocol\\..+\\.allow$'), { type: 'string', enum: ['always', 'never'] });
  assert.deepEqual(schema('^submodule\\..+\\.url$'), { type: 'string' });
  assert.equal(properties['push.default']['x-origin'], 'source');
  assert.equal(properties['gui.editor']['x-origin'], 'documentation');
  assert.equal(properties['gui.editor'].type, 'boolean');
  const stored = await read({
    'y.c':
      'static int f(const char *var, const char *value)\n{\n\tif (!strcmp(var, "repack.cruftwindow"))\n\t\treturn git_config_string(&window, var, value);\n\treturn 0;\n}\n',
  });
  const late = gitConfig.convert(['repack.cruftWindow::\n\tText.\n'], {}, stored).properties['repack.cruftWindow'];
  assert.deepEqual(late, { description: 'Text.', 'x-origin': 'source' });
});
