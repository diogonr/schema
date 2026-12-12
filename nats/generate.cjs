// NATS publishes no schema of nats-server.conf: its keys are read from the parser, the `switch` statements of
// server/opts.go. The JetStream stream and consumer configurations are the schemas nats-io/jsm.go publishes.
const path = require('node:path');
const fs = require('node:fs');
const semver = require('semver');
const { DIALECT, download, github, release, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'nats-io/nats-server';
const CLIENT = 'nats-io/jsm.go';
const SOURCES = ['server/opts.go', 'server/ocsp_peer.go', 'server/ocsp_responsecache.go'];

// Go source with comments removed. A copy with the insides of literals blanked keeps brace counting honest.
function prepare(source) {
  const code = source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`[^`]*`)|\/\/.*|\/\*[\s\S]*?\*\//g, (_, literal) => literal || ' ');
  const mask = code.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`[^`]*`/g, text => text[0] + '_'.repeat(text.length - 2) + text[0]);
  return { code, mask };
}
// The end of the block whose `{` is at or after `from`.
function close(mask, from) {
  for (let i = mask.indexOf('{', from), depth = 0; i < mask.length; i++) {
    if (mask[i] === '{') depth++;
    else if (mask[i] === '}' && !--depth) return i + 1;
  }
  throw new Error('Unbalanced braces');
}
const slice = ({ code, mask }, start, end) => ({ code: code.slice(start, end), mask: mask.slice(start, end) });

