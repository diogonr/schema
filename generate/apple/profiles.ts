// Apple publishes YAML schemas of configuration profiles and declarative management (apple/device-management), and the
// source of the launchd.plist(5) manual. Schemas describe the JSON view of a property list.
import { isAlias, isMap, isSeq, parseDocument } from 'yaml';
import type { Schema } from '../../lib/emit.ts';
import { cli, defineGenerator } from '../../lib/generator.ts';
import { document, many } from '../../lib/shape.ts';
import { github } from '../../lib/upstream.ts';
import type { Release } from '../../lib/versions.ts';

const REPOSITORY = 'apple/device-management';
// The newest open-source launchd; later macOS releases add keys it does not list, so unknown keys are allowed.
const LAUNCHD =
  'https://raw.githubusercontent.com/apple-oss-distributions/launchd/launchd-842.92.1/man/launchd.plist.5';

const TYPES: Record<string, Schema> = {
  '<string>': { type: 'string' },
  '<integer>': { type: 'integer' },
  '<real>': { type: 'number' },
  '<boolean>': { type: 'boolean' },
  '<date>': { type: 'string' },
  '<data>': { type: 'string', contentEncoding: 'base64' },
  '<array>': { type: 'array' },
  '<dictionary>': { type: 'object' },
  '<any>': {},
};

// A key of a YAML schema file.
interface Key {
  key: string;
  type: string;
  subkeys?: Key[];
  rangelist?: unknown[];
  range?: { min?: number; max?: number };
  default?: unknown;
  title?: string;
  content?: string;
  presence?: string;
  supportedOS?: Record<string, Record<string, unknown> | undefined>;
}

// A YAML schema file: one payload type, with its keys.
export interface Doc {
  title?: string;
  description?: string;
  payload?: { payloadtype?: string; declarationtype?: string; supportedOS?: Key['supportedOS'] };
  payloadkeys?: Key[];
}

// Deprecation or removal is stated per operating system.
function gone(supported: Key['supportedOS'] = {}): string[] {
  return Object.entries(supported).flatMap(([name, system]) =>
    ['deprecated', 'removed'].filter(state => system?.[state]).map(state => `${state} in ${name} ${system?.[state]}`),
  );
}

function value(key: Key): Schema {
  if (!(key.type in TYPES)) throw new Error(`Unknown type ${key.type} of ${key.key}`);
  const out: Schema = { ...TYPES[key.type] };
  const subkeys = key.subkeys || [];
  if (out.type === 'array' && subkeys.length) out.items = value(subkeys[0]);
  if (out.type === 'object' && subkeys.length) Object.assign(out, members(subkeys));
  if (key.rangelist) out.enum = key.rangelist;
  if (key.range?.min !== undefined) out.minimum = key.range.min;
  if (key.range?.max !== undefined) out.maximum = key.range.max;
  if (key.default !== undefined) out.default = key.default;
  if (key.title) out.title = key.title;
  const notes = gone(key.supportedOS);
  const description = [key.content?.trim(), notes.length && `Apple: ${notes.join(', ')}.`].filter(Boolean).join('\n\n');
  if (description) out.description = description;
  if (notes.length) out.deprecated = true;
  return out;
}

// The members of a dictionary. A key spelled ANY… stands for every other name.
function members(keys: Key[]): Schema {
  const named = keys.filter(key => !/^ANY\b|^ANY[_ ]/.test(key.key));
  const any = keys.find(key => !named.includes(key));
  const required = named.filter(key => key.presence === 'required').map(key => key.key);
  return {
    properties: Object.fromEntries(named.map(key => [key.key, value(key)])),
    ...(required.length && { required }),
    ...(any && { additionalProperties: value(any) }),
  };
}

interface Payload extends Schema {
  title?: string;
  description?: string;
  notes: string[];
}

