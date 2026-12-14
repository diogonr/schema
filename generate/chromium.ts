// Chromium's managed policies, the JSON files it reads from policies/managed (or recommended).
// Each policy is one YAML file with the schema of its value. Needs `tar`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';
import type { Schema } from '../lib/emit.ts';
import { type Context, cli, defineGenerator } from '../lib/generator.ts';
import { document as schemaDocument } from '../lib/shape.ts';
import { download } from '../lib/upstream.ts';
import type { Release } from '../lib/versions.ts';

const REPOSITORY = 'https://chromium.googlesource.com/chromium/src';
const TEMPLATES = 'components/policy/resources/templates';
const CHANNELS = ['stable', 'beta', 'dev'];

// What a policy's YAML file holds, as far as it is read.
export interface Policy {
  schema?: Schema;
  supported_on?: string[];
  items?: { value: unknown; caption?: string }[];
  caption?: string;
  desc?: string;
  deprecated?: boolean;
}

// A few upstream files wrap a quoted string onto lines that are not indented, which YAML forbids. Each unterminated
// quote the parser reports is repaired by indenting the line it continues on, which does not change the value: a
// flow scalar's line breaks fold away their surrounding blanks.
export function parseYaml<T>(text: string): T {
  const lines = text.split('\n');
  for (;;) {
    const parsed = parseDocument(lines.join('\n'), { uniqueKeys: false });
    const open = parsed.errors.find(error => error.code === 'MISSING_CHAR' && /closing "?quote/i.test(error.message));
    if (!open) {
      if (parsed.errors.length) throw parsed.errors[0];
      return parsed.toJS();
    }
    // The continuation must sit deeper than the key it belongs to.
    const next = open.linePos?.[0].line ?? 0;
    const indent = (lines[next - 1].match(/^[\s-]*/) as RegExpMatchArray)[0].length + 1;
    if (next >= lines.length || /^\s/.test(lines[next])) throw open;
    lines[next] = ' '.repeat(indent) + lines[next];
  }
}

// Every YAML file under `directory`, as {file name without extension: document}.
export function read<T>(directory: string): Record<string, T> {
  const files = fs
    .readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.yaml') && !path.basename(file).startsWith('.'));
  return Object.fromEntries(
    files.map(file => [
      path.basename(file, '.yaml'),
      parseYaml<T>(fs.readFileSync(path.join(directory, file), 'utf8')),
    ]),
  );
}

// The policy files of `version`, and the schemas they share, from Chromium's source archive.
export async function templates(version: string, { save, work }: Context) {
  const archive = path.join(work, 'templates.tar.gz');
  await save(`${REPOSITORY}/+archive/refs/tags/${version}/${TEMPLATES}.tar.gz`, archive);
  const source = path.join(work, 'src');
  fs.mkdirSync(source);
  execFileSync('tar', ['-xzf', archive, '-C', source]);
  return {
    policies: read<Policy>(path.join(source, 'policy_definitions')),
    common: read<Schema>(source).common_schemas,
  };
}

// Descriptions mark placeholders as <ph name="X">shown text<ex>example</ex></ph>.
const plain = (text: unknown): string =>
  String(text)
    .replace(/<ex>[\s\S]*?<\/ex>/g, '')
    .replace(/<\/?ph\b[^>]*>/g, '')
    .replace(/\$\d/g, '')
    .trim();
// A policy applies to a desktop browser while one of its platform ranges is still open.
const desktop = (policy: Policy) =>
  (policy.supported_on ?? []).some(range => /^chrome\.(\*|linux|mac|win):\d*-$/.test(range));

export function convert(policies: Record<string, Policy>, common: Record<string, Schema>, title: string): Schema {
  const definitions: Record<string, Schema> = {};
  const properties: Record<string, Schema> = {};
  // Schemas refer to each other by `id` or by a common schema's name.
  const named = { ...common };
  const collect = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (typeof (node as Schema).id === 'string') named[(node as Schema).id] = node as Schema;
    Object.values(node).forEach(collect);
  };
  for (const policy of Object.values(policies)) collect(policy.schema);
  const convertSchema = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(convertSchema);
    if (!node || typeof node !== 'object') return node;
    const out: Schema = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === 'id' || key === 'sensitiveValue') continue;
      if (key === '$ref') {
        if (!named[value]) throw new Error(`Unknown schema reference: ${value}`);
        if (!definitions[value]) {
          definitions[value] = {};
          Object.assign(definitions[value], convertSchema(named[value]));
        }
        out.$ref = `#/definitions/${value}`;
      } else if (key === 'properties' || key === 'patternProperties') {
        out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, convertSchema(child)]));
      } else if (key === 'enum' || key === 'required') out[key] = value;
      else if (key === 'description') out[key] = plain(value);
      else out[key] = convertSchema(value);
    }
    return out;
  };
  for (const [name, policy] of Object.entries(policies).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!policy.schema || !desktop(policy)) continue;
    const schema = convertSchema(policy.schema) as Schema;
    // Enumerated policies name each value in `items`.
    if (schema.enum && policy.items) {
      schema.enumDescriptions = schema.enum.map((value: unknown) =>
        plain(policy.items?.find(item => item.value === value)?.caption || ''),
      );
    }
    properties[name] = {
      ...schema,
      title: plain(policy.caption),
      description: plain(policy.desc),
      ...(policy.deprecated && { deprecated: true }),
    };
  }
  // Extensions' own policies sit under `3rdparty`; the browser ignores, and warns about, any other unknown key.
  properties['3rdparty'] = { type: 'object', description: 'Policies of extensions, by extension ID.' };
  return schemaDocument({ title, additionalProperties: false, properties, definitions });
}

// What the version history lists of a channel's releases.
interface History {
  releases: { version: string; serving: { startTime: string } }[];
}

// The releases of each channel, stable first. Chromium releases several channels' builds under one version.
async function versions(): Promise<Release[]> {
  const found: Release[] = [];
  for (const channel of CHANNELS) {
    const url = `https://versionhistory.googleapis.com/v1/chrome/platforms/linux/channels/${channel}/versions/all/releases?pageSize=200&order_by=starttime%20desc`;
    const { releases } = JSON.parse(await download(url)) as History;
    for (const { version, serving } of releases)
      found.push({ version, prerelease: channel !== 'stable', published: Date.parse(serving.startTime) });
  }
  return found;
}

const generator = defineGenerator({
  app: 'chromium',
  versions,
  sources: {},
  async convert(_, context) {
    const { policies, common } = await templates(context.release.version, context);
    return { schemas: { policies: convert(policies, common, 'Chromium policies') } };
  },
  expect: { policies: { keys: 300 } },
  source: ({ release }) => `${REPOSITORY}/+/refs/tags/${release.version}/${TEMPLATES}`,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
