// 1Password publishes no schema of its desktop app's files. Read from what it documents, without the app:
// - `policies`: the managed settings of the ADMX template 1Password ships for each Windows release, with the platforms,
//   titles and notes of the MDM support article. Mac and iOS read the same keys from the com.1password.1password domain.
// - `settings`: settings.json. 1Password documents none of its keys; it lists only the MDM keys as "settings", so this
//   names those keys and leaves every other key open.
// - `agent`: the SSH agent's agent.toml, from its documentation page.
// - `environments`: `.1password/environments.toml`, read by 1Password's agent hooks (github.com/1Password/agent-hooks).
const path = require('node:path');
const JSZip = require('jszip');
const { DIALECT, bytes, download, github, emit } = require('../../lib/schema.cjs');

const FEED = 'https://releases.1password.com/windows/stable/index.xml';
const admxUrl = version => `https://c.1password.com/dist/1P/win8/1PasswordAdmxTemplates-${version}.zip`;
const MDM = 'https://support.1password.com/mobile-device-management/';
const SETTINGS = 'https://support.1password.com/settings-security/';
const AGENT = 'https://www.1password.dev/ssh/agent/config.md';
const HOOKS_DOC = 'https://www.1password.dev/environments/agent-hook-validate.md';
const HOOKS = '1Password/agent-hooks';
const HOOK = 'hooks/1password-validate-mounted-env-files/hook.sh';

// Keys of settings.json that 1Password does not document anywhere, but that settings files in use set. Their values
// are not known, so they are listed without a type.
const UNDOCUMENTED = ['browsers.extension.enabled', 'developers.experience.enabled'];
// Policies that are about the installation, not a setting the app stores.
const INSTALL_ONLY = new Set(['ManagedInstall']);

const PLATFORMS = { m: 'Mac', w: 'Windows', i: 'iOS' };

// HTML as plain text.
const text = html =>
  html
    .replace(/<br\s*\/?>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&#8201;/g, ' ')
    .replace(/&rsquo;/g, '’')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// XML text.
const unxml = value =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

// The MDM article: per key, the platforms whose table lists it, with the title, type and footnote of each.
function mdm(html) {
  const found = new Map();
  // Sections are `<h2 id=general-opm8>`: the suffix names the platform.
  for (const section of html.split(/<h2 id=/).slice(1)) {
    const platform = PLATFORMS[section.match(/^[\w-]*-op([mwi])8>/)?.[1]];
    if (!platform) continue;
    const notes = new Map(
      [...section.matchAll(/<p class=note>([*†‡§])&#8201;([\s\S]*?)<\/p>/g)].map(([, mark, note]) => [
        mark,
        text(note),
      ]),
    );
    // A cell's text does not run past the cell, so the header row is not read as part of the first.
    const rows = section.matchAll(
      /<tr><t[hd]>((?:(?!<\/t[hd]>)[\s\S])*?)<\/t[hd]><td><code>([^<]+)<\/code><\/td><td>(\w+)<\/td><\/tr>/g,
    );
    for (const [, title, key, type] of rows) {
      const plain = text(title);
      const mark = plain.match(/([*†‡§])/)?.[1];
      const entry = { platform, title: plain.replace(/[*†‡§]/g, '').trim(), type, note: mark && notes.get(mark) };
      found.set(key, [...(found.get(key) || []), entry]);
    }
  }
  if (found.size < 20) throw new Error(`Incomplete MDM article: ${found.size} keys`);
  return found;
}

// The ADMX policies with the ADML strings they name: { name, title, explain, kind, values, minimum, maximum }.
function admx(definitions, resources) {
  const strings = new Map(
    [...resources.matchAll(/<string id="([^"]+)">([\s\S]*?)<\/string>/g)].map(([, id, value]) => [id, unxml(value)]),
  );
  const string = reference => strings.get(reference?.match(/^\$\(string\.(.+)\)$/)?.[1]);
  return [...definitions.matchAll(/<policy ([^>]*)>([\s\S]*?)<\/policy>/g)].map(([, attributes, body]) => {
    const attribute = name => attributes.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
    const policy = { name: attribute('name'), title: string(attribute('displayName')) };
    // The text is a link to the MDM article and the key, unless the template says more.
    const explain = (string(attribute('explainText')) || '')
      .replace(/^For information about this setting, visit \S+\s*/, '')
      .replace(/\s*Reference: \S+\s*$/, '')
      .trim();
    if (explain) policy.explain = explain;
    const decimal = body.match(/<decimal id="[^"]*"([^>]*)\/>/);
    const enumeration = body.match(/<enum [^>]*>([\s\S]*?)<\/enum>/);
    if (enumeration) {
      policy.kind = 'enum';
      policy.values = [
        ...enumeration[1].matchAll(/<item displayName="([^"]*)">[\s\S]*?<string>([\s\S]*?)<\/string>/g),
      ].map(([, title, value]) => ({ value: unxml(value), title: string(title) }));
    } else if (decimal) {
      policy.kind = 'integer';
      const min = decimal[1].match(/minValue="(\d+)"/)?.[1];
      const max = decimal[1].match(/maxValue="(\d+)"/)?.[1];
      if (min !== undefined) policy.minimum = Number(min);
      if (max !== undefined) policy.maximum = Number(max);
    } else if (/<text /.test(body)) policy.kind = 'string';
    else if (/<enabledValue>\s*<decimal value="1"\/>/.test(body)) policy.kind = 'boolean';
    else throw new Error(`Unknown kind of policy ${policy.name}`);
    return policy;
  });
}

