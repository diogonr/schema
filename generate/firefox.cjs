// Firefox publishes no schema of its prefs; policies.json has one that needs Firefox's own normalization. `prefs` is
// read from the files that hold the built-in defaults, `policies` from the schema Firefox validates against.
const path = require('node:path');
const { LineCounter, isScalar, parseDocument } = require('yaml');
const { DIALECT, emit } = require('../lib/emit.ts');
const { download } = require('../lib/upstream.ts');

const REPOSITORY = 'mozilla-firefox/firefox';
const PRODUCT = 'https://product-details.mozilla.org/1.0';
// In the order they apply. A branding's values differ between builds, so they are never a certain default.
const PREFS = [
  ['modules/libpref/init/StaticPrefList.yaml', 'yaml'],
  ['modules/libpref/init/all.js', 'js'],
  ['browser/app/profile/firefox.js', 'js'],
  ['browser/branding/official/pref/firefox-branding.js', 'branding'],
];
const POLICIES = 'browser/components/enterprisepolicies/schemas/policies-schema.json';
const TEXTS = 'browser/locales/en-US/browser/policies/policies-descriptions.ftl';

// A preprocessor line of a pref file, such as `#ifdef XP_WIN` or `#expand pref("a", __B__);`: word and the rest.
const DIRECTIVE =
  /^\s*#(ifdef|ifndef|if|elifdef|elifndef|elif|else|endif|define|undef|include|filter|unfilter|expand|literal|error)\b ?(.*)$/;
// A whole quoted string, "a\"b" or 'a'.
const STRING = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/s;
// A backslash escape: `\u00e9`, `\x41`, `\n`, `\"`…
const ESCAPE = /\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g;
const ESCAPES = { n: '\n', t: '\t', r: '\r' };

const unquote = text =>
  text.slice(1, -1).replace(ESCAPE, (_, c) => {
    if (c.length > 1) return String.fromCharCode(parseInt(c.slice(1), 16));
    return ESCAPES[c] ?? c;
  });

// `-1`, `0x1F` or a product such as `5 * 1024`.
const PRODUCT_OF_INTEGERS = /^-?(0x[\da-f]+|\d+)(\s*\*\s*(0x[\da-f]+|\d+))*$/i;

// `5 * 1024` and the like; anything naming a C++ constant has no value here.
function integer(text) {
  if (!PRODUCT_OF_INTEGERS.test(text)) return;
  const sign = text.startsWith('-') ? -1 : 1;
  const factors = text.replace(/^-/, '').split('*');
  return sign * factors.reduce((product, part) => product * Number(part.trim()), 1);
}

// Wrapped lines joined; blank lines, list items and numbered items stay on their own.
function prose(lines) {
  return lines
    .join('\n')
    .replace(/([^\n])\n(?![\n\s*•-]|\d+[.:])/g, '$1 ')
    .trim();
}

// `-----`, `=====` or `*****` rules and section headings.
const BANNER = /^\s*[-=*]{5,}|^\s*Prefs starting with/;
const LICENSE_NOTICE = /mozilla public|mozilla\.org\/MPL|obtain one at/i;

// Conditional depth, and the comment block that stands above the next definition.
function reader() {
  let depth = 0,
    comment = [];
  return {
    directive(line) {
      const match = line.match(DIRECTIVE);
      if (!match) return;
      if (/^if/.test(match[1])) depth++;
      else if (match[1] === 'endif') depth--;
      // `#expand` carries the line it applies to.
      return match[1] === 'expand' ? match[2] : '';
    },
    comment(text) {
      // Section banners describe no single pref.
      if (BANNER.test(text) || LICENSE_NOTICE.test(text)) comment = [];
      else comment.push(text.replace(/^ /, '').trimEnd());
    },
    take() {
      const text = prose(comment);
      comment = [];
      return text;
    },
    drop() {
      comment = [];
    },
    get depth() {
      return depth;
    },
    check(file) {
      if (depth) throw new Error(`Unbalanced conditionals in ${file}`);
    },
  };
}

