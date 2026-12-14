// Reads VS Code's settings registry inside the extension host: the schemas it serves for each scope of settings.json,
// bundled so that each scope is one document. The extension's index.cjs hands this module the `vscode` API.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DIALECT, type Schema } from '../../lib/emit.ts';

const PREFIX = 'vscode://schemas/';
const SCOPES = ['user', 'workspace', 'folder', 'default', 'profile', 'machine'];
// Schema URI to the file it is bundled as.
export const roots = new Map(SCOPES.map(scope => [`${PREFIX}settings/${scope}`, `${scope}.schema.json`]));
// `default` repeats `user`, and `folder` repeats `workspace`.
export const PUBLISHED = ['user', 'workspace', 'profile', 'machine'];

const filename = (uri: string) =>
  roots.get(uri) || `dependency-${createHash('sha256').update(uri).digest('hex')}.schema.json`;

// The keywords that hold a schema, a map of them, or a list.
const MAPS = ['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas', 'dependencies'];
const SUBSCHEMAS = [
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
  'allOf',
  'anyOf',
  'oneOf',
  'prefixItems',
];

const isSchema = (value: unknown): value is Schema => !!value && typeof value === 'object' && !Array.isArray(value);

// Does not traverse example/default/enum data as if it were a schema. Only visits locations defined to hold schemas.
// (VS Code's defaultSnippets is data too.)
export function visit(schema: unknown, callback: (node: Schema) => void): void {
  if (!isSchema(schema)) return;
  callback(schema);
  for (const key of MAPS) for (const value of Object.values(schema[key] || {})) visit(value, callback);
  for (const key of SUBSCHEMAS) {
    const value = schema[key];
    if (Array.isArray(value)) for (const item of value) visit(item, callback);
    else visit(value, callback);
  }
}

// Every schema the three scopes and what they reference come to, by file name. `read` gives the text of a schema URI.
export async function bundle(read: (uri: string) => Promise<string>): Promise<Map<string, Schema>> {
  const pending = new Set(roots.keys());
  const files = new Map<string, Schema>();
  for (const uri of pending) {
    const schema = JSON.parse(await read(uri));
    if (!isSchema(schema)) throw new Error(`Not an object schema: ${uri}`);
    visit(schema, node => {
      for (const key of ['$ref', '$recursiveRef', '$dynamicRef']) {
        if (typeof node[key] !== 'string' || !node[key].startsWith('vscode:')) continue;
        const [target, ...fragment] = node[key].split('#');
        if (!target.startsWith(PREFIX)) throw new Error(`Unsupported internal reference: ${target}`);
        pending.add(target);
        node[key] = filename(target) + (fragment.length ? `#${fragment.join('#')}` : '');
      }
      for (const key of ['id', '$id']) {
        if (typeof node[key] === 'string' && node[key].startsWith('vscode:')) {
          if (node !== schema || node[key] !== uri)
            throw new Error(`Unsupported nested internal schema ID: ${node[key]}`);
          delete node[key]; // Relative refs now resolve against the published URL.
        }
      }
    });
    if (roots.has(uri)) {
      const count = Object.keys(schema.properties || {}).length;
      if (count < 100) throw new Error(`Incomplete ${uri}: ${count} settings`);
      if (schema.$id || schema.id) throw new Error(`Unexpected root ID in ${uri}; inspect base URI before publication`);
    }
    // VS Code generally uses draft-07-style schemas. Preserve any explicit dialect.
    schema.$schema ||= DIALECT;
    files.set(filename(uri), schema);
  }
  return files;
}

// These enums list what is installed in the exporting VS Code. An extension may add any other value,
// so the known ones stay as completions beside free text.
const INSTALLED =
  /^(editor\.defaultFormatter|workbench\.(colorTheme|preferred\w*ColorTheme|iconTheme|productIconTheme))$/;

