// Temporal publishes no schema. common/dynamicconfig/constants.go declares the server's dynamic config settings.

import { commentAbove } from '../lib/docs.ts';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { anyCase, deprecated, document, sorted } from '../lib/shape.ts';
import { args, matches, type Node, parse, string as text } from '../lib/source.ts';
import { githubReleases, semverVersioning } from '../lib/versions.ts';

// The text of a run of `//` lines from its `Deprecated` line on, if it has one.
const deprecationNote = (lines: string[]) => lines.join('\n').match(/^Deprecated\b[\s\S]*/m)?.[0];

const field = (node: Node, name: string) => node.childForFieldName(name) as Node;

// Go literal readers (`string`, `number`, `duration`): Go's grammar has other nodes than the C readers of lib/source.
// A Go string, or several added up; nothing when an expression takes part.
function string(node: Node | null | undefined): string | undefined {
  if (!node) return;
  if (/^(interpreted|raw)_string_literal$/.test(node.type)) return text(node);
  if (node.type !== 'binary_expression' || field(node, 'operator').text !== '+') return;
  const [left, right] = [string(node.childForFieldName('left')), string(node.childForFieldName('right'))];
  if (left !== undefined && right !== undefined) return left + right;
}

const isNumber = (node: Node) => /^(int|float)_literal$/.test(node.type);

// `10 * 1024`, `-5` or `1_000`.
function number(node: Node | null | undefined): number | undefined {
  if (!node) return;
  if (isNumber(node)) {
    const digits = node.text.replaceAll('_', '');
    if (/^\d+(\.\d+)?(e\d+)?$/.test(digits)) return Number(digits);
  }
  if (node.type === 'unary_expression' && field(node, 'operator').text === '-') {
    const operand = field(node, 'operand');
    if (isNumber(operand)) return -(number(operand) as number);
  }
  if (node.type === 'binary_expression' && field(node, 'operator').text === '*') {
    const [left, right] = [number(node.childForFieldName('left')), number(node.childForFieldName('right'))];
    if (left !== undefined && right !== undefined) return left * right;
  }
}

// Nanoseconds in each unit of Go's `time` package.
const UNITS: Record<string, number> = {
  Nanosecond: 1,
  Microsecond: 1e3,
  Millisecond: 1e6,
  Second: 1e9,
  Minute: 60e9,
  Hour: 3600e9,
};
// Units of a duration string, largest first.
const DURATION_UNITS: [string, number][] = [
  ['h', 3600e9],
  ['m', 60e9],
  ['s', 1e9],
  ['ms', 1e6],
  ['us', 1e3],
  ['ns', 1],
];

// A `time` unit such as `time.Second`: its name.
function timeUnit(node: Node | null | undefined): string | undefined {
  if (node?.type !== 'selector_expression' || field(node, 'operand').text !== 'time') return;
  return field(node, 'field').text;
}

// The count and unit of a `time` expression: `time.Second`, `10 * time.Second` or `time.Second * 10`.
function timeParts(node: Node | null | undefined): { count: string; unit: string } | undefined {
  const unit = timeUnit(node);
  if (unit) return { count: '1', unit };
  if (node?.type !== 'binary_expression' || field(node, 'operator').text !== '*') return;
  const [left, right] = [field(node, 'left'), field(node, 'right')];
  for (const [count, other] of [
    [left, right],
    [right, left],
  ]) {
    const otherUnit = timeUnit(other);
    if (count.type === 'int_literal' && /^[\d_]+$/.test(count.text) && otherUnit)
      return { count: count.text, unit: otherUnit };
  }
}

// A Go duration expression as a string such as `10s`, in the largest unit that keeps it whole.
function duration(node: Node | null | undefined): string | undefined {
  if (node?.text === '0') return '0s';
  const parts = timeParts(node);
  if (!parts || !UNITS[parts.unit]) return;
  const total = Number(parts.count.replaceAll('_', '')) * UNITS[parts.unit];
  return DURATION_UNITS.map(([unit, size]) => (total % size === 0 ? `${total / size}${unit}` : undefined)).find(
    Boolean,
  );
}

type Kind = 'Bool' | 'Int' | 'Float' | 'String' | 'Duration' | 'Map';

// What the converter of each type accepts.
const BOOLEANS = ['true', 'false', 'True', 'False', 'TRUE', 'FALSE', 't', 'f', 'T', 'F', '1', '0'];
const DURATION = '^[+-]?((\\d+(\\.\\d*)?|\\.\\d+)(ns|us|µs|μs|ms|s|m|h|d)?)+$';
const TYPES: Record<Kind, Schema> = {
  Bool: { anyOf: [{ type: 'boolean' }, { type: 'string', enum: BOOLEANS }] },
  Int: { type: 'integer' },
  Float: { type: 'number' },
  String: { type: 'string' },
  Duration: { anyOf: [{ type: 'number' }, { type: 'string', pattern: DURATION }] },
  Map: { type: 'object' },
};

function boolean(node: Node | null | undefined): boolean | undefined {
  if (node?.type === 'true') return true;
  if (node?.type === 'false') return false;
}

// The value of a default written as a literal, for each type.
const literalDefault: Record<Kind, (node: Node | undefined) => unknown> = {
  Bool: boolean,
  Int: number,
  Float: number,
  String: string,
  Duration: duration,
  Map: node => (node?.type === 'composite_literal' && !field(node, 'body').namedChildCount ? {} : undefined),
};

