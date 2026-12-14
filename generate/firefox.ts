// Firefox publishes no schema of its prefs; policies.json has one that needs Firefox's own normalization. `prefs` is
// read from the files that hold the built-in defaults, `policies` from the schema Firefox validates against.
import { isScalar, LineCounter, parseDocument, type Scalar, type YAMLMap, type YAMLSeq } from 'yaml';
import { unwrap } from '../lib/docs.ts';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { document, integer as integerSchema } from '../lib/shape.ts';
import { download } from '../lib/upstream.ts';
import type { Release } from '../lib/versions.ts';

const REPOSITORY = 'mozilla-firefox/firefox';
const PRODUCT = 'https://product-details.mozilla.org/1.0';
const TEXTS = 'browser/locales/en-US/browser/policies/policies-descriptions.ftl';

// The files that hold the built-in defaults, in the order they apply, and how each is written. A branding's values
// differ between builds, so they are never a certain default.
type Format = 'yaml' | 'js' | 'branding';
const PREFS = [
  ['staticList', 'yaml'],
  ['all', 'js'],
  ['profile', 'js'],
  ['branding', 'branding'],
] as const;

// A preprocessor line of a pref file, such as `#ifdef XP_WIN` or `#expand pref("a", __B__);`: word and the rest.
const DIRECTIVE =
  /^\s*#(ifdef|ifndef|if|elifdef|elifndef|elif|else|endif|define|undef|include|filter|unfilter|expand|literal|error)\b ?(.*)$/;
// A whole quoted string, "a\"b" or 'a'.
const STRING = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/s;
// A backslash escape: `\u00e9`, `\x41`, `\n`, `\"`…
const ESCAPE = /\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g;
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r' };

const unquote = (text: string) =>
  text.slice(1, -1).replace(ESCAPE, (_, c: string) => {
    if (c.length > 1) return String.fromCharCode(Number.parseInt(c.slice(1), 16));
    return ESCAPES[c] ?? c;
  });

// `-1`, `0x1F` or a product such as `5 * 1024`.
const PRODUCT_OF_INTEGERS = /^-?(0x[\da-f]+|\d+)(\s*\*\s*(0x[\da-f]+|\d+))*$/i;

// `5 * 1024` and the like; anything naming a C++ constant has no value here.
function integer(text: string): number | undefined {
  if (!PRODUCT_OF_INTEGERS.test(text)) return;
  const sign = text.startsWith('-') ? -1 : 1;
  const factors = text.replace(/^-/, '').split('*');
  return sign * factors.reduce((product, part) => product * Number(part.trim()), 1);
}

// `-----`, `=====` or `*****` rules and section headings.
const BANNER = /^\s*[-=*]{5,}|^\s*Prefs starting with/;
const LICENSE_NOTICE = /mozilla public|mozilla\.org\/MPL|obtain one at/i;

// Conditional depth, and the comment block that stands above the next definition.
function reader() {
  let depth = 0;
  let comment: string[] = [];
  return {
    // The line a directive leaves for the pref reader, or undefined when the line is no directive.
    directive(line: string): string | undefined {
      const found = line.match(DIRECTIVE);
      if (!found) return;
      if (/^if/.test(found[1])) depth++;
      else if (found[1] === 'endif') depth--;
      // `#expand` carries the line it applies to.
      return found[1] === 'expand' ? found[2] : '';
    },
    comment(text: string) {
      // Section banners describe no single pref.
      if (BANNER.test(text) || LICENSE_NOTICE.test(text)) comment = [];
      else comment.push(text.replace(/^ /, '').trimEnd());
    },
    // Wrapped lines joined; blank lines, list items and numbered items stay on their own.
    take(): string {
      const text = unwrap(comment, { lists: true, collapse: false });
      comment = [];
      return text;
    },
    drop() {
      comment = [];
    },
    get depth() {
      return depth;
    },
    check(file: string) {
      if (depth) throw new Error(`Unbalanced conditionals in ${file}`);
    },
  };
}

type Kind = 'boolean' | 'integer' | 'float' | 'string';

// What a file says of one pref. `value` is the default when it is certain; `set`, for the .js files, what the line
// sets it to.
interface Definition {
  name: string;
  kind?: Kind;
  unsigned?: boolean;
  description: string;
  value?: unknown;
  conditional?: boolean;
  set?: unknown;
}

