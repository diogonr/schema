// The release lists generators share. Each lists releases newest first, as the generator orders them; the runner
// picks from it (see generator.ts).
import semver from 'semver';
import { github } from './schema.cjs';

export interface Release {
  version: string;
  prerelease: boolean;
  // When it was published, in milliseconds. A release without one is never recent, only a fallback.
  published?: number;
  // The upstream ref its sources are read at, when that is not the version.
  ref?: string;
}

interface GithubRelease {
  tag_name: string;
  name: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string;
}

// A tag such as `v1.2.3` as semver, or null for a tag that is no version.
export const semverOf = (tag: string) => semver.parse(tag.replace(/^(.*\/)?v?/, ''));

// Newest version first, by semver.
export const bySemver = (a: string, b: string): number => {
  const x = semverOf(a),
    y = semverOf(b);
  return x && y ? semver.rcompare(x, y) : 0;
};

export interface GithubReleasesOptions {
  // Whether a release is a pre-release. By default, what GitHub says.
  prerelease?: (release: GithubRelease) => boolean;
  // Which releases count at all, besides drafts, which never do.
  filter?: (release: GithubRelease) => boolean;
  // Newest first. By default, GitHub's order, which is by date.
  order?: (a: string, b: string) => number;
}

// The GitHub releases of a repository, read page by page until one reaches past `since`.
export function githubReleases(
  repository: string,
  { prerelease = r => r.prerelease, filter = () => true, order }: GithubReleasesOptions = {},
) {
  return async (since: number): Promise<Release[]> => {
    const found: Release[] = [];
    for (let page = 1; page <= 10; page++) {
      const batch: GithubRelease[] = await github(`${repository}/releases?per_page=100&page=${page}`);
      for (const release of batch)
        if (!release.draft && filter(release))
          found.push({
            version: release.tag_name,
            prerelease: prerelease(release),
            published: Date.parse(release.published_at),
          });
      if (batch.length < 100 || Date.parse(batch.at(-1)?.published_at ?? '') < since) break;
    }
    return order ? found.sort((a, b) => order(a.version, b.version)) : found;
  };
}
