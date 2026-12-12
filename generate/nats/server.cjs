// NATS publishes no schema of nats-server.conf: its keys are read from the parser, the `switch` statements of
// server/opts.go. The JetStream configurations are ./jetstream.cjs.
const path = require('node:path');
const semver = require('semver');
const { DIALECT, download, github, emit, newestStable, releasedSince } = require('../../lib/schema.cjs');

const REPOSITORY = 'nats-io/nats-server';
const SOURCES = ['server/opts.go', 'server/ocsp_peer.go', 'server/ocsp_responsecache.go'];

// A Go string, rune or raw literal: "a \" b", 'x', `any
// text`.
const STRING_OR_RUNE = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`;
const RAW = '`[^`]*`';
const LITERAL = `${STRING_OR_RUNE}|${RAW}`;
const EVERY_LITERAL = new RegExp(LITERAL, 'g');
// A literal (kept in group 1, so that "http://x" is not cut), a `// line` comment or a `/* block */` comment.
const LITERAL_OR_COMMENT = new RegExp(String.raw`(${LITERAL})|\/\/.*|\/\*[\s\S]*?\*\/`, 'g');

// The same length as the literal, with only its quotes left: "a{b" becomes "___".
const blank = literal => literal[0] + '_'.repeat(literal.length - 2) + literal[0];

// Go source with comments removed. A copy with the insides of literals blanked keeps brace counting honest.
function prepare(source) {
  const code = source.replace(LITERAL_OR_COMMENT, (_, literal) => literal || ' ');
  const mask = code.replace(EVERY_LITERAL, blank);
  return { code, mask };
}

// The end of the block whose `{` is at or after `from`.
function close(mask, from) {
  let depth = 0;
  for (let i = mask.indexOf('{', from); i < mask.length; i++) {
    if (mask[i] === '{') depth++;
    else if (mask[i] === '}') {
      depth--;
      if (!depth) return i + 1;
    }
  }
  throw new Error('Unbalanced braces');
}

// The same part of both copies of a source.
const slice = ({ code, mask }, start, end) => ({ code: code.slice(start, end), mask: mask.slice(start, end) });

// `func name(` or `func (o *Options) name(`.
const FUNCTION = /^func (?:\([^)]*\) )?(\w+)\(/gm;
// The brace that ends a line.
const BODY_OPENING = /\{[ \t]*\n/;

// Function name to its body.
function functions(source) {
  const all = prepare(source);
  const found = new Map();
  for (const match of all.mask.matchAll(FUNCTION)) {
    // The body opens with the brace that ends a line; `interface{}` in the signature does not.
    const open = match.index + all.mask.slice(match.index).search(BODY_OPENING);
    const end = close(all.mask, open);
    found.set(match[1], slice(all, open, end));
  }
  return found;
}

// `switch k {` or `switch strings.ToLower(mk) {`; a type switch does not match.
const KEY_SWITCH = /\bswitch (strings\.ToLower\(\w+\)|\w+) \{/g;
// A brace, or the label of a case: `case "a", "b":` (literals blanked: `case "_", "_":`) or `default:`.
const BRACE_OR_LABEL = /[{}]|^[ \t]*(?:case ((?:"_*"(?:,\s*)?)+)|default):/gm;
const QUOTED = /"([^"]*)"/g;

// The labels of a `switch` body that are not inside a nested block. `names` is undefined for `default`.
function caseLabels(inner) {
  const labels = [];
  let depth = 0;
  for (const match of inner.mask.matchAll(BRACE_OR_LABEL)) {
    const [token, quotedNames] = match;
    if (token === '{') depth++;
    else if (token === '}') depth--;
    else if (!depth) {
      const start = match.index;
      const end = start + token.length;
      // The names are read from the code: the mask has blanked them.
      const names = quotedNames && [...inner.code.slice(start, end).matchAll(QUOTED)].map(name => name[1]);
      labels.push({ start, body: end, names });
    }
  }
  return labels;
}

// Each case of a `switch` body: its names and the code up to the next label.
function caseBodies(inner) {
  const labels = caseLabels(inner);
  return labels.map((label, i) => {
    const end = labels[i + 1]?.start ?? inner.code.length;
    return { names: label.names, ...slice(inner, label.body, end) };
  });
}

// The `switch` statements over a key, each with its cases at their own depth.
function switches(body) {
  const found = [];
  for (const match of body.mask.matchAll(KEY_SWITCH)) {
    const [opening, subject] = match;
    const end = close(body.mask, match.index);
    const inner = slice(body, match.index + opening.length, end - 1);
    const cases = caseBodies(inner);
    const hasNamedCase = cases.some(item => item.names);
    if (hasNamedCase) found.push({ insensitive: subject.startsWith('strings.'), cases, start: match.index });
  }
  return found;
}

// The key switch of a function: the one with the most cases.
const keySwitch = body => switches(body).sort((a, b) => b.cases.length - a.cases.length)[0];

const string = { type: 'string' },
  boolean = { type: 'boolean' },
  _integer = { type: 'integer' };
const strings = { type: 'array', items: string };
const oneOrMore = { anyOf: [string, strings] };
const duration = {
  type: ['string', 'integer'],
  description: 'A Go duration such as "2m"; a bare number is seconds (deprecated).',
};
const listen = { type: ['integer', 'string'], description: 'A port, or "host:port".' };
const size = {
  type: ['integer', 'string'],
  pattern: '^(-?[0-9]+[KMGT])?$',
  description: 'Bytes, or a string ending in K, M, G or T.',
};
const enabled = { type: 'string', pattern: '^([Ee][Nn][Aa][Bb][Ll][Ee][Dd]?|[Dd][Ii][Ss][Aa][Bb][Ll][Ee][Dd]?)$' };
const TYPES = {
  int64: 'integer',
  float64: 'number',
  string: 'string',
  bool: 'boolean',
  '[]any': 'array',
  '[]string': 'array',
  'map[string]any': 'object',
};
// Read before the switch, so their case asserts nothing.
const VALUES = { system: { type: 'string' }, system_account: { type: 'string' } };
// Maps whose keys are the user's own, by the key that holds them.
const MAPS = {
  server_metadata: string,
  feature_flags: boolean,
  default_js_domain: string,
  resolver_preload: string,
  headers: string,
};

// `port` as a pattern that accepts any case: `[Pp][Oo][Rr][Tt]`.
const insensitive = name => name.replace(/[a-z]/g, c => `[${c.toUpperCase()}${c}]`);

const list = items => ({ type: 'array', items });
const either = (...anyOf) => ({ anyOf });
const map = values => ({ type: 'object', additionalProperties: values });

// What a `default` case says when it refuses unknown keys, such as `err := &unknownConfigFieldErr{` or
// `return &configErr{tk, "unsupported field"}`.
const REFUSES_UNKNOWN = /unknownConfigFieldErr|[Uu]nknown field|return .*&configErr|unsupported field/;

// Whether unknown keys are refused, and the patterns that still let some through.
function strictness(found, fallback, names) {
  const closed = REFUSES_UNKNOWN.test(fallback);
  const patterns = {};
  if (closed) {
    // The parser folds case, and lets an unknown key pass when it is a variable used elsewhere.
    if (found.insensitive) patterns[`^(${names.map(insensitive).join('|')})$`] = {};
    if (fallback.includes('IsUsedVariable'))
      patterns['^[A-Z_][A-Z0-9_]*$'] = { description: 'A variable, referenced elsewhere as $NAME.' };
  }
  return { closed, patterns };
}

// `v, ok := m["name"]`, or with another variable in front of `ok`.
const LOOKUP = /\b\w+, ok :?= \w+\["(\w+)"\]|\bv, ok :?= \w+\["(\w+)"\]/g;
// The type assertion on a looked-up value: `v.(int64)`.
const LOOKUP_ASSERTION = /\.\((int64|string|bool)\)/;

// The value of a looked-up key, from the code between its lookup and the next one.
function lookedUpValue(code) {
  if (code.includes('parseDuration')) return duration;
  const asserted = code.match(LOOKUP_ASSERTION);
  return asserted ? { type: TYPES[asserted[1]] } : {};
}

// Keys that are looked up by name, not switched over: every value is optional and nothing is refused.
function lookups(code) {
  const found = [...code.matchAll(LOOKUP)];
  if (!found.length) return found.length;
  const properties = found.map((match, i) => {
    const name = match[1] || match[2];
    const part = code.slice(match.index, found[i + 1]?.index);
    return [name, lookedUpValue(part)];
  });
  return { type: 'object', properties: Object.fromEntries(properties) };
}

// A call of a parser, such as `parseTLS(` or `getStorageSize(`, but not `x.parseFoo(`.
const PARSER_CALL = /(?<![.\w])((?:parse|getTLS|getStorage)\w*)\(/g;
// `parseURL` and `parseCipher` check a string the case asserts itself.
const CHECKS = ['parseURL', 'parseCipher', 'parseCurvePreferences', 'parseInt'];

// The parsers a case calls that decide what its value may be.
function calledParsers(mask) {
  const names = [...mask.matchAll(PARSER_CALL)].map(match => match[1]);
  return names.filter(name => !CHECKS.includes(name));
}

// `switch v := v.(type) {`, over a value rather than a key.
const TYPE_SWITCH = /switch (?:\w+ := )?(?:v|mv|dmv)\.\(type\) \{/;
// A `default` that reports the other types. `[^]` is any character, newlines included.
// biome-ignore lint/correctness/noEmptyCharacterClassInRegex: see above
const REPORTING_DEFAULT = /default:[^]*?(configErr|Errorf)/;
// `case int64:` or `case []any, []string:`.
const TYPE_CASE = /case ([^:"]+):/g;

// The JSON types named by the cases of a type switch, in order and without repeats.
function switchedTypes(text) {
  const goTypes = [...text.matchAll(TYPE_CASE)].flatMap(match => match[1].split(', ')).filter(type => TYPES[type]);
  const known = [...new Set(goTypes)];
  return [...new Set(known.map(type => TYPES[type]))];
}

// An assertion such as `v.(string)` or `mv.(map[string]any)`.
const ASSERTION = /\b(?:v|mv|dmv|pv|r|iv|uv)\.\((int64|string|bool|\[\]any|map\[string\]any)\)/g;

// The range a case checks a number against.
function bounds(code) {
  const range = {};
  if (code.includes('> 1<<31-1')) range.maximum = 2147483647;
  if (code.includes('n > math.MaxUint8')) Object.assign(range, { minimum: 1, maximum: 255 });
  if (code.includes('> 0xFFFF')) Object.assign(range, { minimum: 0, maximum: 65535 });
  return range;
}

// The value of a case that calls no parser: its type assertions say what it takes.
function assertedValue({ code, mask }) {
  // The mask blanks literals only, so type names read the same there.
  const asserted = [...new Set([...mask.matchAll(ASSERTION)].map(match => match[1]))];
  if (asserted.includes('[]any')) return /\.\(string\)/.test(code) ? strings : { type: 'array' };
  if (asserted.length !== 1) return {};
  return { type: TYPES[asserted[0]], ...bounds(code) };
}

function server(sources) {
  const all = new Map(sources.flatMap(source => [...functions(source)]));
  const definitions = {};

  const body = name => {
    if (!all.has(name)) throw new Error(`No func ${name}`);
    return all.get(name);
  };

  // The object a key switch reads. Unknown keys are refused only where its `default` refuses them.
  function object(found) {
    const properties = {};
    const names = [];
    let fallback = '';
    for (const item of found.cases) {
      if (!item.names) {
        fallback = item.code;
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
  const block = name => {
    if (!(name in definitions)) {
      // Taken before reading, so that a parser that reaches itself does not recurse.
      definitions[name] = {};
      const found = keySwitch(body(name));
      if (!found) throw new Error(`No key switch in ${name}`);
      Object.assign(definitions[name], object(found));
    }
    return { $ref: `#/definitions/${name}` };
  };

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

  const writeDeadlinePolicy = () => {
    const { code } = body('parseWriteDeadlinePolicy');
    const values = [...code.matchAll(/case "(\w+)":/g)].map(match => match[1]);
    return { type: 'string', enum: values };
  };

  const accountMappings = () => {
    const destination = block('parseAccountMapDest');
    return map(either(string, destination, list(destination)));
  };

  // What each block parser accepts.
  const PARSERS = {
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
  function typeSwitched({ code, mask }, start, called, nested) {
    const end = close(mask, start);
    const text = code.slice(start, end);
    // A type switch is exhaustive only when its `default` reports the other types.
    if (!REPORTING_DEFAULT.test(text)) return {};

    const branch = type => {
      if (type === 'array') {
        const ofStrings = /\.\(string\)|parseURLs|\[\]string/.test(text);
        return ofStrings ? strings : { type };
      }
      if (type !== 'object') return { type };
      if (nested) return object(nested);
      const parser = called.find(name => /^parseOCSP/.test(name));
      return parser ? PARSERS[parser]() : lookups(text) || { type };
    };

    const union = switchedTypes(text).map(branch);
    return union.length > 1 ? either(...union) : union[0] || {};
  }

  // The schema of the value one case of a key switch reads.
  function infer(item, key) {
    const { code, mask } = item;
    const called = calledParsers(mask);
    const unknown = called.find(name => !PARSERS[name]);
    if (unknown) throw new Error(`Unknown parser ${unknown} of "${key}"`);
    if (MAPS[key]) return map(MAPS[key]);
    // Only a switch inside a loop reads keys; the others read values.
    const loops = /\brange\b/.test(mask);
    const nested = loops ? switches(item).find(found => found.cases.length > 1) : undefined;
    if (VALUES[key]) return VALUES[key];
    if (/processDest\(/.test(mask)) return string;
    const types = mask.match(TYPE_SWITCH);
    if (types) return typeSwitched(item, types.index, called, nested);
    if (nested) {
      const isList = /\.\(\[\]any\)/.test(mask);
      return isList ? list(object(nested)) : object(nested);
    }
    if (called.includes('parseURLs') && called.includes('parseURL')) return either(string, strings);
    if (called.length) return PARSERS[called[0]]();
    if (/time\.ParseDuration/.test(code)) return { type: 'string', description: 'A Go duration such as "2m".' };
    if (/setJetStreamEkCipher/.test(code)) return string;
    return assertedValue(item);
  }

  // Latency is read by lookups, and its subject is required.
  definitions.latency = { ...lookups(body('parseServiceLatency').code), required: ['subject'] };
  const root = object(keySwitch(body('processConfigFileLine')));
  return {
    $schema: DIALECT,
    title: 'nats-server.conf',
    description: 'The nats-server configuration as a JSON object, blocks as objects, variables resolved.',
    ...root,
    definitions,
  };
}

const convert = sources => new Map([['server', server(sources)]]);

// Releases, newest version first.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(item => !item.draft && semver.valid(item.tag_name))
    .map(item => ({
      version: item.tag_name,
      prerelease: item.prerelease || !!semver.prerelease(item.tag_name),
      published: Date.parse(item.published_at),
    }))
    .sort((a, b) => semver.rcompare(a.version, b.version));
}
const recent = async since => releasedSince(await releases(), since, 'nats-server');

async function main(version, out = path.join(__dirname, '../../nats/server')) {
  version ||= newestStable(await releases(), 'nats-server');
  const raw = (repository, tag, file) => `https://raw.githubusercontent.com/${repository}/${tag}/${file}`;
  const sources = await Promise.all(SOURCES.map(file => download(raw(REPOSITORY, version, file))));
  const documents = convert(sources);
  const root = documents.get('server').properties;
  const count = Object.keys(root).length;
  const expected = ['port', 'jetstream', 'accounts', 'authorization', 'tls'];
  if (count < 90 || !expected.every(key => root[key])) throw new Error(`Incomplete parse: ${count} keys`);
  const license = `${REPOSITORY} ${version}\n\n${await download(raw(REPOSITORY, version, 'LICENSE'))}`;
  emit(out, { schemas: Object.fromEntries(documents), license, version, source: raw(REPOSITORY, version, SOURCES[0]) });
  console.log(`nats-server ${version}: ${count} keys`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
