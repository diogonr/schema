// A generator declares what is specific to its app: where its versions come from, which upstream files to read,
// how to convert them and how many keys a complete result has. The runner does the rest the same way for every app:
// it chooses versions, downloads and records the sources, checks the result and writes the release.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folder } from './catalog.ts';
import { emit, type Nesting, type Published, type Schema } from './emit.ts';
import { ROOT } from './repo.ts';
import {
  bytes,
  type Checkout,
  checkout,
  download,
  type Entry,
  github,
  type Include,
  listing,
  reset,
  save,
  type TreeOptions,
  tree,
} from './upstream.ts';
import { choose, type Release } from './versions.ts';

// What the generator may use while converting. Downloads through it are recorded in metadata.json.
export interface Context<R extends Release = Release> {
  app: string;
  release: R;
  // The ref sources are read at.
  ref: string;
  // The URL of a file of `repository` at `ref`.
  raw(file: string): string;
  download(url: string): Promise<string>;
  bytes(url: string): Promise<Buffer>;
  // For files too large to hold in memory.
  save(url: string, file: string): Promise<void>;
  github<T = unknown>(route: string): Promise<T>;
  // The files of `repository` that `include` accepts, by path, at the ref (see `tree` of upstream). For a source that
  // lives in another repository, give it and its ref.
  tree(include: Include, options?: TreeOptions & { repository?: string; ref?: string }): Promise<Map<string, string>>;
  // The entries of a directory of `repository` at the ref.
  listing(dir: string): Promise<Entry[]>;
  // A sparse checkout of `repository` at the ref into `work`, for many files of a big repository (see `checkout`).
  checkout(paths: string[]): Checkout;
  // An empty folder for this run's temporary files, removed when it ends.
  work: string;
}

export interface Output {
  schemas: Record<string, Schema>;
  // The format file of a schema, by schema (see lib/format.ts).
  formats?: Published['formats'];
  // Options of the nested view, by schema.
  nesting?: Record<string, Nesting>;
  // Schemas whose definitions keep the names the generator gave them.
  named?: string[];
  // Fields of metadata.json only this app has.
  details?: Record<string, unknown>;
  // The text of the upstream licence, when it is more than a file of the repository (`generator.license`): it wins.
  license?: string;
  // Whether the release is a pre-release, for metadata.json: written only when true.
  prerelease?: boolean;
  // What `convert` measured and the check reads, as the release's own sources decide: how many modules it found.
  counts?: Record<string, number>;
  // The schemas this release's sources promise. One of them missing fails the check, and a check function may hold
  // each to its own minimums. Which schemas a release has can depend on what its sources contain.
  promised?: string[];
  // Files outside the release's folder, by path, that are written once the check has passed: a generator's records.
  records?: Record<string, string>;
}

// What a complete schema has.
export interface Expectation {
  // At least this many keys in `properties`.
  keys?: number;
  // Keys that must be there. A list is a path through nested objects' `properties`, for a key whose name may hold a
  // dot itself, as an INI section's does.
  has?: (string | string[])[];
  // Where the keys are, as a JSON pointer: the root by default.
  at?: string;
  // At least this many keys in all, those of nested objects counted in place of the objects.
  total?: number;
  // The share of keys that must have a description.
  described?: number;
  // At least this many keys with a description.
  describedAtLeast?: number;
  // At most this many keys without one.
  undescribed?: number;
  // At least this many keys that are an enum.
  enums?: number;
  // The schema may be missing, as one an older release does not have.
  optional?: boolean;
}

// What a check function found missing, and the counts the log gives in place of a summary.
export interface Verdict {
  problems: string[];
  counts?: Record<string, number>;
}

