// Grafana publishes no schema for grafana.ini or its provisioning files (only dashboards have one, elsewhere).
// conf/defaults.ini lists the settings; the provisioning structs say what is read from the YAML files.
import type { Schema } from '../../lib/emit.ts';
import { cli, defineGenerator } from '../../lib/generator.ts';
import * as go from '../../lib/go.ts';
import { document } from '../../lib/shape.ts';
import { type Node, parse } from '../../lib/source.ts';
import { githubReleases, semverVersioning } from '../../lib/versions.ts';

// `${VAR}`, `$__env{VAR}`, `$__file{path}` and other expanders, which any value may use.
const EXPANSION = String.raw`\$(__\w+)?\{[^}]+\}`;
// What ini.v1 reads as a boolean. An empty value leaves the default.
const BOOLEAN: Schema = {
  type: ['boolean', 'string'],
  pattern: `^(|1|0|t|f|T|F|true|false|TRUE|FALSE|True|False|yes|no|YES|NO|Yes|No|y|n|on|off|ON|OFF|On|Off)$|${EXPANSION}`,
};
const INTEGER: Schema = { type: ['integer', 'string'], pattern: `^(-?[0-9]+)?$|${EXPANSION}` };
const SCALAR: Schema = { type: ['string', 'number', 'boolean'] };

// A whole number without a leading zero, which would be a file mode.
const WHOLE_NUMBER = /^(0|-?[1-9]\d*)$/;
// Keys that hold a ratio or a version.
const NOT_INTEGER_KEY = /rate|ratio|param|sampl|percent|factor|scale|threshold|version/i;
// A description that speaks of a duration (`30s`), a float or a decimal (`0.5`).
const NOT_INTEGER_TEXT = /\bduration\b|\b\d+(ms|s|m|h|d|w)\b|\bfloat|\bdecimal|\b0\.\d/i;

// Only `true`, `false` and whole numbers say what a key takes, and a number only where it cannot be a duration,
// a ratio or a file mode.
function type(key: string, value: string | undefined, description: string): Schema {
  if (value === 'true' || value === 'false') return BOOLEAN;
  const integer =
    value !== undefined &&
    WHOLE_NUMBER.test(value) &&
    !NOT_INTEGER_KEY.test(key) &&
    !NOT_INTEGER_TEXT.test(description);
  return integer ? INTEGER : SCALAR;
}

// Commented-out lines which only show the shape of a user's own keys.
const EXAMPLE = /^(example|mylabel|feature\d|foo$)/i;

