// Temporal publishes no schema. common/dynamicconfig/constants.go declares the server's dynamic config settings.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, emit } = require('../lib/emit.ts');
const { github, download } = require('../lib/upstream.ts');
const { choose } = require('../lib/versions.ts');
const { parse, matches, string: literal } = require('../lib/source.ts');

const REPOSITORY = 'temporalio/temporal';

// The text of a run of `//` lines from its `Deprecated` line on, if it has one.
const deprecationNote = lines => lines.join('\n').match(/^Deprecated\b[\s\S]*/m)?.[0];

// The `//` comments right before a node, with no code between, as lines without `//`.
function commentsBefore(node) {
  const lines = [];
  for (let comment = node.previousSibling; comment?.type === 'comment'; comment = comment.previousSibling) {
    if (!comment.text.startsWith('//')) break;
    lines.unshift(comment.text.replace(/^\/\/ ?/, ''));
  }
  return lines;
}

// The arguments of a call, comments left out.
const argumentsOf = call => call.childForFieldName('arguments').namedChildren.filter(node => node.type !== 'comment');

// A Go string, or several added up; nothing when an expression takes part.
function string(node) {
  if (/^(interpreted|raw)_string_literal$/.test(node?.type)) return literal(node);
  if (node?.type !== 'binary_expression' || node.childForFieldName('operator').text !== '+') return;
  const [left, right] = [string(node.childForFieldName('left')), string(node.childForFieldName('right'))];
  if (left !== undefined && right !== undefined) return left + right;
}
// `10 * 1024`, `-5` or `1_000`.
function number(node) {
  if (/^(int|float)_literal$/.test(node?.type)) {
    const text = node.text.replaceAll('_', '');
    if (/^\d+(\.\d+)?(e\d+)?$/.test(text)) return Number(text);
  }
  if (node?.type === 'unary_expression' && node.childForFieldName('operator').text === '-') {
    const operand = node.childForFieldName('operand');
    if (/^(int|float)_literal$/.test(operand.type)) return -number(operand);
  }
  if (node?.type === 'binary_expression' && node.childForFieldName('operator').text === '*') {
    const [left, right] = [number(node.childForFieldName('left')), number(node.childForFieldName('right'))];
    if (left !== undefined && right !== undefined) return left * right;
  }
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
// A `time` unit such as `time.Second`: its name.
function timeUnit(node) {
  if (node?.type !== 'selector_expression' || node.childForFieldName('operand').text !== 'time') return;
  return node.childForFieldName('field').text;
}

// The count and unit of a `time` expression: `time.Second`, `10 * time.Second` or `time.Second * 10`.
function timeParts(node) {
  const unit = timeUnit(node);
  if (unit) return { count: '1', unit };
  if (node?.type !== 'binary_expression' || node.childForFieldName('operator').text !== '*') return;
  const [left, right] = [node.childForFieldName('left'), node.childForFieldName('right')];
  for (const [count, other] of [
    [left, right],
    [right, left],
  ]) {
    if (count.type === 'int_literal' && /^[\d_]+$/.test(count.text) && timeUnit(other))
      return { count: count.text, unit: timeUnit(other) };
  }
}

// A Go duration expression as a string such as `10s`, in the largest unit that keeps it whole.
function duration(node) {
  if (node?.text === '0') return '0s';
  const parts = timeParts(node);
  if (!parts || !UNITS[parts.unit]) return;
  const total = Number(parts.count.replaceAll('_', '')) * UNITS[parts.unit];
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
function boolean(node) {
  if (node?.type === 'true') return true;
  if (node?.type === 'false') return false;
}
// The value of a default written as a literal, for each type.
const literalDefault = {
  Bool: boolean,
  Int: number,
  Float: number,
  String: string,
  Duration: duration,
  Map: node => (node?.type === 'composite_literal' && !node.childForFieldName('body').namedChildCount ? {} : undefined),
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

// A call or a conversion, such as `StaticGradualChange(true)` or `StaticGradualChange[int](0)`: the name of what is
// called and its arguments.
function called(node) {
  if (node?.type === 'call_expression')
    return { name: node.childForFieldName('function').text, args: argumentsOf(node) };
  if (node?.type === 'type_conversion_expression') {
    const type = node.childForFieldName('type');
    const name = (type.type === 'generic_type' ? type.childForFieldName('type') : type).text;
    return { name, args: [node.childForFieldName('operand')] };
  }
}

// The schema of a gradual change, whose default is the call `def`.
function gradualChange(def) {
  // A plain value, or a map saying how to change from one to another.
  const base = called(def)?.args[0];
  const value = literalDefault.Bool(base) ?? number(base);
  let plain;
  if (typeof value === 'boolean') plain = TYPES.Bool;
  else if (typeof value === 'number') plain = TYPES.Int;
  const schema = plain ? { anyOf: [...(plain.anyOf || [plain]), { type: 'object' }] } : {};
  return { schema, value };
}

// A slice type, `[]T`.
const sliceType = node => node?.childForFieldName('type')?.type === 'slice_type';

// The schema of a `[]T{…}` default; only the values of a `[]string` are read.
function sliceDefault(def) {
  const schema = { type: ['array', 'null'] };
  const values = def.type === 'composite_literal' && def.childForFieldName('body').namedChildren;
  const ofStrings = values && def.childForFieldName('type').childForFieldName('element').text === 'string';
  const value = ofStrings && values.map(element => string(element.namedChild(0)));
  if (!value || value.includes(undefined)) return { schema };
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
  if (called(parts[1])?.name === 'ConvertGradualChange') return { ...gradualChange(def), description };
  if (sliceType(def)) return { ...sliceDefault(def), description };
  return { schema: {}, description };
}

// A constructor such as `NewNamespaceDurationSetting`: what the setting is filtered by, its type and the variant.
const CONSTRUCTOR =
  /^New(Global|NamespaceID|Namespace|TaskQueue|ShardID|TaskType|Destination|ChasmTaskType)(Bool|Int|Float|String|Duration|Map|Typed)Setting(WithConstrainedDefault|WithConverter)?$/;
// A call of one, with or without type arguments.
const SETTING = '(call_expression function: (identifier) @constructor (#match? @constructor "^New.+Setting")) @call';

// The declaration or statement a call is part of, whose comments are above it.
function statement(node) {
  let at = node;
  while (
    at.parent &&
    !/^(var_spec_list|var_declaration|const_declaration|statement_list|block|source_file)$/.test(at.parent.type)
  )
    at = at.parent;
  // A lone `var x = …` has its comments above the declaration.
  return at.parent?.type === 'var_declaration' ? at.parent : at;
}

// Why a setting is deprecated: its comment, or a description that starts by saying so.
function deprecation(note, description) {
  if (note) return note.replace(/\s+/g, ' ').trim();
  if (/^deprecated\b/i.test(description?.trim() || '')) return description.trim();
}

async function convert(text) {
  const root = await parse('go', text);
  const properties = {};
  for (const { constructor, call } of matches(root, SETTING)) {
    const found = constructor.text.match(CONSTRUCTOR);
    if (!found) continue;
    const [, scope, kind, suffix] = found;
    const parts = argumentsOf(call);
    const key = string(parts[0]);
    if (key === undefined) throw new Error(`A key is not a literal: ${parts[0]?.text}`);
    const { schema, description, value } = setting(kind, suffix, parts);
    const message = deprecation(deprecationNote(commentsBefore(statement(call))), description);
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
const recent = async since => choose(await releases(), since, 'Temporal');

async function main(version, out = path.join(__dirname, '../temporal')) {
  version ||= choose(await releases(), Number.POSITIVE_INFINITY, 'Temporal')[0].version;
  const raw = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const source = `${raw}/common/dynamicconfig/constants.go`;
  const schema = await convert(await download(source));
  const count = Object.keys(schema.properties).length;
  if (count < 400 || !schema.properties['frontend.rps'] || !schema.properties['history.persistenceMaxQPS'])
    throw new Error(`Incomplete constants.go parse: ${count} settings`);
  const license = await download(`${raw}/LICENSE`);
  emit(out, { schemas: { dynamicconfig: schema }, license, version, source });
  console.log(`temporal ${version}: ${count} settings`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