export interface Generator<R extends Release = Release, S extends string = string> {
  // The app's name in lib/build.ts APPS.
  app: string;
  // `owner/name` on GitHub: source paths are files of it.
  repository?: string;
  // Releases, newest first.
  versions(since: number): Promise<R[]>;
  // The release of a version named on the command line or rebuilt. By default, the version itself, not a pre-release.
  release?(version: string): Promise<R>;
  // The ref the sources are read at. By default, the release's `ref`, else its version.
  ref?(release: R): string;
  // The files `convert` reads, by name: a path in `repository`, or a URL.
  sources: Record<S, string> | ((context: Context<R>) => Record<S, string>);
  convert(files: Record<S, string>, context: Context<R>): Output | Promise<Output>;
  // By schema name; or a check that lists what is missing, and may count what it found.
  expect: Record<string, Expectation> | ((output: Output) => string[] | Verdict);
  // The upstream licence, a path in `repository` or a URL.
  license?: string;
  // metadata.json `source`: the name of one of the sources, or a URL. By default, the repository's tree at the ref.
  source?: NoInfer<S> | ((context: Context<R>) => string);
}

// Gives a generator its types.
export const defineGenerator = <R extends Release, S extends string>(generator: Generator<R, S>) => generator;

const isUrl = (text: string) => /^https?:\/\//.test(text);

function context<R extends Release>(generator: Generator<R>, release: R, work: string): Context<R> {
  const ref = generator.ref?.(release) ?? release.ref ?? release.version;
  const raw = (file: string) => {
    if (isUrl(file)) return file;
    if (!generator.repository) throw new Error(`${generator.app}: ${file} is no URL, and there is no repository`);
    return `https://raw.githubusercontent.com/${generator.repository}/${ref}/${file}`;
  };
  const at = (repository: string | undefined) => {
    if (!repository) throw new Error(`${generator.app}: no repository`);
    return repository;
  };
  return {
    app: generator.app,
    release,
    ref,
    raw,
    download,
    bytes,
    save,
    github,
    tree: (include, { repository = generator.repository, ref: other = ref, ...options } = {}) =>
      tree(at(repository), other, include, options),
    listing: dir => listing(at(generator.repository), ref, dir),
    checkout: paths => checkout(at(generator.repository), ref, paths, work),
    work,
  };
}

// A JSON pointer into a schema.
function resolve(schema: Schema | undefined, pointer = ''): Schema | undefined {
  let node: unknown = schema;
  for (const part of pointer.split('/').slice(1)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    node = node && typeof node === 'object' ? (node as Schema)[key] : undefined;
  }
  return node && typeof node === 'object' ? (node as Schema) : undefined;
}

// The keys of a schema's `properties`, those of nested objects in place of the objects.
const leaves = (node: Schema): number =>
  Object.values<Schema>(node.properties ?? {}).reduce((sum, child) => sum + (child.properties ? leaves(child) : 1), 0);

// Whether `path` names a key of `properties`, each step but the last an object with `properties` of its own.
function holds(properties: Record<string, Schema> | undefined, [key, ...rest]: string[]): boolean {
  if (!properties || !Object.hasOwn(properties, key)) return false;
  return !rest.length || holds(properties[key]?.properties, rest);
}