// Several files may describe one type: their keys add up, and only what all of them require is required.
function byType(documents: Doc[], field: 'payloadtype' | 'declarationtype'): [string, Payload][] {
  const found = new Map<string, Payload>();
  for (const document of documents) {
    const type = document.payload?.[field];
    if (!type) continue;
    const part = members(document.payloadkeys || []);
    const known = found.get(type);
    if (!known)
      found.set(type, {
        ...part,
        title: document.title,
        description: document.description,
        notes: gone(document.payload?.supportedOS),
      });
    else {
      Object.assign(known.properties, part.properties);
      known.required = (known.required || []).filter((key: string) => part.required?.includes(key));
    }
  }
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1));
}

const when = (key: string, type: string, then: Schema): Schema => ({
  if: { properties: { [key]: { const: type } }, required: [key] },
  then,
});
const names = (types: string[], description: string | undefined): Schema => ({
  anyOf: [{ enum: types }, { type: 'string' }],
  description,
});
const body = ({ properties, required }: Schema): Schema => ({ properties, ...(required?.length && { required }) });

export function profile(documents: Doc[]): Schema {
  const one = (name: string) => {
    const found = documents.find(document => document.payload?.payloadtype === name);
    if (!found) throw new Error(`No ${name} in mdm/profiles`);
    return members(found.payloadkeys || []);
  };
  const top = one('TopLevel');
  const common = one('CommonPayloadKeys');
  const types = byType(
    documents.filter(d => !['TopLevel', 'CommonPayloadKeys'].includes(d.payload?.payloadtype ?? '')),
    'payloadtype',
  );
  common.properties.PayloadType = names(
    types.map(([type]) => type),
    common.properties.PayloadType?.description,
  );
  top.properties.PayloadContent = {
    ...top.properties.PayloadContent,
    type: 'array',
    items: {
      type: 'object',
      ...common,
      allOf: types.map(([type, keys]) =>
        when('PayloadType', type, {
          title: keys.title,
          description: keys.description,
          ...body(keys),
          ...(keys.notes.length && { deprecated: true }),
        }),
      ),
    },
  };
  return document({ title: '*.mobileconfig', ...top });
}

export function declarations(documents: Doc[]): Schema {
  const base = documents.find(document => document.payload?.declarationtype === 'any');
  if (!base) throw new Error('No declarationbase');
  const common = members(base.payloadkeys || []);
  const types = byType(
    documents.filter(d => d !== base),
    'declarationtype',
  );
  common.properties.Type = names(
    types.map(([type]) => type),
    common.properties.Type?.description,
  );
  return document({
    title: 'Declaration',
    ...common,
    allOf: types.map(([type, keys]) =>
      when('Type', type, {
        title: keys.title,
        description: keys.description,
        properties: { Payload: { type: 'object', ...body(keys) } },
      }),
    ),
  });
}

// A macro line of the manual, its dot gone, as text.
const macroText = (line: string) =>
  line
    // `Xr ssh 1` is ssh(1).
    .replace(/\bXr (\S+) (\d)/g, '$1($2)')
    // A bare `Nm` is the name of the program.
    .replace(/^Nm\b|\bNm\b/, 'launchd')
    // A macro name on its own is dropped, its arguments are the text.
    .replace(/(^| )(It|Sy|Li|Ar|Pa|Ev|Cm|Em|Va|Dv|Fl|Ic|Sx|Nm)(?= |$)/g, '')
    // Punctuation is its own argument.
    .replace(/ ([.,;:)])(?= |$)/g, '$1')
    .trim();

