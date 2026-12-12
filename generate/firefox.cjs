// Firefox publishes no schema of its prefs; policies.json has one that needs Firefox's own normalization. `prefs` is
// read from the files that hold the built-in defaults, `policies` from the schema Firefox validates against.
const path = require('node:path');
const fs = require('node:fs');
const { DIALECT, download, write, metadata } = require('../lib/schema.cjs');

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

const DIRECTIVE =
  /^\s*#(ifdef|ifndef|if|elifdef|elifndef|elif|else|endif|define|undef|include|filter|unfilter|expand|literal|error)\b ?(.*)$/;
const STRING = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/s;
const unquote = text =>
  text
    .slice(1, -1)
    .replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, c) =>
      c.length > 1 ? String.fromCharCode(parseInt(c.slice(1), 16)) : ({ n: '\n', t: '\t', r: '\r' }[c] ?? c),
    );
// `5 * 1024` and the like; anything naming a C++ constant has no value here.
const integer = text =>
  /^-?(0x[\da-f]+|\d+)(\s*\*\s*(0x[\da-f]+|\d+))*$/i.test(text)
    ? (text.startsWith('-') ? -1 : 1) *
      text
        .replace(/^-/, '')
        .split('*')
        .reduce((product, part) => product * Number(part.trim()), 1)
    : undefined;
function prose(lines) {
  return lines
    .join('\n')
    .replace(/([^\n])\n(?![\n\s*•-]|\d+[.:])/g, '$1 ')
    .trim();
}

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
      if (
        /^\s*[-=*]{5,}|^\s*Prefs starting with/.test(text) ||
        /mozilla public|mozilla\.org\/MPL|obtain one at/i.test(text)
      )
        comment = [];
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

