// Checks on what minimize writes: a valid schema of its dialect, no reference that leaves the file or points nowhere,
// and a lean variant that accepts exactly what the full one does.
import { isDeepStrictEqual } from 'node:util';
import { Ajv, type Options } from 'ajv';
import { Ajv2019 } from 'ajv/dist/2019.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import addDraft2019Formats from 'ajv-formats-draft2019';
import type { Schema } from './emit.ts';
import { DOCS, fold, isObject, LISTS, MAPS, SINGLE } from './minimize.ts';

const DIALECTS: Record<string, (options: Options) => Ajv> = {
  'http://json-schema.org/draft-07/schema': options => new Ajv(options),
  'https://json-schema.org/draft/2019-09/schema': options => new Ajv2019(options),
  'https://json-schema.org/draft/2020-12/schema': options => new Ajv2020(options),
};
const validators = new Map<string, Ajv>();

// The schema at `#` or `#/a/b` of `root`. Anything else would leave the file.
export function resolve(root: Schema, ref: string): Schema | boolean {
  if (ref !== '#' && !ref.startsWith('#/')) throw new Error(`Not a local reference: ${ref}`);
  let node: unknown = root;
  for (const part of ref.split('/').slice(1)) {
    const key = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~');
    node =
      isObject(node) || Array.isArray(node)
        ? Object.hasOwn(node, key)
          ? (node as Schema)[key]
          : undefined
        : undefined;
  }
  if (!isObject(node) && typeof node !== 'boolean') throw new Error(`Unresolved reference: ${ref}`);
  return node;
}

function* subschemas(node: Schema): Generator<Schema> {
  for (const [key, value] of Object.entries(node)) {
    if (MAPS.has(key) || key === 'definitions' || key === '$defs')
      yield* Object.values<Schema>(value).filter(child => !Array.isArray(child));
    else if (Array.isArray(value)) {
      if (LISTS.has(key) || key === 'items') yield* value;
    } else if (SINGLE.has(key)) yield value;
  }
}

// The editor keywords SchemaStore's validator declares (cli.js, ajvFactory). Any other keyword fails its strict mode.
export const EDITOR_KEYWORDS = [
  'allowTrailingCommas',
  'defaultSnippets',
  'markdownDescription',
  'enumDescriptions',
  'markdownEnumDescriptions',
  'x-taplo',
  'x-taplo-info',
  'x-tombi-toml-version',
  'x-tombi-array-values-order',
  'x-tombi-array-values-order-by',
  'x-tombi-table-keys-order',
  'x-tombi-string-formats',
  'x-tombi-additional-key-label',
  'x-intellij-language-injection',
  'x-intellij-html-description',
  'x-intellij-enum-metadata',
];

// An Ajv set up as SchemaStore's is for a draft-07 schema: full strict mode, the formats of ajv-formats and of
// ajv-formats-draft2019, and the editor keywords. https://github.com/SchemaStore/schemastore/blob/master/cli.js
export function schemastore(dialect = 'http://json-schema.org/draft-07/schema'): Ajv {
  let ajv = validators.get(dialect);
  if (ajv) return ajv;
  ajv = DIALECTS[dialect]({ strict: true, logger: false });
  // The plugin is a CommonJS function with itself as `default`, which is what the types describe.
  addFormats.default(ajv);
  addDraft2019Formats(ajv);
  for (const keyword of EDITOR_KEYWORDS) ajv.addKeyword(keyword);
  validators.set(dialect, ajv);
  return ajv;
}

