// What each published schema describes: the file format, the files it is for, how the JSON view of a file that is not
// JSON is laid out, and how it was extracted. Needs no packages.

const RAW = 'https://raw.githubusercontent.com/diogonr/schemas/';
// Formats an editor can validate against the schema as they are. The others have a JSON view only.
const DIRECT = new Set(['json', 'jsonc', 'yaml', 'toml']);

const INI = '{section: {key: value}}';
const KEYS = '{key: value}';
// A schema of an app: the format of the files it is for, their names, and how a file that is not JSON is laid out.
export interface Entry {
  format: string;
  filenames: string[];
  view?: string;
}
const at = (format: string, filenames: string[], view?: string): Entry => ({
  format,
  filenames,
  ...(view && { view }),
});
const each = (names: string[], entry: (name: string) => Entry) =>
  Object.fromEntries(names.map(name => [name, entry(name)]));
const policies = (browser: string) =>
  at('json', [`**/etc/${browser}/policies/managed/*.json`, `**/etc/${browser}/policies/recommended/*.json`]);
const unit = (name: string) => at('ini', [`*.${name}`], INI);
const daemon = (name: string) => at('ini', [`**/systemd/${name}.conf`, `**/systemd/${name}.conf.d/*.conf`], INI);
const jetbrains = {
  registry: at('xml', ['**/options/ide.general.xml'], KEYS),
  'advanced-settings': at('xml', ['**/options/advancedSettings.xml'], KEYS),
  options: at('xml', ['**/options/*.xml', '**/.idea/*.xml'], '{file: {component: {option: value}}}'),
  'idea-properties': at('properties', ['idea.properties'], KEYS),
  qodana: at('yaml', ['qodana.yaml', 'qodana.yml']),
  'http-client-env': at('json', ['http-client.env.json']),
  'http-client-private-env': at('json', ['http-client.private.env.json']),
};
const zed = (name: string) => at('jsonc', [`**/.config/zed/${name}.json`, `**/.zed/${name}.json`]);

// Where an app lives, when it shares a vendor's folder. Its name, and so its tags, stay the app's own.
const DIRS: Record<string, string> = {
  idea: 'jetbrains/idea',
  goland: 'jetbrains/goland',
  grafana: 'grafana/grafana',
  mimir: 'grafana/mimir',
  containers: 'podman/containers',
  quadlet: 'podman/quadlet',
  apple: 'apple/profiles',
  macos: 'apple/macos',
  nats: 'nats/server',
  '1password': '1password/app',
  '1password-secrets-injector': '1password/secrets-injector',
  '1password-scim-bridge': '1password/scim-bridge',
  '1password-operator': '1password/operator',
};
const folder = (app: string) => DIRS[app] ?? app;

