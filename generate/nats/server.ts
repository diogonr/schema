// NATS publishes no schema of nats-server.conf: its keys are read from the parser, the `switch` statements of
// server/opts.go.
import type { Schema } from '../../lib/emit.ts';
import { cli, defineGenerator } from '../../lib/generator.ts';
import { choice, document, many } from '../../lib/shape.ts';
import { string as literal, matches, type Node, parse } from '../../lib/source.ts';
import { githubReleases, semverVersioning } from '../../lib/versions.ts';

const REPOSITORY = 'nats-io/nats-server';

// The nodes of a case of a key switch, and the keys it is for: undefined for `default`.
interface Case {
  names?: string[];
  nodes: Node[];
}

// A `switch` over a key, and whether the parser folds the key's case.
interface KeySwitch {
  insensitive: boolean;
  cases: Case[];
}

// Function and method declarations: the name and the body.
const FUNCTION = `
  (function_declaration name: (identifier) @name body: (block) @body)
  (method_declaration name: (field_identifier) @name body: (block) @body)`;

// Function name to its body. A later file declares a name over an earlier one.
function functions(roots: Node[]): Map<string, Node> {
  const found = new Map<string, Node>();
  for (const root of roots) for (const { name, body } of matches(root, FUNCTION)) found.set(name.text, body);
  return found;
}

// The matches of a query under each of `nodes`, in order.
const within = (nodes: Node[], query: string) => nodes.flatMap(node => matches(node, query));
// Whether a pattern matches under any of `nodes`.
const has = (nodes: Node[], query: string) => within(nodes, query).length > 0;

// `switch k {` or `switch strings.ToLower(mk) {`; a type switch is another node.
const KEY_SWITCH = `
  (expression_switch_statement value: (identifier) @subject) @switch
  (expression_switch_statement
    value: (call_expression
      function: (selector_expression operand: (identifier) @strings (#eq? @strings "strings")
        field: (field_identifier) @lower (#eq? @lower "ToLower"))
      arguments: (argument_list . (identifier) .)) @subject) @switch`;

// The cases of a switch body. Only a case of string literals is a label: another case, such as `case x:`, is read as
// part of the case before it.
function caseBodies(node: Node): Case[] {
  const cases: Case[] = [];
  for (const child of node.namedChildren as Node[]) {
    if (child.type === 'default_case') {
      cases.push({ nodes: child.namedChildren as Node[] });
      continue;
    }
    if (child.type !== 'expression_case') continue;
    const values = (child.childForFieldName('value') as Node).namedChildren as Node[];
    const statements = (child.namedChildren as Node[]).filter(part => part.type !== 'expression_list');
    if (values.every(value => value.type === 'interpreted_string_literal'))
      cases.push({ names: values.map(value => literal(value)), nodes: statements });
    else cases.at(-1)?.nodes.push(child);
  }
  return cases;
}

// The `switch` statements over a key under `nodes`, each with its cases.
function switches(nodes: Node[]): KeySwitch[] {
  const found: KeySwitch[] = [];
  for (const { switch: statement, subject } of within(nodes, KEY_SWITCH)) {
    if (statement.childForFieldName('initializer')) continue;
    const cases = caseBodies(statement);
    if (cases.some(item => item.names)) found.push({ insensitive: subject.type === 'call_expression', cases });
  }
  return found;
}

// The key switch of a function: the one with the most cases.
const keySwitch = (body: Node): KeySwitch | undefined =>
  switches([body]).sort((a, b) => b.cases.length - a.cases.length)[0];

const string: Schema = { type: 'string' },
  boolean: Schema = { type: 'boolean' };
