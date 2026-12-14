// GNU readline publishes no schema of inputrc. bind.c holds the variables `set` accepts, rluser.texi their text.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { document, sorted } from '../lib/shape.ts';
import { match, matches, type Node, parse, string, table } from '../lib/source.ts';
import { download } from '../lib/upstream.ts';
import type { Release, Versioning } from '../lib/versions.ts';

const FTP = 'https://ftp.gnu.org/gnu/readline/';
const archive = (version: string) => `${FTP}readline-${version}.tar.gz`;
// `8.2`, `8.2.13` or `8.3-rc1`.
const VERSION = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-(alpha|beta|rc)(\d*))?$/;
const STAGES = ['alpha', 'beta', 'rc'];
// A release candidate comes before its release, which has no stage.
const RELEASE = STAGES.length;
// [major, minor, patch, stage, number]
type Key = number[];
const versioning: Versioning<Key> = {
  parse(version) {
    const m = version.match(VERSION);
    return m ? [+m[1], +m[2], +(m[3] || 0), m[4] ? STAGES.indexOf(m[4]) : RELEASE, +(m[5] || 0)] : undefined;
  },
  prerelease: key => key[3] !== RELEASE,
  compare(a, b) {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? 1 : -1;
    return 0;
  },
};

// Preprocessor conditionals blanked out, every branch kept. An `#if` that splits an `if … else if` chain, as in
// rl_parse_and_bind(), leaves the grammar in error up to the tables; without the directives the file parses whole.
const CONDITIONAL = /^[ \t]*#[ \t]*(?:if|ifdef|ifndef|elif|else|endif)\b.*$/gm;
const unconditional = (source: string) => source.replace(CONDITIONAL, '');

// A row `{ "name", second, … }`: its name and second member.
const ROW = '(initializer_list . (string_literal) @name . (_) @second)';

// The `{ "name", … }` rows of the array `name` of bind.c, as [name, its second member].
function array(root: Node, name: string): [string, string][] {
  const rows = table(root, name);
  if (!rows) throw new Error(`No ${name}[] in bind.c`);
  return matches(rows, ROW).map((row): [string, string] => [string(row.name), row.second.text]);
}

// A Texinfo item as plain text.
const untexi = (text: string) =>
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
function manual(texi: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const item of texi.split(/^@item /m).slice(1)) {
    const [name, ...lines] = item.split(/^@end table/m)[0].split('\n');
    const raw = untexi(lines.join('\n'));
    if (!found.has(name.trim())) found.set(name.trim(), raw.trim());
  }
  return found;
}

type Type = 'boolean' | 'integer' | 'string';

// A value of each type as the text writes it.
const WRITTEN: Record<Type, string> = { boolean: '([Oo]n|[Oo]ff)', integer: '(-?\\d+)', string: '"?([^\\s"]+?)"?' };

// The default the text names, if it names one of the variable's type.
function stated(text: string, type: Type): boolean | number | string | undefined {
  const flat = text.replace(/\s+/g, ' ');
  const value = WRITTEN[type];
  // A string must end its sentence, or "the default value is the string that..." would name `the`.
  const end = type === 'string' ? '(?=[.;](?:\\s|$))' : '(?=[,.;]?(?:\\s|$))';
  // "The default value is X" or "By default, … is X".
  const sentence = new RegExp(`(?:[Tt]he default(?: value| limit)? is |[Bb]y default, [\\w ]+? is )${value}${end}`);
  // "X (the default)".
  const aside = new RegExp(`(?:^| )${value} \\(the default\\)`);
  const found =
    flat.match(sentence) ||
    flat.match(aside) ||
    (type === 'boolean' && flat.match(/(?:[Tt]his variable is (?:set to )?)(on|off)(?: by default)?\./));
  if (!found) return;
  if (type === 'boolean') return found[1].toLowerCase() === 'on';
  return type === 'integer' ? Number(found[1]) : found[1];
}

