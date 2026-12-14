// Brave's managed policies: those of the Chromium it is built on, and its own, defined the same way in brave-core.
import path from 'node:path';
import { cli, defineGenerator } from '../lib/generator.ts';
import { githubReleases } from '../lib/versions.ts';
import { convert, type Policy, parseYaml, templates } from './chromium.ts';

const REPOSITORY = 'brave/brave-core';
const OWN = 'components/policy/resources/templates/policy_definitions/BraveSoftware';

const generator = defineGenerator({
  app: 'brave',
  repository: REPOSITORY,
  // brave-core tags beta and nightly builds too, in the releases of brave-browser, whose names say which they are:
  // the flag is not reliable.
  versions: githubReleases('brave/brave-browser', {
    filter: release => release.tag_name !== 'tip',
    prerelease: release => !release.name?.startsWith('Release'),
  }),
  sources: { package: 'package.json' },
  async convert({ package: manifest }, context) {
    const chromium: string = JSON.parse(manifest).config.projects.chrome.tag;
    const files = (await context.listing(OWN)).filter(({ name }) => /^\w+\.yaml$/.test(name));
    const own = Object.fromEntries(
      await Promise.all(
        files.map(async ({ name }) => [
          path.basename(name, '.yaml'),
          parseYaml<Policy>(await context.download(context.raw(`${OWN}/${name}`))),
        ]),
      ),
    );
    const { policies, common } = await templates(chromium, context);
    return {
      schemas: { policies: convert({ ...policies, ...own }, common, 'Brave policies') },
      details: { chromium },
    };
  },
  expect: { policies: { keys: 300 } },
  source: ({ release }) => `https://github.com/${REPOSITORY}/tree/${release.version}/${OWN}`,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