// What is missing from `output`, and the counts of what is there.
export function check(expect: Generator['expect'], output: Output): Required<Verdict> {
  const problems: string[] = [];
  const counts: Record<string, number> = {};
  for (const name of output.promised ?? []) if (!output.schemas[name]) problems.push(`${name}: no schema`);
  if (typeof expect === 'function') {
    const verdict = expect(output);
    return Array.isArray(verdict)
      ? { problems: [...problems, ...verdict], counts }
      : { problems: [...problems, ...verdict.problems], counts: verdict.counts ?? counts };
  }
  for (const [name, wanted] of Object.entries(expect)) {
    const { keys = 1, has = [], at, described, optional } = wanted;
    const schema = output.schemas[name];
    if (!schema) {
      if (!optional && !output.promised?.includes(name)) problems.push(`${name}: no schema`);
      continue;
    }
    const node = resolve(schema, at);
    const properties = (node?.properties ?? {}) as Record<string, Schema>;
    const values = Object.values(properties);
    const count = {
      keys: values.length,
      described: values.filter(value => value?.description).length,
      enums: values.filter(value => value?.enum).length,
      total: node ? leaves(node) : 0,
    };
    counts[`${name} keys`] = count.keys;
    counts[`${name} described`] = count.described;
    if (count.keys < keys) problems.push(`${name}: ${count.keys} keys, fewer than ${keys}`);
    const missing = has.filter(key => !holds(properties, [key].flat()));
    if (missing.length) problems.push(`${name}: no ${missing.map(key => [key].flat().join(' → ')).join(', ')}`);
    if (wanted.total !== undefined && count.total < wanted.total)
      problems.push(`${name}: ${count.total} settings in all, fewer than ${wanted.total}`);
    if (described !== undefined && count.described < count.keys * described)
      problems.push(`${name}: ${count.described} of ${count.keys} keys described`);
    if (wanted.describedAtLeast !== undefined && count.described < wanted.describedAtLeast)
      problems.push(`${name}: ${count.described} keys described, fewer than ${wanted.describedAtLeast}`);
    if (wanted.undescribed !== undefined && count.keys - count.described > wanted.undescribed)
      problems.push(
        `${name}: ${count.keys - count.described} keys without a description, more than ${wanted.undescribed}`,
      );
    if (wanted.enums !== undefined && count.enums < wanted.enums)
      problems.push(`${name}: ${count.enums} enums, fewer than ${wanted.enums}`);
  }
  return { problems, counts };
}

// Writes the release of `version` to `out`: the schemas, the upstream licence and metadata.json.
export async function generate<R extends Release, S extends string>(
  generator: Generator<R, S>,
  version: string | R,
  out = path.join(ROOT, folder(generator.app)),
): Promise<void> {
  reset(generator.app);
  const release =
    typeof version !== 'string'
      ? version
      : ((await generator.release?.(version)) ?? ({ version, prerelease: false } as R));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `${generator.app}-`));
  try {
    const at = context(generator, release, work);
    const sources = typeof generator.sources === 'function' ? generator.sources(at) : generator.sources;
    const urls = Object.entries<string>(sources).map(([name, file]) => [name, at.raw(file)] as const);
    const files = Object.fromEntries(
      await Promise.all(urls.map(async ([name, url]) => [name, await download(url)] as const)),
    ) as Record<S, string>;
    const output = await generator.convert(files, at);
    const { problems, counts } = check(generator.expect, output);
    if (problems.length)
      throw new Error(`Incomplete ${generator.app} ${release.version} parse: ${problems.join('; ')}`);
    // Only a complete release leaves anything behind.
    for (const [file, text] of Object.entries(output.records ?? {})) fs.writeFileSync(file, text);
    const urlOf = new Map(urls);
    const source =
      typeof generator.source === 'function'
        ? generator.source(at)
        : generator.source
          ? urlOf.get(generator.source)
          : `https://github.com/${generator.repository}/tree/${at.ref}`;
    emit(out, {
      schemas: output.schemas,
      formats: output.formats,
      nesting: output.nesting,
      named: output.named,
      license: output.license ?? (generator.license ? await download(at.raw(generator.license)) : undefined),
      ...(output.prerelease && { prerelease: true }),
      version: release.version,
      source,
      ...output.details,
    });
    const summary = Object.entries(counts).map(([label, count]) => `${count} ${label}`);
    console.log([`${generator.app} ${release.version}`, ...(summary.length ? [summary.join(', ')] : [])].join(': '));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// `node generate/APP.ts [VERSION]`: that version, or the newest stable one, into the app's folder.
export async function cli<R extends Release, S extends string>(generator: Generator<R, S>, version?: string) {
  try {
    const first = () =>
      generator
        .versions(Number.POSITIVE_INFINITY)
        .then(list => choose(list, Number.POSITIVE_INFINITY, generator.app)[0]);
    await generate(generator, version || (await first()));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