// A float, possibly quoted or with the C++ `f` suffix.
const YAML_FLOAT = /^(-?\d+(\.\d+)?)f?$/;
// What the preprocessor leaves in the file as a YAML error: `value: @IS_NIGHTLY_BUILD@` is no plain scalar until the
// build fills it in, and a value repeated under `#ifdef` and `#else` is a duplicate key.
const PREPROCESSED = new Set(['BAD_SCALAR_START', 'DUPLICATE_KEY']);

// The conditional depth at the start of each line (1-based line numbers).
function depths(source: string): number[] {
  const state = reader();
  const found = [0, 0];
  for (const line of source.split('\n')) {
    state.directive(line);
    found.push(state.depth);
  }
  state.check('StaticPrefList.yaml');
  return found;
}

// An entry of StaticPrefList.yaml as written, its value a scalar node.
interface YamlEntry {
  name: string;
  type: string;
  value?: unknown;
  description: string;
  conditional: boolean;
}

// The entries of StaticPrefList.yaml as written. The file is a template for the preprocessor, so errors that only it
// explains are tolerated and the others throw.
function yamlEntries(source: string): YamlEntry[] {
  const counter = new LineCounter();
  const parsed = parseDocument(source, { lineCounter: counter, uniqueKeys: false });
  const error = parsed.errors.find(error => !PREPROCESSED.has(error.code));
  if (error) throw new Error(`StaticPrefList.yaml: ${error.message}`);
  const state = reader();
  const depth = depths(source);
  const lineOf = (node: { range?: [number, number, number] | null }) =>
    counter.linePos((node.range as [number, number, number])[0]).line;
  const found: YamlEntry[] = [];
  let previous: YAMLMap | undefined;
  for (const item of (parsed.contents as YAMLSeq<YAMLMap>).items) {
    // The comment above the entry: a blank line ends a block, a preprocessor line does not. An indented comment
    // after the last field of the previous entry belongs to that entry's node, so it comes first.
    for (const line of [previous?.comment, item.commentBefore].filter(Boolean).join('\n').split('\n')) {
      if (!line) state.drop();
      else if (!DIRECTIVE.test(`#${line}`)) state.comment(line);
    }
    previous = item;
    const values = item.items.filter(pair => (pair.key as Scalar).value === 'value');
    const type = item.get('type');
    found.push({
      name: item.get('name') as string,
      type: typeof type === 'string' ? type.split(/\s/)[0] : (type as string),
      value: values.at(-1)?.value,
      description: state.take(),
      conditional:
        depth[lineOf(item)] > 0 ||
        values.some(pair => pair.value && depth[lineOf(pair.value as { range: [number, number, number] })] > 0),
    });
  }
  return found;
}

// The kind of value a C++ type of StaticPrefList.yaml holds.
function yamlKind(name: string, type: string): Kind {
  if (/bool/i.test(type)) return 'boolean';
  if (/int32|uint32/i.test(type)) return 'integer';
  if (/float/i.test(type)) return 'float';
  if (/String/.test(type)) return 'string';
  throw new Error(`Unknown type of ${name}: ${type}`);
}

// The value written, or undefined when it is not certain. A float stays text, and only a quoted string counts.
function yamlValue(kind: Kind, node: unknown): unknown {
  if (!isScalar(node)) return;
  const quoted = node.type === 'QUOTE_DOUBLE' || node.type === 'QUOTE_SINGLE';
  const text = quoted ? String(node.value) : (node.source ?? '');
  if (kind === 'boolean') return typeof node.value === 'boolean' ? node.value : undefined;
  if (kind === 'integer') return quoted ? undefined : integer(text);
  if (kind === 'float') return YAML_FLOAT.exec(text)?.[1];
  if (quoted) return node.value;
}

// Definitions of StaticPrefList.yaml.
function yamlDefinitions(source: string): Definition[] {
  return yamlEntries(source).map(({ name, type, value: node, description, conditional }) => {
    const kind = yamlKind(name, type);
    const value = yamlValue(kind, node);
    return { name, kind, unsigned: /uint32/i.test(type), description, value: conditional ? undefined : value };
  });
}

