// Linux has no schema for sysctl settings. Keys, types and limits come from the `ctl_table` entries of the kernel's
// source, descriptions from its documentation. Modules built elsewhere and newer kernels add keys, so unknown ones stay
// allowed; `x-origin` says where a listed key comes from.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DIALECT, emit } = require('../lib/emit.ts');
const { github, record } = require('../lib/upstream.ts');
const { read } = require('./sysctl/ctl-table.cjs');

const REPOSITORY = 'torvalds/linux';
// Where `ctl_table` entries and the constants they use are declared.
const SOURCES = 'arch block crypto drivers fs include init io_uring ipc kernel lib mm net security Documentation'.split(
  ' ',
);
const DIRECTORIES = [
  ['Documentation/admin-guide/sysctl', /^(?!index).*\.rst$/],
  ['Documentation/networking', /sysctl.*\.rst$/],
];

// Entries the networking documents list under a section their key does not belong to.
const MOVED = {
  'net.ipv4.somaxconn': 'net.core.somaxconn',
  'net.ipv4.conf.*.xfrm4_gc_thresh': 'net.ipv4.xfrm4_gc_thresh',
  'net.ipv4.conf.*.igmp_link_local_mcast_reports': 'net.ipv4.igmp_link_local_mcast_reports',
  'net.ipv6.conf.*.fwmark_reflect': 'net.ipv6.fwmark_reflect',
  'net.ipv6.icmp.xfrm6_gc_thresh': 'net.ipv6.xfrm6_gc_thresh',
};

const text = lines =>
  lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// The line that names the directory of the entries below it, such as "``/proc/sys/net/ipv4/*`` Variables".
const VARIABLES_HEADING = /^`{0,2}\/?proc\/sys\/(net(?:\/(?:[\w-]+|<\w+>))*)\/\w*\*`{0,2} [Vv]ariables/;
// A subsection of it: "``conf/interface/*``" or "``icmp/*``".
const SUBSECTION_HEADING = /^``(?:(conf)\/\w+|(icmp))\/\*``/;
// An entry, `ip_forward - BOOLEAN`: the name, possibly with a path, and the kind (`INTEGER`, `vector of 3`, `3 INTEGERS`…).
const ENTRY = /^((?:(?:[\w-]+|<\w+>)\/)*[\w-]+) +- +((?:[A-Z]{2}|IPv|vector|list|\d).*)$/;
const PLACEHOLDER = /<\w+>/g;
// Kinds that are one number.
const INTEGER_KIND = /^BOOL|^(?:(?:UNSIGNED|SHORT|LONG) )*(?:INTEGER\b(?!S)|LONG\b)/;
// Kinds that are written as text, several numbers among them.
const STRING_KIND = /^(vector|list|\d+ INTEGERS|STRING|CPULIST|IPv6)/;

// `net/ipv4` as `net.ipv4`.
function sectionKey(directory) {
  return (
    directory
      // ioam6 and seg6 leave the protocol out of their per-interface path.
      .replace(/^net\/conf\//, 'net/ipv6/conf/')
      .replace(PLACEHOLDER, '*')
      .replaceAll('/', '.')
  );
}

// The key of an entry under the directory `base` and the subsection `sub`.
function entryKey(base, sub, name) {
  const parts = name.replace(PLACEHOLDER, '*').split('/');
  if (parts.length === 1 && sub) parts.unshift(sub);
  const key = `${base}.${parts.join('.')}`;
  return MOVED[key] || key;
}

function entryType(kind) {
  if (INTEGER_KIND.test(kind)) return 'integer';
  if (STRING_KIND.test(kind)) return 'string';
}

// `name - TYPE` followed by an indented body.
function networking(source, add) {
  const lines = source.split('\n');
  let base,
    sub = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const section = line.match(VARIABLES_HEADING);
    if (section) {
      base = sectionKey(section[1]);
      sub = '';
      continue;
    }
    const group = line.match(SUBSECTION_HEADING);
    if (group) {
      sub = group[1] ? 'conf.*' : group[2];
      continue;
    }
    const entry = line.match(ENTRY);
    if (!base || !entry) continue;
    const [, name, kind] = entry;
    const body = [];
    // The indented or empty lines that follow, without their indentation.
    while (i + 1 < lines.length && /^(\s|$)/.test(lines[i + 1])) body.push(lines[++i].replace(/^(\t| {1,8})/, ''));
    add(entryKey(base, sub, name), entryType(kind), text([kind, '', ...body]));
  }
}

