// Turns a set of linked draft-07 schemas into small self-contained documents, without changing what they accept.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Schema } from './emit.ts';

// External references are resolved from these copies, so that every output validates offline.
// Read on use: publishing reads this module where no packages are installed.
const KNOWN: Record<string, () => Schema> = {
  'http://json-schema.org/draft-07/schema': () =>
    JSON.parse(fs.readFileSync(fileURLToPath(import.meta.resolve('ajv/dist/refs/json-schema-draft-07.json')), 'utf8')),
};

// Registry bookkeeping that neither a validator nor a JSON language server reads.
const DROP = new Set([
  '$id',
  'id',
  '$comment',
  'definitions',
  '$defs',
  'section',
  'scope',
  'restricted',
  'defaultDefaultValue',
  'defaultValueSource',
  'docDefault',
  'tags',
  'keywords',
  'source',
  'experiment',
  'agentsWindow',
  'agentHost',
  'policy',
  'order',
  'included',
  'disallowConfigurationDefault',
  'ignoreSync',
  'disallowSyncIgnore',
  'editPresentation',
  'deprecationMessageSeverity',
  'deprecationMessageShowInSettings',
]);
// Markdown twins replace the plain keyword, so each text is written once.
const TWINS: Record<string, string> = {
  markdownDescription: 'description',
  markdownEnumDescriptions: 'enumDescriptions',
  markdownDeprecationMessage: 'deprecationMessage',
};
const MAPS = new Set<string>(['properties', 'patternProperties', 'dependentSchemas', 'dependencies']);
const LISTS = new Set<string>(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SINGLE = new Set<string>([
  'items',
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
]);

const isObject = (value: unknown): value is Schema =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const sorted = (object: Schema): Schema =>
  Object.fromEntries(
    Object.keys(object)
      .sort()
      .map(key => [key, object[key]]),
  );
// Annotations such as `default` are data: copied as they are, with stable key order.
const stable = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(stable)
    : isObject(value)
      ? sorted(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stable(v)])))
      : value;

// Union branches that differ only in the values they allow become one branch.
function fold(branches: Schema[], exclusive: boolean): Schema[] {
  const out: { node: Schema; key: string | null; values: unknown[] }[] = [];
  const seen = new Set<string>();
  for (const branch of branches) {
    // A branch with both `const` and `enum` accepts their intersection: left as it is.
    const values: unknown[] | false =
      isObject(branch) &&
      !('const' in branch && 'enum' in branch) &&
      ('const' in branch ? [branch.const] : branch.enum);
    const rest = values && Object.keys(branch).every(k => k === 'type' || k === 'enum' || k === 'const');
    const key = rest && JSON.stringify(branch.type ?? null);
    const same = rest && out.find(o => o.key === key);
    // In `oneOf` a value in two branches is rejected, so overlapping values must stay apart.
    const list = values || [];
    if (same && !(exclusive && list.some(v => seen.has(JSON.stringify(v))))) {
      same.node = {
        ...(same.node.type ? { type: same.node.type } : {}),
        enum: [...new Map([...same.values, ...list].map(v => [JSON.stringify(v), v])).values()],
      };
      same.values = same.node.enum;
    } else out.push({ node: branch, key: key || null, values: list });
    if (rest) for (const v of list) seen.add(JSON.stringify(v));
  }
  return out.map(o => o.node);
}

// Text that only an editor's UI shows. A validation-only schema leaves it out.
const DOCS = new Set([
  'title',
  'description',
  'enumDescriptions',
  'enumItemLabels',
  'deprecationMessage',
  'errorMessage',
  'patternErrorMessage',
  'defaultSnippets',
  'suggestSortText',
  'doNotSuggest',
  'examples',
  'default',
]);