// The start of a `pref(…)` or `sticky_pref(…)` call.
const PREF_START = /^\s*(sticky_)?pref\s*\(/;
// The whole call, `pref("name", value, locked); // trailing`. Groups: the quoted name, the value (strings, or anything
// up to a comma or `)` that is not a `//` comment) and the trailing comment.
const PREF_CALL =
  /^\s*(?:sticky_)?pref\s*\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*,\s*((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"',)]|\/(?!\/))+?)\s*(?:,\s*(?:sticky|locked)\s*)*\)\s*;[ \t]*(?:\/\/(.*))?/;
const CALL_END = /\)\s*;/;
// The opening `/*`, a leading `*` or the closing `*/` of a block comment line.
const BLOCK_COMMENT_MARKS = /^\s*(\/\*+|\*(?!\/))|\*+\/.*$/g;
// A value filled in by the build, such as `@MOZ_X@` or `__NAME__`.
const BUILD_PLACEHOLDER = /@\w+@|__[A-Z]\w*__/;

// The kind and value of the second argument of `pref()`.
function jsValue(raw: string): { kind?: Kind; value?: unknown } {
  if (raw === 'true' || raw === 'false') return { kind: 'boolean', value: raw === 'true' };
  const number = integer(raw);
  if (number !== undefined) return { kind: 'integer', value: number };
  if (STRING.test(raw)) return { kind: 'string', value: unquote(raw) };
  return {};
}

// The definition of a matched call.
function jsDefinition(call: RegExpMatchArray, comment: string, conditional: boolean): Definition {
  const [, name, raw, trailing] = call;
  const { kind, value: written } = jsValue(raw);
  const value = BUILD_PLACEHOLDER.test(raw) ? undefined : written;
  const description = [comment, trailing?.trim()].filter(Boolean).join(' ');
  return {
    name: unquote(name),
    kind,
    description,
    value: conditional ? undefined : value,
    conditional,
    set: value,
  };
}

// `pref("name", value);` of the .js files.
function jsDefinitions(source: string): Definition[] {
  const state = reader();
  const found: Definition[] = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const rest = state.directive(line);
    if (rest !== undefined) line = rest;
    if (!line.trim()) {
      // A blank line ends a comment block, a directive does not.
      if (rest === undefined) state.drop();
      continue;
    }
    const lineComment = line.match(/^\s*\/\/(.*)$/);
    if (lineComment) {
      state.comment(lineComment[1]);
      continue;
    }
    if (/^\s*\/\*/.test(line)) {
      const start = i;
      while (i < lines.length - 1 && !lines[i].includes('*/')) i++;
      for (const text of lines.slice(start, i + 1)) state.comment(text.replace(BLOCK_COMMENT_MARKS, ''));
      continue;
    }
    if (!PREF_START.test(line)) {
      state.drop();
      continue;
    }
    // A call may go over several lines.
    let text = line;
    let call = text.match(PREF_CALL);
    while (!call && i < lines.length - 1 && !CALL_END.test(text)) {
      text += `\n${lines[++i]}`;
      call = text.match(PREF_CALL);
    }
    if (!call) throw new Error(`Unreadable pref: ${text.slice(0, 200)}`);
    found.push(jsDefinition(call, state.take(), state.depth > 0));
  }
  state.check('a pref file');
  return found;
}

// What the definitions of one pref say together.
interface Pref {
  kinds: Set<Kind>;
  unknown?: boolean;
  unsigned?: boolean;
  description: string;
  value?: unknown;
}

// Name to what its definitions say.
function merged(files: [text: string, format: Format][]): Map<string, Pref> {
  const all = new Map<string, Pref>();
  for (const [text, format] of files) {
    for (const entry of format === 'yaml' ? yamlDefinitions(text) : jsDefinitions(text)) {
      const pref = all.get(entry.name) ?? { kinds: new Set<Kind>(), description: '' };
      all.set(entry.name, pref);
      if (entry.kind) pref.kinds.add(entry.kind);
      else pref.unknown = true;
      pref.unsigned ||= entry.unsigned;
      if (entry.description) pref.description = entry.description;
      const conditional = format === 'branding' || entry.conditional;
      if (format !== 'yaml' && conditional) {
        // It may or may not apply: only a repetition of the value keeps the default certain.
        if (entry.set === undefined || entry.set !== pref.value) pref.value = undefined;
      } else {
        // The .js files write floats as strings.
        pref.value = entry.value;
      }
    }
  }
  return all;
}

function prefSchema({ kinds, unknown, unsigned, description, value: known }: Pref): Schema {
  let value = known;
  let type: Kind | string[] | undefined;
  // A float pref is a string in user.js; a number is how JSON would write it.
  if (kinds.has('float') && [...kinds].every(kind => kind === 'float' || kind === 'string')) {
    type = ['string', 'number'];
    if (value !== undefined) value = String(value);
  } else if (kinds.size === 1 && !unknown) type = [...kinds][0];
  // Definitions of different kinds: neither a type nor a default is certain.
  else value = undefined;
  return {
    ...(type === 'integer' ? integerSchema({ bits: 32, unsigned }) : type && { type }),
    ...(description && { description }),
    ...(value !== undefined && { default: value }),
  };
}

// `files` as [text, format], in the order they apply.
function prefs(files: [text: string, format: Format][]): Schema {
  const all = merged(files);
  const names = [...all.keys()].sort();
  return document({
    title: 'Firefox prefs',
    properties: Object.fromEntries(names.map(name => [name, prefSchema(all.get(name) as Pref)])),
    additionalProperties: { type: ['boolean', 'number', 'string'] },
  });
}

// Upstream is draft-07 with annotations of its own, and Firefox rewrites some shapes before validating (see
// PolicySchemaValidator.sys.mjs): the result accepts those shapes too. Older releases use types of their own.
const TRUTH = '^\\s*([Tt][Rr][Uu][Ee]|[Ff][Aa][Ll][Ss][Ee])\\s*$';
const OWN_TYPES: Record<string, string | string[]> = {
  URL: 'string',
  URLorEmpty: 'string',
  origin: 'string',
  JSON: ['object', 'array', 'string'],
};
const types = (node: Schema): string[] =>
  [node.type, ...(node.anyOf || []).map((branch: Schema) => branch.type)].flat().filter(Boolean);

// Keywords that only Mozilla's validator or editors read.
const DROPPED = ['$comment', 'format', 'contentMediaType', 'strict', '$schema'];

// `type` with Mozilla's own names replaced by JSON types.
function standardType(value: string | string[]) {
  const list = [...new Set([value].flat().flatMap(type => OWN_TYPES[type] || type))];
  return list.length > 1 ? list : list[0];
}

// One keyword of a node, its subschemas converted.
function standardKeyword(key: string, value: unknown): unknown {
  if (key === 'properties' || key === 'patternProperties' || key === 'definitions')
    return Object.fromEntries(
      Object.entries(value as Record<string, Schema>).map(([name, child]) => [name, standard(child)]),
    );
  if (key === 'items' || key === 'additionalProperties') return standard(value as Schema);
  if (key === 'anyOf' || key === 'oneOf') return (value as Schema[]).map(branch => standard(branch, true));
  if (key === 'type') return standardType(value as string | string[]);
  return value;
}

// The other shapes Firefox accepts for what a node declares.
function acceptedShapes(node: Schema, out: Schema): Schema[] {
  const found = types(out);
  const extra: Schema[] = [];
  if (found.includes('boolean')) {
    if (!found.includes('number') && !found.includes('integer')) extra.push({ enum: [0, 1] });
    if (!found.includes('string')) extra.push({ type: 'string', pattern: TRUTH });
  }
  if (node.contentMediaType === 'application/json' && !found.includes('string'))
    extra.push({ type: 'string', contentMediaType: 'application/json' });
  return extra;
}

// `out`, or one of the `extra` shapes. The annotations stay outside the `anyOf`.
function widened(out: Schema, extra: Schema[]): Schema {
  const { description, title, examples, deprecated, default: preset, anyOf, ...rest } = out;
  let branches = anyOf;
  if (!anyOf || Object.keys(rest).length) branches = [{ ...rest, ...(anyOf && { anyOf }) }];
  return {
    ...(title && { title }),
    ...(description && { description }),
    ...(examples && { examples }),
    ...(deprecated && { deprecated }),
    ...(preset !== undefined && { default: preset }),
    anyOf: [...branches, ...extra],
  };
}

// A node of the upstream schema as standard JSON Schema.
function standard(node: Schema, inUnion = false): Schema {
  if (!node || typeof node !== 'object') return node;
  const out: Schema = {};
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('x-') || DROPPED.includes(key)) continue;
    out[key] = standardKeyword(key, value);
  }
  // A branch that only named a format now allows anything.
  if (out.anyOf?.some((branch: Schema) => !Object.keys(branch).length)) delete out.anyOf;
  // A branch is widened by the node that holds the union.
  if (inUnion) return out;
  const extra = acceptedShapes(node, out);
  return extra.length ? widened(out, extra) : out;
}