const strings: Schema = { type: 'array', items: string };
const oneOrMore = many(string);
const duration: Schema = {
  type: ['string', 'integer'],
  description: 'A Go duration such as "2m"; a bare number is seconds (deprecated).',
};
const listen: Schema = { type: ['integer', 'string'], description: 'A port, or "host:port".' };
const size: Schema = {
  type: ['integer', 'string'],
  pattern: '^(-?[0-9]+[KMGT])?$',
  description: 'Bytes, or a string ending in K, M, G or T.',
};
const enabled: Schema = {
  type: 'string',
  pattern: '^([Ee][Nn][Aa][Bb][Ll][Ee][Dd]?|[Dd][Ii][Ss][Aa][Bb][Ll][Ee][Dd]?)$',
};
const TYPES: Record<string, string> = {
  int64: 'integer',
  float64: 'number',
  string: 'string',
  bool: 'boolean',
  '[]any': 'array',
  '[]string': 'array',
  'map[string]any': 'object',
};
// Read before the switch, so their case asserts nothing.
const VALUES: Record<string, Schema> = { system: { type: 'string' }, system_account: { type: 'string' } };
// Maps whose keys are the user's own, by the key that holds them.
const MAPS: Record<string, Schema> = {
  server_metadata: string,
  feature_flags: boolean,
  default_js_domain: string,
  resolver_preload: string,
  headers: string,
};

// `port` as a pattern that accepts any case: `[Pp][Oo][Rr][Tt]`. Not shape.anyCase, which writes `[pP]`.
const insensitive = (name: string) => name.replace(/[a-z]/g, c => `[${c.toUpperCase()}${c}]`);

const list = (items: Schema): Schema => ({ type: 'array', items });
const either = (...anyOf: Schema[]): Schema => ({ anyOf });
const map = (values: Schema): Schema => ({ type: 'object', additionalProperties: values });

// What a `default` case does when it refuses unknown keys, such as `err := &unknownConfigFieldErr{` or
// `return &configErr{tk, "unsupported field"}`: the type it makes, a return of `&configErr{…}`, or what it says.
const REFUSES_UNKNOWN = `
  ((type_identifier) @type (#eq? @type "unknownConfigFieldErr"))
  (return_statement (expression_list (unary_expression operator: "&"
    operand: (composite_literal type: (type_identifier) @error (#eq? @error "configErr")))))
  ((interpreted_string_literal) @message (#match? @message "[Uu]nknown field|unsupported field"))`;
// A call of `IsUsedVariable`, which lets a key that names a variable through.
const USED_VARIABLE = `(call_expression
  function: (selector_expression field: (field_identifier) @name (#eq? @name "IsUsedVariable")))`;

// Whether unknown keys are refused, and the patterns that still let some through.
function strictness(found: KeySwitch, fallback: Node[], names: string[]) {
  const closed = has(fallback, REFUSES_UNKNOWN);
  const patterns: Record<string, Schema> = {};
  if (closed) {
    // The parser folds case, and lets an unknown key pass when it is a variable used elsewhere.
    if (found.insensitive) patterns[`^(${names.map(insensitive).join('|')})$`] = {};
    if (has(fallback, USED_VARIABLE))
      patterns['^[A-Z_][A-Z0-9_]*$'] = { description: 'A variable, referenced elsewhere as $NAME.' };
  }
  return { closed, patterns };
}

// `v, ok := m["name"]`, or `=`: the statement and the name.
const LOOKUP = `
  ([(short_var_declaration left: (expression_list . (identifier) . (identifier) @ok .)
      right: (expression_list . (index_expression operand: (identifier) index: (interpreted_string_literal) @name) .))
    (assignment_statement left: (expression_list . (identifier) . (identifier) @ok .)
      right: (expression_list . (index_expression operand: (identifier) index: (interpreted_string_literal) @name) .))
   ] @lookup (#eq? @ok "ok"))`;
// A type assertion such as `v.(int64)`: its operand and type.
const ASSERTION = '(type_assertion_expression operand: (_) @operand type: (_) @type) @assertion';
// A name, such as that of a called function, as an identifier or after a dot.
const NAME = '[(identifier) (field_identifier)] @name';

// The value of a looked-up key, from the code between its lookup and the next one: the nodes that start there.
function lookedUpValue(nodes: Node[], from: number, to: number): Schema {
  const inside = (node: Node) => node.startIndex >= from && node.startIndex < to;
  if (within(nodes, NAME).some(({ name }) => inside(name) && name.text === 'parseDuration')) return duration;
  const asserted = within(nodes, ASSERTION)
    .filter(({ assertion, type }) => inside(assertion) && ['int64', 'string', 'bool'].includes(type.text))
    .sort((a, b) => a.type.startIndex - b.type.startIndex)[0];
  return asserted ? { type: TYPES[asserted.type.text] } : {};
}

