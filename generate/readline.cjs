// GNU readline publishes no schema of inputrc. bind.c holds the variables `set` accepts, rluser.texi their text.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, download, save, write, metadata } = require('../lib/schema.cjs');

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

const array = (source, name) => {
  const body = source.match(new RegExp(`\\b${name}\\s*\\[\\]\\s*=\\s*\\{([\\s\\S]*?)\\n\\};`))?.[1];
  if (!body) throw new Error(`No ${name}[] in bind.c`);
  return [...body.matchAll(/\{\s*"([^"]+)"\s*,([^}]*)\}/g)].map(([, key, rest]) => [key, rest]);
};

// The text of each `@item` of the manual's variable table.
function manual(texi) {
  const found = new Map();
  const items = texi.split(/^@item /m).slice(1);
  for (const item of items) {
    const [name, ...lines] = item.split(/^@end table/m)[0].split('\n');
    const raw = lines
      .join('\n')
      .replace(/^@ifset BashFeatures\n[\s\S]*?^@end ifset\n/gm, '')
      .replace(/^@(vindex|ifclear|end|ifset)\b.*\n?/gm, '')
      .replace(/@\w+\{([^{}]*(?:\{\}[^{}]*)*)\}/g, '$1')
      .replace(/@\w+\{([^{}]*)\}/g, '$1')
      .replace(/@([@{}])/g, '$1')
      .replace(/``|''/g, '"');
    if (!found.has(name.trim())) found.set(name.trim(), raw.trim());
  }
  return found;
}

// The default the text names, if it names one of the variable's type.
function stated(text, type) {
  const flat = text.replace(/\s+/g, ' ');
  const value = type === 'boolean' ? '([Oo]n|[Oo]ff)' : type === 'integer' ? '(-?\\d+)' : '"?([^\\s"]+?)"?';
  // A string must end its sentence, or "the default value is the string that..." would name `the`.
  const end = type === 'string' ? '(?=[.;](?:\\s|$))' : '(?=[,.;]?(?:\\s|$))';
  const match =
    flat.match(new RegExp(`(?:[Tt]he default(?: value| limit)? is |[Bb]y default, [\\w ]+? is )${value}${end}`)) ||
    flat.match(new RegExp(`(?:^| )${value} \\(the default\\)`)) ||
    (type === 'boolean' && flat.match(/(?:[Tt]his variable is (?:set to )?)(on|off)(?: by default)?\./));
  if (!match) return;
  if (type === 'boolean') return match[1].toLowerCase() === 'on';
  return type === 'integer' ? Number(match[1]) : match[1];
}

function convert(bind, texi) {
  const docs = manual(texi);
  const booleans = array(bind, 'boolean_varlist').map(([name]) => [name, 'boolean']);
  const strings = array(bind, 'string_varlist').map(([name, rest]) => [
    name,
    /V_INT/.test(rest) ? 'integer' : 'string',
  ]);
  const keymaps = array(bind, 'builtin_keymap_names').map(([name]) => name);
  // Values the setters compare with; the manual does not list all of them as a table.
  const bell = [
    ...(bind.match(/^sv_bell_style \([\s\S]*?^\}/m)?.[0] || '').matchAll(/_rl_stricmp \(value, "(\w+)"\)/g),
  ].map(m => m[1]);
  const enums = { 'bell-style': bell, 'editing-mode': ['emacs', 'vi'], keymap: keymaps };
  const properties = {};
  for (const [name, type] of [...booleans, ...strings].sort(([a], [b]) => a.localeCompare(b))) {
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
    schema = convert(member('bind.c'), member('doc/rluser.texi'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  const all = Object.values(schema.properties);
  if (all.length < 40 || all.filter(property => property.description).length < 40)
    throw new Error(`Incomplete bind.c parse: ${all.length} variables`);
  fs.rmSync(out, { recursive: true, force: true });
  const files = write(out, 'inputrc', new Map([['inputrc', schema]]));
  metadata(out, { version, source: archive(version), files });
  console.log(`readline ${version}: ${all.length} variables`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
