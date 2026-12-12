// Linux has no schema for sysctl settings. The keys are read from the kernel's /proc/sys documentation, which is
// incomplete, so unknown keys stay allowed.
const path = require('node:path');
const { DIALECT, github, download, emit } = require('../lib/schema.cjs');

const REPOSITORY = 'torvalds/linux';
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

// `documents` maps a file name to its text; `*-sysctl.rst` are the networking documents.
function convert(documents) {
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
  const properties = {},
    patternProperties = {};
  for (const [key, schema] of [...found].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!key.includes('*')) properties[key] = schema;
    else patternProperties[`^${key.replaceAll('.', '\\.').replaceAll('*', '[^.]+')}$`] = schema;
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

async function main(version, out = path.join(__dirname, '../sysctl')) {
  version ||= (await tags()).find(tag => !prerelease(tag));
  const documents = {};
  for (const [directory, wanted] of DIRECTORIES) {
    const entries = (await github(`${REPOSITORY}/contents/${directory}?ref=${version}`)).filter(entry =>
      wanted.test(entry.name),
    );
    for (const { name } of entries) {
      documents[name] = await download(
        `https://raw.githubusercontent.com/${REPOSITORY}/${version}/${directory}/${name}`,
      );
    }
  }
  const schema = convert(documents);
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
  emit(out, {
    schemas: { sysctl: schema },
    version,
    source: `https://github.com/${REPOSITORY}/tree/${version}/Documentation`,
  });
  console.log(
    `sysctl ${version}: ${Object.keys(schema.properties).length} keys, ${Object.keys(schema.patternProperties).length} patterns`,
  );
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