// A float, possibly quoted or with the C++ `f` suffix.
const YAML_FLOAT = /^(-?\d+(\.\d+)?)f?$/;
// What the preprocessor leaves in the file as a YAML error: `value: @IS_NIGHTLY_BUILD@` is no plain scalar until the
// build fills it in, and a value repeated under `#ifdef` and `#else` is a duplicate key.
const PREPROCESSED = new Set(['BAD_SCALAR_START', 'DUPLICATE_KEY']);

// The conditional depth at the start of each line (1-based line numbers).
function depths(source) {
  const state = reader();
  const found = [0, 0];
  for (const line of source.split('\n')) {
    state.directive(line);
    found.push(state.depth);
  }
  state.check('StaticPrefList.yaml');
  return found;
}

// The entries of StaticPrefList.yaml as written: { name, type, value (a scalar node), description, conditional }.
// The file is a template for the preprocessor, so errors that only it explains are tolerated and the others throw.
function yamlEntries(source) {
  const counter = new LineCounter();
  const document = parseDocument(source, { lineCounter: counter, uniqueKeys: false });
  const error = document.errors.find(error => !PREPROCESSED.has(error.code));
  if (error) throw new Error(`StaticPrefList.yaml: ${error.message}`);
  const state = reader();
  const depth = depths(source);
  const lineOf = node => counter.linePos(node.range[0]).line;
  const found = [];
  let previous;
  for (const item of document.contents.items) {
    // The comment above the entry: a blank line ends a block, a preprocessor line does not. An indented comment
    // after the last field of the previous entry belongs to that entry's node, so it comes first.
    for (const line of [previous?.comment, item.commentBefore].filter(Boolean).join('\n').split('\n')) {
      if (!line) state.drop();
      else if (!DIRECTIVE.test(`#${line}`)) state.comment(line);
    }
    previous = item;
    const values = item.items.filter(pair => pair.key.value === 'value');
    const type = item.get('type');
    found.push({
      name: item.get('name'),
      type: typeof type === 'string' ? type.split(/\s/)[0] : type,
      value: values.at(-1)?.value,
      description: state.take(),
      conditional: depth[lineOf(item)] > 0 || values.some(pair => pair.value && depth[lineOf(pair.value)] > 0),
    });
  }
  return found;
}

// The kind of value a C++ type of StaticPrefList.yaml holds.
function yamlKind(name, type) {
  if (/bool/i.test(type)) return 'boolean';
  if (/int32|uint32/i.test(type)) return 'integer';
  if (/float/i.test(type)) return 'float';
  if (/String/.test(type)) return 'string';
  throw new Error(`Unknown type of ${name}: ${type}`);
}

// The value written, or undefined when it is not certain. A float stays text, and only a quoted string counts.
function yamlValue(kind, node) {
  if (!isScalar(node)) return;
  const quoted = node.type === 'QUOTE_DOUBLE' || node.type === 'QUOTE_SINGLE';
  const text = quoted ? node.value : node.source;
  if (kind === 'boolean') return typeof node.value === 'boolean' ? node.value : undefined;
  if (kind === 'integer') return quoted ? undefined : integer(text);
  if (kind === 'float') return YAML_FLOAT.exec(text)?.[1];
  if (quoted) return node.value;
}

// Definitions of StaticPrefList.yaml: { name, type, value (undefined unless certain), description }.
function yaml(source) {
  return yamlEntries(source).map(({ name, type, value: node, description, conditional }) => {
    const kind = yamlKind(name, type);
    const value = yamlValue(kind, node);
    return { name, kind, unsigned: /uint32/i.test(type), description, value: conditional ? undefined : value };
  });
}

