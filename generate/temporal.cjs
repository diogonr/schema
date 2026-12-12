// Temporal publishes no schema. common/dynamicconfig/constants.go declares the server's dynamic config settings.
const path = require('node:path');
const fs = require('node:fs');
const semver = require('semver');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'temporalio/temporal';

// Comments and literals are matched together, so that neither is read inside the other.
const LITERAL = /"(?:\\.|[^"\\\n])*"|`[^`]*`|'(?:\\.|[^'\\\n])*'/.source;
// A comment that deprecates a setting stays, as a marker in front of it.
const uncomment = source =>
  source.replace(
    new RegExp(`(${LITERAL})|((?:\\/\\/[^\\n]*\\n\\s*)+)|\\/\\*[\\s\\S]*?\\*\\/`, 'g'),
    (_, literal, comment) => {
      if (literal) return literal;
      const note = comment?.replace(/^\s*\/\/ ?/gm, '').match(/^Deprecated\b[\s\S]*/m)?.[0];
      return note ? `\u0001${encodeURIComponent(note.replace(/\s+/g, ' ').trim())}\u0001 ` : ' ';
    },
  );

// The arguments of the call whose `(` ends at `start`, split at the commas outside brackets and literals.
function args(source, start) {
  const found = [];
  const token = new RegExp(`${LITERAL}|[([{}\\])]|,`, 'g');
  token.lastIndex = start;
  let depth = 0,
    from = start,
    match;
  while ((match = token.exec(source))) {
    const text = match[0];
    if ('([{'.includes(text)) depth++;
    else if (depth && ')]}'.includes(text)) depth--;
    else if (!depth && (text === ',' || text === ')')) {
      found.push(source.slice(from, match.index).trim());
      from = token.lastIndex;
      if (text === ')') return found.filter(Boolean);
    }
  }
  throw new Error('Unclosed call');
}
// A Go string, or several added up; nothing when an expression takes part.
function string(text) {
  const parts = text?.match(new RegExp(LITERAL, 'g'));
  if (!parts || text.replace(new RegExp(LITERAL, 'g'), '').replace(/[\s+]/g, '')) return;
  return parts
    .map(part =>
      part[0] === '`'
        ? part.slice(1, -1)
        : part.slice(1, -1).replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t' })[c] || c),
    )
    .join('');
}
// `10 * 1024` or `1_000`.
function number(text) {
  const factors = text.split('*').map(part => part.trim().replaceAll('_', ''));
  if (factors.every(part => /^-?\d+(\.\d+)?(e\d+)?$/.test(part)))
    return factors.reduce((product, part) => product * Number(part), 1);
}
const UNITS = { Nanosecond: 1, Microsecond: 1e3, Millisecond: 1e6, Second: 1e9, Minute: 60e9, Hour: 3600e9 };
function duration(text) {
  if (text === '0') return '0s';
  const match =
    text.match(/^(?:([\d_]+)\s*\*\s*)?time\.(\w+)$/) ||
    text.match(/^time\.(\w+)\s*\*\s*([\d_]+)$/)?.map((_, i, m) => [m[0], m[2], m[1]][i]);
  if (!match || !UNITS[match[2]]) return;
  const total = Number((match[1] || '1').replaceAll('_', '')) * UNITS[match[2]];
  for (const [unit, size] of [
    ['h', 3600e9],
    ['m', 60e9],
    ['s', 1e9],
    ['ms', 1e6],
    ['us', 1e3],
    ['ns', 1],
  ]) {
    if (total % size === 0) return `${total / size}${unit}`;
  }
}

// What the converter of each type accepts.
const BOOLEANS = ['true', 'false', 'True', 'False', 'TRUE', 'FALSE', 't', 'f', 'T', 'F', '1', '0'];
const DURATION = '^[+-]?((\\d+(\\.\\d*)?|\\.\\d+)(ns|us|µs|μs|ms|s|m|h|d)?)+$';
const TYPES = {
  Bool: { anyOf: [{ type: 'boolean' }, { type: 'string', enum: BOOLEANS }] },
  Int: { type: 'integer' },
  Float: { type: 'number' },
  String: { type: 'string' },
  Duration: { anyOf: [{ type: 'number' }, { type: 'string', pattern: DURATION }] },
  Map: { type: 'object' },
};
const literalDefault = {
  Bool: text => (text === 'true' ? true : text === 'false' ? false : undefined),
  Int: number,
  Float: number,
  String: string,
  Duration: duration,
  Map: text => (/\{\s*\}$/.test(text) ? {} : undefined),
};

