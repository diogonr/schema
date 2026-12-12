// PostgreSQL publishes no schema. Its GUC tables are: guc_parameters.dat from 19, guc_tables.c before. The sources are
// read, never built, so whatever depends on the build is left out or taken at its loosest.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, save, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'postgres/postgres';

// `REL_19_BETA2`, `REL_19_RC1`, `REL_19_0`, `REL_18_7`: major, stage, number. Releases before 10 are not read.
function order(tag) {
  const match = tag.match(/^REL_(\d{2,})_(BETA|RC)?(\d+)$/);
  return match && [+match[1], match[2] === 'BETA' ? 0 : match[2] === 'RC' ? 1 : 2, +match[3]];
}
function compare(a, b) {
  const x = order(a),
    y = order(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// Comments and literals are matched together, so that neither is read inside the other.
const uncomment = source =>
  source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\//g, (_, literal) => literal || ' ');
const STRING = /"((?:\\.|[^"\\\n])*)"/g;
const unescape = text => text.replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t' })[c] || c);
// Adjacent string literals, also inside gettext_noop(), as one string; nothing when an expression takes part.
function literal(text) {
  const inner = text?.trim().replace(/^gettext_noop\(([\s\S]*)\)$/, '$1');
  if (inner === undefined || !inner.startsWith('"') || inner.replace(STRING, '').trim()) return;
  return [...inner.matchAll(STRING)].map(match => unescape(match[1])).join('');
}
// The top-level comma-separated parts of an initializer.
function split(text) {
  const parts = [];
  let depth = 0,
    start = 0;
  for (const match of text.matchAll(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[{}(),]/g)) {
    const token = match[0];
    if (token === '{' || token === '(') depth++;
    else if (token === '}' || token === ')') depth--;
    else if (token === ',' && !depth) {
      parts.push(text.slice(start, match.index).trim());
      start = match.index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}
const inside = text => text.slice(text.indexOf('{') + 1, text.lastIndexOf('}'));

// Every definition of every object-like macro. A name with several depends on the platform or the build.
function macros(files) {
  const found = new Map();
  for (const text of files.values()) {
    for (const [, name, body] of text
      .replace(/\\\n/g, ' ')
      .matchAll(/^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)[ \t]+(.+)$/gm)) {
      const value = uncomment(body)
        .replace(/\/\*.*$|\/\/.*$/, '')
        .trim();
      if (value) (found.get(name) || found.set(name, new Set()).get(name)).add(value);
    }
  }
  return found;
}
const LIMITS = { INT_MAX: [2147483647], INT_MIN: [-2147483648] };
// The values a constant expression can have; none when any part of it is unknown.
function numbers(expression, defines, depth = 0) {
  if (depth > 8) return [];
  const names = [...new Set(expression.match(/(?<![\w.])[A-Za-z_]\w*/g) || [])];
  let variants = [expression];
  for (const name of names) {
    const values =
      LIMITS[name] ||
      [...(defines.get(name) || [])].flatMap(body => {
        const found = numbers(body, defines, depth + 1);
        return found.length ? found : [NaN];
      });
    if (!values.length || values.some(Number.isNaN) || variants.length * values.length > 16) return [];
    variants = variants.flatMap(variant =>
      values.map(value => variant.replace(new RegExp(`(?<![\\w.])${name}(?!\\w)`, 'g'), `(${value})`)),
    );
  }
  return [
    ...new Set(
      variants.map(variant => {
        const plain = variant
          .replace(/(?<=\b(?:0x[\da-f]+|\d+(?:\.\d+)?))(?:u|l)+\b/gi, '')
          .replace(/(?<![\w.])0(?=[0-7]+(?![\w.]))/g, '0o');
        if (!/^(?:0x[\da-fA-F]+|0o[0-7]+|[\d\s.+*/()-]|(?<=\d)[eE])+$/.test(plain)) return NaN;
        const value = Function(`"use strict"; return (${plain});`)();
        // C divides integers to integers.
        return plain.includes('/') && !/\d\.\d/.test(plain) ? Math.trunc(value) : value;
      }),
    ),
  ].filter(Number.isFinite);
}

// guc_parameters.dat: a Perl list of hashes of quoted strings.
function fromData(text) {
  // Comments also follow values.
  const source = text.replace(/('(?:\\.|[^'\\])*')|#.*/g, (_, literal) => literal || '');
  const found = [...source.matchAll(/\{\s*((?:\w+\s*=>\s*'(?:\\.|[^'\\])*'\s*,?\s*)+)\}/g)].map(([, body]) => {
    const field = Object.fromEntries(
      [...body.matchAll(/(\w+)\s*=>\s*'((?:\\.|[^'\\])*)'/g)].map(([, key, value]) => [
        key,
        value.replace(/\\(['\\])/g, '$1'),
      ]),
    );
    return { ...field, short: field.short_desc, long: field.long_desc, boot: field.boot_val };
  });
  // A record the pattern cannot read would otherwise be dropped in silence.
  const records = source.match(/\bname\s*=>/g)?.length;
  if (found.length !== records) throw new Error(`Read ${found.length} of ${records} records of guc_parameters.dat`);
  return found;
}
// guc_tables.c (guc.c before 15): arrays of `{{name, context, group, short, long, flags}, variable, boot, ...}`.
function fromC(text) {
  const found = [];
  const source = uncomment(text);
  for (const [, type, table] of source.matchAll(
    /\bconfig_(bool|int|real|string|enum)\s+ConfigureNames\w+\[\]\s*=\s*\{([\s\S]*?)\n\};/g,
  )) {
    for (let part of split(table)) {
      // Of alternatives within an entry only the first is read, and it is no certain default.
      const conditional = /^[ \t]*#[ \t]*(else|elif)/m.test(part);
      part = part
        .replace(/^[ \t]*#[ \t]*(?:else|elif)[\s\S]*?^[ \t]*#[ \t]*endif.*$/gm, '')
        .replace(/^[ \t]*#.*$/gm, '')
        .trim();
      if (!part.startsWith('{')) continue;
      const [head, , boot, ...rest] = split(inside(part));
      if (!head?.startsWith('{')) continue;
      const [name, context, , short, long, flags] = split(inside(head));
      // The list ends with a nameless entry.
      if (literal(name) === undefined) continue;
      found.push({
        name: literal(name),
        type,
        context,
        flags,
        short: literal(short),
        long: literal(long),
        boot: conditional ? undefined : boot,
        ...(type === 'int' || type === 'real'
          ? { min: rest[0], max: rest[1] }
          : type === 'enum'
            ? { options: rest[0] }
            : {}),
      });
    }
  }
  return found;
}

// The entries of an enum's option array, every conditional one included.
function choices(expression, files, main) {
  // `array + 1` leaves the first entry out.
  const [, array, skip = 0] = expression.match(/^(\w+)(?:\s*\+\s*(\d+))?$/) || [];
  const pattern = new RegExp(`\\bconfig_enum_entry\\s+${array}\\[\\]\\s*=\\s*\\{([\\s\\S]*?)\\};`);
  const text = [main, ...files.values()].find(source => pattern.test(source));
  if (!text) return [];
  const body = uncomment(text.match(pattern)[1]).replace(/^[ \t]*#.*$/gm, '');
  return [...body.matchAll(/\{\s*"([^"]*)"\s*,\s*([^,{}]+?)\s*(?:,\s*(true|false)\s*)?\}/g)]
    .map(([, name, symbol, hidden]) => ({ name, symbol, hidden: hidden === 'true' }))
    .slice(+skip);
}
// Units of each base unit, from guc.c's conversion tables.
function units(source) {
  const found = new Map();
  for (const [, unit, base] of source.matchAll(/\{\s*"(\w+)"\s*,\s*GUC_UNIT_(\w+)\s*,/g)) {
    (found.get(base) || found.set(base, new Set()).get(base)).add(unit);
  }
  return found;
}
// Block sizes are those of a default build.
const UNIT_NAMES = { BYTE: 'B', KB: 'kB', MB: 'MB', BLOCKS: '8kB', XBLOCKS: '8kB', MS: 'ms', S: 's', MIN: 'min' };

const anyCase = text =>
  [...text]
    .map(c => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c.replace(/[.*+?^${}()|[\]\\]/, '\\$&')))
    .join('');
// What strtol() and strtod() read.
const NUMBER = '[+-]?(0[xX][0-9a-fA-F]+|([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?)';
// parse_bool() takes any unambiguous prefix, in any case.
const prefixes = (word, from) =>
  anyCase(word.slice(0, from)) + [...word.slice(from)].reduceRight((tail, c) => `(${anyCase(c)}${tail})?`, '');
const BOOLEAN = `^(${[
  ['true', 1],
  ['false', 1],
  ['yes', 1],
  ['no', 1],
  ['on', 2],
  ['off', 2],
]
  .map(([word, from]) => prefixes(word, from))
  .join('|')}|1|0)$`;
const IDENTIFIER = '[A-Za-z_\\u0080-\\uffff][A-Za-z_0-9$\\u0080-\\uffff]*';

// `files` maps the paths of the source tree to their texts.
function convert(files) {
  const data = files.get('src/backend/utils/misc/guc_parameters.dat');
  const tables = files.get('src/backend/utils/misc/guc_tables.c');
  const guc = files.get('src/backend/utils/misc/guc.c');
  if (!guc) throw new Error('No guc.c');
  const main = tables || guc;
  const entries = data ? fromData(data) : fromC(main);
  if (!entries.length) throw new Error('No GUC entries');
  const sources = new Map([...files].filter(([file]) => /\.[ch]$/.test(file)));
  const defines = macros(sources);
  const conversions = units(guc);
  // A symbol standing for another, as long as there is only one way to read it.
  const expand = symbol => {
    for (let i = 0; i < 8 && defines.get(symbol)?.size === 1; i++) symbol = [...defines.get(symbol)][0];
    return symbol;
  };
  const only = values => (values.length === 1 ? values[0] : undefined);

  const properties = {};
  for (const entry of entries) {
    // Neither may stand in a configuration file.
    if (entry.context === 'PGC_INTERNAL' || /\bGUC_DISALLOW_IN_FILE\b/.test(entry.flags)) continue;
    const unit = entry.flags?.match(/\bGUC_UNIT_(\w+)/)?.[1];
    let schema, value;
    if (entry.type === 'bool') {
      schema = { type: ['boolean', 'integer', 'string'], pattern: BOOLEAN, minimum: 0, maximum: 1 };
      // Before C23, `true` is itself a macro.
      const boot = /^(true|false)$/.test(entry.boot) ? entry.boot : expand(entry.boot);
      if (boot === 'true' || boot === 'false') value = boot === 'true';
    } else if (entry.type === 'int' || entry.type === 'real') {
      if (unit && !(conversions.has(unit) && UNIT_NAMES[unit]))
        throw new Error(`Unknown unit of ${entry.name}: ${unit}`);
      // With a unit, a fraction is rounded to the base unit.
      const type = entry.type === 'int' && !unit ? 'integer' : 'number';
      const suffix = unit ? `\\s*(${[...conversions.get(unit)].join('|')})?` : '';
      schema = { type: [type, 'string'], pattern: `^\\s*${NUMBER}${suffix}\\s*$` };
      const low = numbers(entry.min || '', defines),
        high = numbers(entry.max || '', defines);
      if (low.length) schema.minimum = Math.min(...low);
      // DBL_MAX and the like are no limit worth stating.
      if (high.length) schema.maximum = Math.max(...high);
      value = only(numbers(entry.boot || '', defines));
    } else if (entry.type === 'enum') {
      const options = choices(entry.options, sources, main);
      if (!options.length) throw new Error(`Unknown options of ${entry.name}: ${entry.options}`);
      const names = options.map(option => option.name);
      const shown = options.filter(option => !option.hidden).map(option => option.name);
      const has = (...words) => words.some(word => names.includes(word));
      const others = [
        ...(has('on', 'true') ? [true] : []),
        ...(has('off', 'false') ? [false] : []),
        ...names.filter(name => /^\d+$/.test(name)).map(Number),
      ];
      schema = {
        anyOf: [{ enum: [...shown, ...others] }, { type: 'string', pattern: `^(${names.map(anyCase).join('|')})$` }],
      };
      let boot = entry.boot;
      for (let i = 0; i < 8 && boot; i++) {
        const option = options.find(option => !option.hidden && option.symbol === boot);
        if (option) {
          value = option.name;
          break;
        }
        boot = defines.get(boot)?.size === 1 ? [...defines.get(boot)][0] : undefined;
      }
    } else if (entry.type === 'string') {
      schema = { type: 'string' };
      value = literal(expand(entry.boot));
    } else throw new Error(`Unknown type of ${entry.name}: ${entry.type}`);
    const description = [entry.short, entry.long, unit && `A number is in units of ${UNIT_NAMES[unit]}.`]
      .filter(Boolean)
      .join(' ');
    properties[entry.name] = {
      ...schema,
      ...(description && { description }),
      ...(value !== undefined && { default: value }),
      ...(/no longer (supported|used|has any effect)|\bdeprecated\b/i.test(description) && { deprecated: true }),
    };
  }

  // Old names the server still maps to new ones.
  const old = guc.match(/map_old_guc_names\[\]\s*=\s*\{([\s\S]*?)NULL/)?.[1] || '';
  for (const [, from, to] of old.matchAll(/"(\w+)"\s*,\s*"(\w+)"/g)) {
    if (properties[to]) properties[from] = { ...properties[to], description: `Old name of ${to}.`, deprecated: true };
  }
  // Read by the file parser itself.
  for (const [name, description] of [
    ['include', 'Reads another configuration file.'],
    ['include_if_exists', 'Reads another configuration file, if it exists.'],
    ['include_dir', 'Reads the .conf files of a directory.'],
  ]) {
    properties[name] = { type: 'string', description };
  }
  return {
    $schema: DIALECT,
    title: 'postgresql.conf',
    type: 'object',
    properties,
    // Names are matched in any case.
    patternProperties: {
      ...Object.fromEntries(Object.entries(properties).map(([name, schema]) => [`^${anyCase(name)}$`, schema])),
      [`^${IDENTIFIER}(\\.${IDENTIFIER})+$`]: {
        type: ['string', 'number', 'boolean'],
        description: 'A parameter of an extension or a custom one.',
      },
    },
    additionalProperties: false,
  };
}

// Release tags, newest version first.
async function tags() {
  return (await github(`${REPOSITORY}/git/matching-refs/tags/REL_`))
    .map(ref => ref.ref.replace('refs/tags/', ''))
    .filter(order)
    .sort((a, b) => compare(b, a));
}
const stable = tag => order(tag)[1] === 2;
async function recent(since) {
  const all = await tags();
  const found = [];
  // Every maintained major releases on the same days, so each is walked back until it is too old.
  const newest = order(all[0] || 'REL_10_0')[0];
  for (let major = newest; major > newest - 7; major--) {
    for (const tag of all.filter(tag => order(tag)[0] === major)) {
      const { commit } = await github(`${REPOSITORY}/commits/${tag}`);
      if (Date.parse(commit.committer.date) < since) break;
      found.push(tag);
    }
  }
  const list = found.length ? found : all.filter(stable).slice(0, 1);
  if (!list.length) throw new Error('No PostgreSQL release');
  return list.map(version => ({ version, prerelease: !stable(version) }));
}

function read(root, directory, files = new Map()) {
  for (const item of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = `${directory}/${item.name}`;
    if (item.isDirectory()) read(root, file, files);
    else if (item.isFile() && /\.([ch]|dat)$/.test(item.name))
      files.set(file, fs.readFileSync(path.join(root, file), 'utf8'));
  }
  return files;
}

async function main(version, out = path.join(__dirname, '../postgres')) {
  version ||= (await tags()).find(stable);
  if (!version || !order(version)) throw new Error(`No PostgreSQL release: ${version}`);
  const source = `https://codeload.github.com/${REPOSITORY}/tar.gz/refs/tags/${version}`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'postgres-'));
  let files, license;
  try {
    const archive = path.join(work, 'source.tar.gz'),
      tree = path.join(work, 'tree');
    await save(source, archive);
    fs.mkdirSync(tree);
    execFileSync('tar', ['-xzf', archive, '-C', tree, '--strip-components=1']);
    files = read(tree, 'src/include', read(tree, 'src/backend'));
    license = fs.readFileSync(path.join(tree, 'COPYRIGHT'), 'utf8');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  const schema = convert(files);
  const count = Object.keys(schema.properties).length;
  if (
    count < 300 ||
    !['shared_buffers', 'work_mem', 'wal_level', 'DateStyle', 'shared_preload_libraries'].every(
      name => schema.properties[name],
    )
  ) {
    throw new Error(`Incomplete GUC parse: ${count} parameters`);
  }
  fs.rmSync(out, { recursive: true, force: true });
  const written = write(out, 'postgresql', new Map([['postgresql', schema]]));
  fs.writeFileSync(path.join(out, 'UPSTREAM-LICENSE.txt'), license);
  metadata(out, { version, ...(!stable(version) && { prerelease: true }), source, files: written });
  console.log(`PostgreSQL ${version}: ${count} parameters`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