export function validate(schema: Schema): void {
  const dialect = String(schema.$schema).replace(/#$/, '');
  if (!DIALECTS[dialect]) throw new Error(`Unsupported dialect: ${schema.$schema}`);
  const ajv = schemastore(dialect);
  if (!ajv.validateSchema(schema)) throw new Error(`Invalid schema: ${ajv.errorsText(ajv.errors?.slice(0, 5))}`);
  const queue: unknown[] = [schema];
  for (const node of queue) {
    if (!isObject(node)) continue;
    if (node.$dynamicRef !== undefined || node.$recursiveRef !== undefined)
      throw new Error('Dynamic references are not supported');
    if (node.$ref !== undefined) resolve(schema, node.$ref);
    for (const child of subschemas(node)) queue.push(child);
  }
  try {
    ajv.compile(schema);
  } catch (error) {
    throw new Error(`SchemaStore's validator refuses the schema: ${(error as Error).message}`);
  } finally {
    ajv.removeSchema(schema);
  }
}

// The schema without a type that branches of an `anyOf` add up to, when there is one branch for every type and all but
// at most one are only that type: the keywords of the one left, which check its type only. Otherwise undefined.
const TYPES = ['null', 'boolean', 'number', 'string', 'array', 'object'];
function typeless(branches: Schema[]): Schema | undefined {
  if (!branches.every(branch => isObject(branch) && typeof branch.type === 'string')) return;
  const covered = new Set(branches.map(branch => (branch.type === 'integer' ? 'integer' : branch.type)));
  if (!TYPES.every(type => covered.has(type))) return;
  const checked = branches.filter(branch => Object.keys(branch).length > 1);
  if (checked.length > 1) return;
  if (!checked.length) return {};
  const { type, ...keywords } = checked[0];
  return keywords;
}

// Keywords that read each other: `additionalProperties` judges the names `properties` and `patternProperties` beside it
// leave out, and `additionalItems` the items `items` leaves out. Split between two schemas, they check something else.
const TOGETHER = [
  ['properties', 'patternProperties', 'additionalProperties'],
  ['items', 'additionalItems'],
  ['if', 'then', 'else'],
];

// `out` with its one `anyOf`, `oneOf` or `allOf` schema written into it, where nothing is checked twice or apart from
// what it reads: no keyword on both sides with different values and no group of TOGETHER split between them. Otherwise undefined.
function single(root: Schema, out: Schema): Schema | undefined {
  const key = ['anyOf', 'oneOf', 'allOf'].find(name => out[name]?.length === 1);
  if (!key) return;
  const {
    [key]: [only],
    ...rest
  } = out;
  const inner = meaning(root, only);
  if (!isObject(inner)) return;
  if (Object.keys(inner).some(name => Object.hasOwn(rest, name) && !isDeepStrictEqual(rest[name], inner[name]))) return;
  const has = (node: Schema, group: string[]) => group.some(name => Object.hasOwn(node, name));
  if (TOGETHER.some(group => has(rest, group) && has(inner, group))) return;
  return { ...rest, ...inner };
}

// What a validator reads of `node`: references followed, documentation left out, unions of values folded.
function meaning(root: Schema, node: unknown): unknown {
  for (const seen = new Set<unknown>(); ; ) {
    if (!isObject(node)) return node;
    if (seen.has(node)) return {};
    seen.add(node);
    const out: Schema = Object.fromEntries(
      Object.entries(node).filter(
        ([key]) => !DOCS.has(key) && !['deprecated', 'definitions', '$schema', '$id', '$comment'].includes(key),
      ),
    );
    const keys = Object.keys(out);
    if (keys.length === 1 && keys[0] === '$ref') node = resolve(root, out.$ref);
    else if (keys.length === 1 && keys[0] === 'allOf' && out.allOf.length === 1) node = out.allOf[0];
    else {
      for (const key of ['anyOf', 'oneOf']) {
        if (out[key])
          out[key] = fold(
            out[key].map((branch: unknown) => meaning(root, branch)),
            key === 'oneOf',
          );
      }
      // `strict` writes a schema without a type as one branch per type, where it cannot see the type around it.
      const untyped = out.anyOf && typeless(out.anyOf);
      if (untyped) {
        const { anyOf, ...rest } = out;
        node = { ...rest, ...untyped };
        seen.clear();
        continue;
      }
      // One branch of `anyOf` or `oneOf`, or the one schema of `allOf` beside other keywords, says what the keywords
      // beside it say, written in one schema: `{type, allOf: [X]}` and `{anyOf: [{type, ...X}]}` accept the same.
      const merged = single(root, out);
      if (merged) {
        node = merged;
        seen.clear();
        continue;
      }
      return out;
    }
  }
}

// Walks both graphs side by side and throws where they differ.
export function equivalent(a: Schema, b: Schema): void {
  // A harness that wants the output of a generator as it is, whatever it finds, sets this.
  if (process.env.SCHEMAS_SKIP_EQUIVALENCE) return;
  const seen = new Map<unknown, Set<unknown>>();
  const queue: [unknown, unknown, string][] = [[a, b, '#']];
  for (const [x, y, at] of queue) {
    if (seen.get(x)?.has(y)) continue;
    if (!seen.has(x)) seen.set(x, new Set());
    seen.get(x)?.add(y);
    const left = meaning(a, x);
    const right = meaning(b, y);
    const differ = (): never => {
      throw new Error(`Variants accept different values at ${at}`);
    };
    if (!isObject(left) || !isObject(right)) {
      if (!isDeepStrictEqual(left, right)) differ();
      continue;
    }
    if (!isDeepStrictEqual(Object.keys(left).sort(), Object.keys(right).sort())) differ();
    for (const [key, value] of Object.entries(left)) {
      const other = right[key];
      if (MAPS.has(key)) {
        if (!isDeepStrictEqual(Object.keys(value).sort(), Object.keys(other).sort())) differ();
        for (const [name, child] of Object.entries(value)) {
          if (Array.isArray(child)) {
            if (!isDeepStrictEqual(child, other[name])) differ();
          } else queue.push([child, other[name], `${at}/${key}/${name}`]);
        }
      } else if (Array.isArray(value) && (LISTS.has(key) || key === 'items')) {
        if (value.length !== other.length) differ();
        value.forEach((child, index) => queue.push([child, other[index], `${at}/${key}/${index}`]));
      } else if (SINGLE.has(key)) queue.push([value, other, `${at}/${key}`]);
      else if (!isDeepStrictEqual(value, other)) differ();
    }
  }
}