export function openInstalled(files: Map<string, Schema>): Map<string, Schema> {
  for (const root of files.values()) {
    visit(root, node => {
      for (const [key, property] of Object.entries<Schema>(node.properties || {})) {
        if (!INSTALLED.test(key)) continue;
        let target: Schema = property;
        if (typeof property.$ref === 'string') {
          const [name, pointer = ''] = property.$ref.split('#');
          target = pointer
            .split('/')
            .slice(1)
            .reduce((at, part) => at[part], name ? (files.get(name) as Schema) : root);
        }
        if (!target.enum) continue;
        const { type, enum: values, enumDescriptions, markdownEnumDescriptions, enumItemLabels } = target;
        const known = {
          enum: values,
          ...(enumDescriptions && { enumDescriptions }),
          ...(markdownEnumDescriptions && { markdownEnumDescriptions }),
          ...(enumItemLabels && { enumItemLabels }),
        };
        for (const keyword of Object.keys(known)) delete target[keyword];
        delete target.type;
        target.anyOf = [known, { type: type || (values.includes(null) ? ['string', 'null'] : 'string') }];
      }
    });
  }
  return files;
}

// `file#/pointer` or `#/pointer` as seen from the file `owner`, split into the file and the pointer.
const target = (ref: string, owner: string): [file: string, pointer: string] => {
  const [name, ...fragment] = ref.split('#');
  return [name || owner, fragment.join('#')];
};

// The files whose schemas the root reaches, through references, besides the root.
function reachable(files: Map<string, Schema>, root: string): string[] {
  const found = new Set<string>();
  const queue = [root];
  for (const file of queue) {
    visit(files.get(file), node => {
      if (typeof node.$ref !== 'string') return;
      const [reached] = target(node.$ref, file);
      if (files.has(reached) && reached !== root && !found.has(reached)) {
        found.add(reached);
        queue.push(reached);
      }
    });
  }
  return [...found];
}

// A pointer segment.
const segment = (name: string) => name.replaceAll('~', '~0').replaceAll('/', '~1');

// The schema of `root` as one document: the files it references move into its `definitions`, and references to them
// follow. A generator publishes one document per schema, so the references between files must not leave it.
export function inline(files: Map<string, Schema>, root: string): Schema {
  const moved = reachable(files, root);
  const copy = (file: string): Schema => {
    const schema = structuredClone(files.get(file)) as Schema;
    visit(schema, node => {
      if (typeof node.$ref !== 'string') return;
      const [reached, pointer] = target(node.$ref, file);
      if (reached === root) node.$ref = `#${pointer}`;
      else if (moved.includes(reached)) node.$ref = `#/definitions/${segment(reached)}${pointer}`;
    });
    return schema;
  };
  const schema = copy(root);
  if (moved.length)
    schema.definitions = { ...schema.definitions, ...Object.fromEntries(moved.map(file => [file, copy(file)])) };
  return schema;
}

// The part of the `vscode` API this reads.
export interface VsCode {
  version: string;
  Uri: { parse(uri: string): unknown };
  workspace: { fs: { readFile(uri: unknown): PromiseLike<Uint8Array> } };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// What a VS Code with its built-in extensions loaded has.
const EXPECTED = ['editor.fontSize', 'files.autoSave', 'git.enabled'];

// Reads the schemas until they stop changing: core and built-in extension settings register one after another.
async function settled(read: (uri: string) => Promise<string>): Promise<Map<string, Schema>> {
  let previous: string | undefined;
  let lastError: unknown;
  for (let i = 0; i < 30; i++) {
    try {
      const candidate = await bundle(read);
      const user = (candidate.get('user.schema.json') as Schema).properties;
      for (const key of EXPECTED) if (!(key in user)) throw new Error(`Missing expected setting: ${key}`);
      const serialized = JSON.stringify([...candidate]);
      if (serialized === previous) return candidate;
      previous = serialized;
    } catch (error) {
      previous = undefined;
      lastError = error;
    }
    await sleep(2000);
  }
  throw new Error('Schemas did not stabilize', { cause: lastError });
}

// Writes the published scopes to SCHEMA_OUTPUT, one `<scope>.json` each.
export async function run(vscode: VsCode): Promise<void> {
  const output = process.env.SCHEMA_OUTPUT;
  if (!output) throw new Error('SCHEMA_OUTPUT is required');
  if (vscode.version !== process.env.VSCODE_VERSION) throw new Error(`Unexpected VS Code version: ${vscode.version}`);
  const read = async (uri: string) =>
    Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.parse(uri))).toString('utf8');
  const files = openInstalled(await settled(read));
  fs.mkdirSync(output, { recursive: true });
  for (const scope of PUBLISHED)
    fs.writeFileSync(path.join(output, `${scope}.json`), JSON.stringify(inline(files, `${scope}.schema.json`)));
}