// An enum value the template writes in quotes, `"one-day"`, is also accepted bare, as the MDM article shows it.
const unquoted = value => value.replace(/^"(.*)"$/, '$1');

// The value of a policy as the template types it. A switch is a DWORD 1 or 0 in the registry, a boolean in a profile.
function policyValue(policy) {
  if (policy.kind === 'boolean') return { enum: [true, false, 1, 0] };
  if (policy.kind === 'integer') {
    const { minimum, maximum } = policy;
    return { type: 'integer', ...(minimum !== undefined && { minimum }), ...(maximum !== undefined && { maximum }) };
  }
  if (policy.kind === 'enum') {
    const values = [...new Set(policy.values.flatMap(({ value }) => [value, unquoted(value)]))];
    return { type: 'string', enum: values };
  }
  return { type: 'string' };
}

const MDM_TYPES = { Boolean: { type: 'boolean' }, Integer: { type: 'integer' }, String: { type: 'string' } };
const fits = (schema, type) =>
  type === 'Boolean'
    ? schema.enum?.includes(true)
    : type === 'Integer'
      ? schema.type === 'integer'
      : schema.type === 'string';

function describe(policy, documented = []) {
  const lines = [];
  if (policy.explain) lines.push(policy.explain);
  // Platforms that document a key alike share a line.
  const alike = new Map();
  for (const { platform, title, type, note } of documented) {
    const line = `${title} (${type}).${note ? ` ${note}` : ''}`;
    alike.set(line, [...(alike.get(line) || []), platform]);
  }
  for (const [line, platforms] of alike) lines.push(`${platforms.join(', ')}: ${line}`);
  if (policy.kind === 'enum')
    lines.push(`Values: ${policy.values.map(({ value, title }) => `${unquoted(value)} (${title})`).join(', ')}.`);
  if (!documented.length) lines.push('Not in the MDM article; only the ADMX template lists it.');
  return lines.join('\n\n');
}