// Lines of mdoc as one line of plain text.
const roff = (text: string) =>
  text
    // The zero-width `\&`, the minus `\-` and font changes such as `\fB`.
    .replace(/\\&/g, '')
    .replace(/\\-/g, '-')
    .replace(/\\f[BIRP]/g, '')
    .split('\n')
    // Macros that only lay out the page.
    .filter(line => !/^\.(Pp|sp|Bd|Ed|Bl|El)\b/.test(line))
    .map(line => (line.startsWith('.') ? macroText(line.slice(1)) : line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

// `.It Sy Key <type>`
const LAUNCHD_ITEM = /^\.It Sy (\S+) <(.+)>\s*$/;

interface Item {
  key: string;
  type: string;
  lines: string[];
  children: Item[];
}

// The keys of the manual as a tree of { key, type, lines, children }.
function launchdItems(manual: string): Item[] {
  const root: Item[] = [];
  // The list each open `.Bl` adds to.
  const stack = [root];
  // The item the following lines describe.
  let last: Item | undefined;
  for (const line of manual.split('\n')) {
    const item = line.match(LAUNCHD_ITEM);
    if (item) {
      last = { key: item[1], type: item[2], lines: [], children: [] };
      (stack.at(-1) as Item[]).push(last);
    } else if (line.startsWith('.Bl')) stack.push(last ? last.children : root);
    else if (line.startsWith('.El')) {
      stack.pop();
      last = undefined;
    } else if (line.startsWith('.Sh ')) last = undefined;
    else last?.lines.push(line);
  }
  return root;
}

const scalar = (name: string): Schema => ({ type: { string: 'string', boolean: 'boolean', integer: 'integer' }[name] });

// The schema of a type as the manual words it; `dictionary` is that of the item's own dictionary.
function launchdType(type: string, dictionary: Schema): Schema {
  const single = type.match(/^(string|boolean|integer)$/);
  if (single) return scalar(single[1]);
  const list = type.match(/^array of (string|integer)s$/);
  if (list) return { type: 'array', items: scalar(list[1]) };
  const map = type.match(/^dictionary of (string|boolean|integer)s$/);
  if (map) return { type: 'object', additionalProperties: scalar(map[1]) };
  if (/^boolean or /.test(type)) return { anyOf: [{ type: 'boolean' }, dictionary] };
  if (/^dictionary of integers or array/.test(type)) return many(dictionary);
  if (/^dictionary of booleans or/.test(type))
    return { type: 'object', additionalProperties: { anyOf: [{ type: 'boolean' }, dictionary] } };
  if (/^dictionary of dictionaries/.test(type)) return { type: 'object', additionalProperties: many(dictionary) };
  if (/^dictionary/.test(type)) return dictionary;
  throw new Error(`Unknown launchd type: ${type}`);
}

const launchdProperties = (items: Item[]): Record<string, Schema> =>
  Object.fromEntries(items.map(item => [item.key, launchdProperty(item)]));

function launchdProperty({ type, lines, children }: Item): Schema {
  const dictionary = children.length ? { type: 'object', properties: launchdProperties(children) } : { type: 'object' };
  const schema = launchdType(type, dictionary);
  const description = roff(lines.join('\n'));
  return { ...schema, ...(description && { description }) };
}

// Two keys may share the list that follows the second one.
const SHARED_LISTS = [
  ['SoftResourceLimits', 'HardResourceLimits'],
  ['HardResourceLimits', 'SoftResourceLimits'],
];

// `.It Sy Key <type>` items, a nested list holding the members of the item above it.
export function launchd(manual: string): Schema {
  const root = launchdItems(manual);
  for (const [first, second] of SHARED_LISTS) {
    const a = root.find(item => item.key === first);
    const b = root.find(item => item.key === second);
    if (a && b && !a.children.length) a.children = b.children;
  }
  return document({ title: 'launchd.plist', required: ['Label'], properties: launchdProperties(root) });
}

// A commit of the `release` branch titled `Release-vX.Y`.
export interface Commit extends Release {
  sha: string;
  // When it was committed, in milliseconds.
  date: number;
}

// Upstream releases are commits on the `release` branch titled `Release-vX.Y`, newest first.
export async function releases(): Promise<Commit[]> {
  const commits = await github<{ sha: string; commit: { message: string; committer: { date: string } } }[]>(
    `${REPOSITORY}/commits?sha=release&per_page=100`,
  );
  const found = commits.flatMap(({ sha, commit }): Commit[] => {
    const version = commit.message.match(/^Release-(v\d+(?:\.\d+)+)/)?.[1];
    if (!version) return [];
    const date = Date.parse(commit.committer.date);
    return [{ version, prerelease: false, published: date, ref: sha, sha, date }];
  });
  if (!found.length) throw new Error(`No release commit in ${REPOSITORY}`);
  return found;
}

// The value of a YAML node with every alias replaced by a copy of what it names, as yq's `explode` does it. Apple's
// profiles describe recursive structures (an icon holds pages, pages hold icons) with aliases that refer back to an
// enclosing anchor. Reading in order, an alias to a finished anchor is a copy of its value; an alias inside the anchor
// it names is expanded once more, and a second one inside that is an empty collection. `<<` merge keys are not used
// upstream and not supported.
function expand(root: unknown, document: ReturnType<typeof parseDocument>): Doc {
  const finished = new Map<string, unknown>();
  const open = new Map<string, number>();
  // biome-ignore lint/suspicious/noExplicitAny: a YAML node is any of its kinds
  function value(node: any): unknown {
    if (isAlias(node)) {
      const target = node.resolve(document);
      const name = node.source;
      if (finished.has(name)) return structuredClone(finished.get(name));
      if ((open.get(name) ?? 0) >= 2) return isSeq(target) ? [] : {};
      return value(target);
    }
    const name: string | undefined = node?.anchor;
    if (name) open.set(name, (open.get(name) ?? 0) + 1);
    const result = content(node);
    if (name) {
      open.set(name, (open.get(name) as number) - 1);
      finished.set(name, result);
    }
    return result;
  }
  // biome-ignore lint/suspicious/noExplicitAny: as above
  function content(node: any): unknown {
    if (isSeq(node)) return node.items.map(value);
    if (!isMap(node)) return node?.value ?? null;
    return Object.fromEntries(
      node.items.map(pair => {
        // biome-ignore lint/suspicious/noExplicitAny: a key is a scalar
        const key = (pair.key as any).value;
        if (key === '<<') throw new Error('Merge keys are not supported');
        return [key, value(pair.value)];
      }),
    );
  }
  return value(root) as Doc;
}

// Every YAML file under `directory` of `files` (by path), aliases expanded, in the order of their paths.
export function documents(files: Map<string, string>, directory: string): Doc[] {
  return [...files.keys()]
    .filter(file => file.startsWith(`${directory}/`) && file.endsWith('.yaml'))
    .sort()
    .map(file => {
      const document = parseDocument(files.get(file) as string);
      if (document.errors.length) throw document.errors[0];
      return expand(document.contents, document);
    });
}

const generator = defineGenerator({
  app: 'apple',
  repository: REPOSITORY,
  async versions(since) {
    const all = await releases();
    const found = all.filter(release => release.date >= since);
    return found.length ? found : all.slice(0, 1);
  },
  async release(version) {
    const release = (await releases()).find(release => release.version === version);
    if (!release) throw new Error(`No release ${version} in ${REPOSITORY}`);
    return release;
  },
  sources: { launchd: LAUNCHD },
  async convert({ launchd: manual }, context) {
    const files = await context.tree(/^(mdm\/profiles|declarative\/declarations)\/.*\.yaml$/, { archive: 'tar.gz' });
    return {
      schemas: {
        mobileconfig: profile(documents(files, 'mdm/profiles')),
        declaration: declarations(documents(files, 'declarative/declarations')),
        launchd: launchd(manual),
      },
      details: { launchd: LAUNCHD },
    };
  },
  expect: ({ schemas: { mobileconfig, declaration, launchd } }) => {
    const payloads = mobileconfig.properties.PayloadContent.items.allOf.length;
    const declared = declaration.allOf.length;
    const jobs = Object.keys(launchd.properties).length;
    return [
      ...(payloads < 80 ? [`${payloads} payload types, fewer than 80`] : []),
      ...(declared < 30 ? [`${declared} declaration types, fewer than 30`] : []),
      ...(jobs < 40 ? [`${jobs} launchd keys, fewer than 40`] : []),
    ];
  },
  license: 'LICENSE.txt',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