// Definitions of StaticPrefList.yaml: { name, type, value (undefined unless certain), description }.
function yaml(source) {
  const state = reader(),
    found = [];
  let entry, block;
  for (const line of source.split('\n')) {
    if (block) {
      if (/^\s{4,}\S/.test(line)) {
        block.push(line.trim());
        continue;
      }
      entry.raw = block.join(' ');
      block = undefined;
    }
    if (state.directive(line) !== undefined) continue;
    let match;
    if ((match = line.match(/^\s*#(.*)$/))) state.comment(match[1]);
    else if ((match = line.match(/^- name: *(\S+)/))) {
      found.push((entry = { name: match[1], description: state.take(), conditional: state.depth > 0 }));
    } else if (entry && (match = line.match(/^ +(type|value): *(.*)$/))) {
      const [, key, text] = match;
      if (key === 'type') entry.type = text.split(/\s/)[0];
      else {
        if (state.depth > 0) entry.conditional = true;
        if (/^>-?$/.test(text)) block = [];
        else entry.raw = text.match(/^("(?:\\.|[^"\\])*"|'[^']*'|[^#]*)/)[1].trim();
      }
    } else if (!line.trim()) state.drop();
  }
  state.check('StaticPrefList.yaml');
  return found.map(({ name, type, raw = '', description, conditional }) => {
    const kind = /bool/i.test(type)
      ? 'boolean'
      : /int32|uint32/i.test(type)
        ? 'integer'
        : /float/i.test(type)
          ? 'float'
          : /String/.test(type)
            ? 'string'
            : undefined;
    if (!kind) throw new Error(`Unknown type of ${name}: ${type}`);
    let value;
    if (kind === 'boolean') value = { true: true, false: false }[raw];
    else if (kind === 'integer') value = integer(raw);
    else if (kind === 'float') value = raw.match(/^"?(-?\d+(\.\d+)?)f?"?$/)?.[1];
    else if (STRING.test(raw)) value = unquote(raw);
    return { name, kind, unsigned: /uint32/i.test(type), description, value: conditional ? undefined : value };
  });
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
    let match;
    if (!line.trim()) {
      if (rest === undefined) state.drop();
      continue;
    }
    if ((match = line.match(/^\s*\/\/(.*)$/))) {
      state.comment(match[1]);
      continue;
    }
    if (/^\s*\/\*/.test(line)) {
      const start = i;
      while (i < lines.length - 1 && !lines[i].includes('*/')) i++;
      for (const text of lines.slice(start, i + 1)) state.comment(text.replace(/^\s*(\/\*+|\*(?!\/))|\*+\/.*$/g, ''));
      continue;
    }
    if (!/^\s*(sticky_)?pref\s*\(/.test(line)) {
      state.drop();
      continue;
    }
    const call =
      /^\s*(?:sticky_)?pref\s*\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*,\s*((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"',)]|\/(?!\/))+?)\s*(?:,\s*(?:sticky|locked)\s*)*\)\s*;[ \t]*(?:\/\/(.*))?/;
    let text = line;
    while (!(match = text.match(call)) && i < lines.length - 1 && !/\)\s*;/.test(text)) text += `\n${lines[++i]}`;
    if (!match) throw new Error(`Unreadable pref: ${text.slice(0, 200)}`);
    const [, name, raw, trailing] = match;
    let kind, value;
    if (raw === 'true' || raw === 'false') {
      kind = 'boolean';
      value = raw === 'true';
    } else if (integer(raw) !== undefined) {
      kind = 'integer';
      value = integer(raw);
    } else if (STRING.test(raw)) {
      kind = 'string';
      value = unquote(raw);
    }
    // Substituted at build time.
    if (/@\w+@|__[A-Z]\w*__/.test(raw)) value = undefined;
    const description = [state.take(), trailing?.trim()].filter(Boolean).join(' ');
    found.push({
      name: unquote(name),
      kind,
      description,
      value: state.depth > 0 ? undefined : value,
      conditional: state.depth > 0,
      set: value,
    });
  }
  state.check('a pref file');
  return found;
}

// `files` as [text, 'yaml' | 'js' | 'branding'], in the order they apply.
function prefs(files) {
  const all = new Map();
  for (const [text, format] of files) {
    for (const entry of format === 'yaml' ? yaml(text) : js(text)) {
      const conditional = format === 'branding' || entry.conditional;
      const known = all.get(entry.name);
      const pref = known || { kinds: new Set(), description: '' };
      all.set(entry.name, pref);
      if (entry.kind) pref.kinds.add(entry.kind);
      else pref.unknown = true;
      pref.unsigned ||= entry.unsigned;
      if (entry.description) pref.description = entry.description;
      if (format !== 'yaml' && conditional) {
        // It may or may not apply: only a repetition of the value keeps the default certain.
        if (entry.set === undefined || entry.set !== pref.value) pref.value = undefined;
      } else {
        // The .js files write floats as strings.
        pref.value = entry.value;
      }
    }
  }
  const properties = {};
  for (const name of [...all.keys()].sort()) {
    const { kinds, unknown, unsigned, description } = all.get(name);
    let { value } = all.get(name);
    let type;
    // A float pref is a string in user.js; a number is how JSON would write it.
    if (kinds.has('float') && [...kinds].every(kind => kind === 'float' || kind === 'string')) {
      type = ['string', 'number'];
      if (value !== undefined) value = String(value);
    } else if (kinds.size === 1 && !unknown) type = [...kinds][0];
    else value = undefined;
    properties[name] = {
      ...(type && { type }),
      ...(type === 'integer' && { minimum: unsigned ? 0 : -2147483648, maximum: unsigned ? 4294967295 : 2147483647 }),
      ...(description && { description }),
      ...(value !== undefined && { default: value }),
    };
  }
  return {
    $schema: DIALECT,
    title: 'Firefox prefs',
    type: 'object',
    properties,
    additionalProperties: { type: ['boolean', 'number', 'string'] },
  };
}

// Upstream is draft-07 with annotations of its own, and Firefox rewrites some shapes before validating (see
// PolicySchemaValidator.sys.mjs): the result accepts those shapes too. Older releases use types of their own.
const TRUTH = '^\\s*([Tt][Rr][Uu][Ee]|[Ff][Aa][Ll][Ss][Ee])\\s*$';
const OWN_TYPES = { URL: 'string', URLorEmpty: 'string', origin: 'string', JSON: ['object', 'array', 'string'] };
const types = node => [node.type, ...(node.anyOf || []).map(branch => branch.type)].flat().filter(Boolean);
function standard(node, inUnion = false) {
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('x-') || ['$comment', 'format', 'contentMediaType', 'strict', '$schema'].includes(key)) continue;
    if (key === 'properties' || key === 'patternProperties' || key === 'definitions') {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, standard(child)]));
    } else if (key === 'items' || key === 'additionalProperties') out[key] = standard(value);
    else if (key === 'anyOf' || key === 'oneOf') out[key] = value.map(branch => standard(branch, true));
    else if (key === 'type') {
      const list = [...new Set([value].flat().flatMap(type => OWN_TYPES[type] || type))];
      out[key] = list.length > 1 ? list : list[0];
    } else out[key] = value;
  }
  // A branch that only named a format now allows anything.
  if (out.anyOf?.some(branch => !Object.keys(branch).length)) delete out.anyOf;
  if (inUnion) return out;
  const found = types(out);
  const extra = [];
  if (found.includes('boolean')) {
    if (!found.includes('number') && !found.includes('integer')) extra.push({ enum: [0, 1] });
    if (!found.includes('string')) extra.push({ type: 'string', pattern: TRUTH });
  }
  if (node.contentMediaType === 'application/json' && !found.includes('string'))
    extra.push({ type: 'string', contentMediaType: 'application/json' });
  if (!extra.length) return out;
  const { description, title, examples, deprecated, default: preset, anyOf, ...rest } = out;
  return {
    ...(title && { title }),
    ...(description && { description }),
    ...(examples && { examples }),
    ...(deprecated && { deprecated }),
    ...(preset !== undefined && { default: preset }),
    anyOf: [...(anyOf && !Object.keys(rest).length ? anyOf : [{ ...rest, ...(anyOf && { anyOf }) }]), ...extra],
  };
}
// Fluent messages `policy-Name = text`, with indented continuation lines.
function texts(source = '') {
  return Object.fromEntries(
    [...source.matchAll(/^policy-([\w-]+) *= *(.*(?:\n[ \t]+.*)*)/gm)].map(([, name, text]) => [
      name,
      text
        .split('\n')
        .map(line => line.trim())
        .join(' ')
        .replace(/\{ *-brand-short-name *\}/g, 'Firefox')
        .trim(),
    ]),
  );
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

async function main(version, out = path.join(__dirname, '../firefox')) {
  version ||= await latest();
  const base = `https://raw.githubusercontent.com/${REPOSITORY}/${tag(version)}`;
  const files = await Promise.all(PREFS.map(async ([file, format]) => [await download(`${base}/${file}`), format]));
  const schema = await download(`${base}/${POLICIES}`);
  // Only releases whose schema lacks descriptions need the other file.
  const ftl = Object.values(JSON.parse(schema).properties).every(policy => policy.description)
    ? undefined
    : await download(`${base}/${TEXTS}`);
  const result = convert({ files, schema, ftl });
  const names = result.prefs.properties;
  const list = result.policies.properties.policies.properties;
  const counts = [Object.keys(names).length, Object.keys(list).length];
  if (
    counts[0] < 4000 ||
    counts[1] < 90 ||
    !names['browser.startup.homepage'] ||
    !names['javascript.enabled'] ||
    !list.DisableTelemetry ||
    !list.ExtensionSettings
  ) {
    throw new Error(`Incomplete parse: ${counts[0]} prefs, ${counts[1]} policies`);
  }
  const license = await download('https://www.mozilla.org/media/MPL/2.0/index.txt');
  fs.rmSync(out, { recursive: true, force: true });
  const written = Object.entries(result).flatMap(([name, document]) => write(out, name, new Map([[name, document]])));
  fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), license);
  metadata(out, { version, source: `https://github.com/${REPOSITORY}/tree/${tag(version)}`, files: written });
  console.log(`Firefox ${version}: ${counts[0]} prefs, ${counts[1]} policies`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