// The start of a `pref(…)` or `sticky_pref(…)` call.
const PREF_START = /^\s*(sticky_)?pref\s*\(/;
// The whole call, `pref("name", value, locked); // trailing`. Groups: the quoted name, the value (strings, or anything
// up to a comma or `)` that is not a `//` comment) and the trailing comment.
const PREF_CALL =
  /^\s*(?:sticky_)?pref\s*\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*,\s*((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"',)]|\/(?!\/))+?)\s*(?:,\s*(?:sticky|locked)\s*)*\)\s*;[ \t]*(?:\/\/(.*))?/;
const CALL_END = /\)\s*;/;
// The opening `/*`, a leading `*` or the closing `*/` of a block comment line.
const BLOCK_COMMENT_MARKS = /^\s*(\/\*+|\*(?!\/))|\*+\/.*$/g;
// A value filled in by the build, such as `@MOZ_X@` or `__NAME__`.
const BUILD_PLACEHOLDER = /@\w+@|__[A-Z]\w*__/;

// The kind and value of the second argument of `pref()`.
function jsValue(raw) {
  if (raw === 'true' || raw === 'false') return { kind: 'boolean', value: raw === 'true' };
  if (integer(raw) !== undefined) return { kind: 'integer', value: integer(raw) };
  if (STRING.test(raw)) return { kind: 'string', value: unquote(raw) };
  return {};
}

// The definition of a matched call. `value` is the default when it is certain, `set` what the line sets it to.
function jsPref(call, comment, conditional) {
  const [, name, raw, trailing] = call;
  const { kind, value: written } = jsValue(raw);
  const value = BUILD_PLACEHOLDER.test(raw) ? undefined : written;
  const description = [comment, trailing?.trim()].filter(Boolean).join(' ');
  return {
    name: unquote(name),
    kind,
    description,
    value: conditional ? undefined : value,
    conditional,
    set: value,
  };
}

// `pref("name", value);` of the .js files.
function js(source) {
  const state = reader(),
    found = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const rest = state.directive(line);
    if (rest !== undefined) line = rest;
    if (!line.trim()) {
      // A blank line ends a comment block, a directive does not.
      if (rest === undefined) state.drop();
      continue;
    }
    const lineComment = line.match(/^\s*\/\/(.*)$/);
    if (lineComment) {
      state.comment(lineComment[1]);
      continue;
    }
    if (/^\s*\/\*/.test(line)) {
      const start = i;
      while (i < lines.length - 1 && !lines[i].includes('*/')) i++;
      for (const text of lines.slice(start, i + 1)) state.comment(text.replace(BLOCK_COMMENT_MARKS, ''));
      continue;
    }
    if (!PREF_START.test(line)) {
      state.drop();
      continue;
    }
    // A call may go over several lines.
    let text = line;
    let call = text.match(PREF_CALL);
    while (!call && i < lines.length - 1 && !CALL_END.test(text)) {
      text += `\n${lines[++i]}`;
      call = text.match(PREF_CALL);
    }
    if (!call) throw new Error(`Unreadable pref: ${text.slice(0, 200)}`);
    found.push(jsPref(call, state.take(), state.depth > 0));
  }
  state.check('a pref file');
  return found;
}

// Name to what its definitions say: { kinds, unknown, unsigned, description, value }.
function merged(files) {
  const all = new Map();
  for (const [text, format] of files) {
    for (const entry of format === 'yaml' ? yaml(text) : js(text)) {
      const pref = all.get(entry.name) || { kinds: new Set(), description: '' };
      all.set(entry.name, pref);
      if (entry.kind) pref.kinds.add(entry.kind);
      else pref.unknown = true;
      pref.unsigned ||= entry.unsigned;
      if (entry.description) pref.description = entry.description;
      const conditional = format === 'branding' || entry.conditional;
      if (format !== 'yaml' && conditional) {
        // It may or may not apply: only a repetition of the value keeps the default certain.
        if (entry.set === undefined || entry.set !== pref.value) pref.value = undefined;
      } else {
        // The .js files write floats as strings.
        pref.value = entry.value;
      }
    }
  }
  return all;
}

const INTEGER_RANGE = { minimum: -2147483648, maximum: 2147483647 };
const UNSIGNED_RANGE = { minimum: 0, maximum: 4294967295 };

function prefSchema({ kinds, unknown, unsigned, description, value: known }) {
  let value = known;
  let type;
  // A float pref is a string in user.js; a number is how JSON would write it.
  if (kinds.has('float') && [...kinds].every(kind => kind === 'float' || kind === 'string')) {
    type = ['string', 'number'];
    if (value !== undefined) value = String(value);
  } else if (kinds.size === 1 && !unknown) type = [...kinds][0];
  // Definitions of different kinds: neither a type nor a default is certain.
  else value = undefined;
  return {
    ...(type && { type }),
    ...(type === 'integer' && (unsigned ? UNSIGNED_RANGE : INTEGER_RANGE)),
    ...(description && { description }),
    ...(value !== undefined && { default: value }),
  };
}

// `files` as [text, 'yaml' | 'js' | 'branding'], in the order they apply.
function prefs(files) {
  const all = merged(files);
  const names = [...all.keys()].sort();
  return {
    $schema: DIALECT,
    title: 'Firefox prefs',
    type: 'object',
    properties: Object.fromEntries(names.map(name => [name, prefSchema(all.get(name))])),
    additionalProperties: { type: ['boolean', 'number', 'string'] },
  };
}

// Upstream is draft-07 with annotations of its own, and Firefox rewrites some shapes before validating (see
// PolicySchemaValidator.sys.mjs): the result accepts those shapes too. Older releases use types of their own.
const TRUTH = '^\\s*([Tt][Rr][Uu][Ee]|[Ff][Aa][Ll][Ss][Ee])\\s*$';
const OWN_TYPES = { URL: 'string', URLorEmpty: 'string', origin: 'string', JSON: ['object', 'array', 'string'] };
const types = node => [node.type, ...(node.anyOf || []).map(branch => branch.type)].flat().filter(Boolean);

// Keywords that only Mozilla's validator or editors read.
const DROPPED = ['$comment', 'format', 'contentMediaType', 'strict', '$schema'];

// `type` with Mozilla's own names replaced by JSON types.
function standardType(value) {
  const list = [...new Set([value].flat().flatMap(type => OWN_TYPES[type] || type))];
  return list.length > 1 ? list : list[0];
}

// One keyword of a node, its subschemas converted.
function standardKeyword(key, value) {
  if (key === 'properties' || key === 'patternProperties' || key === 'definitions')
    return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, standard(child)]));
  if (key === 'items' || key === 'additionalProperties') return standard(value);
  if (key === 'anyOf' || key === 'oneOf') return value.map(branch => standard(branch, true));
  if (key === 'type') return standardType(value);
  return value;
}

