// Without names it leaves out `goland`, `idea` and `zed`, which download a whole IDE or editor.
// `node publish.ts build [APP…]` generates the schemas of every upstream release of the last month, pre-releases
// included, that has no `APP/VERSION` tag yet, into dist/APP/VERSION.
// `--rebuild` generates the versions the app folders hold again, whether they are tagged or not.
// `node publish.ts tag [--push]` tags each one as a commit of its own holding only those files, and copies the newest
// stable one to the app's folder. A version generated differently moves its tag to a child commit.
// `node publish.ts index` writes index.json and catalog.json; `verify [REV]` downloads what was indexed since REV.
// It runs nothing that was downloaded and needs no packages.
import { build, versions } from './lib/build.ts';
import { verify, writeIndex } from './lib/site.ts';
import { changes, holds, stamp, tag, tagName } from './lib/tag.ts';

export { changes, holds, stamp, tag, tagName, verify, versions, writeIndex };

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'build')
    build(
      rest.filter(arg => arg !== '--rebuild'),
      { rebuild: rest.includes('--rebuild') },
    );
  else if (command === 'index') writeIndex();
  else if (command === 'verify') verify(rest[0]);
  else if (command === 'tag') tag({ push: rest.includes('--push') });
  else {
    console.error('Usage: node publish.ts build [--rebuild] [APP…] | tag [--push] | index | verify [REV]');
    process.exitCode = 2;
  }
}