// Keys that are looked up by name, not switched over: every value is optional and nothing is refused.
function lookups(nodes: Node[]): Schema | undefined {
  const found = within(nodes, LOOKUP).filter(({ name }) => /^\w+$/.test(literal(name)));
  if (!found.length) return;
  const properties = found.map(({ lookup, name }, i) => [
    literal(name),
    lookedUpValue(nodes, lookup.startIndex, found[i + 1]?.lookup.startIndex ?? Number.POSITIVE_INFINITY),
  ]);
  return { type: 'object', properties: Object.fromEntries(properties) };
}

// A call of a function by its name, such as `parseTLS(`, but not `x.parseFoo(`.
const CALL = '(call_expression function: (identifier) @name)';
// A call of a method or of a function of a package: `time.ParseDuration(`.
const QUALIFIED_CALL = `(call_expression
  function: (selector_expression operand: (identifier) @operand field: (field_identifier) @name))`;
// A parser, such as `parseTLS` or `getStorageSize`.
const PARSER = /^(parse|getTLS|getStorage)/;
// `parseURL` and `parseCipher` check a string the case asserts itself.
const CHECKS = ['parseURL', 'parseCipher', 'parseCurvePreferences', 'parseInt'];

// The functions called under `nodes`, by name, in order.
const calls = (nodes: Node[]) => within(nodes, CALL).map(({ name }) => name.text);
// Whether `nodes` call `operand.name(`, or `name(` of any operand.
const callsMethod = (nodes: Node[], name: string, operand?: string) =>
  within(nodes, QUALIFIED_CALL).some(found => found.name.text === name && (!operand || found.operand.text === operand));

// The parsers a case calls that decide what its value may be.
const calledParsers = (nodes: Node[]) => calls(nodes).filter(name => PARSER.test(name) && !CHECKS.includes(name));

// `switch v := v.(type) {`, over a value rather than a key.
const TYPE_SWITCH = '(type_switch_statement value: (identifier) @value (#match? @value "^(v|mv|dmv)$")) @switch';
// A `default` that reports the other types.
const REPORTS = `
  ((identifier) @name (#eq? @name "configErr"))
  ((type_identifier) @name (#eq? @name "configErr"))
  ((field_identifier) @name (#eq? @name "Errorf"))`;

// The JSON types named by the cases of a type switch, in order and without repeats.
function switchedTypes(statement: Node): string[] {
  const goTypes = (statement.namedChildren as Node[])
    .filter(child => child.type === 'type_case')
    .flatMap(child => child.childrenForFieldName('type').map(type => (type as Node).text))
    .filter(type => TYPES[type]);
  return [...new Set(goTypes.map(type => TYPES[type]))];
}

// An assertion such as `v.(string)` or `mv.(map[string]any)` on a value being read.
const ASSERTED = ['v', 'mv', 'dmv', 'pv', 'r', 'iv', 'uv'];
const ASSERTED_TYPES = ['int64', 'string', 'bool', '[]any', 'map[string]any'];
// The types the values under `nodes` are asserted to be, in order.
const assertions = (nodes: Node[]) =>
  within(nodes, ASSERTION)
    .filter(({ operand, type }) => ASSERTED.includes(operand.text) && ASSERTED_TYPES.includes(type.text))
    .map(({ type }) => type.text);
// Whether anything under `nodes` is asserted to be `type`.
const asserts = (nodes: Node[], type: string) => within(nodes, ASSERTION).some(found => found.type.text === type);

// A comparison `x > limit`: the left side and the limit.
const GREATER = '(binary_expression left: (_) @left operator: ">" right: (_) @right)';

// The range a case checks a number against.
function bounds(nodes: Node[]): Schema {
  const range: Schema = {};
  for (const { left, right } of within(nodes, GREATER)) {
    if (right.text === '1<<31-1') range.maximum = 2147483647;
    if (left.text === 'n' && right.text === 'math.MaxUint8') Object.assign(range, { minimum: 1, maximum: 255 });
    if (right.text === '0xFFFF') Object.assign(range, { minimum: 0, maximum: 65535 });
  }
  return range;
}

// The value of a case that calls no parser: its type assertions say what it takes.
function assertedValue(nodes: Node[]): Schema {
  const asserted = [...new Set(assertions(nodes))];
  if (asserted.includes('[]any')) return asserts(nodes, 'string') ? strings : { type: 'array' };
  if (asserted.length !== 1) return {};
  return { type: TYPES[asserted[0]], ...bounds(nodes) };
}

