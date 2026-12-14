// 1Password publishes no schema of its desktop app's files. Read from what it documents, without the app:
// - `policies`: the managed settings of the ADMX template 1Password ships for each Windows release, with the platforms,
//   titles and notes of the MDM support article. Mac and iOS read the same keys from the com.1password.1password domain.
// - `settings`: settings.json. 1Password documents none of its keys; it lists only the MDM keys as "settings", so this
//   names those keys and leaves every other key open.
// - `agent`: the SSH agent's agent.toml, from its documentation page.
// - `environments`: `.1password/environments.toml`, read by 1Password's agent hooks (github.com/1Password/agent-hooks).
import JSZip from 'jszip';
import type { Schema } from '../../lib/emit.ts';
import { type Context, cli, defineGenerator, type Output } from '../../lib/generator.ts';
import { document, sorted } from '../../lib/shape.ts';
import { download } from '../../lib/upstream.ts';
import type { Release } from '../../lib/versions.ts';
import { type Element, parse } from '../../lib/xml.ts';

const FEED = 'https://releases.1password.com/windows/stable/index.xml';
const admxUrl = (version: string) => `https://c.1password.com/dist/1P/win8/1PasswordAdmxTemplates-${version}.zip`;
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

const PLATFORMS: Record<string, string> = { m: 'Mac', w: 'Windows', i: 'iOS' };

// HTML as plain text.
const text = (html: string) =>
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

// How the MDM article documents a key on one platform.
interface Documented {
  platform: string;
  title: string;
  type: string;
  note?: string;
}

