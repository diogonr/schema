// Grafana publishes no schema for grafana.ini or its provisioning files (only dashboards have one, elsewhere).
// conf/defaults.ini lists the settings; the provisioning structs say what is read from the YAML files.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, emit } = require('../../lib/emit.ts');
const { download, github } = require('../../lib/upstream.ts');
const { choose } = require('../../lib/versions.ts');
const { parse } = require('../../lib/source.ts');
const go = require('../../lib/go.ts');

const REPOSITORY = 'grafana/grafana';

// `${VAR}`, `$__env{VAR}`, `$__file{path}` and other expanders, which any value may use.
const EXPANSION = String.raw`\$(__\w+)?\{[^}]+\}`;
// What ini.v1 reads as a boolean. An empty value leaves the default.
const BOOLEAN = {
  type: ['boolean', 'string'],
  pattern: `^(|1|0|t|f|T|F|true|false|TRUE|FALSE|True|False|yes|no|YES|NO|Yes|No|y|n|on|off|ON|OFF|On|Off)$|${EXPANSION}`,
};
const INTEGER = { type: ['integer', 'string'], pattern: `^(-?[0-9]+)?$|${EXPANSION}` };
const SCALAR = { type: ['string', 'number', 'boolean'] };

// A whole number without a leading zero, which would be a file mode.
const WHOLE_NUMBER = /^(0|-?[1-9]\d*)$/;
// Keys that hold a ratio or a version.
const NOT_INTEGER_KEY = /rate|ratio|param|sampl|percent|factor|scale|threshold|version/i;
// A description that speaks of a duration (`30s`), a float or a decimal (`0.5`).
const NOT_INTEGER_TEXT = /\bduration\b|\b\d+(ms|s|m|h|d|w)\b|\bfloat|\bdecimal|\b0\.\d/i;

