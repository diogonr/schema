// sanoid publishes no schema. It refuses any setting that sanoid.defaults.conf does not list.
import { DIALECT, type Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { githubReleases, semverVersioning } from '../lib/versions.ts';

// The keys of [template_default], with the comment above each group of them.
function read(defaults: string) {
  const keys = new Map<string, { value: string; description: string }>();
  let section: string | undefined,
    docs: string[] = [],
    used = false;
  for (const line of defaults.split('\n').map(line => line.trim())) {
    const header = line.match(/^\[(.+)\]$/);
    if (header) {
      section = header[1];
      docs = [];
      continue;
    }
    if (section !== 'template_default') continue;
    const option = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (option) {
      keys.set(option[1], { value: option[2], description: docs.join('\n').trim() });
      used = true;
      continue;
    }
    if (used || !line) docs = [];
    used = false;
    if (line.startsWith('#')) docs.push(line.replace(/^#+\s?/, ''));
  }
  return keys;
}

// A Perl list in the script, such as `my @istrue=(1,"true");`.
function list(script: string, name: string): string[] {
  const body = script.match(new RegExp(`my @${name}\\s*=\\s*\\(([^)]*)\\)`))?.[1];
  if (!body) throw new Error(`No @${name} in the sanoid script`);
  return body.split(',').map(value => value.trim().replace(/^['"]|['"]$/g, ''));
}

// The settings that are on or off, in any of the script's words for that.
function toggleSchema(key: string, words: string[]): Schema {
  // `recursive = zfs` takes one recursive snapshot.
  const extra = key === 'recursive' ? ['zfs'] : [];
  return { anyOf: [{ type: 'boolean' }, { enum: [0, 1] }, { type: 'string', enum: ['0', '1', ...words, ...extra] }] };
}

// An age or count threshold, which may have a unit: `90m`.
const threshold = (): Schema => ({
  anyOf: [
    { type: 'integer', minimum: 0 },
    { type: 'string', pattern: '^[0-9]+[ywdhmsYWDHMS]?$' },
  ],
});

// The schema of a setting whose default in sanoid.defaults.conf is `value`.
function settingSchema(key: string, value: string, toggles: Set<string>, words: string[]): Schema {
  if (toggles.has(key)) return toggleSchema(key, words);
  if (/_(warn|crit)$/.test(key) && !key.startsWith('capacity_')) return threshold();
  if (!/^\d+$/.test(value)) return { type: 'string' };
  // Percentages.
  const percent = /^(capacity_|prune_defer$)/.test(key);
  return { type: 'integer', minimum: 0, ...(percent && { maximum: 100 }) };
}

export function convert(defaults: string, script: string): Schema {
  const toggles = new Set(list(script, 'toggles'));
  // Digits are listed apart.
  const words = [...list(script, 'istrue'), ...list(script, 'isfalse')].filter(value => !/^\d$/.test(value));
  const properties: Record<string, Schema> = {};
  for (const [key, { value, description }] of read(defaults)) {
    const schema = settingSchema(key, value, toggles, words);
    if (description) schema.description = description;
    if (value) {
      const numeric = schema.type === 'integer' || (/^\d+$/.test(value) && !toggles.has(key));
      schema.default = numeric ? Number(value) : value;
    }
    properties[key] = schema;
  }
  return {
    $schema: DIALECT,
    title: 'sanoid.conf',
    type: 'object',
    additionalProperties: { $ref: '#/definitions/section' },
    definitions: { section: { type: 'object', properties, additionalProperties: false } },
  };
}

const generator = defineGenerator({
  app: 'sanoid',
  repository: 'jimsalterjrs/sanoid',
  versions: githubReleases('jimsalterjrs/sanoid', {
    versioning: semverVersioning,
    prerelease: release => release.prerelease,
  }),
  sources: { defaults: 'sanoid.defaults.conf', script: 'sanoid' },
  convert: ({ defaults, script }) => ({ schemas: { sanoid: convert(defaults, script) } }),
  expect: { sanoid: { at: '/definitions/section', keys: 35, has: ['use_template'] } },
  source: 'defaults',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