function policies(template, article) {
  const properties = {};
  for (const policy of [...template].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const documented = article.get(policy.name) || [];
    let schema = policyValue(policy);
    // A platform may allow a wider range than the template, such as 0 to 480 minutes on iOS.
    for (const { note } of documented) {
      const range = note?.match(/a number from (\d+) to (\d+)/);
      if (!range || schema.type !== 'integer') continue;
      if (schema.minimum !== undefined) schema.minimum = Math.min(schema.minimum, Number(range[1]));
      if (schema.maximum !== undefined) schema.maximum = Math.max(schema.maximum, Number(range[2]));
    }
    // The article may type a key otherwise than the template: both are accepted.
    const other = [...new Set(documented.map(({ type }) => type))].filter(type => !fits(schema, type));
    if (other.length) schema = { anyOf: [schema, ...other.map(type => MDM_TYPES[type])] };
    properties[policy.name] = { title: policy.title, ...schema, description: describe(policy, documented) };
  }
  // Keys the article lists that the template does not.
  for (const [key, documented] of article) {
    if (properties[key]) continue;
    const types = [...new Set(documented.map(({ type }) => type))];
    const value = types.length === 1 ? MDM_TYPES[types[0]] : { anyOf: types.map(type => MDM_TYPES[type]) };
    properties[key] = {
      ...value,
      description: describe({ name: key }, documented).replace(/\n\nNot in the MDM.*$/, ''),
    };
  }
  return {
    $schema: DIALECT,
    title: '1Password managed settings',
    description:
      'Settings an administrator enforces: the com.1password.1password preference domain on Mac and iOS, as JSON, or the values under Software\\Policies\\Agilebits Inc.\\1Password on Windows. Policies set on 1Password.com take precedence.',
    type: 'object',
    properties,
  };
}

