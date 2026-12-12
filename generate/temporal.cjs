// Temporal publishes no schema. common/dynamicconfig/constants.go declares the server's dynamic config settings.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, github, download, emit, newestStable, releasedSince } = require('../lib/schema.cjs');

const REPOSITORY = 'temporalio/temporal';

// A Go string, raw string or rune literal, as a regex source.
const LITERAL = /"(?:\\.|[^"\\\n])*"|`[^`]*`|'(?:\\.|[^'\\\n])*'/.source;
const EVERY_LITERAL = new RegExp(LITERAL, 'g');
// A literal (group 1), a run of `//` lines (group 2) or a `/* */` comment. Comments and literals are matched together,
// so that neither is read inside the other.
const LITERAL_OR_COMMENT = new RegExp(`(${LITERAL})|((?:\\/\\/[^\\n]*\\n\\s*)+)|\\/\\*[\\s\\S]*?\\*\\/`, 'g');

// The text of a run of `//` lines from its `Deprecated` line on, if it has one.
const deprecationNote = comment => comment?.replace(/^\s*\/\/ ?/gm, '').match(/^Deprecated\b[\s\S]*/m)?.[0];

// A comment that deprecates a setting stays, as a marker in front of it: U+0001, the note encoded, U+0001.
const uncomment = source =>
  source.replace(LITERAL_OR_COMMENT, (_, literal, comment) => {
    if (literal) return literal;
    const note = deprecationNote(comment);
    return note ? `\u0001${encodeURIComponent(note.replace(/\s+/g, ' ').trim())}\u0001 ` : ' ';
  });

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

// The value of one literal; a raw string is kept as written.
function contents(literal) {
  const body = literal.slice(1, -1);
  if (literal[0] === '`') return body;
  return body.replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t' })[c] || c);
}

// A Go string, or several added up; nothing when an expression takes part.
function string(text) {
  const parts = text?.match(EVERY_LITERAL);
  if (!parts || text.replace(EVERY_LITERAL, '').replace(/[\s+]/g, '')) return;
  return parts.map(contents).join('');
}
// `10 * 1024` or `1_000`.
function number(text) {
  const factors = text.split('*').map(part => part.trim().replaceAll('_', ''));
  if (factors.every(part => /^-?\d+(\.\d+)?(e\d+)?$/.test(part)))
    return factors.reduce((product, part) => product * Number(part), 1);
}

// Nanoseconds in each unit of Go's `time` package.
const UNITS = { Nanosecond: 1, Microsecond: 1e3, Millisecond: 1e6, Second: 1e9, Minute: 60e9, Hour: 3600e9 };
// Units of a duration string, largest first.
const DURATION_UNITS = [
  ['h', 3600e9],
  ['m', 60e9],
  ['s', 1e9],
  ['ms', 1e6],
  ['us', 1e3],
  ['ns', 1],
];
// `time.Second` or `10 * time.Second`.
const COUNT_TIMES_UNIT = /^(?:([\d_]+)\s*\*\s*)?time\.(\w+)$/;
// `time.Second * 10`.
const UNIT_TIMES_COUNT = /^time\.(\w+)\s*\*\s*([\d_]+)$/;

// The count and unit of a `time` expression.
function timeParts(text) {
  const before = text.match(COUNT_TIMES_UNIT);
  if (before) return { count: before[1], unit: before[2] };
  const after = text.match(UNIT_TIMES_COUNT);
  if (after) return { count: after[2], unit: after[1] };
}