// A file described by a paragraph that starts with its path: "``/proc/sys/kernel/x`` is …".
const PATH_PARAGRAPH = /^``\/proc\/sys\/([\w/-]+)`` is /;
// The line under a title.
const UNDERLINE = /^(=+|-+|~+|\^+)\s*$/;
// A title that names a directory, by its path or as a numbered section such as `2. KERNEL`.
const PATH_TITLE = /\/proc\/sys\/([\w/]*\w)/;
const NUMBERED_TITLE = /^\d+\.\s+([A-Z]+)$/;
// What separates the names of a title such as `msgmax & msgmnb and msgmni`.
const NAME_SEPARATOR = /\s*(?:&|,|\band\b)\s*/;
const FILE_NAME = /^[a-z0-9][\w/-]*$/;

const underline = line => UNDERLINE.test(line || '');
// Whether line `i` is a title: unindented, with a line under it.
const isTitle = (lines, i) => Boolean(lines[i].trim()) && !/^\s/.test(lines[i]) && underline(lines[i + 1]);

// The directory a title is about, or undefined.
function titleDirectory(title, directory) {
  const section = title.match(PATH_TITLE) || title.match(NUMBERED_TITLE);
  if (!section) return;
  if (section[0].startsWith('/')) return section[1].replaceAll('/', '.');
  return `${directory}.${section[1].toLowerCase()}`;
}

// The files a title names, or none when it is prose.
function titleNames(title) {
  const names = title
    .replace(/\([^)]*\)/g, '')
    .split(NAME_SEPARATOR)
    .map(name => name.trim())
    .filter(Boolean);
  return names.every(name => FILE_NAME.test(name)) ? names : [];
}

// The text from line `start` up to the next title.
function sectionText(lines, start) {
  const body = [];
  for (let j = start; j < lines.length && !isTitle(lines, j); j++) body.push(lines[j]);
  // A link target at the end belongs to the next section.
  return text(body)
    .replace(/\n+\.\. _[\w-]+:$/, '')
    .trim();
}

// A section title names the files of the directory the document, or a numbered section, is about.
function guide(directory, source, add) {
  const lines = source.split('\n');
  let base = directory;
  for (let i = 0; i < lines.length; i++) {
    // Some files are only described in a paragraph that starts with their path.
    const literal = lines[i].match(PATH_PARAGRAPH);
    if (literal) {
      const body = [];
      for (let j = i; lines[j]?.trim(); j++) body.push(lines[j]);
      add(literal[1].replaceAll('/', '.'), undefined, text(body));
      continue;
    }
    if (!isTitle(lines, i)) continue;
    const title = lines[i].trim();
    const about = titleDirectory(title, directory);
    if (about) {
      base = about;
      continue;
    }
    const names = titleNames(title);
    if (!names.length) continue;
    const description = sectionText(lines, i + 2);
    // Some titles are directories, described as such.
    if (/^This (is a )?directory/.test(description)) continue;
    for (const name of names) add(`${base}.${name.replaceAll('/', '.')}`, undefined, description);
  }
}

// The text of a document that names a key, from that paragraph to the end of its section.
function mentioned(key, documents) {
  const names = new RegExp(
    `(?:/proc/sys/${key.replaceAll('.', '/')}|(?<![\\w.])${key.replaceAll('.', '\\.')})(?![\\w/]|\\.\\w)`,
  );
  for (const source of documents) {
    const lines = source.split('\n');
    let at = lines.findIndex(line => names.test(line));
    if (at < 0) continue;
    while (at > 0 && lines[at - 1].trim() && !underline(lines[at - 1])) at--;
    const found = sectionText(lines, at);
    return found.length > 3000 ? `${found.slice(0, found.lastIndexOf('\n\n', 3000))}\n\n…` : found;
  }
}