// The other shapes Firefox accepts for what a node declares.
function acceptedShapes(node, out) {
  const found = types(out);
  const extra = [];
  if (found.includes('boolean')) {
    if (!found.includes('number') && !found.includes('integer')) extra.push({ enum: [0, 1] });
    if (!found.includes('string')) extra.push({ type: 'string', pattern: TRUTH });
  }
  if (node.contentMediaType === 'application/json' && !found.includes('string'))
    extra.push({ type: 'string', contentMediaType: 'application/json' });
  return extra;
}

// `out`, or one of the `extra` shapes. The annotations stay outside the `anyOf`.
function widened(out, extra) {
  const { description, title, examples, deprecated, default: preset, anyOf, ...rest } = out;
  let branches = anyOf;
  if (!anyOf || Object.keys(rest).length) branches = [{ ...rest, ...(anyOf && { anyOf }) }];
  return {
    ...(title && { title }),
    ...(description && { description }),
    ...(examples && { examples }),
    ...(deprecated && { deprecated }),
    ...(preset !== undefined && { default: preset }),
    anyOf: [...branches, ...extra],
  };
}

// A node of the upstream schema as standard JSON Schema.
function standard(node, inUnion = false) {
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('x-') || DROPPED.includes(key)) continue;
    out[key] = standardKeyword(key, value);
  }
  // A branch that only named a format now allows anything.
  if (out.anyOf?.some(branch => !Object.keys(branch).length)) delete out.anyOf;
  // A branch is widened by the node that holds the union.
  if (inUnion) return out;
  const extra = acceptedShapes(node, out);
  return extra.length ? widened(out, extra) : out;
}

