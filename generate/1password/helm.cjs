// What the 1Password Helm chart and operator generators share. A chart that publishes no values.schema.json is
// described from its values.yaml: the comment above each key, and a type from its default. Needs mikefarah's `yq`.
const { execFileSync } = require('node:child_process');
const { github } = require('../../lib/schema.cjs');

const yaml = text => JSON.parse(execFileSync('yq', ['-o=json', '.'], { input: text, encoding: 'utf8' }) || 'null');

// Values Helm hands to Kubernetes as they are: their defaults are examples of a Kubernetes type, so only their
// container is typed. A resource quantity default of "125m" must not reject `cpu: 1`.
const PASSTHROUGH =
  /^(resources|\w*[sS]ecurityContext|affinity|tolerations|nodeSelector|\w*[aA]nnotations|\w*[lL]abels|\w*[pP]robes?|\w*[eE]nv(Vars|From)?|volumes|volumeMounts|imagePullSecrets|topologySpreadConstraints)$/;

// The comment lines right above each key of values.yaml, by path. helm-docs writes them as `# -- text`, and may name
// a type as `# -- (string) text`. Keys inside list items are not followed.
function comments(source) {
  const found = new Map();
  const stack = [];
  let lines = [];
  for (const line of source.split('\n')) {
    const comment = line.match(/^(\s*)#\s?(.*)$/);
    if (comment) {
      // A commented-out key or list item ends the text above it: it is an example, not documentation.
      if (/^\s*(- |[\w-]+:(\s|$))/.test(comment[2])) lines = [];
      else lines.push({ indent: comment[1].length, text: comment[2] });
      continue;
    }
    const key = line.match(/^(\s*)(- )?(['"]?)([^\s'"#:][^'"#:]*?)\3:(\s|$)/);
    if (!key) {
      if (!line.trim()) lines = [];
      continue;
    }
    const indent = key[1].length;
    while (stack.length && stack.at(-1).indent >= indent) stack.pop();
    // A list item, or a key inside one, has no path of its own.
    const inList = key[2] || stack.some(entry => entry.list);
    stack.push({ indent, key: key[4], list: Boolean(key[2]) });
    // Only comments at the key's own indentation describe it.
    const own = lines.filter(comment => comment.indent === indent).map(comment => comment.text);
    if (!inList && own.length) found.set(stack.map(entry => entry.key).join('\0'), own);
    lines = [];
  }
  return found;
}

// A comment as a description and an optional type: helm-docs markers are dropped, and so is a commented-out key that
// follows the text.
function described(lines = []) {
  let type;
  const text = [];
  for (const raw of lines) {
    if (/^@default\b/.test(raw.trim())) continue;
    let line = raw.replace(/^--\s?/, '');
    const hint = line.match(/^\((\w+)\)\s*/);
    if (hint) {
      type = hint[1];
      line = line.slice(hint[0].length);
    }
    text.push(line.trim());
  }
  return { description: text.join(' ').replace(/\s+/g, ' ').trim(), type };
}

const HINTS = { string: 'string', int: 'integer', bool: 'boolean', list: 'array', object: 'object', float: 'number' };

function typeOf(value) {
  if (value === null) return undefined;
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value === 'number' ? 'number' : typeof value;
}

// The schema of the value at `path`, its default `value`.
function node(value, path, docs) {
  const { description, type: hint } = described(docs.get(path.join('\0')));
  const type = HINTS[hint] || typeOf(value);
  const name = path.at(-1);
  const out = { ...(type && { type }) };
  if (type === 'object' && value && typeof value === 'object' && !Array.isArray(value) && !PASSTHROUGH.test(name)) {
    const keys = Object.keys(value);
    if (keys.length)
      out.properties = Object.fromEntries(keys.map(key => [key, node(value[key], [...path, key], docs)]));
  }
  if (description) out.description = description;
  // Scalars keep their default, a template string such as `{{ .Chart.AppVersion }}` included.
  if (value !== null && (typeof value !== 'object' || PASSTHROUGH.test(name))) out.default = value;
  return out;
}

// The values of a chart. Every object stays open: charts pass values on to templates and subcharts.
function values(source, title) {
  const tree = yaml(source) || {};
  const docs = comments(source);
  const root = node(tree, [], docs);
  return { $schema: 'http://json-schema.org/draft-07/schema#', title, type: 'object', properties: root.properties };
}

// A CustomResourceDefinition as the schema of a manifest of its kind: one branch per served version, `apiVersion` and
// `kind` fixed, `status` left to the controller.
function manifest(crd) {
  const { group, names, versions } = crd.spec;
  const branches = versions
    .filter(version => version.served !== false)
    .map(version => {
      const schema = structuredClone(version.schema.openAPIV3Schema);
      const properties = { ...schema.properties };
      properties.apiVersion = { ...properties.apiVersion, const: `${group}/${version.name}` };
      properties.kind = { ...properties.kind, const: names.kind };
      properties.metadata = {
        type: 'object',
        description: 'Standard Kubernetes object metadata.',
        properties: {
          name: { type: 'string' },
          namespace: { type: 'string' },
          labels: { type: 'object', additionalProperties: { type: 'string' } },
          annotations: { type: 'object', additionalProperties: { type: 'string' } },
        },
      };
      if (properties.status) {
        const { required, ...status } = properties.status;
        properties.status = { ...status, description: 'Written by the operator.' };
      }
      return { ...schema, properties, required: ['apiVersion', 'kind', ...(schema.required || [])] };
    });
  if (!branches.length) throw new Error(`No served version of ${names.kind}`);
  const head = { $schema: 'http://json-schema.org/draft-07/schema#', title: names.kind };
  return branches.length === 1 ? { ...head, ...branches[0] } : { ...head, oneOf: branches };
}

// Releases of a repository whose tags start with `prefix`, newest first: { version, tag, published }.
async function releases(repository, prefix) {
  const found = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await github(`${repository}/releases?per_page=100&page=${page}`);
    for (const release of batch)
      if (!release.draft && release.tag_name.startsWith(prefix))
        found.push({
          version: release.tag_name.slice(prefix.length),
          tag: release.tag_name,
          prerelease: release.prerelease,
          published: Date.parse(release.published_at),
        });
    if (batch.length < 100) break;
  }
  if (!found.length) throw new Error(`No ${prefix} release in ${repository}`);
  return found.sort((a, b) => b.published - a.published);
}
async function recent(repository, prefix, since) {
  const all = await releases(repository, prefix);
  const found = all.filter(release => release.published >= since);
  const stable = all.find(release => !release.prerelease) || all[0];
  return (found.length ? found : [stable]).map(({ version, prerelease }) => ({ version, prerelease }));
}

module.exports = { yaml, comments, values, manifest, releases, recent };
