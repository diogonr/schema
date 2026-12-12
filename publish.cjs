// Without names it leaves out `goland`, `idea` and `zed`, which download a whole IDE or editor.
// `node publish.cjs build [APP…]` generates the schemas of every upstream release of the last month, pre-releases
// included, that has no `APP/VERSION` tag yet, into dist/APP/VERSION.
// `--rebuild` generates the versions the app folders hold again, whether they are tagged or not.
// `node publish.cjs tag [--push]` tags each one as a commit of its own holding only those files, and copies the newest
// stable one to the app's folder. A version generated differently moves its tag to a child commit.
// `node publish.cjs index` writes index.json and catalog.json; `verify [REV]` downloads what was indexed since REV.
// It runs nothing that was downloaded and needs no packages.
const { build, versions } = require('./lib/build.cjs');
const { tag, tagName, changes, holds, stamp } = require('./lib/tag.cjs');
const { writeIndex, verify } = require('./lib/site.cjs');

module.exports = { tag, tagName, versions, writeIndex, verify, changes, holds, stamp };
if (require.main === module) {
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
    console.error('Usage: node publish.cjs build [--rebuild] [APP…] | tag [--push] | index | verify [REV]');
    process.exitCode = 2;
  }
}