// A Fluent message `policy-Name = text`, with its indented continuation lines.
const POLICY_MESSAGE = /^policy-([\w-]+) *= *(.*(?:\n[ \t]+.*)*)/gm;
const BRAND = /\{ *-brand-short-name *\}/g;

const oneLine = (text: string) =>
  text
    .split('\n')
    .map(line => line.trim())
    .join(' ')
    .replace(BRAND, 'Firefox')
    .trim();

// Policy name to its description.
function texts(source = ''): Record<string, string> {
  return Object.fromEntries([...source.matchAll(POLICY_MESSAGE)].map(([, name, text]) => [name, oneLine(text)]));
}

function policies(source: string, ftl?: string): Schema {
  const upstream = JSON.parse(source);
  const described = texts(ftl);
  const properties = Object.fromEntries(
    Object.entries<Schema>(upstream.properties).map(([name, policy]) => {
      const schema = standard(policy);
      return [name, schema.description || !described[name] ? schema : { ...schema, description: described[name] }];
    }),
  );
  const definitions = standard({ definitions: upstream.definitions || {} }).definitions;
  return document({
    title: 'Firefox policies',
    required: ['policies'],
    // Firefox reports, and skips, a policy it does not know.
    properties: { policies: { type: 'object', additionalProperties: false, properties } },
    definitions,
  });
}