// settings.json: the managed keys, typed only where the value is a plain switch or number, and the undocumented keys.
function settings(template) {
  const properties = {};
  const note =
    'Undocumented in settings.json: 1Password names this key as a managed setting, and the file is taken to use the same name.';
  for (const policy of template) {
    if (INSTALL_ONLY.has(policy.name)) continue;
    // Text and enum policies are strings in the template, but their form in settings.json is not documented.
    const value =
      policy.kind === 'boolean'
        ? { type: 'boolean' }
        : policy.kind === 'integer'
          ? policyValue(policy)
          : policy.name === 'authentication.defaultDomain'
            ? { type: 'string' }
            : {};
    properties[policy.name] = {
      ...value,
      description: [policy.title, note, policy.kind === 'enum' && describe(policy, []).split('\n\n').at(-2)]
        .filter(Boolean)
        .join('\n\n'),
    };
  }
  for (const key of UNDOCUMENTED)
    properties[key] = { description: 'Undocumented: no 1Password source names this key or its values.' };
  return {
    $schema: DIALECT,
    title: '1Password settings.json',
    description:
      'The desktop app stores the settings changed from their defaults here. It signs sensitive settings and resets a sensitive setting changed outside the app; appearance and keyboard shortcut settings can be edited. 1Password does not support configuring this file directly: keys are not documented, so any other key is allowed.',
    type: 'object',
    properties: Object.fromEntries(Object.entries(properties).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

// agent.toml: the keys of an `[[ssh-keys]]` entry, as the page's TOML syntax rules list them.
const AGENT_KEYS = {
  item: 'Item name or ID of the SSH key.',
  vault: 'Vault name or ID: every SSH key in it.',
  account: 'Account name, sign-in address (with or without https://) or ID: every SSH key in it.',
};
function agent(page) {
  const rule = page.match(/Keys must be lowercase and can be one or more of ([^.]+)\./)?.[1];
  const keys = [...(rule || '').matchAll(/`(\w+)`/g)].map(([, key]) => key);
  if (!page.includes('[[ssh-keys]]') || keys.join() !== Object.keys(AGENT_KEYS).join())
    throw new Error(`The agent.toml page changed: keys ${keys.join(', ')}`);
  return {
    $schema: DIALECT,
    title: '1Password SSH agent agent.toml',
    description:
      'Which SSH keys the 1Password SSH agent offers, in order. Without the file it offers the keys of the Personal, Private and Employee vaults.',
    type: 'object',
    additionalProperties: false,
    properties: {
      'ssh-keys': {
        description:
          'Each entry adds the SSH keys that match all of its keys, oldest first. Entries without a match are ignored.',
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: Object.fromEntries(
            keys.map(key => [key, { type: 'string', minLength: 1, description: AGENT_KEYS[key] }]),
          ),
        },
      },
    },
  };
}

// environments.toml: the hook reads a top-level `mount_paths` array of strings.
function environments(hook) {
  if (!/\^mount_paths\[\[:space:\]\]\*=/.test(hook)) throw new Error(`No mount_paths in ${HOOK}`);
  return {
    $schema: DIALECT,
    title: '1Password environments.toml',
    description:
      "Which locally mounted .env files 1Password's agent hooks check before an AI agent runs a command. Without the file, or without mount_paths, the hook checks every mount 1Password has in the project.",
    type: 'object',
    properties: {
      mount_paths: {
        description: 'The .env files to check, relative to the project root or absolute. An empty list checks none.',
        type: 'array',
        items: { type: 'string' },
      },
    },
  };
}

// Stable Windows releases of the feed, newest first.
async function releases() {
  const feed = await download(FEED);
  const found = [
    ...feed.matchAll(/<item><title>1Password for Windows (\d[\w.-]*)<\/title>[\s\S]*?<pubDate>([^<]+)<\/pubDate>/g),
  ].map(([, version, date]) => ({ version, published: Date.parse(date) }));
  if (found.length < 10) throw new Error(`Incomplete feed ${FEED}`);
  return found.sort((a, b) => b.published - a.published);
}
async function recent(since) {
  const all = await releases();
  const found = all.filter(release => release.published >= since);
  return (found.length ? found : all.slice(0, 1)).map(({ version }) => ({ version, prerelease: false }));
}

async function main(version, out = path.join(__dirname, '../../1password/app')) {
  version ||= (await releases())[0].version;
  const zip = await JSZip.loadAsync(await bytes(admxUrl(version)));
  const file = name => {
    const found = Object.values(zip.files).find(entry => entry.name.endsWith(name));
    if (!found) throw new Error(`No ${name} in ${admxUrl(version)}`);
    return found.async('string');
  };
  const template = admx(await file('PolicyDefinitions/1Password.admx'), await file('en-US/1Password.adml'));
  const article = mdm(await download(MDM));
  // The settings page is where 1Password says what settings.json is; it lists no keys.
  if (!/settings\.json/.test(await download(SETTINGS)))
    throw new Error(`${SETTINGS} no longer describes settings.json`);
  const [commit] = await github(`${HOOKS}/commits?per_page=1`);
  const hook = await download(`https://raw.githubusercontent.com/${HOOKS}/${commit.sha}/${HOOK}`);
  if (!(await download(HOOKS_DOC)).includes('environments.toml')) throw new Error(`${HOOKS_DOC} changed`);
  const schemas = {
    policies: policies(template, article),
    settings: settings(template),
    agent: agent(await download(AGENT)),
    environments: environments(hook),
  };
  const counts = Object.fromEntries(
    Object.entries(schemas).map(([name, s]) => [name, Object.keys(s.properties).length]),
  );
  if (counts.policies < 30) throw new Error(`Incomplete ADMX template: ${counts.policies} policies`);
  emit(out, {
    schemas,
    version,
    source: admxUrl(version),
    mdm: MDM,
    agent: AGENT,
    hooks: `https://github.com/${HOOKS}/tree/${commit.sha}`,
    undocumented: UNDOCUMENTED,
  });
  console.log(
    `1password ${version}: ${Object.entries(counts)
      .map(([name, count]) => `${count} ${name}`)
      .join(', ')}`,
  );
}
module.exports = { admx, mdm, policies, settings, agent, environments, main, recent };
if (require.main === module)
  main(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
