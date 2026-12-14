// GNU readline publishes no schema of inputrc. bind.c holds the variables `set` accepts, rluser.texi their text.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, emit } = require('../lib/emit.ts');
const { download, save } = require('../lib/upstream.ts');
const { parse, matches, match, string } = require('../lib/source.ts');

const FTP = 'https://ftp.gnu.org/gnu/readline/';
const archive = version => `${FTP}readline-${version}.tar.gz`;
// `8.2`, `8.2.13` or `8.3-rc1`.
const VERSION = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-(alpha|beta|rc)(\d*))?$/;
function compare(a, b) {
  const key = version => {
    const m = version.match(VERSION);
    return [+m[1], +m[2], +(m[3] || 0), m[4] ? ['alpha', 'beta', 'rc'].indexOf(m[4]) : 3, +(m[5] || 0)];
  };
  const x = key(a),
    y = key(b);
  for (let i = 0; i < 5; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// Preprocessor conditionals blanked out, every branch kept. An `#if` that splits an `if … else if` chain, as in
// rl_parse_and_bind(), leaves the grammar in error up to the tables; without the directives the file parses whole.
const CONDITIONAL = /^[ \t]*#[ \t]*(?:if|ifdef|ifndef|elif|else|endif)\b.*$/gm;
const unconditional = source => source.replace(CONDITIONAL, '');

// `name[] = { … }`: the array of bind.c.
const ARRAY = name => `(init_declarator
  declarator: (array_declarator declarator: (identifier) @name (#eq? @name "${name}"))
  value: (initializer_list) @rows)`;
// A row `{ "name", second, … }`: its name and second member.
const ROW = '(initializer_list . (string_literal) @name . (_) @second)';

// The `{ "name", … }` rows of the array `name` of bind.c, as [name, its second member].
const array = (root, name) => {
  const rows = match(root, ARRAY(name))?.rows;
  if (!rows) throw new Error(`No ${name}[] in bind.c`);
  return matches(rows, ROW).map(row => [string(row.name), row.second.text]);
};

// A Texinfo item as plain text.
const untexi = text =>
  text
    // Text only for bash, and the lines of indexes and conditionals.
    .replace(/^@ifset BashFeatures\n[\s\S]*?^@end ifset\n/gm, '')
    .replace(/^@(vindex|ifclear|end|ifset)\b.*\n?/gm, '')
    // `@code{x}` is x: first with `{}` inside, then what that uncovers.
    .replace(/@\w+\{([^{}]*(?:\{\}[^{}]*)*)\}/g, '$1')
    .replace(/@\w+\{([^{}]*)\}/g, '$1')
    // `@@`, `@{` and `@}`.
    .replace(/@([@{}])/g, '$1')
    .replace(/``|''/g, '"');

// The text of each `@item` of the manual's variable table.
function manual(texi) {
  const found = new Map();
  const items = texi.split(/^@item /m).slice(1);
  for (const item of items) {
    const [name, ...lines] = item.split(/^@end table/m)[0].split('\n');
    const raw = untexi(lines.join('\n'));
    if (!found.has(name.trim())) found.set(name.trim(), raw.trim());
  }
  return found;
}

// A value of each type as the text writes it.
const WRITTEN = { boolean: '([Oo]n|[Oo]ff)', integer: '(-?\\d+)', string: '"?([^\\s"]+?)"?' };

// The default the text names, if it names one of the variable's type.
function stated(text, type) {
  const flat = text.replace(/\s+/g, ' ');
  const value = WRITTEN[type];
  // A string must end its sentence, or "the default value is the string that..." would name `the`.
  const end = type === 'string' ? '(?=[.;](?:\\s|$))' : '(?=[,.;]?(?:\\s|$))';
  // "The default value is X" or "By default, … is X".
  const sentence = new RegExp(`(?:[Tt]he default(?: value| limit)? is |[Bb]y default, [\\w ]+? is )${value}${end}`);
  // "X (the default)".
  const aside = new RegExp(`(?:^| )${value} \\(the default\\)`);
  const match =
    flat.match(sentence) ||
    flat.match(aside) ||
    (type === 'boolean' && flat.match(/(?:[Tt]his variable is (?:set to )?)(on|off)(?: by default)?\./));
  if (!match) return;
  if (type === 'boolean') return match[1].toLowerCase() === 'on';
  return type === 'integer' ? Number(match[1]) : match[1];
}

// The words the function that sets `bell-style` compares the value with: `_rl_stricmp (value, "none")`.
const BELL_SETTER = `(function_definition
  declarator: (function_declarator declarator: (identifier) @function (#eq? @function "sv_bell_style"))
  body: (compound_statement) @body)`;
const COMPARED_WORD = `(call_expression
  function: (identifier) @compare (#eq? @compare "_rl_stricmp")
  arguments: (argument_list . (identifier) @value (#eq? @value "value") . (string_literal) @word))`;

// The words of the variables that take one of a few.
function enumerations(root) {
  const keymap = array(root, 'builtin_keymap_names').map(([name]) => name);
  // Values the setters compare with; the manual does not list all of them as a table.
  const setter = match(root, BELL_SETTER)?.body;
  const bell = setter ? matches(setter, COMPARED_WORD).map(({ word }) => string(word)) : [];
  return { 'bell-style': bell, 'editing-mode': ['emacs', 'vi'], keymap };
}

async function convert(bind, texi) {
  const root = await parse('c', unconditional(bind));
  const docs = manual(texi);
  const booleans = array(root, 'boolean_varlist').map(([name]) => [name, 'boolean']);
  // The second member is the kind: `V_INT` or `V_STRING`.
  const strings = array(root, 'string_varlist').map(([name, kind]) => [name, kind === 'V_INT' ? 'integer' : 'string']);
  const enums = enumerations(root);
  const properties = {};
  for (const [name, type] of [...booleans, ...strings].sort(([a], [b]) => a.localeCompare(b))) {
    // The manual documents `meta-flag` as `input-meta`.
    const text = docs.get(name) || (name === 'meta-flag' ? docs.get('input-meta') : undefined);
    const value = text && stated(text, type);
    properties[name] = {
      type,
      ...(enums[name]?.length && { enum: enums[name] }),
      ...(text && { description: text }),
      ...(value !== undefined && { default: value }),
    };
  }
  return { $schema: DIALECT, title: 'inputrc variables', type: 'object', properties, additionalProperties: false };
}

// The releases of the FTP listing, newest version first.
async function releases() {
  const listing = await download(FTP);
  const found = [...listing.matchAll(/>readline-([^<"]+)\.tar\.gz<\/a>.*?(\d{4}-\d\d-\d\d \d\d:\d\d)/g)]
    .filter(([, version]) => VERSION.test(version))
    .map(([, version, date]) => ({
      version,
      prerelease: /-/.test(version),
      published: Date.parse(`${date.replace(' ', 'T')}Z`),
    }));
  if (found.length < 10) throw new Error(`Incomplete listing of ${FTP}`);
  return found.sort((a, b) => compare(b.version, a.version));
}
async function recent(since) {
  const all = await releases();
  const found = all.filter(release => release.published >= since);
  return (found.length ? found : [all.find(release => !release.prerelease)]).map(({ version, prerelease }) => ({
    version,
    prerelease,
  }));
}

async function main(version, out = path.join(__dirname, '../readline')) {
  version ||= (await releases()).find(release => !release.prerelease).version;
  if (!VERSION.test(version)) throw new Error(`Not a readline version: ${version}`);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'readline-'));
  let schema;
  try {
    const file = path.join(directory, 'readline.tar.gz');
    await save(archive(version), file);
    // To stdout: nothing of the archive is written to disk.
    const member = name =>
      execFileSync('tar', ['-xzOf', file, `readline-${version}/${name}`], { encoding: 'utf8', maxBuffer: 1 << 24 });
    schema = await convert(member('bind.c'), member('doc/rluser.texi'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  const all = Object.values(schema.properties);
  if (all.length < 40 || all.filter(property => property.description).length < 40)
    throw new Error(`Incomplete bind.c parse: ${all.length} variables`);
  emit(out, { schemas: { inputrc: schema }, version, source: archive(version) });
  console.log(`readline ${version}: ${all.length} variables`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