// Parsers whose block has the name of the function.
const BLOCKS = [
  'parseCluster',
  'parseGateway',
  'parseLeafNodes',
  'parseLeafAuthorization',
  'parseAuthorization',
  'parseJetStreamLimits',
  'parseJetStreamLimitsBatch',
  'parseJetStreamTPM',
  'parseWebsocket',
  'parseMQTT',
  'parseSimpleAuth',
  'parseAuthCallout',
  'parseUserPermissions',
  'parseAccountLimits',
  'parseProxies',
  'parseAccount',
  'parseOCSPResponseCache',
  'parseOCSPPeer',
];

function server(roots: Node[]): Schema {
  const all = functions(roots);
  const definitions: Record<string, Schema> = {};

  const body = (name: string): Node => {
    const found = all.get(name);
    if (!found) throw new Error(`No func ${name}`);
    return found;
  };

  // The object a key switch reads. Unknown keys are refused only where its `default` refuses them.
  function object(found: KeySwitch): Schema {
    const properties: Record<string, Schema> = {};
    const names: string[] = [];
    let fallback: Node[] = [];
    for (const item of found.cases) {
      if (!item.names) {
        fallback = item.nodes;
        continue;
      }
      const [first, ...others] = item.names;
      const value = properties[first] || infer(item, first);
      for (const name of item.names) {
        properties[name] = value;
        names.push(name);
      }
      for (const name of others) properties[name] = { ...value, description: `Same as "${first}".` };
    }
    const { closed, patterns } = strictness(found, fallback, names);
    return {
      type: 'object',
      properties,
      ...(Object.keys(patterns).length && { patternProperties: patterns }),
      ...(closed && { additionalProperties: false }),
    };
  }

  // A reference to the definition of a block parser, read on first use.
  const block = (name: string): Schema => {
    if (!(name in definitions)) {
      // Taken before reading, so that a parser that reaches itself does not recurse.
      definitions[name] = {};
      const found = keySwitch(body(name));
      if (!found) throw new Error(`No key switch in ${name}`);
      Object.assign(definitions[name], object(found));
    }
    return { $ref: `#/definitions/${name}` };
  };

  const writeDeadlinePolicy = (): Schema => {
    const values = matches(
      body('parseWriteDeadlinePolicy'),
      '(expression_case value: (expression_list . (interpreted_string_literal) @value .))',
    )
      .map(({ value }) => literal(value))
      .filter(value => /^\w+$/.test(value));
    return choice(values);
  };

  const accountMappings = (): Schema => {
    const destination = block('parseAccountMapDest');
    return map(either(string, destination, list(destination)));
  };

  // What each block parser accepts.
  const PARSERS: Record<string, () => Schema> = {
    ...Object.fromEntries(BLOCKS.map(name => [name, () => block(name)])),
    getTLSConfig: () => block('parseTLS'),
    parseTLS: () => block('parseTLS'),
    parseUsers: () => list(block('parseUsers')),
    parseLeafUsers: () => list(block('parseLeafUsers')),
    parseRemoteLeafNodes: () => list(block('parseRemoteLeafNodes')),
    parseGateways: () => list(block('parseGateways')),
    parseProxiesTrusted: () => list(block('parseProxiesTrusted')),
    parseAccountExports: () => list(block('parseExportStreamOrService')),
    parseAccountImports: () => list(block('parseImportStreamOrService')),
    parseURLs: () => strings,
    parsePermSubjects: () => oneOrMore,
    parseStringArray: () => oneOrMore,
    parseAllowedConnectionTypes: () => oneOrMore,
    parseVariablePermissions: () => either(string, strings, block('parseSubjectPermission')),
    parseAllowResponses: () => either(boolean, block('parseAllowResponses')),
    parseAccounts: () => either(strings, map(block('parseAccounts'))),
    parseAccountMappings: accountMappings,
    parseAccountMsgTrace: () => either(string, block('parseAccountMsgTrace')),
    parseServiceLatency: () => either(string, block('latency')),
    parseTLSVersion: () => string,
    parseCompression: () => either(string, boolean, block('parseCompression')),
    parseJetStreamForAccount: () => either(boolean, enabled, block('parseJetStreamForAccount')),
    parseJetStream: () => either(boolean, enabled, block('parseJetStream')),
    parseDuration: () => duration,
    parseListen: () => listen,
    getStorageSize: () => size,
    parseWriteDeadlinePolicy: writeDeadlinePolicy,
  };

  // The value of a case with a type switch. `nested` is the key switch inside it, if any.
  function typeSwitched(statement: Node, called: string[], nested: KeySwitch | undefined): Schema {
    // A type switch is exhaustive only when its `default` reports the other types.
    const fallback = matches(statement, '(default_case) @fallback')[0]?.fallback;
    if (!fallback || !matches(statement, REPORTS).some(({ name }) => name.startIndex > fallback.startIndex)) return {};

    const branch = (type: string): Schema => {
      if (type === 'array') {
        const ofStrings =
          asserts([statement], 'string') ||
          calls([statement]).includes('parseURLs') ||
          has([statement], '(slice_type element: (type_identifier) @element (#eq? @element "string"))');
        return ofStrings ? strings : { type };
      }
      if (type !== 'object') return { type };
      if (nested) return object(nested);
      const parser = called.find(name => /^parseOCSP/.test(name));
      return parser ? PARSERS[parser]() : lookups([statement]) || { type };
    };

    const union = switchedTypes(statement).map(branch);
    return union.length > 1 ? either(...union) : union[0] || {};
  }

  // The schema of the value one case of a key switch reads.
  function infer(item: Case, key: string): Schema {
    const { nodes } = item;
    const called = calledParsers(nodes);
    const unknown = called.find(name => !PARSERS[name]);
    if (unknown) throw new Error(`Unknown parser ${unknown} of "${key}"`);
    if (MAPS[key]) return map(MAPS[key]);
    // Only a switch inside a loop reads keys; the others read values.
    const loops = has(nodes, '(range_clause) @range');
    const nested = loops ? switches(nodes).find(found => found.cases.length > 1) : undefined;
    if (VALUES[key]) return VALUES[key];
    if (calls(nodes).includes('processDest') || callsMethod(nodes, 'processDest')) return string;
    const types = within(nodes, TYPE_SWITCH)[0];
    if (types) return typeSwitched(types.switch, called, nested);
    if (nested) {
      const isList = asserts(nodes, '[]any');
      return isList ? list(object(nested)) : object(nested);
    }
    if (called.includes('parseURLs') && called.includes('parseURL')) return oneOrMore;
    if (called.length) return PARSERS[called[0]]();
    if (callsMethod(nodes, 'ParseDuration', 'time'))
      return { type: 'string', description: 'A Go duration such as "2m".' };
    if (within(nodes, NAME).some(({ name }) => name.text === 'setJetStreamEkCipher')) return string;
    return assertedValue(nodes);
  }

  // Latency is read by lookups, and its subject is required.
  definitions.latency = { ...lookups([body('parseServiceLatency')]), required: ['subject'] };
  const root = object(keySwitch(body('processConfigFileLine')) as KeySwitch);
  return document({
    title: 'nats-server.conf',
    description: 'The nats-server configuration as a JSON object, blocks as objects, variables resolved.',
    ...root,
    definitions,
  });
}

export async function convert(sources: string[]): Promise<Schema> {
  return server(await Promise.all(sources.map(source => parse('go', source))));
}

const generator = defineGenerator({
  app: 'nats',
  repository: REPOSITORY,
  versions: githubReleases(REPOSITORY, { versioning: semverVersioning, pages: 1 }),
  // A later file declares a name over an earlier one.
  sources: {
    options: 'server/opts.go',
    peer: 'server/ocsp_peer.go',
    responses: 'server/ocsp_responsecache.go',
    license: 'LICENSE',
  },
  convert: async ({ options, peer, responses, license }, { release }) => ({
    schemas: { server: await convert([options, peer, responses]) },
    // The licence names the repository and release it belongs to.
    // shared: Output has no `license`; `details` reaches emit all the same.
    details: { license: `${REPOSITORY} ${release.version}\n\n${license}` },
  }),
  expect: { server: { keys: 90, has: ['port', 'jetstream', 'accounts', 'authorization', 'tls'] } },
  source: 'options',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