// A Fluent message `policy-Name = text`, with its indented continuation lines.
const POLICY_MESSAGE = /^policy-([\w-]+) *= *(.*(?:\n[ \t]+.*)*)/gm;
const BRAND = /\{ *-brand-short-name *\}/g;

const oneLine = text =>
  text
    .split('\n')
    .map(line => line.trim())
    .join(' ')
    .replace(BRAND, 'Firefox')
    .trim();

// Policy name to its description.
function texts(source = '') {
  return Object.fromEntries([...source.matchAll(POLICY_MESSAGE)].map(([, name, text]) => [name, oneLine(text)]));
}

function policies(source, ftl) {
  const upstream = JSON.parse(source);
  const described = texts(ftl);
  const properties = Object.fromEntries(
    Object.entries(upstream.properties).map(([name, policy]) => {
      const schema = standard(policy);
      return [name, schema.description || !described[name] ? schema : { ...schema, description: described[name] }];
    }),
  );
  const definitions = standard({ definitions: upstream.definitions || {} }).definitions;
  return {
    $schema: DIALECT,
    title: 'Firefox policies',
    type: 'object',
    required: ['policies'],
    // Firefox reports, and skips, a policy it does not know.
    properties: { policies: { type: 'object', additionalProperties: false, properties } },
    definitions,
  };
}

function convert({ files, schema, ftl }) {
  return { prefs: prefs(files), policies: policies(schema, ftl) };
}

const tag = version => `FIREFOX_${version.replace(/\./g, '_')}_RELEASE`;
const latest = async () => JSON.parse(await download(`${PRODUCT}/firefox_versions.json`)).LATEST_FIREFOX_VERSION;
// Releases, betas and ESR releases, newest first.
async function recent(since) {
  const { releases } = JSON.parse(await download(`${PRODUCT}/firefox.json`));
  const found = Object.entries(releases)
    .filter(([, release]) => Date.parse(release.date) >= since)
    .map(([key, release]) => ({ version: key.replace(/^firefox-/, ''), prerelease: release.category === 'dev' }))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  return found.length ? found : [{ version: await latest(), prerelease: false }];
}

// Throws when the schemas are evidently incomplete.
function checkComplete(names, list) {
  const counts = [Object.keys(names).length, Object.keys(list).length];
  const expected = [
    names['browser.startup.homepage'],
    names['javascript.enabled'],
    list.DisableTelemetry,
    list.ExtensionSettings,
  ];
  if (counts[0] < 4000 || counts[1] < 90 || !expected.every(Boolean))
    throw new Error(`Incomplete parse: ${counts[0]} prefs, ${counts[1]} policies`);
  return counts;
}

async function main(version, out = path.join(__dirname, '../firefox')) {
  version ||= await latest();
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${tag(version)}`;
  const files = await Promise.all(PREFS.map(async ([file, format]) => [await download(`${base}/${file}`), format]));
  const schema = await download(`${base}/${POLICIES}`);
  // Only releases whose schema lacks descriptions need the other file.
  const described = Object.values(JSON.parse(schema).properties).every(policy => policy.description);
  const ftl = described ? undefined : await download(`${base}/${TEXTS}`);
  const result = convert({ files, schema, ftl });
  const counts = checkComplete(result.prefs.properties, result.policies.properties.policies.properties);
  const license = await download('https://www.mozilla.org/media/MPL/2.0/index.txt');
  emit(out, { schemas: result, license, version, source: `https://github.com/${REPOSITORY}/tree/${tag(version)}` });
  console.log(`Firefox ${version}: ${counts[0]} prefs, ${counts[1]} policies`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
