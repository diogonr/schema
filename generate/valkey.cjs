// Valkey publishes no schema. src/config.c is the table it loads valkey.conf against; the annotated valkey.conf
// describes the directives.
const path = require('node:path');
const fs = require('node:fs');
const semver = require('semver');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'valkey-io/valkey';

// Comments and literals are matched together, so that neither is read inside the other.
const uncomment = source =>
  source.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_, literal) => literal || ' ',
  );
const string = text => (/^"(?:\\.|[^"\\\n])*"$/.test(text) ? text.slice(1, -1).replace(/\\(.)/g, '$1') : undefined);

// `#define NAME value` of server.h, where there is one value only.
function defines(header) {
  const found = new Map();
  for (const [, name, value] of uncomment(header).matchAll(/^[ \t]*#[ \t]*define[ \t]+(\w+)[ \t]+(\S[^\n]*)$/gm)) {
    found.set(name, found.has(name) && found.get(name) !== value.trim() ? undefined : value.trim());
  }
  return found;
}
const LIMITS = { INT_MIN: -2147483648, INT_MAX: 2147483647, UINT_MAX: 4294967295 };
// An integer expression of literals, `*` and `<<`. Limits of 64 bits are left out.
function number(text, macros, seen = 0) {
  const shift = text.split('<<');
  if (shift.length === 2) {
    const [a, b] = shift.map(part => number(part, macros, seen));
    return a === undefined || b === undefined ? undefined : a * 2 ** b;
  }
  let product = 1;
  for (const part of text
    .replace(/[()]/g, '')
    .split('*')
    .map(part => part.trim())) {
    const value = /^-?\d+(u?ll?)?$/i.test(part)
      ? parseInt(part, 10)
      : (LIMITS[part] ?? (seen < 5 && macros.get(part) ? number(macros.get(part), macros, seen + 1) : undefined));
    if (value === undefined) return;
    product *= value;
  }
  return product;
}

// The entries of static_configs[], each as its macro and arguments.
function entries(source) {
  const table = source.match(/\bstandardConfig static_configs\[\]\s*=\s*\{([\s\S]*?)\{\s*NULL\s*\}/)?.[1];
  if (!table) throw new Error('No static_configs[]');
  // Only debug builds that log requests have these.
  const built = table.replace(/^#ifdef LOG_REQ_RES$[\s\S]*?^#endif$/gm, '');
  return [...built.matchAll(/\bcreate(\w+)Config\(((?:"(?:\\.|[^"\\\n])*"|\([^()]*\)|[^()"])*)\)/g)].map(
    ([, kind, body]) => ({
      kind,
      args: body.match(/(?:"(?:\\.|[^"\\\n])*"|\([^()]*\)|[^,"()])+/g).map(part => part.trim()),
    }),
  );
}
function enums(source) {
  return new Map(
    [...source.matchAll(/\bconfigEnum (\w+)\[\]\s*=\s*\{([\s\S]*?)\};/g)].map(([, name, body]) => [
      name,
      [...body.matchAll(/\{\s*"([^"]*)",\s*([^{}]*?)\s*\}/g)].map(([, value, constant]) => [value, constant]),
    ]),
  );
}

// The comment block above each directive of the annotated file, set or commented out.
function descriptions(conf, names) {
  const real = new Map(),
    commented = new Map();
  let block = [],
    used = false,
    previous = '';
  for (const line of conf.split('\n').map(line => line.trimEnd())) {
    const set = line.match(/^([a-z][\w-]*)(\s|$)/);
    const off = line.match(/^# ?([a-z][\w-]*)( (?:"[^"]*"|\S+)){1,6}$/);
    // Prose also starts lines with these words; an example stands apart, is short and ends no sentence.
    const example =
      off &&
      names.has(off[1]) &&
      !/[.,:;]$/.test(line) &&
      (previous === '' || previous === '#' || used || line.split(' ').length <= 3);
    const name = set && names.has(set[1]) ? set[1] : example ? off[1] : undefined;
    if (name) {
      const target = set ? real : commented;
      const text = block
        .filter(line => !/^[-=*]{4,}$/.test(line))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      if (text && !target.has(name)) target.set(name, text);
      used = true;
    } else if (/^##/.test(line)) {
      block = [];
      used = false;
    } else if (line.startsWith('#')) {
      // Prose after a gap starts over: what came before belongs to another directive.
      if ((used && line !== '#') || previous === '') {
        block = [];
        used = false;
      }
      if (!used) block.push(line.replace(/^# ?/, ''));
    } else if (line) {
      block = [];
      used = false;
    }
    previous = line;
  }
  return new Map([...commented, ...real]);
}

const anyCase = word => [...word].map(c => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c)).join('');
const either = words => `(${words.map(anyCase).join('|')})`;
// Valkey compares these whatever their case. The enum is there for completion, the pattern for other spellings.
function words(values) {
  const booleans = values.includes('yes') || values.includes('no');
  return {
    anyOf: [
      { type: 'string', enum: values },
      ...(booleans ? [{ type: 'boolean' }] : []),
      { type: 'string', pattern: `^${either(values)}$` },
    ],
  };
}
const several = items => ({ anyOf: [items, { type: 'array', items }] });
const TEXT = { type: 'string' };
const SCALAR = { type: ['string', 'number'] };

function numeric([lower, upper], conf, macros) {
  const min = number(lower, macros),
    max = number(upper, macros);
  const safe = value => value !== undefined && Number.isSafeInteger(value);
  if (/\bOCTAL_CONFIG\b/.test(conf)) {
    // Written and read in octal: the digits of `700`, not the number.
    return { type: ['integer', 'string'], minimum: 0, maximum: 777, pattern: '^[0-7]{1,4}$' };
  }
  const memory = /\bMEMORY_CONFIG\b/.test(conf),
    signed = /\bSIGNED_MEMORY_CONFIG\b/.test(conf),
    percent = /\bPERCENT_CONFIG\b/.test(conf);
  const forms = memory
    ? [
        `\\d+(${either(['b', 'k', 'kb', 'm', 'mb', 'g', 'gb'])})?`,
        ...(signed ? ['-\\d+'] : []),
        ...(percent ? ['\\d+%'] : []),
      ]
    : ['-?\\d+'];
  // A negative number stands for a percentage, which the file writes with `%`.
  const minimum = percent ? 0 : min;
  return {
    type: ['integer', 'string'],
    ...(safe(minimum) && { minimum }),
    ...(safe(max) && { maximum: max }),
    pattern: `^(${forms.join('|')})$`,
  };
}

// Directives of several arguments, which the file may also repeat.
const SPECIAL = {
  dir: TEXT,
  'notify-keyspace-events': TEXT,
  'oom-score-adj-values': { anyOf: [TEXT, { type: 'array', items: SCALAR }] },
  'latency-tracking-info-percentiles': { anyOf: [SCALAR, { type: 'array', items: SCALAR }] },
};

function convert(text, conf = '', header = '') {
  const source = uncomment(text);
  const lists = enums(source),
    macros = defines(header);
  const properties = {},
    aliases = [];
  for (const { kind, args } of entries(source)) {
    const name = string(args[0]),
      alias = string(args[1]);
    if (name === undefined) throw new Error(`A name is not a literal: ${args[0]}`);
    let schema, value;
    if (kind === 'Bool') {
      schema = words(['yes', 'no']);
      const set = number(args[4], macros);
      if (set !== undefined) value = set ? 'yes' : 'no';
    } else if (kind === 'String' || kind === 'SDS') {
      schema = TEXT;
      const set = args[5];
      value = string(set) ?? string(macros.get(set) ?? '');
    } else if (kind === 'Enum') {
      const choices = lists.get(args[3]);
      if (!choices) throw new Error(`Unknown values of ${name}: ${args[3]}`);
      const values = choices.map(([choice]) => choice);
      if (/\bMULTI_ARG_CONFIG\b/.test(args[2])) {
        schema = {
          anyOf: [
            { type: 'string', pattern: `^\\s*(${either(values)}(\\s+|$))*$` },
            { type: 'array', items: words(values) },
          ],
        };
      } else {
        schema = words(values);
        value = choices.find(([, constant]) => constant === args[5])?.[0];
      }
    } else if (kind === 'Special') {
      schema = SPECIAL[name] || several(TEXT);
    } else if (/^(Int|UInt|Long|ULong|LongLong|ULongLong|SizeT|SSizeT|TimeT|OffT)$/.test(kind)) {
      schema = numeric(args.slice(3, 5), args[7], macros);
      const set = number(args[6], macros);
      if (set !== undefined && Number.isSafeInteger(set)) value = set;
    } else throw new Error(`Unknown type of ${name}: ${kind}`);
    properties[name] = { ...schema, ...(value !== undefined && { default: value }) };
    if (alias !== undefined) aliases.push([alias, name]);
  }
  // Directives the file loader reads itself, each of which may repeat.
  const loader = source.match(/\bvoid loadServerConfigFromString\(([\s\S]*?)^\}/m)?.[1] || '';
  for (const [, name] of loader.matchAll(/!strcasecmp\(argv\[0\], "([\w-]+)"\)/g)) {
    if (name !== 'sentinel') properties[name] = several(TEXT);
  }
  const described = descriptions(conf, new Set([...Object.keys(properties), ...aliases.map(([alias]) => alias)]));
  for (const [name, schema] of Object.entries(properties)) {
    const other = aliases.find(([, to]) => to === name)?.[0];
    const description = described.get(name) ?? described.get(other);
    if (description) properties[name] = { ...schema, description };
  }
  for (const [alias, name] of aliases) {
    properties[alias] = {
      ...properties[name],
      description: [`Alias of \`${name}\`.`, properties[name].description].filter(Boolean).join('\n\n'),
    };
  }
  // Read and ignored.
  const gone = loader.match(/deprecated_configs\[\]\s*=\s*\{([\s\S]*?)\{\s*NULL/)?.[1] || '';
  for (const [, name] of gone.matchAll(/\{\s*"([\w-]+)"/g)) {
    properties[name] = {
      ...SCALAR,
      description: 'Ignored.',
      deprecated: true,
      deprecationMessage: 'Valkey ignores this directive.',
    };
  }
  // Modules add their own directives, as `module.name`.
  return {
    $schema: DIALECT,
    title: 'valkey.conf',
    type: 'object',
    properties: Object.fromEntries(Object.entries(properties).sort(([a], [b]) => a.localeCompare(b))),
    additionalProperties: true,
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
  if (!list.length) throw new Error('No Valkey release');
  return list.map(({ version, prerelease }) => ({ version, prerelease }));
}

async function main(version, out = path.join(__dirname, '../valkey')) {
  version ||= (await releases()).find(release => !release.prerelease)?.version;
  if (!version) throw new Error('No Valkey release');
  const raw = `https://raw.githubusercontent.com/${REPOSITORY}/${version}`;
  const source = `${raw}/src/config.c`;
  const schema = convert(
    await download(source),
    await download(`${raw}/valkey.conf`),
    await download(`${raw}/src/server.h`),
  );
  const count = Object.keys(schema.properties).length;
  if (count < 180 || !schema.properties.maxmemory || !schema.properties['maxmemory-policy'])
    throw new Error(`Incomplete config.c parse: ${count} directives`);
  const license = await download(`${raw}/COPYING`);
  fs.rmSync(out, { recursive: true, force: true });
  const files = write(out, 'valkey', new Map([['valkey', schema]]));
  fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), license);
  metadata(out, { version, source, files: [...files, 'UPSTREAM-LICENSE.txt'] });
  console.log(`valkey ${version}: ${count} directives`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