// The words the function that sets `bell-style` compares the value with: `_rl_stricmp (value, "none")`.
const BELL_SETTER = `(function_definition
  declarator: (function_declarator declarator: (identifier) @function (#eq? @function "sv_bell_style"))
  body: (compound_statement) @body)`;
const COMPARED_WORD = `(call_expression
  function: (identifier) @compare (#eq? @compare "_rl_stricmp")
  arguments: (argument_list . (identifier) @value (#eq? @value "value") . (string_literal) @word))`;

// The words of the variables that take one of a few.
function enumerations(root: Node): Record<string, string[]> {
  const keymap = array(root, 'builtin_keymap_names').map(([name]) => name);
  // Values the setters compare with; the manual does not list all of them as a table.
  const setter = match(root, BELL_SETTER)?.body;
  const bell = setter ? matches(setter, COMPARED_WORD).map(({ word }) => string(word)) : [];
  return { 'bell-style': bell, 'editing-mode': ['emacs', 'vi'], keymap };
}

// `bind` is bind.c and `texi` rluser.texi.
export async function convert(bind: string, texi: string): Promise<Schema> {
  const root = await parse('c', unconditional(bind));
  const docs = manual(texi);
  const booleans = array(root, 'boolean_varlist').map(([name]): [string, Type] => [name, 'boolean']);
  // The second member is the kind: `V_INT` or `V_STRING`.
  const strings = array(root, 'string_varlist').map(([name, kind]): [string, Type] => [
    name,
    kind === 'V_INT' ? 'integer' : 'string',
  ]);
  const enums = enumerations(root);
  const properties: Record<string, Schema> = {};
  for (const [name, type] of [...booleans, ...strings]) {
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
  return document({
    title: 'inputrc variables',
    properties: sorted(properties, { locale: true }),
    additionalProperties: false,
  });
}

// The releases of the FTP listing, newest version first.
async function releases(): Promise<Release[]> {
  const listing = await download(FTP);
  const found = [...listing.matchAll(/>readline-([^<"]+)\.tar\.gz<\/a>.*?(\d{4}-\d\d-\d\d \d\d:\d\d)/g)].flatMap(
    ([, version, date]) => {
      const key = versioning.parse(version);
      return key
        ? [
            {
              key,
              release: {
                version,
                prerelease: versioning.prerelease(key),
                published: Date.parse(`${date.replace(' ', 'T')}Z`),
              },
            },
          ]
        : [];
    },
  );
  if (found.length < 10) throw new Error(`Incomplete listing of ${FTP}`);
  return found.sort((a, b) => versioning.compare(a.key, b.key)).map(({ release }) => release);
}

// bind.c has the variables and rluser.texi the text of each: too few of either is a parse that went wrong.
const incomplete = ({ schemas }: { schemas: Record<string, Schema> }): string[] => {
  const all: Schema[] = Object.values(schemas.inputrc.properties);
  const described = all.filter(property => property.description).length;
  return all.length < 40 || described < 40 ? [`inputrc: ${all.length} variables, ${described} described`] : [];
};

const generator = defineGenerator({
  app: 'readline',
  versions: releases,
  release(version) {
    const key = versioning.parse(version);
    if (!key) throw new Error(`Not a readline version: ${version}`);
    return Promise.resolve({ version, prerelease: versioning.prerelease(key) });
  },
  // The sources are two members of the release archive, which `convert` unpacks.
  sources: {},
  async convert(_files, { release, save, work }) {
    const file = path.join(work, 'readline.tar.gz');
    await save(archive(release.version), file);
    // To stdout: nothing of the archive is written to disk.
    const member = (name: string) =>
      execFileSync('tar', ['-xzOf', file, `readline-${release.version}/${name}`], {
        encoding: 'utf8',
        maxBuffer: 1 << 24,
      });
    return { schemas: { inputrc: await convert(member('bind.c'), member('doc/rluser.texi')) } };
  },
  expect: incomplete,
  source: ({ release }) => archive(release.version),
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