// Named groups are spelled `(?<name>…)` in ECMAScript only, and Python validators refuse the whole schema over one.
// Without a backreference a plain group matches the same.
const portable = (pattern: string): string =>
  pattern.includes('\\k<') ? pattern : pattern.replace(/\(\?<(?![=!])\w+>/g, '(?:');

const TYPED: Record<string, (value: unknown) => boolean> = {
  null: value => value === null,
  boolean: value => typeof value === 'boolean',
  integer: Number.isInteger,
  number: value => typeof value === 'number',
  string: value => typeof value === 'string',
  array: Array.isArray,
  object: isObject,
};
// Whether `value` passes the schema's own type, enum and bounds. Upstreams state defaults that do not. A null default
// says the setting is unset, whatever its type.
function fits(schema: unknown, value: unknown): boolean {
  if (!isObject(schema) || value === null) return true;
  const types: string[] = [schema.type ?? []].flat();
  if (types.length && !types.some(type => TYPED[type]?.(value))) return false;
  if (schema.enum && !schema.enum.some((item: unknown) => JSON.stringify(item) === JSON.stringify(value))) return false;
  if (typeof value === 'number' && (value < schema.minimum || value > schema.maximum)) return false;
  return !Array.isArray(value) || value.every((item: unknown) => fits(schema.items, item));
}

// A value listed twice adds nothing, and metaschemas reject it. Labels are positional, so they go with it.
function unrepeat(schema: Schema): void {
  const values: string[] = schema.enum.map((value: unknown) => JSON.stringify(value));
  const kept = values.map((value, index) => values.indexOf(value) === index);
  if (kept.every(Boolean)) return;
  for (const key of ['enum', 'enumDescriptions', 'enumItemLabels']) {
    if (Array.isArray(schema[key])) schema[key] = schema[key].filter((_: unknown, index: number) => kept[index]);
  }
}

// `documents` maps file name to schema; refs between them are `name#/pointer`. With `names`, every definition of the
// root document that is still reached keeps its own name, the first of those that came to the same schema, so that code
// generators name their types after it; other shared subtrees are numbered as usual.
function minimize(
  documents: Map<string, Schema>,
  root: string,
  { docs = true, prefix = '', names: named = false } = {},
): Schema {
  const dropped = (key: string) => DROP.has(key) || (!docs && DOCS.has(key));
  const nodes: Schema[] = []; // interned schema nodes: children are {$node: id}
  const ids = new Map<string, number>(); // canonical text -> id
  const targets = new Map<string, number | null>(); // "file#pointer" -> id, or null while being built
  const recursive = new Map<string, number>(); // "file#pointer" -> placeholder id of a cycle

  const intern = (node: unknown): number => {
    const key = JSON.stringify(node);
    if (!ids.has(key)) {
      ids.set(key, nodes.length);
      nodes.push(node as Schema);
    }
    return ids.get(key) as number;
  };
  function target(file: string, pointer: string): number {
    const key = `${file}#${pointer}`;
    if (targets.get(key) === null) {
      if (!recursive.has(key)) recursive.set(key, nodes.push(undefined as never) - 1);
      return recursive.get(key) as number;
    }
    if (targets.has(key)) return targets.get(key) as number;
    if (pointer && !pointer.startsWith('/')) throw new Error(`Anchor references are not supported: ${key}`);
    let schema: Schema | undefined = documents.get(file) ?? KNOWN[file]?.();
    for (const part of pointer.split('/').slice(1)) {
      schema = schema?.[decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~')];
    }
    if (schema === undefined) throw new Error(`Unresolved reference: ${key}`);
    targets.set(key, null);
    let id = build(schema, file);
    if (recursive.has(key)) {
      nodes[recursive.get(key) as number] = { alias: id };
      id = recursive.get(key) as number;
    }
    targets.set(key, id);
    return id;
  }
  function build(schema: unknown, file: string): number {
    if (!isObject(schema)) return intern(schema);
    const out: Schema = {};
    let ref: number | undefined;
    for (const [key, value] of Object.entries(schema)) {
      // `lenient` marks the fallbacks it adds; other comments are bookkeeping.
      if ((dropped(key) && !(key === '$comment' && value === 'lenient')) || Object.hasOwn(TWINS, key)) continue;
      // A default is an annotation: one the schema itself rejects only misleads.
      if (key === 'default' && !fits(schema, value)) continue;
      if (key === '$ref') {
        const [name, pointer = ''] = value.split('#');
        const local = name || file;
        if (!documents.has(local) && !Object.hasOwn(KNOWN, local))
          throw new Error(`Unresolved external reference: ${value}`);
        ref = target(local, pointer);
      } else if (key === 'pattern' && typeof value === 'string') out[key] = portable(value);
      else if (MAPS.has(key)) {
        out[key] = sorted(
          Object.fromEntries(
            Object.entries(value).map(([name, child]) => [
              key === 'patternProperties' ? portable(name) : name,
              Array.isArray(child) ? child : { $node: build(child, file) },
            ]),
          ),
        );
      } else if (LISTS.has(key) || (key === 'items' && Array.isArray(value))) {
        const branches = key === 'anyOf' || key === 'oneOf' ? fold(value, key === 'oneOf') : value;
        out[key] = branches.map((child: unknown) => ({ $node: build(child, file) }));
      } else if (SINGLE.has(key)) out[key] = { $node: build(value, file) };
      else if (key === 'required' && Array.isArray(value)) out[key] = [...new Set(value)];
      else out[key] = stable(value);
    }
    for (const [markdown, plain] of Object.entries(TWINS)) {
      if (markdown in schema && !dropped(plain)) out[plain] = stable(schema[markdown]);
    }
    if (Array.isArray(out.enum)) unrepeat(out);
    // Nothing matches an empty list, which metaschemas reject too.
    if (out.enum?.length === 0) {
      delete out.enum;
      out.not = { $node: intern({}) };
    }
    if (ref !== undefined) {
      // Draft-07 ignores siblings of `$ref`, while VS Code merges them: `allOf` means the same to both.
      if (!Object.keys(out).length) return ref;
      out.allOf = [{ $node: ref }, ...(out.allOf || [])];
    }
    return intern(sorted(out));
  }

  const top = build(documents.get(root), root);
  const resolve = (id: number): number => {
    while (nodes[id]?.alias !== undefined) id = nodes[id].alias;
    return id;
  };
  const children = (node: unknown): number[] =>
    !isObject(node)
      ? []
      : Object.entries(node)
          .flatMap(([key, value]) => {
            if (MAPS.has(key)) return Object.values(value).filter(v => !Array.isArray(v));
            if (Array.isArray(value)) return LISTS.has(key) || key === 'items' ? value : [];
            return SINGLE.has(key) ? [value] : [];
          })
          .map(child => resolve(child.$node));

  // Count uses in the graph, so a repeated subtree counts its own children once.
  const uses = new Map<number, number>();
  const cyclic = new Set([...recursive.values()].map(resolve));
  const queue = [resolve(top)];
  for (const id of queue) {
    for (const child of children(nodes[id])) {
      if (!uses.has(child)) queue.push(child);
      uses.set(child, (uses.get(child) || 0) + 1);
    }
  }
  const sizes = new Map<number, number>();
  const size = (id: number): number => {
    if (!sizes.has(id)) {
      sizes.set(id, 20); // What a cycle costs: one reference.
      sizes.set(
        id,
        JSON.stringify(nodes[id]).length + children(nodes[id]).reduce((sum, child) => sum + size(child), 0),
      );
    }
    return sizes.get(id) as number;
  };
  // Definitions named by the root document, by the schema they came to. One that holds only documentation says
  // nothing of its own, and would lend its name to every other schema like it.
  const kept = new Map<number, string>();
  if (named) {
    const reached = new Set(queue);
    for (const name of Object.keys(documents.get(root)?.definitions || {})) {
      const key = `${root}#/definitions/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`;
      if (!targets.has(key)) continue;
      const id = resolve(targets.get(key) as number);
      const node = nodes[id];
      if (id === resolve(top) || kept.has(id) || !reached.has(id) || !isObject(node)) continue;
      if (Object.keys(node).every(k => DOCS.has(k) || k === 'deprecated')) continue;
      kept.set(id, name);
    }
  }
  // Share a subtree only when its copies cost more than the references and the definition. A fallback `lenient` added
  // stays in its branch, where consumers look for it.
  const shared = [...queue]
    .filter(id => id !== resolve(top) && !kept.has(id) && nodes[id]?.$comment !== 'lenient')
    .filter(id => {
      const count = uses.get(id) as number;
      return cyclic.has(id) || (count > 1 && (count - 1) * size(id) > count * 20 + 10);
    })
    .sort((a, b) => (uses.get(b) as number) - (uses.get(a) as number)); // The most used get the shortest names.
  // Code generators export a type per definition, so two schemas must not both have a `0`.
  const start = prefix && `${prefix.replace(/[^A-Za-z0-9]+/g, '_')}_`;
  const taken = new Set(kept.values());
  let next = 0;
  const number = () => {
    let name: string;
    do name = start + (next++).toString(36);
    while (taken.has(name));
    return name;
  };
  const names = new Map<number, string>([...kept, ...shared.map((id): [number, string] => [id, number()])]);

  const write = (id: number, define?: boolean): Schema => {
    id = resolve(id);
    if (id === resolve(top) && !define) return { $ref: '#' };
    if (names.has(id) && !define)
      return { $ref: `#/definitions/${(names.get(id) as string).replace(/~/g, '~0').replace(/\//g, '~1')}` };
    const node = nodes[id];
    if (!isObject(node)) return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => {
        if (MAPS.has(key))
          return [
            key,
            Object.fromEntries(
              Object.entries(value).map(([n, v]) => [n, Array.isArray(v) ? v : write((v as Schema).$node)]),
            ),
          ];
        if (Array.isArray(value) && (LISTS.has(key) || key === 'items'))
          return [key, value.map((v: Schema) => write(v.$node))];
        return [key, SINGLE.has(key) ? write(value.$node) : value];
      }),
    );
  };
  const result = write(top, true);
  result.$schema = documents.get(root)?.$schema || 'http://json-schema.org/draft-07/schema#';
  if (names.size) result.definitions = Object.fromEntries([...names].map(([id, name]) => [name, write(id, true)]));
  return result;
}

export { DOCS, fits, fold, isObject, LISTS, MAPS, minimize, portable, SINGLE };