function functions(source) {
  const all = prepare(source), found = new Map();
  for (const match of all.mask.matchAll(/^func (?:\([^)]*\) )?(\w+)\(/gm)) {
    // The body opens with the brace that ends a line; `interface{}` in the signature does not.
    const open = match.index + all.mask.slice(match.index).search(/\{[ \t]*\n/);
    found.set(match[1], slice(all, open, close(all.mask, open)));
  }
  return found;
}

// The `switch` statements over a key, each with its cases at their own depth.
function switches(body) {
  const found = [];
  for (const match of body.mask.matchAll(/\bswitch (strings\.ToLower\(\w+\)|\w+) \{/g)) {
    const end = close(body.mask, match.index);
    const inner = slice(body, match.index + match[0].length, end - 1);
    const labels = [];
    let depth = 0;
    for (const token of inner.mask.matchAll(/[{}]|^[ \t]*(?:case ((?:"_*"(?:,\s*)?)+)|default):/gm)) {
      if (token[0] === '{') depth++;
      else if (token[0] === '}') depth--;
      else if (!depth) labels.push({ start: token.index, body: token.index + token[0].length, names: token[1] &&
        [...inner.code.slice(token.index, token.index + token[0].length).matchAll(/"([^"]*)"/g)].map(m => m[1]) });
    }
    const cases = labels.map((label, i) => ({ names: label.names, ...slice(inner, label.body, labels[i + 1]?.start ?? inner.code.length) }));
    if (cases.some(c => c.names)) found.push({ insensitive: match[1].startsWith('strings.'), cases, start: match.index });
  }
  return found;
}
// The key switch of a function: the one with the most cases.
const main_ = body => switches(body).sort((a, b) => b.cases.length - a.cases.length)[0];

const string = { type: 'string' }, boolean = { type: 'boolean' }, integer = { type: 'integer' };
const strings = { type: 'array', items: string };
const oneOrMore = { anyOf: [string, strings] };
const duration = { type: ['string', 'integer'], description: 'A Go duration such as "2m"; a bare number is seconds (deprecated).' };
const listen = { type: ['integer', 'string'], description: 'A port, or "host:port".' };
const size = { type: ['integer', 'string'], pattern: '^(-?[0-9]+[KMGT])?$', description: 'Bytes, or a string ending in K, M, G or T.' };
const enabled = { type: 'string', pattern: '^([Ee][Nn][Aa][Bb][Ll][Ee][Dd]?|[Dd][Ii][Ss][Aa][Bb][Ll][Ee][Dd]?)$' };
const TYPES = { int64: 'integer', float64: 'number', string: 'string', bool: 'boolean', '[]any': 'array', '[]string': 'array', 'map[string]any': 'object' };
// Read before the switch, so their case asserts nothing.
const VALUES = { system: { type: 'string' }, system_account: { type: 'string' } };
// Maps whose keys are the user's own, by the key that holds them.
const MAPS = { server_metadata: string, feature_flags: boolean, default_js_domain: string, resolver_preload: string, headers: string };

const insensitive = name => name.replace(/[a-z]/g, c => `[${c.toUpperCase()}${c}]`);

function server(sources) {
  const all = new Map(sources.flatMap(source => [...functions(source)]));
  const definitions = {};
  const body = name => {
    if (!all.has(name)) throw new Error(`No func ${name}`);
    return all.get(name);
  };
  // The object a key switch reads. Unknown keys are refused only where its `default` refuses them.
  function object(found) {
    const properties = {}, names = [];
    let fallback = '';
    for (const item of found.cases) {
      if (!item.names) { fallback = item.code; continue; }
      const [first, ...others] = item.names;
      const value = properties[first] || infer(item, first);
      for (const name of item.names) {
        properties[name] = value;
        names.push(name);
      }
      for (const name of others) properties[name] = { ...value, description: `Same as "${first}".` };
    }
    const closed = /unknownConfigFieldErr|[Uu]nknown field|return .*&configErr|unsupported field/.test(fallback);
    const patterns = {};
    if (closed) {
      // The parser folds case, and lets an unknown key pass when it is a variable used elsewhere.
      if (found.insensitive) patterns[`^(${names.map(insensitive).join('|')})$`] = {};
      if (fallback.includes('IsUsedVariable')) patterns['^[A-Z_][A-Z0-9_]*$'] = { description: 'A variable, referenced elsewhere as $NAME.' };
    }
    return { type: 'object', properties, ...(Object.keys(patterns).length && { patternProperties: patterns }), ...(closed && { additionalProperties: false }) };
  }
  const block = name => {
    if (!(name in definitions)) {
      definitions[name] = {};
      const found = main_(body(name));
      if (!found) throw new Error(`No key switch in ${name}`);
      Object.assign(definitions[name], object(found));
    }
    return { $ref: `#/definitions/${name}` };
  };
  const list = items => ({ type: 'array', items });
  const either = (...anyOf) => ({ anyOf });
  const map = values => ({ type: 'object', additionalProperties: values });
  // What each block parser accepts.
  const PARSERS = {
    ...Object.fromEntries(['parseCluster', 'parseGateway', 'parseLeafNodes', 'parseLeafAuthorization', 'parseAuthorization',
      'parseJetStreamLimits', 'parseJetStreamLimitsBatch', 'parseJetStreamTPM', 'parseWebsocket', 'parseMQTT', 'parseSimpleAuth',
      'parseAuthCallout', 'parseUserPermissions', 'parseAccountLimits', 'parseProxies', 'parseAccount', 'parseOCSPResponseCache',
      'parseOCSPPeer'].map(name => [name, () => block(name)])),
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
    parseAccountMappings: () => {
      const destination = block('parseAccountMapDest');
      return map(either(string, destination, list(destination)));
    },
    parseAccountMsgTrace: () => either(string, block('parseAccountMsgTrace')),
    parseServiceLatency: () => either(string, block('latency')),
    parseTLSVersion: () => string,
    parseCompression: () => either(string, boolean, block('parseCompression')),
    parseJetStreamForAccount: () => either(boolean, enabled, block('parseJetStreamForAccount')),
    parseJetStream: () => either(boolean, enabled, block('parseJetStream')),
    parseDuration: () => duration,
    parseListen: () => listen,
    getStorageSize: () => size,
    parseWriteDeadlinePolicy: () => ({ type: 'string', enum: [...body('parseWriteDeadlinePolicy').code.matchAll(/case "(\w+)":/g)].map(m => m[1]) }),
  };
  // `parseURL` and `parseCipher` check a string the case asserts itself.
  const CHECKS = ['parseURL', 'parseCipher', 'parseCurvePreferences', 'parseInt'];
  // Keys that are looked up by name, not switched over: every value is optional and nothing is refused.
  function lookups(code) {
    const found = [...code.matchAll(/\b\w+, ok :?= \w+\["(\w+)"\]|\bv, ok :?= \w+\["(\w+)"\]/g)];
    return found.length && { type: 'object', properties: Object.fromEntries(found.map((match, i) => {
      const name = match[1] || match[2];
      const part = code.slice(match.index, found[i + 1]?.index);
      const asserted = part.match(/\.\((int64|string|bool)\)/);
      return [name, part.includes('parseDuration') ? duration : asserted ? { type: TYPES[asserted[1]] } : {}];
    })) };
  }
  function infer(item, key) {
    const { code, mask } = item;
    const called = [...mask.matchAll(/(?<![.\w])((?:parse|getTLS|getStorage)\w*)\(/g)].map(m => m[1]).filter(name => !CHECKS.includes(name));
    const unknown = called.find(name => !PARSERS[name]);
    if (unknown) throw new Error(`Unknown parser ${unknown} of "${key}"`);
    if (MAPS[key]) return map(MAPS[key]);
    // Only a switch inside a loop reads keys; the others read values.
    const nested = /\brange\b/.test(mask) ? switches(item).find(s => s.cases.length > 1) : undefined;
    if (VALUES[key]) return VALUES[key];
    if (/processDest\(/.test(mask)) return string;
    // A type switch is exhaustive only when its `default` reports the other types.
    const types = mask.match(/switch (?:\w+ := )?(?:v|mv|dmv)\.\(type\) \{/);
    if (types) {
      const end = close(mask, types.index);
      const text = code.slice(types.index, end);
      if (!/default:[^]*?(configErr|Errorf)/.test(text)) return {};
      const cases = [...new Set([...text.matchAll(/case ([^:"]+):/g)].flatMap(m => m[1].split(', ')).filter(t => TYPES[t]))];
      const union = [...new Set(cases.map(t => TYPES[t]))].map(type => {
        if (type === 'array') return /\.\(string\)|parseURLs|\[\]string/.test(text) ? strings : { type };
        if (type !== 'object') return { type };
        if (nested) return object(nested);
        const parser = called.find(name => /^parseOCSP/.test(name));
        return parser ? PARSERS[parser]() : lookups(text) || { type };
      });
      return union.length > 1 ? either(...union) : union[0] || {};
    }
    if (nested) return /\.\(\[\]any\)/.test(mask) ? list(object(nested)) : object(nested);
    if (called.includes('parseURLs') && called.includes('parseURL')) return either(string, strings);
    if (called.length) return PARSERS[called[0]]();
    if (/time\.ParseDuration/.test(code)) return { type: 'string', description: 'A Go duration such as "2m".' };
    if (/setJetStreamEkCipher/.test(code)) return string;
    const asserted = [...new Set([...mask.matchAll(/\b(?:v|mv|dmv|pv|r|iv|uv)\.\((int64|string|bool|\[\]any|map\[string\]any)\)/g)].map(m => m[1]))];
    // The mask blanks literals only, so type names read the same there.
    if (asserted.includes('[]any')) return /\.\(string\)/.test(code) ? strings : { type: 'array' };
    if (asserted.length !== 1) return {};
    const schema = { type: TYPES[asserted[0]] };
    if (code.includes('> 1<<31-1')) schema.maximum = 2147483647;
    if (code.includes('n > math.MaxUint8')) Object.assign(schema, { minimum: 1, maximum: 255 });
    if (code.includes('> 0xFFFF')) Object.assign(schema, { minimum: 0, maximum: 65535 });
    return schema;
  }

  // Latency is read by lookups, and its subject is required.
  definitions.latency = { ...lookups(body('parseServiceLatency').code), required: ['subject'] };
  const root = object(main_(body('processConfigFileLine')));
  return { $schema: DIALECT, title: 'nats-server.conf', description: 'The nats-server configuration as a JSON object, blocks as objects, variables resolved.', ...root, definitions };
}

function convert(sources, configurations = {}) {
  return new Map([
    ...(sources ? [['server', server(sources)]] : []),
    // Upstream's own schema, already draft-07.
    ...Object.entries(configurations).map(([name, text]) => {
      const schema = JSON.parse(text);
      if (schema.$schema !== DIALECT || /"\$ref"/.test(text)) throw new Error(`Unexpected shape of ${name}_configuration.json`);
      return [name, schema];
    }),
  ]);
}

// Releases, newest version first.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(item => !item.draft && semver.valid(item.tag_name))
    .map(item => ({ version: item.tag_name, prerelease: item.prerelease || !!semver.prerelease(item.tag_name), published: Date.parse(item.published_at) }))
    .sort((a, b) => semver.rcompare(a.version, b.version));
}
async function recent(since) {
  const all = await releases();
  const found = all.filter(item => item.published >= since);
  const list = found.length ? found : all.filter(item => !item.prerelease).slice(0, 1);
  if (!list.length) throw new Error('No nats-server release');
  return list.map(({ version, prerelease }) => ({ version, prerelease }));
}

async function main(version, out = path.join(__dirname, 'schemas')) {
  version ||= (await releases()).find(item => !item.prerelease)?.version;
  if (!version) throw new Error('No nats-server release');
  const raw = (repository, tag, file) => `https://raw.githubusercontent.com/${repository}/${tag}/${file}`;
  const client = await release(CLIENT);
  const sources = await Promise.all(SOURCES.map(file => download(raw(REPOSITORY, version, file))));
  const configurations = {};
  for (const name of ['stream', 'consumer']) {
    configurations[name] = await download(raw(CLIENT, client, `schemas/jetstream/api/v1/${name}_configuration.json`));
  }
  const documents = convert(sources, configurations);
  const counts = Object.fromEntries([...documents].map(([name, schema]) => [name, Object.keys(schema.properties).length]));
  const root = documents.get('server').properties;
  if (counts.server < 90 || counts.stream < 30 || counts.consumer < 30 || !['port', 'jetstream', 'accounts', 'authorization', 'tls'].every(key => root[key])) {
    throw new Error(`Incomplete parse: ${JSON.stringify(counts)}`);
  }
  const licenses = [];
  for (const [repository, tag] of [[REPOSITORY, version], [CLIENT, client]]) {
    licenses.push(`${repository} ${tag}\n\n${await download(raw(repository, tag, 'LICENSE'))}`);
  }
  fs.rmSync(out, { recursive: true, force: true });
  const files = [...documents].flatMap(([name, schema]) => write(out, name, new Map([[name, schema]])));
  fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), licenses.join('\n'));
  metadata(out, { version, source: raw(REPOSITORY, version, SOURCES[0]), jetstream: `https://github.com/${CLIENT}/tree/${client}/schemas/jetstream/api/v1`, files });
  console.log(`nats-server ${version}, jsm.go ${client}: ${Object.entries(counts).map(([name, count]) => `${count} ${name} keys`).join(', ')}`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
