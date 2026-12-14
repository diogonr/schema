// The release lists generators share. Each lists releases newest first, as the generator orders them; the runner picks
// from it with `choose`.
import semver from 'semver';
import { github } from './upstream.ts';

export interface Release {
  version: string;
  prerelease: boolean;
  // When it was published, in milliseconds. A release without one is never recent, only a fallback.
  published?: number;
  // The upstream ref its sources are read at, when that is not the version.
  ref?: string;
}

// How an upstream numbers its releases. `parse` turns a tag into what `compare` orders, or undefined for a tag that
// is no release (`nightly`, `stable`): such tags are left out.
export interface Versioning<K = unknown> {
  parse(tag: string): K | undefined;
  // Whether the tag says it is a pre-release, whatever the host says.
  prerelease(key: K): boolean;
  // Newest first.
  compare(a: K, b: K): number;
}

// `v1.2.3`, `common/v1.2.3` or `1.2.3-rc.1`.
export const semverVersioning: Versioning<semver.SemVer> = {
  parse: tag => semver.parse(tag.replace(/^(.*\/)?v?/, '')) ?? undefined,
  prerelease: key => key.prerelease.length > 0,
  compare: semver.rcompare,
};

// Plain numbers, `3.5` before `3.10`: for versions that are no semver and carry no pre-release mark.
export const numeric: Versioning<string> = {
  parse: tag => (/\d/.test(tag) ? tag : undefined),
  prerelease: () => false,
  compare: (a, b) => b.localeCompare(a, undefined, { numeric: true }),
};

// The tags that name a release, newest first.
export function ordered<K>(tags: string[], versioning: Versioning<K>): { tag: string; key: K }[] {
  const keyed = tags.flatMap(tag => {
    const key = versioning.parse(tag);
    return key === undefined ? [] : [{ tag, key }];
  });
  return keyed.sort((a, b) => versioning.compare(a.key, b.key));
}

interface GithubRelease {
  tag_name: string;
  name: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string;
}

export interface GithubReleasesOptions {
  // Orders the releases and drops those whose tag is no version. A tag with a pre-release part is one, whatever
  // GitHub says. By default, GitHub's order, which is by date.
  versioning?: Versioning;
  // Whether a release is a pre-release, when GitHub's flag is not reliable. Replaces the flag.
  prerelease?: (release: GithubRelease) => boolean;
  // Which releases count at all, besides drafts, which never do.
  filter?: (release: GithubRelease) => boolean;
  // Pages of 100 to read at most, fewer when one reaches past `since`.
  pages?: number;
  // Read on past `since` until a page has a stable release, for a repository whose releases are mostly other things
  // (its charts, its tools), so that a list always has a stable one to fall back to.
  untilStable?: boolean;
  // When no release was published since `since`, the newest tag stands for one: a repository that releases rarely, or
  // whose releases are tags only.
  newestTag?: NewestTagOptions;
}

// The GitHub releases of a repository, read page by page until one reaches past `since`.
export function githubReleases(
  repository: string,
  {
    versioning,
    prerelease,
    filter = () => true,
    pages = 10,
    untilStable = false,
    newestTag: tagged,
  }: GithubReleasesOptions = {},
) {
  return async (since: number): Promise<Release[]> => {
    const found: { release: Release; key?: unknown }[] = [];
    for (let page = 1; page <= pages; page++) {
      const batch = await github<GithubRelease[]>(`${repository}/releases?per_page=100&page=${page}`);
      for (const item of batch) {
        if (item.draft || !filter(item)) continue;
        const key = versioning?.parse(item.tag_name);
        if (versioning && key === undefined) continue;
        found.push({
          key,
          release: {
            version: item.tag_name,
            prerelease: prerelease ? prerelease(item) : item.prerelease || (!!versioning && versioning.prerelease(key)),
            published: Date.parse(item.published_at),
          },
        });
      }
      if (batch.length < 100) break;
      if (
        untilStable
          ? found.some(({ release }) => !release.prerelease)
          : Date.parse(batch.at(-1)?.published_at ?? '') < since
      )
        break;
    }
    if (versioning) found.sort((a, b) => versioning.compare(a.key, b.key));
    const list = found.map(({ release }) => release);
    if (tagged && !list.some(release => (release.published ?? 0) >= since))
      return [{ version: await newestTag(repository, tagged), prerelease: false }];
    return list;
  };
}

export interface TagsOptions<K> {
  // When a tag was made, in milliseconds. By default, the date of the commit it points at.
  datedBy?: (tag: string) => Promise<number>;
  // How many tags older than `since` end the search: an old line gets patch releases after a newer one starts, so a
  // single old tag need not be the end.
  stale?: number;
  // Whether a tag is a pre-release, when its versioning does not say.
  prerelease?: (tag: string, key: K) => boolean;
}

// The tags of a repository that name releases, for a repository that publishes no GitHub releases. Newest first,
// those since `since` dated, so that `choose` finds them; the rest come after, undated, as fallbacks.
export function tags<K>(repository: string, versioning: Versioning<K>, options: TagsOptions<K> = {}) {
  const { stale = 1, prerelease = (_: string, key: K) => versioning.prerelease(key) } = options;
  const dated =
    options.datedBy ??
    (async (tag: string) =>
      Date.parse(
        (await github<{ commit: { committer: { date: string } } }>(`${repository}/commits/${tag}`)).commit.committer
          .date,
      ));
  return async (since: number): Promise<Release[]> => {
    const all = ordered(
      (await github<{ name: string }[]>(`${repository}/tags?per_page=100`)).map(tag => tag.name),
      versioning,
    );
    if (!all.length) throw new Error(`No release tag in ${repository}`);
    const found: Release[] = [];
    let old = 0;
    for (const { tag, key } of all) {
      const release: Release = { version: tag, prerelease: prerelease(tag, key) };
      found.push(release);
      if (old >= stale) continue;
      release.published = await dated(tag);
      if (release.published < since) old++;
    }
    return found;
  };
}

export interface NewestTagOptions {
  // What the tag starts with.
  prefix?: string;
  prerelease?: boolean;
}

// The newest tag of a repository that starts with `prefix`, pre-releases only on request.
export async function newestTag(
  repository: string,
  { prefix = 'v', prerelease = false }: NewestTagOptions = {},
): Promise<string> {
  const names = (await github<{ name: string }[]>(`${repository}/tags?per_page=100`))
    .map(tag => tag.name)
    .filter(name => name.startsWith(prefix));
  const found = ordered(names, semverVersioning).filter(({ key }) => prerelease || !semverVersioning.prerelease(key));
  if (!found.length) throw new Error(`No release tag in ${repository}`);
  return found[0].tag;
}

// The releases to build: those published since `since`, else the first stable one, of a list newest first. A version
// listed twice, as in two channels, keeps its stable entry.
export function choose<R extends Release>(list: R[], since: number, app: string): R[] {
  const recent = list.filter(release => release.published !== undefined && release.published >= since);
  if (!recent.length) {
    const stable = list.find(release => !release.prerelease);
    if (!stable) throw new Error(`No ${app} release`);
    return [stable];
  }
  const unique = new Map<string, R>();
  for (const release of recent)
    if (!unique.has(release.version) || !release.prerelease) unique.set(release.version, release);
  return [...unique.values()];
}

// The releases of a repository that publishes several things, told apart by the start of their tag, as a generator's
// `versions` and `release`. The version is the tag without it, and the sources are read at the tag. Newest first by
// date, as a late patch of an old line is no newer than the line.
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
