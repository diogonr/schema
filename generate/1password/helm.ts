// What the 1Password Helm chart and operator generators share. A chart that publishes no values.schema.json is
// described from its values.yaml: the comment above each key, and a type from its default.
import { type Document, isMap, LineCounter, parse, parseDocument, type Scalar, type YAMLMap } from 'yaml';
import type { Schema } from '../../lib/emit.ts';
import { githubReleases, type Release } from '../../lib/versions.ts';

export const yaml = (text: string): unknown =>
  parse(text, { maxAliasCount: -1, merge: true, uniqueKeys: false }) ?? null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Values Helm hands to Kubernetes as they are: their defaults are examples of a Kubernetes type, so only their
// container is typed. A resource quantity default of "125m" must not reject `cpu: 1`.
const PASSTHROUGH =
  /^(resources|\w*[sS]ecurityContext|affinity|tolerations|nodeSelector|\w*[aA]nnotations|\w*[lL]abels|\w*[pP]robes?|\w*[eE]nv(Vars|From)?|volumes|volumeMounts|imagePullSecrets|topologySpreadConstraints)$/;

// The comment lines right above each key of values.yaml, by path. helm-docs writes them as `# -- text`, and may name
// a type as `# -- (string) text`. The parser finds the keys; comments are not part of a document's data, so the lines
// above each key are read from the text: the block ends at a blank line or a commented-out key or list item, and only
// lines at the key's own indentation count. Keys inside list items are not followed.
export function comments(source: string, document: Document, counter: LineCounter): Map<string, string[]> {
  const lines = source.split('\n');
  const found = new Map<string, string[]>();
  const walk = (map: YAMLMap, path: string[]) => {
    for (const pair of map.items) {
      const key = pair.key as Scalar;
      const here = [...path, String(key.value)];
      const { line, col } = counter.linePos((key.range as [number, number, number])[0]);
      const above: string[] = [];
      for (let index = line - 2; index >= 0; index--) {
        const comment = lines[index].match(/^(\s*)#\s?(.*)$/);
        if (!comment || /^(- |[\w-]+:(\s|$))/.test(comment[2])) break;
        if (comment[1].length === col - 1) above.unshift(comment[2]);
      }
      if (above.length) found.set(here.join('\0'), above);
      if (isMap(pair.value)) walk(pair.value, here);
    }
  };
  if (isMap(document.contents)) walk(document.contents, []);
  return found;
}

// A comment as a description and an optional type: helm-docs markers are dropped, and so is a commented-out key that
// follows the text.
function described(lines: string[] = []): { description: string; type?: string } {
  let type: string | undefined;
  const text: string[] = [];
  for (const raw of lines) {
    if (/^@default\b/.test(raw.trim())) continue;
    let line = raw.replace(/^--\s?/, '');
    const hint = line.match(/^\((\w+)\)\s*/);
    if (hint) {
      type = hint[1];
      line = line.slice(hint[0].length);
    }
    text.push(line.trim());
  }
  return { description: text.join(' ').replace(/\s+/g, ' ').trim(), type };
}

const HINTS: Record<string, string> = {
  string: 'string',
  int: 'integer',
  bool: 'boolean',
  list: 'array',
  object: 'object',
  float: 'number',
};

function typeOf(value: unknown): string | undefined {
  if (value === null) return undefined;
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value === 'number' ? 'number' : typeof value;
}

// The schema of the value at `path`, its default `value`.
function node(value: unknown, path: string[], docs: Map<string, string[]>): Schema {
  const { description, type: hint } = described(docs.get(path.join('\0')));
  const type = (hint && HINTS[hint]) || typeOf(value);
  const name = path.at(-1) as string;
  const out: Schema = { ...(type && { type }) };
  if (type === 'object' && isRecord(value) && !PASSTHROUGH.test(name)) {
    const keys = Object.keys(value);
    if (keys.length)
      out.properties = Object.fromEntries(keys.map(key => [key, node(value[key], [...path, key], docs)]));
  }
  if (description) out.description = description;
  // Scalars keep their default, a template string such as `{{ .Chart.AppVersion }}` included.
  if (value !== null && (typeof value !== 'object' || PASSTHROUGH.test(name))) out.default = value;
  return out;
}

// The values of a chart. Every object stays open: charts pass values on to templates and subcharts.
export function values(source: string, title: string): Schema {
  const counter = new LineCounter();
  const docs = comments(source, parseDocument(source, { lineCounter: counter, uniqueKeys: false }), counter);
  const root = node(yaml(source) || {}, [], docs);
  return { $schema: 'http://json-schema.org/draft-07/schema#', title, type: 'object', properties: root.properties };
}

// The parts of a CustomResourceDefinition that become a manifest's schema.
export interface Crd {
  kind: string;
  spec: {
    group: string;
    names: { kind: string };
    versions: { name: string; served?: boolean; schema: { openAPIV3Schema: Schema } }[];
  };
}

// A CustomResourceDefinition as the schema of a manifest of its kind: one branch per served version, `apiVersion` and
// `kind` fixed, `status` left to the controller.
export function manifest(crd: Crd): Schema {
  const { group, names, versions } = crd.spec;
  const branches = versions
    .filter(version => version.served !== false)
    .map(version => {
      const schema = structuredClone(version.schema.openAPIV3Schema);
      const properties = { ...schema.properties };
      properties.apiVersion = { ...properties.apiVersion, const: `${group}/${version.name}` };
      properties.kind = { ...properties.kind, const: names.kind };
      properties.metadata = {
        type: 'object',
        description: 'Standard Kubernetes object metadata.',
        properties: {
          name: { type: 'string' },
          namespace: { type: 'string' },
          labels: { type: 'object', additionalProperties: { type: 'string' } },
          annotations: { type: 'object', additionalProperties: { type: 'string' } },
        },
      };
      if (properties.status) {
        const { required, ...status } = properties.status;
        properties.status = { ...status, description: 'Written by the operator.' };
      }
      return { ...schema, properties, required: ['apiVersion', 'kind', ...(schema.required || [])] };
    });
  if (!branches.length) throw new Error(`No served version of ${names.kind}`);
  const head = { $schema: 'http://json-schema.org/draft-07/schema#', title: names.kind };
  return branches.length === 1 ? { ...head, ...branches[0] } : { ...head, oneOf: branches };
}

// The releases of a repository that publishes several things, told apart by the start of their tag. The version is
// the tag without it, and the sources are read at the tag. Newest first by date, as a late patch of an old line is no
// newer than the line.
export function tagged(repository: string, prefix: string) {
  const releases = githubReleases(repository, { filter: item => item.tag_name.startsWith(prefix), pages: 5 });
  return {
    async versions(since: number): Promise<Release[]> {
      const found = await releases(since);
      return found
        .sort((a, b) => (b.published ?? 0) - (a.published ?? 0))
        .map(({ version, ...release }) => ({ ...release, version: version.slice(prefix.length), ref: version }));
    },
    // A version named on the command line may carry the prefix.
    async release(version: string): Promise<Release> {
      const bare = version.startsWith(prefix) ? version.slice(prefix.length) : version;
      return { version: bare, prerelease: false, ref: `${prefix}${bare}` };
    },
  };
}