const pattern = key => `^${key.replaceAll('.', '\\.').replaceAll('*', '[^.]+')}$`;

// `documents` maps a file name to its text; `*-sysctl.rst` are the networking documents. `code` is what `read` found in
// the source, and `others` are documents that only describe some of its keys.
function convert(documents, code = new Map(), others = []) {
  const found = new Map();
  const add = (key, type, description) => {
    const keys = [key.replace(/\.(interface)(?=\.)/g, '.*')];
    // Settings documented for `all` or `default` exist for every interface.
    const each = keys[0].replace(/\.(conf|neigh)\.(all|default)\./, '.$1.*.');
    if (each !== keys[0]) keys.push(each);
    for (const name of keys) {
      const known = found.get(name);
      if (!known) found.set(name, { ...(type && { type }), ...(description && { description }) });
      else if (known.type !== type) delete known.type;
    }
  };
  for (const [file, source] of Object.entries(documents).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (/-sysctl\.rst$/.test(file)) networking(source, add);
    else guide(file.replace(/\.rst$/, ''), source, add);
  }
  const patterns = [...code]
    .filter(([key]) => key.includes('*'))
    .map(([key, entry]) => [new RegExp(pattern(key)), entry]);
  const keys = new Map();
  for (const key of new Set([...found.keys(), ...code.keys()])) {
    const documented = found.get(key);
    const entry = code.get(key) || patterns.find(([expression]) => expression.test(key))?.[1];
    const { file, each, ...declared } = entry || {};
    const description = documented?.description || (entry && mentioned(key, others));
    keys.set(key, {
      ...(documented?.type && { type: documented.type }),
      ...declared,
      // SchemaStore labels what upstream does not document. The limits of each number of a vector are only told.
      description: [description || 'UNDOCUMENTED.', each].filter(Boolean).join('\n\n'),
      'x-origin': entry ? 'source' : 'documentation',
    });
  }
  const properties = {},
    patternProperties = {};
  for (const [key, schema] of [...keys].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!key.includes('*')) properties[key] = schema;
    else patternProperties[pattern(key)] = schema;
  }
  return { $schema: DIALECT, title: 'sysctl', type: 'object', properties, patternProperties };
}

// `v6.9` or `v6.10-rc1`.
const TAG = /^v(\d+)\.(\d+)(?:-rc(\d+))?$/;
// [major, minor, candidate], a release having candidate Infinity; null for another tag.
const parse = tag => {
  const match = tag.match(TAG);
  return match && [Number(match[1]), Number(match[2]), match[3] ? Number(match[3]) : Infinity];
};
// Release and release-candidate tags, newest first.
async function tags() {
  const names = (await github(`${REPOSITORY}/tags?per_page=100`)).map(tag => tag.name).filter(parse);
  if (!names.length) throw new Error(`No release tag in ${REPOSITORY}`);
  return names.sort((a, b) => {
    const [x, y] = [parse(a), parse(b)];
    return y[0] - x[0] || y[1] - x[1] || (x[2] === y[2] ? 0 : y[2] - x[2]);
  });
}
const prerelease = tag => parse(tag)[2] !== Infinity;

async function recent(since) {
  const all = await tags();
  const found = [];
  for (const version of all) {
    const { commit } = await github(`${REPOSITORY}/commits/${version}`);
    if (Date.parse(commit.committer.date) < since) break;
    found.push({ version, prerelease: prerelease(version) });
  }
  return found.length ? found : [{ version: all.find(tag => !prerelease(tag)), prerelease: false }];
}

// The files under `root` whose name `wanted` accepts, as paths from it.
const walk = (root, wanted) =>
  fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)))
    .filter(wanted)
    .sort();