// Constraint names are matched whatever their case, and an unknown one fails the load.
const CONSTRAINTS: Record<string, Schema> = {
  namespace: { type: 'string' },
  namespaceID: { type: 'string' },
  taskQueueName: { type: 'string' },
  taskType: { type: ['string', 'integer'], examples: ['Workflow', 'Activity', 'Nexus'] },
  historyTaskType: { type: ['string', 'integer'] },
  shardID: { type: 'integer' },
  destination: { type: 'string' },
  chasmTaskType: { type: 'string' },
};
const constraints: Schema = {
  type: ['object', 'null'],
  properties: CONSTRAINTS,
  patternProperties: Object.fromEntries(
    Object.entries(CONSTRAINTS).map(([name, schema]) => [`^${anyCase(name)}$`, schema]),
  ),
  additionalProperties: false,
};
// The YAML loader ignores other fields of an entry.
const list = (value: Schema): Schema => ({
  type: ['array', 'null'],
  items: { type: 'object', properties: { value, constraints } },
});

// A call or a conversion, such as `StaticGradualChange(true)` or `StaticGradualChange[int](0)`: the name of what is
// called and its arguments.
function called(node: Node | undefined): { name: string; args: Node[] } | undefined {
  if (node?.type === 'call_expression') return { name: field(node, 'function').text, args: args(node) };
  if (node?.type === 'type_conversion_expression') {
    const type = field(node, 'type');
    const name = (type.type === 'generic_type' ? field(type, 'type') : type).text;
    return { name, args: [field(node, 'operand')] };
  }
}

interface Parsed {
  schema: Schema;
  description?: string;
  value?: unknown;
}

// The schema of a gradual change, whose default is the call `def`.
function gradualChange(def: Node | undefined): Omit<Parsed, 'description'> {
  // A plain value, or a map saying how to change from one to another.
  const base = called(def)?.args[0];
  const value = boolean(base) ?? number(base);
  let plain: Schema | undefined;
  if (typeof value === 'boolean') plain = TYPES.Bool;
  else if (typeof value === 'number') plain = TYPES.Int;
  const schema = plain ? { anyOf: [...(plain.anyOf || [plain]), { type: 'object' }] } : {};
  return { schema, value };
}

// A slice type, `[]T`.
const isSlice = (node: Node | undefined) => node?.childForFieldName('type')?.type === 'slice_type';

// The schema of a `[]T{…}` default; only the values of a `[]string` are read.
function sliceDefault(def: Node): Omit<Parsed, 'description'> {
  const schema = { type: ['array', 'null'] };
  if (def.type !== 'composite_literal') return { schema };
  const ofStrings = field(field(def, 'type'), 'element').text === 'string';
  const value = ofStrings && field(def, 'body').namedChildren.map(element => string(element?.namedChild(0)));
  if (!value || value.includes(undefined)) return { schema };
  return { schema, value };
}

// The schema, description and default of a declaration with the arguments `parts`.
function setting(kind: string, suffix: string | undefined, parts: Node[]): Parsed {
  const description = string(parts.at(-1));
  const type = TYPES[kind as Kind] as Schema | undefined;
  // `(key, default, description)`, or `(key, converter, default, description)`.
  const def = parts.at(-2);
  // Its default is a list of values under constraints, which is not read.
  if (suffix === 'WithConstrainedDefault') return { schema: type || {}, description };
  if (type) return { schema: type, description, value: literalDefault[kind as Kind](def) };
  if (called(parts[1])?.name === 'ConvertGradualChange') return { ...gradualChange(def), description };
  if (isSlice(def)) return { ...sliceDefault(def as Node), description };
  return { schema: {}, description };
}

// A constructor such as `NewNamespaceDurationSetting`: what the setting is filtered by, its type and the variant.
const CONSTRUCTOR =
  /^New(Global|NamespaceID|Namespace|TaskQueue|ShardID|TaskType|Destination|ChasmTaskType)(Bool|Int|Float|String|Duration|Map|Typed)Setting(WithConstrainedDefault|WithConverter)?$/;
// A call of one, with or without type arguments.
const SETTING = '(call_expression function: (identifier) @name (#match? @name "^New.+Setting")) @call';

// The declaration or statement a call is part of, whose comments are above it.
function statement(node: Node): Node {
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
function deprecation(note: string | undefined, description: string | undefined): string | undefined {
  if (note) return note.replace(/\s+/g, ' ').trim();
  if (/^deprecated\b/i.test(description?.trim() || '')) return description?.trim();
}

export async function convert(source: string): Promise<Schema> {
  const root = await parse('go', source);
  const properties: Record<string, Schema> = {};
  for (const { name, call } of matches(root, SETTING)) {
    const found = name.text.match(CONSTRUCTOR);
    if (!found) continue;
    const [, scope, kind, suffix] = found;
    const parts = args(call);
    const key = string(parts[0]);
    if (key === undefined) throw new Error(`A key is not a literal: ${parts[0]?.text}`);
    const { schema, description, value } = setting(kind, suffix, parts);
    const message = deprecation(deprecationNote(commentAbove(statement(call))), description);
    const entry = {
      ...list(schema),
      description: [description?.trim(), scope !== 'Global' && `Filtered by: ${scope}.`].filter(Boolean).join('\n\n'),
      ...(value !== undefined && { default: [{ value }] }),
    };
    properties[key] = message ? deprecated(entry, message) : entry;
  }
  return document({
    title: 'Temporal dynamic config',
    properties: sorted(properties, { locale: true }),
    additionalProperties: list({}),
  });
}

const generator = defineGenerator({
  app: 'temporal',
  repository: 'temporalio/temporal',
  versions: githubReleases('temporalio/temporal', { versioning: semverVersioning, pages: 1 }),
  sources: { constants: 'common/dynamicconfig/constants.go' },
  convert: async ({ constants }) => ({ schemas: { dynamicconfig: await convert(constants) } }),
  expect: { dynamicconfig: { keys: 400, has: ['frontend.rps', 'history.persistenceMaxQPS'] } },
  license: 'LICENSE',
  source: 'constants',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
