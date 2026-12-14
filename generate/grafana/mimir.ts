// Mimir publishes no JSON Schema, but its repository holds a descriptor of the whole YAML configuration.
import type semver from 'semver';
import type { Schema } from '../../lib/emit.ts';
import { cli, defineGenerator } from '../../lib/generator.ts';
import { deprecated, document } from '../../lib/shape.ts';
import { githubReleases, semverVersioning, type Versioning } from '../../lib/versions.ts';

// A node of config-descriptor.json: a block of fields, a field, or a map or list of either.
interface Field {
  kind?: string;
  name: string;
  desc?: string;
  fieldType?: string;
  fieldCategory?: string;
  fieldDefaultValue?: unknown;
  fieldElement?: Field;
  blockEntries?: Field[];
}

// Go's notation of a time.Duration in nanoseconds.
function duration(ns: number): string {
  if (!ns) return '0s';
  // Below a second, a single unit.
  for (const [unit, size] of [
    ['ns', 1],
    ['µs', 1e3],
    ['ms', 1e6],
  ] as const)
    if (ns < size * 1e3) return `${ns / size}${unit}`;
  // From a second on, `1h0m5s`: the leading units that are zero are left out.
  const hours = Math.floor(ns / 3600e9),
    minutes = Math.floor((ns % 3600e9) / 60e9),
    seconds = (ns % 60e9) / 1e9;
  const hourPart = hours ? `${hours}h` : '';
  const minutePart = hours || minutes ? `${minutes}m` : '';
  return `${hourPart}${minutePart}${seconds}s`;
}

const string: Schema = { type: 'string' };
const map = (values: Schema): Schema => ({ type: 'object', additionalProperties: values });
const DURATION: Schema = { type: ['string', 'integer'] };
const TYPES: Record<string, Schema> = {
  string,
  url: string,
  time: string,
  boolean: { type: 'boolean' },
  int: { type: 'integer' },
  float: { type: 'number' },
  duration: DURATION,
  'list of strings': { type: 'array', items: string },
  'list of durations': { type: 'array', items: DURATION },
  'relabel_config...': { type: 'array', items: { type: 'object' } },
  'map of string to string': map(string),
  'map of string to int': map({ type: 'integer' }),
  'map of string to float64': map({ type: 'number' }),
  'map of tracker name (string) to matcher (string)': map(string),
};

// A field of a plain type. A type the table lacks is noted in `unknown`, as it would otherwise accept anything.
function scalar(node: Field, unknown: Set<string>): Schema {
  const type = node.fieldType as string;
  if (!TYPES[type]) unknown.add(type);
  const schema = structuredClone(TYPES[type] ?? {});
  // Byte sizes are described as integers but also read strings such as `10MB`.
  if (type === 'int' && /bytes/.test(node.name)) schema.type = ['integer', 'string'];
  const value = node.fieldDefaultValue;
  if (value !== null && value !== undefined) {
    if (type === 'duration' && typeof value === 'number') schema.default = duration(value);
    else if (type !== 'url') schema.default = value;
  }
  return schema;
}

export function convert(descriptor: Field): Schema {
  const unknown = new Set<string>();
  const block = (node: Field): Schema => ({
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries((node.blockEntries ?? []).map(entry => [entry.name, property(entry)])),
  });
  function property(node: Field): Schema {
    let schema: Schema;
    // A block without members is a type the descriptor cannot see into, such as a secret or a time.
    if (node.kind === 'block') schema = node.blockEntries ? block(node) : {};
    else if (node.kind === 'map') schema = map(block(node.fieldElement as Field));
    else if (node.kind === 'slice' || node.fieldType === 'slice')
      schema = { type: 'array', items: node.fieldElement ? block(node.fieldElement) : {} };
    else schema = scalar(node, unknown);
    if (node.desc) schema.description = node.desc;
    return node.fieldCategory === 'deprecated' ? deprecated(schema) : schema;
  }
  const schema = document({ title: 'mimir.yaml', ...block(descriptor) });
  if (unknown.size) throw new Error(`Unknown field types: ${[...unknown].join(', ')}`);
  return schema;
}

// `mimir-2.17.0` or `mimir-2.17.0-rc.1`: the repository also releases Helm charts and tools. Patch releases of older
// branches are published late, so the order is by version rather than date.
const versioning: Versioning<semver.SemVer> = {
  ...semverVersioning,
  parse: tag =>
    /^mimir-\d+\.\d+\.\d+(-rc\.\d+)?$/.test(tag) ? semverVersioning.parse(tag.slice('mimir-'.length)) : undefined,
};

const generator = defineGenerator({
  app: 'mimir',
  repository: 'grafana/mimir',
  versions: githubReleases('grafana/mimir', { versioning, pages: 3, untilStable: true }),
  sources: { descriptor: 'cmd/mimir/config-descriptor.json' },
  convert: ({ descriptor }) => ({ schemas: { mimir: convert(JSON.parse(descriptor)) } }),
  // Settings counted in all, those of nested blocks in place of the blocks.
  expect: { mimir: { keys: 30, total: 1000, has: ['limits', 'blocks_storage'] } },
  source: 'descriptor',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
