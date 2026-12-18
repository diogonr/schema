// Writing a release: each schema compact, with and without editor documentation, its nested view, format files and
// metadata.json.
import fs from 'node:fs';
import path from 'node:path';
import { RAW } from './catalog.ts';
import { coverage } from './coverage.ts';
import { type Format, formatDocument, serializeExamples, verifyExamples, verifyFormat } from './format.ts';
import { lenient } from './lenient.ts';
import { minimize } from './minimize.ts';
import { git } from './repo.ts';
import { strict } from './strict.ts';
import { recorded } from './upstream.ts';
import { equivalent, validate } from './verify.ts';

// A JSON schema, or a part of one, as the generators build and rewrite it. Its keywords hold any JSON, and the code
// reads them as it finds them, so their values are not narrowed.
// biome-ignore lint/suspicious/noExplicitAny: a schema is arbitrary JSON
export type Schema = { [keyword: string]: any };

export const DIALECT = 'http://json-schema.org/draft-07/schema#';

// What this run measured of each schema it wrote, for metadata.json.
const measured = new Map<string, ReturnType<typeof coverage>>();

// Upstream texts often say a key is deprecated without flagging it. This reads the plain ways of saying so: a text
// that opens with it, or a sentence about "this option".
const DEPRECATED =
  /^\W{0,3}(deprecated|obsolete)\b|\bthis (option|setting|variable|key|keyword|directive|policy|property|field) (is|has been|was) (now )?(deprecated|obsoleted?)\b/i;
export function flag(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(flag);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const schema = node as Schema;
  const text = schema.deprecationMessage || schema.markdownDeprecationMessage;
  if (
    typeof text === 'string' ||
    [schema.description, schema.markdownDescription].some(value => typeof value === 'string' && DEPRECATED.test(value))
  ) {
    schema.deprecated = true;
    for (const key of ['description', 'markdownDescription'])
      if (typeof schema[key] === 'string' && !/^\W{0,3}deprecated\b/i.test(schema[key]))
        schema[key] = `DEPRECATED. ${schema[key]}`;
  }
  for (const [key, child] of Object.entries(schema)) {
    // Values, not schemas.
    if (!['default', 'examples', 'enum', 'const'].includes(key)) flag(child);
  }
}

export interface Nesting {
  // The schema of the names a user chooses under a section, by section.
  sections?: Record<string, Schema>;
  // For a format whose keys are written in any case.
  ignoreCase?: boolean;
}

// A key of the flat schema, placed in the tree of its dotted parts.
interface Branch {
  key?: string;
  children: Map<string, Branch>;
}

// Where most keys are dotted, a second view nests them: `a.b.c` becomes a → b → c, each leaf naming its key in
// `$comment` (the only free keyword SchemaStore's validator allows). A key that is also a prefix of others keeps its
// own value under `_`. `sections` gives a section the schema of the names a user chooses under it; `ignoreCase` is for
// a format whose keys are written in any case.
export function nest(schema: Schema, { sections = {}, ignoreCase = false }: Nesting = {}): Schema | undefined {
  const keys = Object.keys(schema.properties || {});
  // File and domain names have dots too, and are not paths: a map of them holds only objects.
  const named = Object.values<Schema>(schema.properties || {}).every(value => value.$ref || value.type === 'object');
  if (keys.length < 2 || named || keys.filter(key => /.\../.test(key)).length < keys.length / 2) return;
  const tree = new Map<string, Branch>();
  for (const key of keys) {
    let node: Branch = { children: tree };
    for (const part of key.split('.')) {
      if (!node.children.has(part)) node.children.set(part, { children: new Map() });
      node = node.children.get(part) as Branch;
    }
    node.key = key;
  }
  // Only a closed schema without patterns can be closed at every level.
  const closed = schema.additionalProperties === false && !schema.patternProperties;
  const leaf = (key: string): Schema => {
    const value = schema.properties[key];
    // Draft 7 ignores what stands beside `$ref`.
    return value.$ref ? { allOf: [value], $comment: key } : { ...value, $comment: key };
  };
  // The value of a key that is also a prefix sits under `_`, or `__` and so on where a segment has that name.
  const holder = (children: Map<string, Branch>) => {
    let name = '_';
    while (children.has(name)) name += '_';
    return name;
  };
  const object = (children: Map<string, Branch>): Schema => ({
    type: 'object',
    ...(closed && { additionalProperties: false }),
    properties: Object.fromEntries(
      [...children].map(([part, node]) => [
        part,
        !node.children.size
          ? leaf(node.key as string)
          : object(
              node.key
                ? new Map([[holder(node.children), { key: node.key, children: new Map() }], ...node.children])
                : node.children,
            ),
      ]),
    ),
  });
  const { properties, patternProperties, required, additionalProperties, ...rest } = schema;
  if (!closed && additionalProperties !== undefined) rest.additionalProperties = true;
  const nested = { ...rest, ...object(tree) };
  for (const [name, section] of Object.entries(sections))
    nested.properties[name] = { type: 'object', ...nested.properties[name], additionalProperties: section };
  return ignoreCase ? lowercased(nested) : nested;
}