export function convert({
  files,
  schema,
  ftl,
}: {
  files: [text: string, format: Format][];
  schema: string;
  ftl?: string;
}) {
  return { prefs: prefs(files), policies: policies(schema, ftl) };
}

const tag = (version: string) => `FIREFOX_${version.replace(/\./g, '_')}_RELEASE`;

interface Releases {
  releases: Record<string, { date: string; category: string }>;
}

// Releases, betas and ESR releases, newest first.
async function versions(): Promise<Release[]> {
  const { releases } = JSON.parse(await download(`${PRODUCT}/firefox.json`)) as Releases;
  return Object.entries(releases)
    .map(([key, { date, category }]) => ({
      version: key.replace(/^firefox-/, ''),
      prerelease: category === 'dev',
      published: Date.parse(date),
    }))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
}

const generator = defineGenerator({
  app: 'firefox',
  repository: REPOSITORY,
  versions,
  ref: ({ version }) => tag(version),
  sources: {
    staticList: 'modules/libpref/init/StaticPrefList.yaml',
    all: 'modules/libpref/init/all.js',
    profile: 'browser/app/profile/firefox.js',
    branding: 'browser/branding/official/pref/firefox-branding.js',
    schema: 'browser/components/enterprisepolicies/schemas/policies-schema.json',
  },
  async convert(sources, context) {
    const files = PREFS.map(([name, format]): [string, Format] => [sources[name], format]);
    // Only releases whose schema lacks descriptions need the other file.
    const described = Object.values<Schema>(JSON.parse(sources.schema).properties).every(policy => policy.description);
    const ftl = described ? undefined : await context.download(context.raw(TEXTS));
    return { schemas: convert({ files, schema: sources.schema, ftl }) };
  },
  expect: {
    prefs: { keys: 4000, has: ['browser.startup.homepage', 'javascript.enabled'] },
    policies: { at: '/properties/policies', keys: 90, has: ['DisableTelemetry', 'ExtensionSettings'] },
  },
  license: 'https://www.mozilla.org/media/MPL/2.0/index.txt',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
