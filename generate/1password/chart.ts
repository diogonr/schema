// The generator of a 1Password Helm chart that publishes no values.schema.json, from its values.yaml at a release tag.
import { defineGenerator } from '../../lib/generator.ts';
import { tagged } from '../../lib/versions.ts';
import { values } from './helm.ts';

interface Chart {
  app: string;
  repository: string;
  directory: string;
  // What the chart's tags start with, as `op-scim-bridge-`.
  prefix: string;
  title: string;
}

export const chart = ({ app, repository, directory, prefix, title }: Chart) =>
  defineGenerator({
    app,
    repository,
    ...tagged(repository, prefix),
    sources: { values: `${directory}/values.yaml` },
    async convert({ values: source }, { raw, download }) {
      // A chart that starts publishing its own schema is dropped here.
      const own = await download(raw(`${directory}/values.schema.json`)).then(
        () => true,
        () => false,
      );
      if (own) throw new Error(`${repository} ${directory} publishes values.schema.json`);
      return { schemas: { values: values(source, `${title} Helm chart values`) } };
    },
    expect: { values: {} },
    license: 'LICENSE',
    source: ({ ref }) => `https://github.com/${repository}/tree/${ref}/${directory}`,
  });