// The MDM article: per key, the platforms whose table lists it, with the title, type and footnote of each.
export function mdm(html: string): Map<string, Documented[]> {
  const found = new Map<string, Documented[]>();
  // Sections are `<h2 id=general-opm8>`: the suffix names the platform.
  for (const section of html.split(/<h2 id=/).slice(1)) {
    const platform = PLATFORMS[section.match(/^[\w-]*-op([mwi])8>/)?.[1] ?? ''];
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

// What a policy of the ADMX template holds, by the kind of value.
type Kind =
  | { kind: 'enum'; values: { value: string; title?: string }[] }
  | { kind: 'integer'; minimum?: number; maximum?: number }
  | { kind: 'string' }
  | { kind: 'boolean' };
export type Policy = { name: string; title?: string; explain?: string } & Kind;

// The kind of value a policy's element says it takes.
function kindOf(element: Element, name: string, string: (reference?: string) => string | undefined): Kind {
  const decimal = element.find('decimal').find(found => 'id' in found.attributes);
  const enumeration = element.first('enum');
  if (enumeration) {
    const values = enumeration.find('item').map(item => ({
      value: item.first('string')?.text ?? '',
      title: string(item.attributes.displayName),
    }));
    return { kind: 'enum', values };
  }
  if (decimal) {
    const { minValue, maxValue } = decimal.attributes;
    return {
      kind: 'integer',
      ...(minValue !== undefined && { minimum: Number(minValue) }),
      ...(maxValue !== undefined && { maximum: Number(maxValue) }),
    };
  }
  if (element.first('text')) return { kind: 'string' };
  if (element.first('enabledValue')?.first('decimal')?.attributes.value === '1') return { kind: 'boolean' };
  throw new Error(`Unknown kind of policy ${name}`);
}

// The ADMX policies with the ADML strings they name.
export function admx(definitions: string, resources: string): Policy[] {
  const strings = new Map(
    parse(resources)
      .find('string')
      .filter(element => element.attributes.id)
      .map(element => [element.attributes.id, element.text]),
  );
  const string = (reference?: string) => strings.get(reference?.match(/^\$\(string\.(.+)\)$/)?.[1] ?? '');
  return parse(definitions)
    .find('policy')
    .map(element => {
      const { attributes } = element;
      // The text is a link to the MDM article and the key, unless the template says more.
      const explain = (string(attributes.explainText) || '')
        .replace(/^For information about this setting, visit \S+\s*/, '')
        .replace(/\s*Reference: \S+\s*$/, '')
        .trim();
      return {
        name: attributes.name,
        title: string(attributes.displayName),
        ...(explain && { explain }),
        ...kindOf(element, attributes.name, string),
      };
    });
}

// An enum value the template writes in quotes, `"one-day"`, is also accepted bare, as the MDM article shows it.
const unquoted = (value: string) => value.replace(/^"(.*)"$/, '$1');

// The value of a policy as the template types it. A switch is a DWORD 1 or 0 in the registry, a boolean in a profile.
function policyValue(policy: Policy): Schema {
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

const MDM_TYPES: Record<string, Schema> = {
  Boolean: { type: 'boolean' },
  Integer: { type: 'integer' },
  String: { type: 'string' },
};
const fits = (schema: Schema, type: string) =>
  type === 'Boolean'
    ? schema.enum?.includes(true)
    : type === 'Integer'
      ? schema.type === 'integer'
      : schema.type === 'string';

// The description of a policy: what the template and the MDM article say of it.
function describe(
  policy: { explain?: string; values?: Extract<Kind, { kind: 'enum' }>['values'] },
  documented: Documented[],
) {
  const lines: string[] = [];
  if (policy.explain) lines.push(policy.explain);
  // Platforms that document a key alike share a line.
  const alike = new Map<string, string[]>();
  for (const { platform, title, type, note } of documented) {
    const line = `${title} (${type}).${note ? ` ${note}` : ''}`;
    alike.set(line, [...(alike.get(line) || []), platform]);
  }
  for (const [line, platforms] of alike) lines.push(`${platforms.join(', ')}: ${line}`);
  if (policy.values)
    lines.push(`Values: ${policy.values.map(({ value, title }) => `${unquoted(value)} (${title})`).join(', ')}.`);
  if (!documented.length) lines.push('Not in the MDM article; only the ADMX template lists it.');
  return lines.join('\n\n');
}

export function policies(template: Policy[], article: Map<string, Documented[]>): Schema {
  const properties: Record<string, Schema> = {};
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
    properties[policy.name] = {
      title: policy.title,
      ...schema,
      description: describe(policy, documented),
    };
  }
  // Keys the article lists that the template does not.
  for (const [key, documented] of article) {
    if (properties[key]) continue;
    const types = [...new Set(documented.map(({ type }) => type))];
    const value = types.length === 1 ? MDM_TYPES[types[0]] : { anyOf: types.map(type => MDM_TYPES[type]) };
    properties[key] = {
      ...value,
      description: describe({}, documented).replace(/\n\nNot in the MDM.*$/, ''),
    };
  }
  return document({
    title: '1Password managed settings',
    description:
      'Settings an administrator enforces: the com.1password.1password preference domain on Mac and iOS, as JSON, or the values under Software\\Policies\\Agilebits Inc.\\1Password on Windows. Policies set on 1Password.com take precedence.',
    properties,
  });
}

// settings.json: the managed keys, typed only where the value is a plain switch or number, and the undocumented keys.
export function settings(template: Policy[]): Schema {
  const properties: Record<string, Schema> = {};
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
  return document({
    title: '1Password settings.json',
    description:
      'The desktop app stores the settings changed from their defaults here. It signs sensitive settings and resets a sensitive setting changed outside the app; appearance and keyboard shortcut settings can be edited. 1Password does not support configuring this file directly: keys are not documented, so any other key is allowed.',
    properties: sorted(properties),
  });
}

// agent.toml: the keys of an `[[ssh-keys]]` entry, as the page's TOML syntax rules list them.
const AGENT_KEYS: Record<string, string> = {
  item: 'Item name or ID of the SSH key.',
  vault: 'Vault name or ID: every SSH key in it.',
  account: 'Account name, sign-in address (with or without https://) or ID: every SSH key in it.',
};

export function agent(page: string): Schema {
  const rule = page.match(/Keys must be lowercase and can be one or more of ([^.]+)\./)?.[1];
  const keys = [...(rule || '').matchAll(/`(\w+)`/g)].map(([, key]) => key);
  if (!page.includes('[[ssh-keys]]') || keys.join() !== Object.keys(AGENT_KEYS).join())
    throw new Error(`The agent.toml page changed: keys ${keys.join(', ')}`);
  return document({
    title: '1Password SSH agent agent.toml',
    description:
      'Which SSH keys the 1Password SSH agent offers, in order. Without the file it offers the keys of the Personal, Private and Employee vaults.',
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
  });
}

// environments.toml: the hook reads a top-level `mount_paths` array of strings.
export function environments(hook: string): Schema {
  if (!/\^mount_paths\[\[:space:\]\]\*=/.test(hook)) throw new Error(`No mount_paths in ${HOOK}`);
  return document({
    title: '1Password environments.toml',
    description:
      "Which locally mounted .env files 1Password's agent hooks check before an AI agent runs a command. Without the file, or without mount_paths, the hook checks every mount 1Password has in the project.",
    properties: {
      mount_paths: {
        description: 'The .env files to check, relative to the project root or absolute. An empty list checks none.',
        type: 'array',
        items: { type: 'string' },
      },
    },
  });
}

// Stable Windows releases of the feed, newest first.
async function versions(): Promise<Release[]> {
  const found = parse(await download(FEED))
    .find('item')
    .flatMap(item => {
      const version = item.first('title')?.text.match(/^1Password for Windows (\d[\w.-]*)$/)?.[1];
      return version ? [{ version, prerelease: false, published: Date.parse(item.first('pubDate')?.text ?? '') }] : [];
    });
  if (found.length < 10) throw new Error(`Incomplete feed ${FEED}`);
  return found.sort((a, b) => b.published - a.published);
}

const SOURCES = { mdm: MDM, settings: SETTINGS, hooksDoc: HOOKS_DOC, agent: AGENT };

export async function convert(files: Record<keyof typeof SOURCES, string>, context: Context): Promise<Output> {
  const url = admxUrl(context.release.version);
  const zip = await JSZip.loadAsync(await context.bytes(url));
  const file = (name: string) => {
    const found = Object.values(zip.files).find(entry => entry.name.endsWith(name));
    if (!found) throw new Error(`No ${name} in ${url}`);
    return found.async('string');
  };
  const template = admx(await file('PolicyDefinitions/1Password.admx'), await file('en-US/1Password.adml'));
  // The settings page is where 1Password says what settings.json is; it lists no keys.
  if (!/settings\.json/.test(files.settings)) throw new Error(`${SETTINGS} no longer describes settings.json`);
  const [commit] = await context.github<{ sha: string }[]>(`${HOOKS}/commits?per_page=1`);
  const hook = await context.download(`https://raw.githubusercontent.com/${HOOKS}/${commit.sha}/${HOOK}`);
  if (!files.hooksDoc.includes('environments.toml')) throw new Error(`${HOOKS_DOC} changed`);
  return {
    schemas: {
      policies: policies(template, mdm(files.mdm)),
      settings: settings(template),
      agent: agent(files.agent),
      environments: environments(hook),
    },
    details: {
      mdm: MDM,
      agent: AGENT,
      hooks: `https://github.com/${HOOKS}/tree/${commit.sha}`,
      undocumented: UNDOCUMENTED,
    },
  };
}

const generator = defineGenerator({
  app: '1password',
  versions,
  sources: SOURCES,
  convert,
  expect: {
    policies: { keys: 30 },
    settings: {},
    agent: { has: ['ssh-keys'] },
    environments: { has: ['mount_paths'] },
  },
  source: ({ release }) => admxUrl(release.version),
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