const APPS: Record<string, { title: string; method: string; schemas: Record<string, Entry> }> = {
  '1password': {
    title: '1Password',
    method: 'ADMX template, MDM article and documentation',
    schemas: {
      policies: at(
        'plist',
        ['**/Managed Preferences/com.1password.1password.plist'],
        '{key: value}: the managed preferences, or the registry values on Windows',
      ),
      settings: at('json', ['**/1Password/settings/settings.json', '**/1Password/Data/settings/settings.json']),
      agent: at('toml', ['**/1Password/ssh/agent.toml', '**/1Password/config/ssh/agent.toml']),
      environments: at('toml', ['**/.1password/environments.toml']),
    },
  },
  '1password-secrets-injector': {
    title: '1Password Secrets Injector',
    method: 'Helm chart values.yaml',
    schemas: { values: at('yaml', []) },
  },
  '1password-scim-bridge': {
    title: '1Password SCIM bridge',
    method: 'Helm chart values.yaml',
    schemas: { values: at('yaml', []) },
  },
  '1password-operator': {
    title: '1Password Operator',
    method: 'CustomResourceDefinitions',
    schemas: { onepassworditem: at('yaml', []) },
  },
  caddy: {
    title: 'Caddy',
    method: 'Go source: modules, struct tags and Caddyfile parsers',
    schemas: {
      caddyfile: at('caddyfile', ['Caddyfile', '*.caddyfile'], '{global: {option: value}, site: {directive: value}}'),
      config: at('json', ['caddy.json', '**/caddy/config.json']),
    },
  },
  litellm: {
    title: 'LiteLLM',
    method: 'Python classes and signatures',
    schemas: {
      config: at('yaml', ['**/litellm/config.yaml', 'litellm_config.yaml', 'litellm-config.yaml']),
    },
  },
  clickhouse: {
    title: 'ClickHouse',
    method: 'settings tables and users parser',
    schemas: {
      server: at('yaml', ['**/clickhouse-server/config.yaml', '**/clickhouse-server/config.d/*.yaml']),
      users: at('yaml', ['**/clickhouse-server/users.yaml', '**/clickhouse-server/users.d/*.yaml']),
    },
  },
  grafana: {
    title: 'Grafana',
    method: 'defaults.ini and provisioning structs',
    schemas: {
      grafana: at('ini', ['**/grafana/grafana.ini', 'grafana.ini'], INI),
      datasources: at('yaml', ['**/provisioning/datasources/*.yaml', '**/provisioning/datasources/*.yml']),
      dashboards: at('yaml', ['**/provisioning/dashboards/*.yaml', '**/provisioning/dashboards/*.yml']),
    },
  },
  vscode: {
    title: 'VS Code',
    method: 'settings registry of a running VS Code',
    schemas: {
      user: at('jsonc', ['**/Code/User/settings.json']),
      workspace: at('jsonc', ['**/.vscode/settings.json']),
      profile: at('jsonc', ['**/Code/User/profiles/*/settings.json']),
      machine: at('jsonc', ['**/data/Machine/settings.json']),
    },
  },
  zed: {
    title: 'Zed',
    method: 'schemas Zed serves its JSON language server',
    schemas: {
      settings: at('jsonc', ['**/.config/zed/settings.json']),
      'project-settings': at('jsonc', ['**/.zed/settings.json']),
      keymap: at('jsonc', ['**/.config/zed/keymap.json']),
      tasks: zed('tasks'),
      debug: zed('debug'),
    },
  },
  chromium: { title: 'Chromium', method: 'policy definition files', schemas: { policies: policies('chromium') } },
  brave: { title: 'Brave', method: 'policy definition files', schemas: { policies: policies('brave') } },
  goland: { title: 'GoLand', method: 'IDE jars and a running IDE', schemas: jetbrains },
  idea: { title: 'IntelliJ IDEA', method: 'IDE jars and a running IDE', schemas: jetbrains },
  systemd: {
    title: 'systemd',
    method: 'parser tables and manuals',
    schemas: {
      ...each(
        [
          'automount',
          'mount',
          'path',
          'scope',
          'service',
          'slice',
          'socket',
          'swap',
          'timer',
          'link',
          'netdev',
          'network',
          'nspawn',
          'dnssd',
          'oomrule',
        ],
        unit,
      ),
      ...each(
        [
          'coredump',
          'homed',
          'journal-remote',
          'journal-upload',
          'journald',
          'logind',
          'networkd',
          'oomd',
          'pstore',
          'resolved',
          'sleep',
          'system',
          'timesyncd',
        ],
        daemon,
      ),
      'dns-delegate': at('ini', ['*.dns-delegate'], INI),
    },
  },
  quadlet: {
    title: 'Podman Quadlet',
    method: 'quadlet.go',
    schemas: each(['artifact', 'build', 'container', 'image', 'kube', 'network', 'pod', 'volume'], unit),
  },
  sysctl: {
    title: 'sysctl',
    method: 'Linux documentation',
    schemas: { sysctl: at('conf', ['**/sysctl.conf', '**/sysctl.d/*.conf'], KEYS) },
  },
  openssh: {
    title: 'OpenSSH',
    method: 'parsers and manuals',
    schemas: {
      ssh_config: at('conf', ['**/.ssh/config', '**/ssh_config', '**/ssh_config.d/*.conf'], KEYS),
      sshd_config: at('conf', ['**/sshd_config', '**/sshd_config.d/*.conf'], KEYS),
    },
  },
  tmux: {
    title: 'tmux',
    method: 'options-table.c',
    schemas: { options: at('conf', ['**/.tmux.conf', '**/tmux.conf'], KEYS) },
  },
  git: {
    title: 'git',
    method: 'documentation',
    schemas: { config: at('git-config', ['**/.gitconfig', '**/git/config', '**/.git/config'], '{section.key: value}') },
  },
  readline: {
    title: 'Readline',
    method: 'bind.c and the manual',
    schemas: { inputrc: at('conf', ['**/.inputrc', '**/inputrc'], KEYS) },
  },
  sanoid: {
    title: 'Sanoid',
    method: 'sanoid.defaults.conf',
    schemas: { sanoid: at('ini', ['**/sanoid/sanoid.conf'], INI) },
  },
  kde: {
    title: 'KDE',
    method: 'KConfigXT files and the C++ that reads them',
    schemas: each(
      [
        'dolphinrc',
        'kcminputrc',
        'kded5rc',
        'kdeglobals',
        'kglobalshortcutsrc',
        'kicker-extra-favoritesrc',
        'kscreenlockerrc',
        'kwalletrc',
        'kwinrc',
        'plasma-localerc',
      ],
      name => at('ini', [`**/${name}`], INI),
    ),
  },
  mimir: {
    title: 'Grafana Mimir',
    method: 'config descriptor',
    schemas: { mimir: at('yaml', ['mimir.yaml', 'mimir.yml']) },
  },
  ghostty: { title: 'Ghostty', method: 'Config.zig', schemas: { config: at('conf', ['**/ghostty/config'], KEYS) } },
  topgrade: {
    title: 'topgrade',
    method: 'Rust sources',
    schemas: { topgrade: at('toml', ['topgrade.toml', '**/topgrade.d/*.toml']) },
  },
  containers: {
    title: 'containers',
    method: 'annotated default files',
    schemas: {
      containers: at('toml', ['**/containers/containers.conf']),
      storage: at('toml', ['**/containers/storage.conf']),
    },
  },
  apple: {
    title: 'Apple',
    method: 'apple/device-management and the launchd manual',
    schemas: {
      mobileconfig: at('plist', ['*.mobileconfig'], 'the property list as JSON'),
      declaration: at('json', []),
      launchd: at('plist', ['**/LaunchAgents/*.plist', '**/LaunchDaemons/*.plist'], 'the property list as JSON'),
    },
  },
  macos: {
    title: 'macOS',
    method: 'nix-darwin options',
    schemas: { defaults: at('plist', ['**/Library/Preferences/*.plist'], '{domain: {key: value}}') },
  },
  firefox: {
    title: 'Firefox',
    method: 'preference lists and policies-schema.json',
    schemas: {
      // A bare `user.js` is any project's script.
      prefs: at(
        'js',
        ['user.js', 'prefs.js'].flatMap(name => [`**/.mozilla/firefox/*/${name}`, `**/Firefox/Profiles/*/${name}`]),
        KEYS,
      ),
      policies: at('json', ['**/distribution/policies.json', '**/firefox/policies/policies.json']),
    },
  },
  neovim: { title: 'Neovim', method: 'options.lua', schemas: { options: at('lua', [], KEYS) } },
  kitty: { title: 'kitty', method: 'definition.py', schemas: { config: at('conf', ['**/kitty/kitty.conf'], KEYS) } },
  rabbitmq: {
    title: 'RabbitMQ',
    method: 'cuttlefish schemas',
    schemas: { rabbitmq: at('conf', ['**/rabbitmq.conf'], KEYS) },
  },
  nats: {
    title: 'NATS',
    method: 'server/opts.go',
    schemas: {
      server: at('nats-conf', ['nats-server.conf'], 'blocks as objects, variables resolved'),
      stream: at('json', []),
      consumer: at('json', []),
    },
  },
  postgres: {
    title: 'PostgreSQL',
    method: 'GUC tables, hba.c and fe-connect.c',
    schemas: {
      postgresql: at('conf', ['postgresql.conf', 'postgresql.auto.conf'], KEYS),
      pg_hba: at('conf', ['pg_hba.conf'], 'a list of records'),
      pg_ident: at('conf', ['pg_ident.conf'], 'a list of mappings'),
      pg_service: at('ini', ['.pg_service.conf', 'pg_service.conf'], '{service: {parameter: value}}'),
    },
  },
  pgbouncer: {
    title: 'PgBouncer',
    method: 'src/main.c, src/loader.c and config.md',
    schemas: { pgbouncer: at('ini', ['**/pgbouncer/pgbouncer.ini', 'pgbouncer.ini'], INI) },
  },
  temporal: {
    title: 'Temporal',
    method: 'constants.go',
    schemas: { dynamicconfig: at('yaml', ['**/dynamicconfig/*.yaml']) },
  },
  valkey: {
    title: 'Valkey',
    method: 'config.c and valkey.conf',
    schemas: { valkey: at('conf', ['valkey.conf'], KEYS) },
  },
  freedesktop: {
    title: 'freedesktop',
    method: 'specifications',
    schemas: {
      desktop: at('ini', ['*.desktop'], INI),
      mimeapps: at('ini', ['**/mimeapps.list'], INI),
      basedir: at('env', [], 'environment variables'),
      'user-dirs': at('env', ['**/user-dirs.dirs'], KEYS),
      'icon-theme': at('ini', ['**/icons/*/index.theme'], INI),
      'sound-theme': at('ini', ['**/sounds/*/index.theme'], INI),
    },
  },
};