// Lists each key in lower case as well, as `git config --list` and many files spell it. A schema cannot match names
// without case, and listing every other spelling is impossible. The second spelling goes without the documentation.
function lowercased(node: Schema): Schema {
  const { properties, additionalProperties } = node;
  const out = { ...node };
  if (typeof additionalProperties === 'object') out.additionalProperties = lowercased(additionalProperties);
  if (!properties) return out;
  out.properties = Object.fromEntries(
    Object.entries<Schema>(properties).map(([name, value]) => [name, lowercased(value)]),
  );
  for (const [name, value] of Object.entries<Schema>(out.properties)) {
    const lower = name.toLowerCase();
    if (Object.hasOwn(out.properties, lower)) continue;
    const { description, ...bare } = value;
    out.properties[lower] = value.properties ? value : bare;
  }
  return out;
}

// Writes the schema of `documents` in its variants, and returns their file names. With `names`, definitions keep the
// names the generator gave them (see `minimize`).
export function write(
  directory: string,
  name: string,
  documents: Map<string, Schema>,
  root: string = name,
  nesting?: Nesting,
  { names = false } = {},
): string[] {
  fs.mkdirSync(directory, { recursive: true });
  for (const document of documents.values()) flag(document);
  const save = (file: string, schema: Schema) => {
    fs.writeFileSync(path.join(directory, file), `${JSON.stringify(schema)}\n`);
    return file;
  };
  // Definitions are named for the app and the schema, or for the schema alone when an app folder is not being built.
  const prefix = [process.env.SCHEMA_APP, name].filter(Boolean).join('_');
  // Loosened before the variants part: the lean one moves values to shared definitions, and loosening each variant on
  // its own shape gave the two different meanings.
  const open = new Map([...documents].map(([url, document]) => [url, lenient(document)]));
  const wide = minimize(open, root, { docs: true, prefix, names });
  const full = strict(wide);
  const lean = strict(minimize(open, root, { docs: false, prefix, names }));
  // Nesting and coverage read `properties`, which `strict` may split into groups.
  const view = nest(wide, nesting);
  const nested = view && strict(view);
  for (const schema of [full, lean, ...(nested ? [nested] : [])]) validate(schema);
  equivalent(full, lean);
  measured.set(name, coverage(wide));
  return [
    save(`${name}.schema.json`, full),
    save(`${name}.lean.schema.json`, lean),
    ...(nested ? [save(`${name}.nested.schema.json`, nested)] : []),
  ];
}

function revision(): string | undefined {
  try {
    return git(['rev-parse', 'HEAD']);
  } catch {
    return undefined;
  }
}

const byName = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : a > b ? 1 : 0);

// metadata.schema.json: the shared fields, and whatever else an app knows under `details`.
export function describe({
  version,
  prerelease,
  platform,
  arch,
  source,
  files,
  generator,
  sources,
  coverage,
  ...details
}: Record<string, unknown>) {
  return {
    $schema: `${RAW}main/metadata.schema.json`,
    version,
    prerelease,
    platform,
    arch,
    source,
    ...(Object.keys(details).length && { details }),
    generator,
    sources,
    coverage,
    files,
  };
}

// Writes metadata.json beside what `write` wrote: the sources this run downloaded and what it measured of the schemas.
export function metadata(directory: string, fields: Record<string, unknown>): void {
  const sources = recorded();
  const out = describe({
    ...fields,
    generator: { revision: revision() },
    ...(sources.length && { sources }),
    ...(measured.size && { coverage: Object.fromEntries([...measured].sort(byName)) }),
  });
  fs.writeFileSync(path.join(directory, 'metadata.json'), `${JSON.stringify(out, null, 2)}\n`);
  measured.clear();
}

export interface Published {
  schemas: Record<string, Schema>;
  // The format file of each schema, by schema (see lib/format.ts).
  formats?: Record<string, Format>;
  license?: string;
  // Options of the nested view, by schema.
  nesting?: Record<string, Nesting>;
  // Schemas whose definitions keep the names the generator gave them.
  named?: string[];
  // metadata.json fields: `version`, `source` and whatever else the app knows.
  [field: string]: unknown;
}

// Replaces `out` with one release: each schema under its name, its format file where `formats` has one, the upstream
// licence and metadata.json.
export function emit(
  out: string,
  { schemas, formats = {}, license, nesting = {}, named = [], ...fields }: Published,
): void {
  fs.rmSync(out, { recursive: true, force: true });
  measured.clear();
  const files = Object.entries(schemas).flatMap(([name, schema]) =>
    write(out, name, new Map([[name, schema]]), name, nesting[name], { names: named.includes(name) }),
  );
  for (const [name, format] of Object.entries(formats)) {
    if (!schemas[name]) throw new Error(`A format file without a schema: ${name}`);
    const document = formatDocument(format);
    verifyFormat(document, schemas[name], `${name}.format.json`);
    fs.writeFileSync(path.join(out, `${name}.format.json`), `${JSON.stringify(document, null, 2)}\n`);
    files.push(`${name}.format.json`);
    if (format.examples) {
      const schema = JSON.parse(fs.readFileSync(path.join(out, `${name}.schema.json`), 'utf8'));
      const examples = { examples: format.examples(schema) };
      if (examples.examples.length) {
        const file = `${name}.format.examples.json`;
        verifyExamples(examples, document, schema, file);
        fs.writeFileSync(path.join(out, file), serializeExamples(examples.examples));
        files.push(file);
      }
    }
  }
  if (license) {
    fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), license);
    files.push('UPSTREAM-LICENSE.txt');
  }
  metadata(out, { ...fields, files: files.sort() });
}