// `[auth.github]`
const SECTION_HEADER = /^\[(.+)\]$/;
// `key = value`, possibly commented out (`;key = value`). Groups: the comment mark, the key and the value.
const SETTING = /^([#;] ?)?([a-z_A-Z][\w.-]*) *=\s*(.*)$/;
// A value in triple quotes, quotes or backticks: group 2 is what they hold.
const QUOTED_VALUE = /^("{3}|"|`)([\s\S]*)\1$/;
const COMMENT_MARK = /^[#;] ?/;

// A commented-out line that looks like a setting but is an example or prose.
const isExample = (mark: string | undefined, key: string) => mark && (EXAMPLE.test(key) || /[A-Z]/.test(key));

function settingSchema(key: string, commented: boolean, raw: string, comment: string[]): Schema {
  const value = raw.replace(QUOTED_VALUE, '$2');
  const description = comment.join('\n').trim();
  return {
    // A commented-out value is not the default, so it says nothing of the type either.
    ...type(key, commented ? undefined : value, description),
    ...(description && { description }),
    ...(!commented && { default: value }),
  };
}

// Section to key to schema.
function settings(text: string): Map<string, Map<string, Schema>> {
  const sections = new Map([['DEFAULT', new Map<string, Schema>()]]);
  let keys = sections.get('DEFAULT') as Map<string, Schema>;
  let comment: string[] = [];
  for (const line of text.split(/\r?\n/).map(line => line.trim())) {
    const header = line.match(SECTION_HEADER);
    const setting = line.match(SETTING);
    if (header) {
      if (!sections.has(header[1])) sections.set(header[1], new Map());
      keys = sections.get(header[1]) as Map<string, Schema>;
      comment = [];
    } else if (setting && !isExample(setting[1], setting[2])) {
      const [, commented, key, raw] = setting;
      if (!keys.has(key)) keys.set(key, settingSchema(key, !!commented, raw, comment));
      comment = [];
    } else if (/^[#;]/.test(line)) {
      // Lines of only `#` are banners, and `#### Title ####` names what follows.
      if (!/^#{4,}/.test(line)) comment.push(line.replace(COMMENT_MARK, ''));
    } else comment = [];
  }
  return sections;
}

function ini(text: string): Schema {
  const properties: Record<string, Schema> = {};
  for (const [name, keys] of settings(text))
    properties[name] = { type: 'object', properties: Object.fromEntries(keys), additionalProperties: SCALAR };
  return document({
    title: 'grafana.ini',
    properties,
    // Sections such as `auth.*` and `plugin.<id>` are named by the user. `DEFAULT` holds the keys above the first one.
    additionalProperties: { type: 'object', additionalProperties: SCALAR },
  });
}

// A key of the sample, possibly the first of a list item: `- name:`.
const SAMPLE_KEY = /^(?:- )?(\w+):/;
// The comment marks and indentation before a line of the sample.
const SAMPLE_MARGIN = /^[\s#]+/;

// The comments of a provisioning sample, such as `# <string> name of the data source`, by the key below them.
function comments(sample: string): Map<string, string> {
  const found = new Map<string, string>();
  let comment: string[] = [];
  // The whole file is commented out, so the markers go first.
  for (const line of sample.split(/\r?\n/).map(line => line.replace(SAMPLE_MARGIN, ''))) {
    const key = line.match(SAMPLE_KEY);
    // `<type>` starts a comment, and the lines that are no key continue it.
    if (line.startsWith('<')) comment = [line];
    else if (!key && line && comment.length) comment.push(line);
    else {
      if (key && comment.length && !found.has(key[1])) found.set(key[1], comment.join(' '));
      comment = [];
    }
  }
  return found;
}

// The keys of a Go struct, by their `yaml` tags: [key, Go type], such as ['name', 'values.StringValue'].
function fields(root: Node, struct: string): [string, string][] {
  const type = go.types(root).get(struct)?.childForFieldName('type');
  if (type?.type !== 'struct_type') throw new Error(`No struct ${struct}`);
  return go.fields(type).flatMap(field => {
    const key = go.tags(field.tag).yaml?.split(',')[0];
    return key && field.names.length === 1 ? [[key, field.type.text] as [string, string]] : [];
  });
}

// How values.go reads each kind, environment variables expanded. Its strings also take numbers and booleans.
const VALUES: Record<string, Schema> = {
  StringValue: SCALAR,
  BoolValue: BOOLEAN,
  IntValue: INTEGER,
  Int64Value: INTEGER,
  JSONValue: { type: 'object' },
  StringMapValue: { type: 'object', additionalProperties: SCALAR },
  JSONSliceValue: { type: 'array', items: { type: 'object' } },
};

// The object a Go struct reads, described by the comments of the sample.
function object(root: Node, struct: string, described: Map<string, string>): Schema {
  return {
    type: 'object',
    properties: Object.fromEntries(
      fields(root, struct).map(([key, kind]) => {
        const schema = VALUES[kind.replace(/^values\./, '')];
        if (!schema) throw new Error(`Unknown type of ${struct}.${key}: ${kind}`);
        const description = described.get(key);
        return [key, { ...schema, ...(description && { description }) }];
      }),
    ),
  };
}

// The current format only: files without `apiVersion` have the old one.
const provisioning = (title: string, properties: Record<string, Schema>): Schema =>
  document({
    title,
    properties: { apiVersion: { ...INTEGER, description: 'Version of the file format: 1.' }, ...properties },
  });
const list = (items: Schema): Schema => ({ type: ['array', 'null'], items });

function datasources(root: Node, sample: string): Schema {
  const described = comments(sample);
  return provisioning('Grafana data source provisioning', {
    prune: { type: 'boolean', description: 'Delete the provisioned data sources that are no longer in any file.' },
    datasources: list(object(root, 'upsertDataSourceFromConfigV1', described)),
    deleteDatasources: list(object(root, 'deleteDatasourceConfigV1', described)),
  });
}

function dashboards(root: Node, sample: string): Schema {
  return provisioning('Grafana dashboard provisioning', {
    providers: list(object(root, 'configs', comments(sample))),
  });
}

const FILES = {
  ini: 'conf/defaults.ini',
  datasourceTypes: 'pkg/services/provisioning/datasources/types.go',
  datasourceSample: 'conf/provisioning/datasources/sample.yaml',
  dashboardTypes: 'pkg/services/provisioning/dashboards/types.go',
  dashboardSample: 'conf/provisioning/dashboards/sample.yaml',
};

// The inputs are the texts of conf/defaults.ini, the two types.go and the two sample.yaml.
export async function convert(input: Record<keyof typeof FILES, string>): Promise<Record<string, Schema>> {
  return {
    grafana: ini(input.ini),
    datasources: datasources(await parse('go', input.datasourceTypes), input.datasourceSample),
    dashboards: dashboards(await parse('go', input.dashboardTypes), input.dashboardSample),
  };
}

const generator = defineGenerator({
  app: 'grafana',
  repository: 'grafana/grafana',
  versions: githubReleases('grafana/grafana', { versioning: semverVersioning, pages: 2 }),
  sources: FILES,
  convert: async files => ({ schemas: await convert(files) }),
  expect: {
    grafana: { keys: 80, total: 600, has: [['server', 'http_port'], 'auth.generic_oauth'] },
    // The fields of one item of a provisioning list.
    datasources: { at: '/properties/datasources/items', keys: 15 },
    dashboards: { at: '/properties/providers/items', keys: 8 },
  },
  license: 'LICENSE',
  source: 'ini',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