// A Go duration expression as a string such as `10s`, in the largest unit that keeps it whole.
function duration(text) {
  if (text === '0') return '0s';
  const parts = timeParts(text);
  if (!parts || !UNITS[parts.unit]) return;
  const total = Number((parts.count || '1').replaceAll('_', '')) * UNITS[parts.unit];
  for (const [unit, size] of DURATION_UNITS) {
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
function boolean(text) {
  if (text === 'true') return true;
  if (text === 'false') return false;
}
// The value of a default written as a literal, for each type.
const literalDefault = {
  Bool: boolean,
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

// The schema of a gradual change, whose default is the call `def`.
function gradualChange(def) {
  // A plain value, or a map saying how to change from one to another.
  const base = def.match(/\((.*)\)$/s)?.[1];
  const value = literalDefault.Bool(base) ?? number(base ?? '');
  let plain;
  if (typeof value === 'boolean') plain = TYPES.Bool;
  else if (typeof value === 'number') plain = TYPES.Int;
  const schema = plain ? { anyOf: [...(plain.anyOf || [plain]), { type: 'object' }] } : {};
  return { schema, value };
}

// The schema of a `[]T{…}` default; only the values of a `[]string` are read.
function sliceDefault(def) {
  const schema = { type: ['array', 'null'] };
  if (!/^\[\]string\{[^{}]*\}$/.test(def)) return { schema };
  const value = [...def.matchAll(/"((?:\\.|[^"\\\n])*)"/g)].map(match => match[1]);
  return { schema, value };
}

// The schema, description and default of a declaration with the arguments `parts`.
function setting(kind, suffix, parts) {
  const description = string(parts.at(-1));
  const type = TYPES[kind];
  // `(key, default, description)`, or `(key, converter, default, description)`.
  const def = parts.at(-2);
  // Its default is a list of values under constraints, which is not read.
  if (suffix === 'WithConstrainedDefault') return { schema: type || {}, description };
  if (type) return { schema: type, description, value: literalDefault[kind](def) };
  if (/^ConvertGradualChange\b/.test(parts[1])) return { ...gradualChange(def), description };
  if (/^\[\]/.test(def)) return { ...sliceDefault(def), description };
  return { schema: {}, description };
}

// A declaration such as `Name = NewNamespaceDurationSetting(`: the groups are the deprecation note before the name or
// before the call, what the setting is filtered by, its type and the variant of the constructor.
const SETTING =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: U+0001 marks the comments `uncomment` kept
  /(?:\u0001([^\u0001]*)\u0001\s*)?(?:\b\w+\s*=\s*|\b)(?:\u0001([^\u0001]*)\u0001\s*)?\bNew(Global|NamespaceID|Namespace|TaskQueue|ShardID|TaskType|Destination|ChasmTaskType)(Bool|Int|Float|String|Duration|Map|Typed)Setting(WithConstrainedDefault|WithConverter)?(?:\[[^(]*\])?\(/g;

// Why a setting is deprecated: its comment, or a description that starts by saying so.
function deprecation(note, description) {
  if (note) return decodeURIComponent(note);
  if (/^deprecated\b/i.test(description?.trim() || '')) return description.trim();
}

function convert(text) {
  const source = uncomment(text);
  const properties = {};
  const pattern = new RegExp(SETTING);
  let match;
  while ((match = pattern.exec(source))) {
    const [, before, after, scope, kind, suffix] = match;
    const parts = args(source, pattern.lastIndex);
    const key = string(parts[0]);
    if (key === undefined) throw new Error(`A key is not a literal: ${parts[0]}`);
    const { schema, description, value } = setting(kind, suffix, parts);
    const message = deprecation(before || after, description);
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
const recent = async since => releasedSince(await releases(), since, 'Temporal');

async function main(version, out = path.join(__dirname, '../temporal')) {
  version ||= newestStable(await releases(), 'Temporal');
  const raw = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const source = `${raw}/common/dynamicconfig/constants.go`;
  const schema = convert(await download(source));
  const count = Object.keys(schema.properties).length;
  if (count < 400 || !schema.properties['frontend.rps'] || !schema.properties['history.persistenceMaxQPS'])
    throw new Error(`Incomplete constants.go parse: ${count} settings`);
  const license = await download(`${raw}/LICENSE`);
  emit(out, { schemas: { dynamicconfig: schema }, license, version, source });
  console.log(`temporal ${version}: ${count} settings`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