// Dropped for publishing their own schemas upstream. Their release tags stay, so the index still describes them.
const RETIRED: Record<string, Record<string, Entry>> = {
  jetstream: { stream: at('json', []), consumer: at('json', []) },
  teamcity: { pipeline: at('yaml', []), teamcity: at('toml', []) },
};

function describe(app: string, name: string): Entry {
  const entry = (APPS[app]?.schemas ?? RETIRED[app])?.[name];
  if (!entry) throw new Error(`lib/catalog.ts does not describe ${app}/${name}`);
  return entry;
}

// The SchemaStore catalog of the current schemas, each with its immutable versions. `entries` are those of index.json.
// SchemaStore accepts no word "schema" in a name or description, no trailing period, and each file pattern once. These
// patterns it already has an entry for.
const TAKEN = ['qodana.yaml', 'qodana.yml'];

function catalog(
  current: { app: string; name: string }[],
  entries: { app: string; scope: string; variant: string; version: string; url: string }[],
) {
  // A pattern two apps share, such as the JetBrains HTTP client files, goes to the first.
  const claimed = new Set(TAKEN);
  return {
    $schema: 'https://json.schemastore.org/schema-catalog.json',
    version: 1,
    schemas: current.map(({ app, name }) => {
      const { format, filenames } = describe(app, name);
      const versions = Object.fromEntries(
        entries.filter(e => e.app === app && e.scope === name && e.variant === 'full').map(e => [e.version, e.url]),
      );
      const fileMatch = DIRECT.has(format) ? filenames.filter(pattern => !claimed.has(pattern)) : [];
      for (const pattern of fileMatch) claimed.add(pattern);
      return {
        name: `${APPS[app].title}: ${name}`,
        description: `Unofficial: ${APPS[app].title} ${name} ${DIRECT.has(format) ? 'file' : `as JSON (${format} file)`}`,
        ...(fileMatch.length && { fileMatch }),
        url: `${RAW}main/${folder(app)}/${name}.schema.json`,
        ...(Object.keys(versions).length && { versions }),
      };
    }),
  };
}

export { APPS, catalog, DIRECT, DIRS, describe, folder, RAW };