// Constraint names are matched whatever their case, and an unknown one fails the load.
const anyCase = name => `^${[...name].map(c => `[${c.toLowerCase()}${c.toUpperCase()}]`).join('')}$`;
const CONSTRAINTS = {
  namespace: { type: 'string' },
  namespaceID: { type: 'string' },
  taskQueueName: { type: 'string' },
  taskType: { type: ['string', 'integer'], examples: ['Workflow', 'Activity', 'Nexus'] },
  historyTaskType: { type: ['string', 'integer'] },
  shardID: { type: 'integer' },
  destination: { type: 'string' },
  chasmTaskType: { type: 'string' },
};
const constraints = {
  type: ['object', 'null'],
  properties: CONSTRAINTS,
  patternProperties: Object.fromEntries(Object.entries(CONSTRAINTS).map(([name, schema]) => [anyCase(name), schema])),
  additionalProperties: false,
};
// The YAML loader ignores other fields of an entry.
const list = value => ({ type: ['array', 'null'], items: { type: 'object', properties: { value, constraints } } });

function setting(_scope, kind, suffix, parts) {
  const description = string(parts.at(-1));
  let type = TYPES[kind],
    schema = type || {},
    value;
  // `(key, default, description)`, or `(key, converter, default, description)`.
  const def = parts.at(-2);
  if (suffix === 'WithConstrainedDefault') return { schema, description };
  if (type) value = literalDefault[kind](def);
  else if (/^ConvertGradualChange\b/.test(parts[1])) {
    // A plain value, or a map saying how to change from one to another.
    const base = def.match(/\((.*)\)$/s)?.[1];
    value = literalDefault.Bool(base) ?? number(base ?? '');
    const plain = typeof value === 'boolean' ? TYPES.Bool : typeof value === 'number' ? TYPES.Int : undefined;
    schema = plain ? { anyOf: [...(plain.anyOf || [plain]), { type: 'object' }] } : {};
  } else if (/^\[\]/.test(def)) {
    schema = { type: ['array', 'null'] };
    if (/^\[\]string\{[^{}]*\}$/.test(def)) value = [...def.matchAll(/"((?:\\.|[^"\\\n])*)"/g)].map(match => match[1]);
  }
  return { schema, description, value };
}

function convert(text) {
  const source = uncomment(text);
  const properties = {};
  // U+0001 marks the comments `uncomment` kept, so that each setting can be paired with its own.
  const pattern =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the marker above
    /(?:\u0001([^\u0001]*)\u0001\s*)?(?:\b\w+\s*=\s*|\b)(?:\u0001([^\u0001]*)\u0001\s*)?\bNew(Global|NamespaceID|Namespace|TaskQueue|ShardID|TaskType|Destination|ChasmTaskType)(Bool|Int|Float|String|Duration|Map|Typed)Setting(WithConstrainedDefault|WithConverter)?(?:\[[^(]*\])?\(/g;
  let match;
  while ((match = pattern.exec(source))) {
    const [, before, after, scope, kind, suffix] = match;
    const note = before || after;
    const parts = args(source, pattern.lastIndex);
    const key = string(parts[0]);
    if (key === undefined) throw new Error(`A key is not a literal: ${parts[0]}`);
    const { schema, description, value } = setting(scope, kind, suffix, parts);
    const message = note
      ? decodeURIComponent(note)
      : /^deprecated\b/i.test(description?.trim() || '')
        ? description.trim()
        : undefined;
    properties[key] = {
      ...list(schema),
      description: [description?.trim(), scope !== 'Global' && `Filtered by: ${scope}.`].filter(Boolean).join('\n\n'),
      ...(value !== undefined && { default: [{ value }] }),
      ...(message && { deprecated: true, deprecationMessage: message }),
    };
  }
  return {
    $schema: DIALECT,
    title: 'Temporal dynamic config',
    type: 'object',
    properties: Object.fromEntries(Object.entries(properties).sort(([a], [b]) => a.localeCompare(b))),
    additionalProperties: list({}),
  };
}

// Releases, newest version first.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(release => !release.draft && semver.valid(release.tag_name))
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
  const list = found.length ? found : all.filter(release => !release.prerelease).slice(0, 1);
  if (!list.length) throw new Error('No Temporal release');
  return list.map(({ version, prerelease }) => ({ version, prerelease }));
}

async function main(version, out = path.join(__dirname, '../temporal')) {
  version ||= (await releases()).find(release => !release.prerelease)?.version;
  if (!version) throw new Error('No Temporal release');
  const raw = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const source = `${raw}/common/dynamicconfig/constants.go`;
  const schema = convert(await download(source));
  const count = Object.keys(schema.properties).length;
  if (count < 400 || !schema.properties['frontend.rps'] || !schema.properties['history.persistenceMaxQPS'])
    throw new Error(`Incomplete constants.go parse: ${count} settings`);
  const license = await download(`${raw}/LICENSE`);
  fs.rmSync(out, { recursive: true, force: true });
  const files = write(out, 'dynamicconfig', new Map([['dynamicconfig', schema]]));
  fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), license);
  metadata(out, { version, source, files: [...files, 'UPSTREAM-LICENSE.txt'] });
  console.log(`temporal ${version}: ${count} settings`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
