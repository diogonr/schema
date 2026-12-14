// Rewrites what Ajv's strict mode, SchemaStore's default, refuses, without changing what a schema accepts.
// https://ajv.js.org/strict-mode.html
import type { Schema } from './emit.ts';
import { isObject, LISTS, MAPS, SINGLE } from './minimize.ts';
import { schemastore } from './verify.ts';

// What SchemaStore's validator knows: its keywords, and the formats it loads. Anything else fails its strict mode.
const KEYWORDS = new Set(Object.keys(schemastore().RULES.keywords));
const FORMATS = new Set(Object.keys(schemastore().formats));
// Ajv nests the check of each property in the one before: past about 1,500 properties in one object the code it
// generates overflows the stack. Groups of this many, each a branch of `allOf`, accept the same.
const PROPERTIES_PER_GROUP = 500;

// A deprecation message is no keyword SchemaStore declares: its text goes to the description, as its guide asks.
function deprecation(out: Schema): void {
  const message = out.deprecationMessage ?? out.markdownDeprecationMessage;
  if (typeof message !== 'string') return;
  out.deprecated = true;
  const rest = typeof out.description === 'string' ? out.description.replace(/^\W{0,3}deprecated\b\.?\s*/i, '') : '';
  out.description = ['DEPRECATED.', message, rest].filter(Boolean).join(' ');
}

// The keywords that check one type only.
const OF: Record<string, string[]> = {
  string: ['pattern', 'minLength', 'maxLength', 'format', 'contentEncoding', 'contentMediaType'],
  number: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
  array: ['items', 'additionalItems', 'minItems', 'maxItems', 'uniqueItems', 'contains'],
  object: [
    'properties',
    'patternProperties',
    'additionalProperties',
    'required',
    'propertyNames',
    'minProperties',
    'maxProperties',
    'dependencies',
  ],
};
// Applicators that check the same value as the schema they stand in.
const SAME = new Set(['allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else']);
const family = (type: string): string => (type === 'integer' ? 'number' : type);

// Every value there is; an integer is a number.
const ANY = ['null', 'boolean', 'number', 'string', 'array', 'object'];
const compiles = (pattern: string): boolean => {
  try {
    return Boolean(new RegExp(pattern, 'u'));
  } catch {
    return false;
  }
};

// Adds an `anyOf` without replacing one.
function union(node: Schema, branches: Schema[]): void {
  if (node.anyOf) node.allOf = [...(node.allOf || []), { anyOf: branches }];
  else node.anyOf = branches;
}

const allowed = (node: unknown, context: string[]): boolean =>
  !isObject(node) ||
  node.type === undefined ||
  [].concat(node.type).some(type => context.some(other => family(other) === family(type)));

// `context` holds the types the schemas around the node allow; `nested` says the node is not the document's root.
export function strict(node: Schema, context: string[] = [], nested = false): Schema {
  if (!isObject(node)) return node;
  const out = { ...node };
  deprecation(out);
  // Keywords a validator ignores, such as draft 2019-09's `unevaluatedProperties` or an editor's own.
  for (const key of Object.keys(out)) if (!KEYWORDS.has(key)) delete out[key];
  // A format the validator does not know fails strict mode; it checks nothing in the others either.
  if (typeof out.format === 'string' && !FORMATS.has(out.format)) delete out.format;
  // Below the root, a subschema without `$id` may not name a dialect: the document's own `$schema` applies.
  if (nested) delete out.$schema;
  if (/draft\/20(19-09|20-12)/.test(out.$schema)) out.$schema = 'http://json-schema.org/draft-07/schema#';
  if (Array.isArray(out.items) && !('additionalItems' in out)) out.items = { anyOf: out.items };

  // An integer's fallback cannot be any number.
  if (out.type === 'number' && context.includes('integer') && !context.includes('number')) out.type = 'integer';

  // A pattern only the unicode mode refuses says nothing a validator can use.
  if (typeof out.pattern === 'string' && !compiles(out.pattern)) delete out.pattern;

  let types: string[] = ([] as string[]).concat(out.type ?? []);
  // A keyword of a type the schema refuses checks nothing.
  if (types.length)
    for (const [type, keys] of Object.entries(OF))
      if (!types.some(other => family(other) === type)) for (const key of keys) delete out[key];
  const used = Object.keys(OF).filter(type => OF[type].some(key => key in out));
  const nullable = types.length === 2 && types.includes('null');
  const narrowed = used.every(type => context.some(other => family(other) === type));
  if (!nullable && (types.length > 1 || (!types.length && used.length && (context.length > 1 || !narrowed)))) {
    // One branch for each type the value may have, with the keywords that check it: none is ruled out.
    const branches = (types.length ? types : context.length ? context : ANY).map(type => {
      const branch: Schema = { type };
      for (const key of OF[family(type)] || []) if (key in out) branch[key] = out[key];
      return branch;
    });
    for (const keys of Object.values(OF)) for (const key of keys) delete out[key];
    delete out.type;
    union(out, branches);
    types = [];
  }

  // Strict mode wants no property that a pattern of the same schema matches too.
  if (out.properties && out.patternProperties && !isObject(out.additionalProperties)) {
    const patterns = Object.keys(out.patternProperties).map(pattern => new RegExp(pattern, 'u'));
    if (Object.keys(out.properties).some(name => patterns.some(pattern => pattern.test(name)))) {
      out.allOf = [...(out.allOf || []), { patternProperties: out.patternProperties }];
      delete out.patternProperties;
    }
  }
  const undeclared = (out.required || []).filter((name: string) => !Object.hasOwn(out.properties || {}, name));
  if (undeclared.length)
    out.properties = { ...out.properties, ...Object.fromEntries(undeclared.map((name: string) => [name, true])) };

  const inner = types.length ? types : context;
  for (const [key, value] of Object.entries(out)) {
    const around = SAME.has(key) ? inner : [];
    if (MAPS.has(key) || key === 'definitions')
      out[key] = Object.fromEntries(
        Object.entries<Schema>(value).map(([name, child]) => [
          name,
          Array.isArray(child) ? child : strict(child, [], true),
        ]),
      );
    else if (Array.isArray(value) && (LISTS.has(key) || key === 'items')) {
      // A branch of a type the schema around it refuses never matches.
      const possible = key === 'anyOf' && around.length ? value.filter(child => allowed(child, around)) : value;
      out[key] = (possible.length ? possible : value).map(child => strict(child, around, true));
    } // Key names are strings.
    else if (SINGLE.has(key)) out[key] = strict(value, key === 'propertyNames' ? ['string'] : around, true);
  }
  // Required names stay beside `required`, which strict mode wants declared there. Where an `additionalProperties`
  // schema checks the names not listed, every name stays listed as `true`, which Ajv generates no check for.
  const entries = Object.entries(out.properties || {});
  if (entries.length > PROPERTIES_PER_GROUP) {
    const open = out.additionalProperties === undefined || out.additionalProperties === true;
    const required = new Set(out.required || []);
    const rest = entries.filter(([name]) => !required.has(name));
    const groups = [];
    for (let at = 0; at < rest.length; at += PROPERTIES_PER_GROUP)
      groups.push({ properties: Object.fromEntries(rest.slice(at, at + PROPERTIES_PER_GROUP)) });
    out.properties = Object.fromEntries(
      entries.flatMap(([name, value]) => (required.has(name) ? [[name, value]] : open ? [] : [[name, true]])),
    );
    if (!Object.keys(out.properties).length) delete out.properties;
    out.allOf = [...(out.allOf || []), ...groups];
  }
  return out;
}
