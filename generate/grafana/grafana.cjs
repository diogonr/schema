// Grafana publishes no schema for grafana.ini or its provisioning files (only dashboards have one, elsewhere).
// conf/defaults.ini lists the settings; the provisioning structs say what is read from the YAML files.
const path = require('node:path');
const fs = require('node:fs');
const semver = require('semver');
const { DIALECT, download, github, write, metadata } = require('../../lib/schema.cjs');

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

// Only `true`, `false` and whole numbers say what a key takes, and a number only where it cannot be a duration,
// a ratio or a file mode.
function type(key, value, description) {
  if (value === 'true' || value === 'false') return BOOLEAN;
  if (
    /^(0|-?[1-9]\d*)$/.test(value) &&
    !/rate|ratio|param|sampl|percent|factor|scale|threshold|version/i.test(key) &&
    !/\bduration\b|\b\d+(ms|s|m|h|d|w)\b|\bfloat|\bdecimal|\b0\.\d/i.test(description)
  )
    return INTEGER;
  return SCALAR;
}

// Commented-out lines which only show the shape of a user's own keys.
const EXAMPLE = /^(example|mylabel|feature\d|foo$)/i;

function settings(text) {
  const sections = new Map([['DEFAULT', new Map()]]);
  let section = 'DEFAULT',
    comment = [];
  for (const line of text.split(/\r?\n/).map(line => line.trim())) {
    const header = line.match(/^\[(.+)\]$/);
    const setting = line.match(/^([#;] ?)?([a-z_A-Z][\w.-]*) *=\s*(.*)$/);
    if (header) {
      section = header[1];
      if (!sections.has(section)) sections.set(section, new Map());
      comment = [];
    } else if (setting && !(setting[1] && (EXAMPLE.test(setting[2]) || /[A-Z]/.test(setting[2])))) {
      const [, commented, key, raw] = setting;
      const value = raw.replace(/^("""|"|`)([\s\S]*)\1$/, '$2');
      const description = comment.join('\n').trim();
      if (!sections.get(section).has(key)) {
        sections.get(section).set(key, {
          ...type(key, commented ? undefined : value, description),
          ...(description && { description }),
          ...(!commented && { default: value }),
        });
      }
      comment = [];
    } else if (/^[#;]/.test(line)) {
      // Lines of only `#` are banners, and `#### Title ####` names what follows.
      if (!/^#{4,}/.test(line)) comment.push(line.replace(/^[#;] ?/, ''));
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

// The comments of a provisioning sample, such as `# <string> name of the data source`, by the key below them.
function comments(sample) {
  const found = new Map();
  let comment = [];
  // The whole file is commented out, so the markers go first.
  for (const line of sample.split(/\r?\n/).map(line => line.replace(/^[\s#]+/, ''))) {
    const key = line.match(/^(?:- )?(\w+):/);
    if (line.startsWith('<')) comment = [line];
    else if (!key && line && comment.length) comment.push(line);
    else {
      if (key && comment.length && !found.has(key[1])) found.set(key[1], comment.join(' '));
      comment = [];
    }
  }
  return found;
}

// The keys of a Go struct, by their `yaml` tags.
function fields(source, struct) {
  const body = source.match(new RegExp(`^type ${struct} struct \\{\\n([\\s\\S]*?)^\\}`, 'm'))?.[1];
  if (!body) throw new Error(`No struct ${struct}`);
  return [...body.matchAll(/^\s+\w+\s+(\S+)\s+`[^`]*yaml:"([^",]+)[^`]*`/gm)].map(([, kind, key]) => [key, kind]);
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
function object(source, struct, described) {
  return {
    type: 'object',
    properties: Object.fromEntries(
      fields(source, struct).map(([key, kind]) => {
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

function datasources(source, sample) {
  const described = comments(sample);
  return document('Grafana data source provisioning', {
    prune: { type: 'boolean', description: 'Delete the provisioned data sources that are no longer in any file.' },
    datasources: list(object(source, 'upsertDataSourceFromConfigV1', described)),
    deleteDatasources: list(object(source, 'deleteDatasourceConfigV1', described)),
  });
}
function dashboards(source, sample) {
  return document('Grafana dashboard provisioning', { providers: list(object(source, 'configs', comments(sample))) });
}

// The inputs are the texts of conf/defaults.ini, the two types.go and the two sample.yaml.
function convert(input) {
  return new Map([
    ['grafana', ini(input.ini)],
    ['datasources', datasources(input.datasourceTypes, input.datasourceSample)],
    ['dashboards', dashboards(input.dashboardTypes, input.dashboardSample)],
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

async function main(version, out = path.join(__dirname, '../../grafana/grafana')) {
  version ||= (await releases()).find(release => !release.prerelease)?.version;
  if (!version) throw new Error('No Grafana release');
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const input = Object.fromEntries(
    await Promise.all(Object.entries(FILES).map(async ([key, file]) => [key, await download(`${base}/${file}`)])),
  );
  const license = await download(`${base}/LICENSE`);
  const documents = convert(input);
  const { properties } = documents.get('grafana');
  const sections = Object.keys(properties).length;
  const keys = Object.values(properties).reduce((sum, section) => sum + Object.keys(section.properties).length, 0);
  const counts = ['datasources', 'dashboards'].map(
    name =>
      Object.keys(documents.get(name).properties[name === 'datasources' ? name : 'providers'].items.properties).length,
  );
  if (
    sections < 80 ||
    keys < 600 ||
    !properties.server?.properties.http_port ||
    !properties['auth.generic_oauth'] ||
    counts[0] < 15 ||
    counts[1] < 8
  ) {
    throw new Error(`Incomplete parse: ${sections} sections, ${keys} keys, ${counts} provisioning fields`);
  }
  fs.rmSync(out, { recursive: true, force: true });
  const files = [...documents].flatMap(([name, schema]) => write(out, name, new Map([[name, schema]])));
  fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), license);
  metadata(out, { version, source: `${base}/conf/defaults.ini`, files });
  console.log(
    `grafana ${version}: ${sections} sections, ${keys} keys, ${counts[0]} data source and ${counts[1]} dashboard provider fields`,
  );
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