// Only `true`, `false` and whole numbers say what a key takes, and a number only where it cannot be a duration,
// a ratio or a file mode.
function type(key, value, description) {
  if (value === 'true' || value === 'false') return BOOLEAN;
  const integer = WHOLE_NUMBER.test(value) && !NOT_INTEGER_KEY.test(key) && !NOT_INTEGER_TEXT.test(description);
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
const isExample = (mark, key) => mark && (EXAMPLE.test(key) || /[A-Z]/.test(key));

function settingSchema(key, commented, raw, comment) {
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
function settings(text) {
  const sections = new Map([['DEFAULT', new Map()]]);
  let section = 'DEFAULT',
    comment = [];
  for (const line of text.split(/\r?\n/).map(line => line.trim())) {
    const header = line.match(SECTION_HEADER);
    const setting = line.match(SETTING);
    if (header) {
      section = header[1];
      if (!sections.has(section)) sections.set(section, new Map());
      comment = [];
    } else if (setting && !isExample(setting[1], setting[2])) {
      const [, commented, key, raw] = setting;
      const keys = sections.get(section);
      if (!keys.has(key)) keys.set(key, settingSchema(key, commented, raw, comment));
      comment = [];
    } else if (/^[#;]/.test(line)) {
      // Lines of only `#` are banners, and `#### Title ####` names what follows.
      if (!/^#{4,}/.test(line)) comment.push(line.replace(COMMENT_MARK, ''));
    } else comment = [];
  }
  return sections;
}

function ini(text) {
  const properties = {};
  for (const [name, keys] of settings(text)) {
    properties[name] = { type: 'object', properties: Object.fromEntries(keys), additionalProperties: SCALAR };
  }
  return {
    $schema: DIALECT,
    title: 'grafana.ini',
    type: 'object',
    properties,
    // Sections such as `auth.*` and `plugin.<id>` are named by the user. `DEFAULT` holds the keys above the first one.
    additionalProperties: { type: 'object', additionalProperties: SCALAR },
  };
}

// A key of the sample, possibly the first of a list item: `- name:`.
const SAMPLE_KEY = /^(?:- )?(\w+):/;
// The comment marks and indentation before a line of the sample.
const SAMPLE_MARGIN = /^[\s#]+/;

// The comments of a provisioning sample, such as `# <string> name of the data source`, by the key below them.
function comments(sample) {
  const found = new Map();
  let comment = [];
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
function fields(root, struct) {
  const type = go.types(root).get(struct)?.childForFieldName('type');
  if (type?.type !== 'struct_type') throw new Error(`No struct ${struct}`);
  return go
    .fields(type)
    .map(field => [go.tags(field.tag).yaml?.split(',')[0], field])
    .filter(([key, field]) => key && field.names.length === 1)
    .map(([key, field]) => [key, field.type.text]);
}

// How values.go reads each kind, environment variables expanded. Its strings also take numbers and booleans.
const VALUES = {
  StringValue: SCALAR,
  BoolValue: BOOLEAN,
  IntValue: INTEGER,
  Int64Value: INTEGER,
  JSONValue: { type: 'object' },
  StringMapValue: { type: 'object', additionalProperties: SCALAR },
  JSONSliceValue: { type: 'array', items: { type: 'object' } },
};
function object(root, struct, described) {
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
const document = (title, properties) => ({
  $schema: DIALECT,
  title,
  type: 'object',
  properties: { apiVersion: { ...INTEGER, description: 'Version of the file format: 1.' }, ...properties },
});
const list = items => ({ type: ['array', 'null'], items });

function datasources(root, sample) {
  const described = comments(sample);
  return document('Grafana data source provisioning', {
    prune: { type: 'boolean', description: 'Delete the provisioned data sources that are no longer in any file.' },
    datasources: list(object(root, 'upsertDataSourceFromConfigV1', described)),
    deleteDatasources: list(object(root, 'deleteDatasourceConfigV1', described)),
  });
}
function dashboards(root, sample) {
  return document('Grafana dashboard provisioning', { providers: list(object(root, 'configs', comments(sample))) });
}

// The inputs are the texts of conf/defaults.ini, the two types.go and the two sample.yaml.
async function convert(input) {
  return new Map([
    ['grafana', ini(input.ini)],
    ['datasources', datasources(await parse('go', input.datasourceTypes), input.datasourceSample)],
    ['dashboards', dashboards(await parse('go', input.dashboardTypes), input.dashboardSample)],
  ]);
}

const FILES = {
  ini: 'conf/defaults.ini',
  datasourceTypes: 'pkg/services/provisioning/datasources/types.go',
  datasourceSample: 'conf/provisioning/datasources/sample.yaml',
  dashboardTypes: 'pkg/services/provisioning/dashboards/types.go',
  dashboardSample: 'conf/provisioning/dashboards/sample.yaml',
};

// Releases, newest version first.
async function releases() {
  const found = [];
  for (let page = 1; page <= 2; page++)
    found.push(...(await github(`${REPOSITORY}/releases?per_page=100&page=${page}`)));
  return found
    .filter(release => !release.draft && semver.valid(release.tag_name.slice(1)))
    .map(release => ({
      version: release.tag_name,
      prerelease: release.prerelease || !!semver.prerelease(release.tag_name),
      published: Date.parse(release.published_at),
    }))
    .sort((a, b) => semver.rcompare(a.version, b.version));
}
async function recent(since) {
  const all = await releases();
  const found = all.filter(release => release.published >= since);
  const chosen = found.length ? found : all.filter(release => !release.prerelease).slice(0, 1);
  if (!chosen.length) throw new Error('No Grafana release');
  return chosen.map(({ version, prerelease }) => ({ version, prerelease }));
}

// Throws when the schemas are evidently incomplete; returns the counts.
function checkComplete(documents) {
  const { properties } = documents.get('grafana');
  const sections = Object.keys(properties).length;
  const keys = Object.values(properties).reduce((sum, section) => sum + Object.keys(section.properties).length, 0);
  // The fields of one item of a provisioning list.
  const fieldCount = (name, list) => Object.keys(documents.get(name).properties[list].items.properties).length;
  const counts = [fieldCount('datasources', 'datasources'), fieldCount('dashboards', 'providers')];
  const expected = [properties.server?.properties.http_port, properties['auth.generic_oauth']];
  if (sections < 80 || keys < 600 || !expected.every(Boolean) || counts[0] < 15 || counts[1] < 8)
    throw new Error(`Incomplete parse: ${sections} sections, ${keys} keys, ${counts} provisioning fields`);
  return { sections, keys, counts };
}

async function main(version, out = path.join(__dirname, '../../grafana/grafana')) {
  version ||= choose(await releases(), Number.POSITIVE_INFINITY, 'Grafana')[0].version;
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const input = Object.fromEntries(
    await Promise.all(Object.entries(FILES).map(async ([key, file]) => [key, await download(`${base}/${file}`)])),
  );
  const license = await download(`${base}/LICENSE`);
  const documents = await convert(input);
  const { sections, keys, counts } = checkComplete(documents);
  emit(out, { schemas: Object.fromEntries(documents), license, version, source: `${base}/conf/defaults.ini` });
  console.log(
    `grafana ${version}: ${sections} sections, ${keys} keys, ${counts[0]} data source and ${counts[1]} dashboard provider fields`,
  );
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
