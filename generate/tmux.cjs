// tmux publishes no schema. options-table.c is the table it checks `set-option` against.
const path = require('node:path');
const fs = require('node:fs');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'tmux/tmux';
// `3.5a`, `3.8` or `3.7-rc2`: not semver. A release candidate comes before its release, a letter after it.
function order(version) {
  const match = version.match(/^(\d+)\.(\d+)([a-z]?)(?:-rc(\d*))?$/);
  return match && [+match[1], +match[2], match[3], match[4] === undefined ? Infinity : +match[4] || 0];
}
function compare(a, b) {
  const x = order(a),
    y = order(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// Comments and string literals are matched together, so that neither is read inside the other.
const uncomment = source =>
  source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\//g, (_, literal) => literal || ' ');
const STRING = /"((?:\\.|[^"\\\n])*)"/g;
// Adjacent string literals as one string, or nothing when a macro or an expression takes part.
function literal(text) {
  if (text === undefined || text.replace(STRING, '').trim()) return;
  return [...text.matchAll(STRING)]
    .map(match => match[1].replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t' })[c] || c))
    .join('');
}
const LIMITS = { INT_MAX: 2147483647, UINT_MAX: 4294967295, SHRT_MAX: 32767, USHRT_MAX: 65535 };
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The entries of options_table[], each as its fields' source text.
function entries(source) {
  const lists = new Map(
    [...source.matchAll(/(\w+)\[\]\s*=\s*\{([^{}]*?)NULL\s*\}/g)].map(([, name, body]) => [
      name,
      [...body.matchAll(STRING)].map(match => match[1]),
    ]),
  );
  const table = source.match(/\boptions_table\[\]\s*=\s*\{([\s\S]*?)\{\s*\.name\s*=\s*NULL\s*\}/)?.[1];
  if (!table) throw new Error('No options_table[]');
  const found = [];
  const pattern =
    /OPTIONS_TABLE_((?:AFTER_|PANE_|WINDOW_)?HOOK)\(((?:\s*"(?:\\.|[^"\\\n])*"\s*,?)+)\)|\{\s*(\.name\s*=(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^"'{}])*)\}/g;
  for (const [, hook, args, body] of table.matchAll(pattern)) {
    if (hook) {
      // Arguments are split at the commas outside strings.
      const [name, value, text] = args.match(/(?:\s*"(?:\\.|[^"\\\n])*")+/g);
      found.push(
        hook === 'AFTER_HOOK'
          ? {
              name: `after-${literal(name)}`,
              type: 'COMMAND',
              flags: 'IS_ARRAY',
              default_str: '""',
              text: `"Run after the ${literal(name)} command completes."`,
            }
          : { name: literal(name), type: 'COMMAND', flags: 'IS_ARRAY', default_str: value, text },
      );
      continue;
    }
    const fields = Object.fromEntries(
      [...body.matchAll(/\.(\w+)\s*=\s*((?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^,"'])+)/g)].map(
        ([, key, value]) => [key, value.trim()],
      ),
    );
    found.push({ ...fields, name: literal(fields.name), type: fields.type?.replace('OPTIONS_TABLE_', '') });
  }
  const aliases = source.match(/options_other_names\[\]\s*=\s*\{([\s\S]*?)\{\s*NULL/)?.[1] || '';
  return {
    found,
    lists,
    aliases: [...aliases.matchAll(/\{\s*"([^"]+)",\s*"([^"]+)"\s*\}/g)].map(([, from, to]) => [from, to]),
  };
}

function convert(text) {
  const { found, lists, aliases } = entries(uncomment(text));
  const properties = {},
    arrays = [];
  for (const entry of found) {
    const schema = {};
    const number = /^-?\d+$/.test(entry.default_num) ? Number(entry.default_num) : undefined;
    let value;
    if (entry.type === 'FLAG') {
      schema.type = 'boolean';
      if (number !== undefined) value = number !== 0;
    } else if (entry.type === 'NUMBER') {
      schema.type = 'integer';
      for (const key of ['minimum', 'maximum']) {
        const limit = LIMITS[entry[key]] ?? (/^-?\d+$/.test(entry[key]) ? Number(entry[key]) : undefined);
        if (limit !== undefined) schema[key] = limit;
      }
      value = number;
    } else if (entry.type === 'CHOICE') {
      const choices = lists.get(entry.choices);
      if (!choices) throw new Error(`Unknown choices of ${entry.name}: ${entry.choices}`);
      // tmux spells flags `on`/`off` and counts as digits, which the JSON view may give as such.
      const booleans = choices.includes('on') || choices.includes('off') ? [true, false] : [];
      const counts = choices.filter(choice => /^\d+$/.test(choice)).map(Number);
      Object.assign(
        schema,
        booleans.length || counts.length
          ? {
              type: ['string', ...(booleans.length ? ['boolean'] : []), ...(counts.length ? ['integer'] : [])],
              enum: [...choices, ...booleans, ...counts],
            }
          : { type: 'string', enum: choices },
      );
      value = choices[number];
    } else if (['STRING', 'KEY', 'COMMAND', 'COLOUR'].includes(entry.type)) {
      schema.type = 'string';
      value = literal(entry.default_str);
      const glob = literal(entry.pattern);
      if (glob)
        schema.pattern = `^${glob
          .split(/(\*|\?|\[[^\]]*\])/)
          .map((part, i) => (i % 2 ? (part === '*' ? '.*' : part === '?' ? '.' : part) : escape(part)))
          .join('')}$`;
    } else throw new Error(`Unknown type of ${entry.name}: ${entry.type}`);
    const description = [literal(entry.text), literal(entry.unit) && `Unit: ${literal(entry.unit)}.`]
      .filter(Boolean)
      .join(' ');
    if (/\bIS_ARRAY\b|OPTIONS_TABLE_IS_ARRAY/.test(entry.flags)) {
      arrays.push(entry.name);
      properties[entry.name] = {
        anyOf: [schema, { type: 'array', items: schema }],
        ...(description && { description }),
        ...(value !== undefined && { default: value }),
      };
    } else
      properties[entry.name] = {
        ...schema,
        ...(description && { description }),
        ...(value !== undefined && { default: value }),
      };
  }
  for (const [from, to] of aliases) {
    if (!properties[to]) continue;
    properties[from] = properties[to];
    if (arrays.includes(to)) arrays.push(from);
  }
  return {
    $schema: DIALECT,
    title: 'tmux options',
    type: 'object',
    properties,
    patternProperties: {
      '^@': { description: 'A user option.' },
      ...(arrays.length && {
        [`^(${arrays.map(escape).join('|')})\\[[0-9]+\\]$`]: {
          type: 'string',
          description: 'One member of an array option.',
        },
      }),
    },
    additionalProperties: false,
  };
}

// Releases, newest version first.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(release => !release.draft && order(release.tag_name))
    .map(release => ({
      version: release.tag_name,
      prerelease: release.prerelease || /-rc/.test(release.tag_name),
      published: Date.parse(release.published_at),
    }))
    .sort((a, b) => compare(b.version, a.version));
}
async function recent(since) {
  const all = await releases();
  const found = all.filter(release => release.published >= since);
  const list = found.length ? found : all.filter(release => !release.prerelease).slice(0, 1);
  if (!list.length) throw new Error('No tmux release');
  return list.map(({ version, prerelease }) => ({ version, prerelease }));
}

async function main(version, out = path.join(__dirname, '../tmux')) {
  version ||= (await releases()).find(release => !release.prerelease)?.version;
  if (!version) throw new Error('No tmux release');
  const source = `https://raw.githubusercontent.com/${REPOSITORY}/${version}/options-table.c`;
  const schema = convert(await download(source));
  const count = Object.keys(schema.properties).length;
  if (count < 120 || !schema.properties.prefix || !schema.properties['status-style'])
    throw new Error(`Incomplete options-table.c parse: ${count} options`);
  fs.rmSync(out, { recursive: true, force: true });
  const files = write(out, 'options', new Map([['options', schema]]));
  metadata(out, { version, source, files });
  console.log(`tmux ${version}: ${count} options`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
