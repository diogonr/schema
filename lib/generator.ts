// A generator declares what is specific to its app: where its versions come from, which upstream files to read,
// how to convert them and how many keys a complete result has. The runner does the rest the same way for every app:
// it chooses versions, downloads and records the sources, checks the result and writes the release.
import path from 'node:path';
import { folder } from './catalog.cjs';
import { download, emit, github, reset } from './schema.cjs';
import type { Release } from './versions.ts';

export type { Release };

// A JSON schema, as generators build it.
export interface Schema {
  [keyword: string]: unknown;
}

// What the generator may use while converting. Downloads through it are recorded in metadata.json.
export interface Context<R extends Release = Release> {
  app: string;
  release: R;
  // The ref sources are read at.
  ref: string;
  // The URL of a file of `repository` at `ref`.
  raw(file: string): string;
  download(url: string): Promise<string>;
  github(route: string): Promise<unknown>;
}

export interface Output {
  schemas: Record<string, Schema>;
  // The format file of a schema, by schema (see lib/format.cjs).
  formats?: Record<string, Schema>;
  // Options of the nested view, by schema.
  nesting?: Record<string, unknown>;
  // Schemas whose definitions keep the names the generator gave them.
  named?: string[];
  // Fields of metadata.json only this app has.
  details?: Record<string, unknown>;
}

// What a complete schema has.
export interface Expectation {
  // At least this many keys in `properties`.
  keys?: number;
  // Keys that must be there.
  has?: string[];
  // Where the keys are, as a JSON pointer: the root by default.
  at?: string;
  // The share of keys that must have a description.
  described?: number;
  // The schema may be missing, as one an older release does not have.
  optional?: boolean;
}

export interface Generator<R extends Release = Release, S extends string = string> {
  // The app's name in lib/build.cjs APPS.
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
  // By schema name; or a check that lists what is missing.
  expect: Record<string, Expectation> | ((output: Output) => string[]);
  // The upstream licence, a path in `repository` or a URL.
  license?: string;
  // metadata.json `source`: the name of one of the sources, or a URL. By default, the repository's tree at the ref.
  source?: NoInfer<S> | ((context: Context<R>) => string);
}

// Gives a generator its types.
export const defineGenerator = <R extends Release, S extends string>(generator: Generator<R, S>) => generator;

// The releases to build: those published since `since`, else the first stable one. A version listed twice, as in two
// channels, keeps its stable entry.
export async function choose<R extends Release>(generator: Generator<R>, since: number): Promise<R[]> {
  const all = await generator.versions(since);
  const recent = all.filter(release => release.published !== undefined && release.published >= since);
  if (!recent.length) {
    const stable = all.find(release => !release.prerelease);
    if (!stable) throw new Error(`No ${generator.app} release`);
    return [stable];
  }
  const unique = new Map<string, R>();
  for (const release of recent)
    if (!unique.has(release.version) || !release.prerelease) unique.set(release.version, release);
  return [...unique.values()];
}

const isUrl = (text: string) => /^https?:\/\//.test(text);

function context<R extends Release>(generator: Generator<R>, release: R): Context<R> {
  const ref = generator.ref?.(release) ?? release.ref ?? release.version;
  const raw = (file: string) => {
    if (isUrl(file)) return file;
    if (!generator.repository) throw new Error(`${generator.app}: ${file} is no URL, and there is no repository`);
    return `https://raw.githubusercontent.com/${generator.repository}/${ref}/${file}`;
  };
  return { app: generator.app, release, ref, raw, download, github };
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

interface Count {
  name: string;
  keys: number;
  described: number;
}

// What is missing from `output`, and the counts of what is there.
export function check(expect: Generator['expect'], output: Output): { problems: string[]; counts: Count[] } {
  if (typeof expect === 'function') return { problems: expect(output), counts: [] };
  const problems: string[] = [];
  const counts: Count[] = [];
  for (const [name, { keys = 1, has = [], at, described, optional }] of Object.entries(expect)) {
    const schema = output.schemas[name];
    if (!schema) {
      if (!optional) problems.push(`${name}: no schema`);
      continue;
    }
    const properties = (resolve(schema, at)?.properties ?? {}) as Record<string, Schema>;
    const values = Object.values(properties);
    const count = { name, keys: values.length, described: values.filter(value => value?.description).length };
    counts.push(count);
    if (count.keys < keys) problems.push(`${name}: ${count.keys} keys, fewer than ${keys}`);
    const missing = has.filter(key => !Object.hasOwn(properties, key));
    if (missing.length) problems.push(`${name}: no ${missing.join(', ')}`);
    if (described !== undefined && count.described < count.keys * described)
      problems.push(`${name}: ${count.described} of ${count.keys} keys described`);
  }
  return { problems, counts };
}

const ROOT = path.join(import.meta.dirname, '..');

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
  const at = context(generator, release);
  const sources = typeof generator.sources === 'function' ? generator.sources(at) : generator.sources;
  const urls = Object.entries<string>(sources).map(([name, file]) => [name, at.raw(file)] as const);
  const files = Object.fromEntries(
    await Promise.all(urls.map(async ([name, url]) => [name, await download(url)] as const)),
  ) as Record<S, string>;
  const output = await generator.convert(files, at);
  const { problems, counts } = check(generator.expect, output);
  if (problems.length) throw new Error(`Incomplete ${generator.app} ${release.version} parse: ${problems.join('; ')}`);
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
    ...(generator.license && { license: await download(at.raw(generator.license)) }),
    version: release.version,
    source,
    ...output.details,
  });
  const summary = counts.map(({ name, keys, described }) => `${name} ${keys} keys (${described} described)`);
  console.log(`${generator.app} ${release.version}: ${summary.join(', ') || 'done'}`);
}

// `node generate/APP.ts [VERSION]`: that version, or the newest stable one, into the app's folder.
export async function cli<R extends Release, S extends string>(generator: Generator<R, S>, version?: string) {
  try {
    await generate(generator, version || (await choose(generator, Number.POSITIVE_INFINITY))[0]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