// Checks out the parts of the kernel's tree that are read, and returns its commit.
function checkout(version, directory) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  git(
    'clone',
    '-q',
    '--depth=1',
    '--filter=blob:none',
    '--no-checkout',
    `--branch=${version}`,
    `https://github.com/${REPOSITORY}.git`,
    '.',
  );
  git('sparse-checkout', 'set', '--no-cone', ...SOURCES.map(name => `/${name}/`));
  git('checkout', '-q');
  return git('rev-parse', 'HEAD').trim();
}

// The documents and source files of a checkout.
function collect(root, version) {
  const documents = {},
    others = [],
    code = {};
  const text = file => fs.readFileSync(path.join(root, file), 'utf8');
  const provenance = (file, content) =>
    record(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/${file}`, content);
  for (const file of walk(root, file => /\.(c|h|rst)$/.test(file))) {
    const content = text(file);
    if (file.endsWith('.rst')) {
      const described = DIRECTORIES.some(
        ([dir, wanted]) => path.dirname(file) === dir && wanted.test(path.basename(file)),
      );
      if (described) documents[path.basename(file)] = content;
      else if (file.startsWith('Documentation/translations/') || !/proc\/sys\/|\bsysctl\b/.test(content)) continue;
      // The security modules' guides first: they describe their keys, others mostly mention them.
      else others[file.includes('/LSM/') ? 'unshift' : 'push'](content);
      if (described) provenance(file, content);
    } else if (file.startsWith('include/') || content.includes('ctl_table') || /sysctl|proc/.test(file)) {
      code[file] = content;
    }
  }
  return { documents, others, code, provenance };
}

async function main(version, out = path.join(__dirname, '../sysctl')) {
  version ||= (await tags()).find(tag => !prerelease(tag));
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sysctl-'));
  let schema, commit, declared;
  try {
    commit = checkout(version, temporary);
    const { documents, others, code, provenance } = collect(temporary, version);
    declared = await read(code);
    for (const file of new Set([...declared.values()].map(entry => entry.file))) provenance(file, code[file]);
    schema = convert(documents, declared, others);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
  const keys = [
    ...Object.keys(schema.properties),
    ...Object.keys(schema.patternProperties).map(key => key.slice(1).replaceAll('\\', '')),
  ];
  for (const [prefix, expected] of [
    ['kernel.', 80],
    ['vm.', 40],
    ['fs.', 15],
    ['net.core.', 20],
    ['net.ipv4.', 150],
    ['net.ipv6.', 80],
    ['net.netfilter.', 30],
  ]) {
    const count = keys.filter(key => key.startsWith(prefix)).length;
    if (count < expected) throw new Error(`Incomplete sysctl parse: ${count} keys under ${prefix}`);
  }
  for (const key of ['fs.inotify.max_user_watches', 'kernel.yama.ptrace_scope', 'vm.swappiness']) {
    if (schema.properties[key]?.type !== 'integer') throw new Error(`Incomplete sysctl parse: ${key}`);
  }
  if (declared.size < 900) throw new Error(`Incomplete sysctl parse: ${declared.size} keys in the source`);
  const all = [...Object.entries(schema.properties), ...Object.entries(schema.patternProperties)];
  const count = test => all.filter(([, value]) => test(value)).length;
  const counts = {
    source: count(value => value['x-origin'] === 'source'),
    documented: count(value => value.description !== 'UNDOCUMENTED.'),
    typed: count(value => value.type),
    ranged: count(value => value.minimum !== undefined || value.maximum !== undefined),
  };
  emit(out, {
    schemas: { sysctl: schema },
    commit,
    keys: counts,
    documentedNotInSource: all.filter(([, value]) => value['x-origin'] === 'documentation').map(([key]) => key),
    version,
    source: `https://github.com/${REPOSITORY}/tree/${version}`,
  });
  console.log(`sysctl ${version}: ${all.length} keys, ${JSON.stringify(counts)}`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
