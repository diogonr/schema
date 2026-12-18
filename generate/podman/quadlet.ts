// Podman Quadlet publishes no schema. quadlet.go lists the keys each unit type supports and reads some of them as booleans
// or integers; the man pages describe them. A schema describes the JSON view of the file: { Section: { Key: value(s) } }.
import fs from 'node:fs';
import { DIALECT, type Schema } from '../../lib/emit.ts';
import type { Format, FormatExample } from '../../lib/format.ts';
import { type Context, cli, defineGenerator, type Expectation } from '../../lib/generator.ts';
import { match, matches, type Node, parse, string } from '../../lib/source.ts';
import { githubReleases, semverVersioning } from '../../lib/versions.ts';
import { schemaExamples } from '../format-examples.ts';
import { CHOICE_PATHS, choices } from './choices.ts';
import { type Evidence, probeText } from './probes.ts';

const REPOSITORY = 'containers/podman';
// Unit type to the fewest keys its section may have.
const TYPES = { container: 70, network: 12, volume: 10, image: 12, build: 18, pod: 20, kube: 8, artifact: 3 };
type Type = keyof typeof TYPES;
// Older releases lack the newer unit types.
const NEWER = new Set<Type>(['kube', 'artifact']);
// Read as text before it is read as a boolean.
const MIXED: Record<string, string[]> = { 'Container.Notify': ['boolean', 'string'] };
// Compound bind specifications (Volume and Mount) are not paths.
const VALUES: Record<string, string> = {
  Image: 'image',
  EnvironmentFile: 'path',
  Exec: 'command',
  ReloadCmd: 'command',
};
const title = (name: string) => name[0].toUpperCase() + name.slice(1);

// `KeyImage = "Image"`: the Go constant and the key.
const KEY_CONSTANT = `(const_spec
  name: (identifier) @id (#match? @id "^Key")
  value: (expression_list . (interpreted_string_literal) @name .))`;
// `ContainerGroup: { …, SupportedKeys: map[string]bool{…} }` in the table of groups: the group and its keys.
const GROUP = `(keyed_element
  key: (literal_element (identifier) @group (#match? @group "Group$"))
  value: (literal_element (literal_value (keyed_element
    key: (literal_element (identifier) @field (#eq? @field "SupportedKeys"))
    value: (literal_element (composite_literal body: (literal_value) @keys))))))`;
// `supportedQuadletKeys = map[string]bool{…}`.
const QUADLET_KEYS = `(var_spec
  name: (identifier) @name (#eq? @name "supportedQuadletKeys")
  value: (expression_list (composite_literal body: (literal_value) @keys)))`;
// The keys of a map literal that are key constants: `KeyImage: true`.
const KEY_ENTRY = '(keyed_element key: (literal_element (identifier) @id (#match? @id "^Key")))';
// `.LookupBoolean(ContainerGroup, KeyNotify`: how the value is read, the group argument and the key.
const LOOKUP = `(call_expression
  function: (selector_expression
    field: (field_identifier) @method (#match? @method "^Lookup(Boolean|BooleanWithDefault|Int|Uint32|All|AllStrv|AllArgs|AllKeyVal)$"))
  arguments: (argument_list . (identifier) @group . [(identifier) (interpreted_string_literal)] @key))`;
// Key maps passed to lookupAndAddBoolean, lookupAndAddAllStrings and lookupAndAddKeyVals.
const KEY_MAP = `(short_var_declaration
  left: (expression_list (identifier) @name)
  right: (expression_list (composite_literal body: (literal_value) @keys))) @declaration`;

// The key constants, and those a comment on their line deprecates.
function keyConstants(root: Node) {
  const constants = new Map<string, string>(),
    deprecated = new Set<string>();
  for (const { id, name } of matches(root, KEY_CONSTANT)) {
    const key = string(name);
    if (!/^\w+$/.test(key)) continue;
    constants.set(id.text, key);
    const comment = id.parent?.nextSibling;
    if (
      comment?.type === 'comment' &&
      comment.startPosition.row === id.endPosition.row &&
      /^\/\/\s*deprecated/i.test(comment.text)
    )
      deprecated.add(key);
  }
  return { constants, deprecated };
}

// The constants of the keys of a map literal.
const entries = (keys: Node) => matches(keys, KEY_ENTRY).map(({ id }) => id.text);

// Section to its supported keys.
function supportedKeys(root: Node, constants: Map<string, string>) {
  const names = (keys: Node) =>
    entries(keys).map(id => {
      const key = constants.get(id);
      if (key === undefined) throw new Error(`Unknown key constant: ${id}`);
      return key;
    });
  const sections = new Map<string, string[]>();
  for (const { group, keys } of matches(root, GROUP)) sections.set(group.text.replace(/Group$/, ''), names(keys));
  const quadlet = match(root, QUADLET_KEYS);
  if (quadlet) sections.set('Quadlet', names(quadlet.keys));
  return sections;
}

const lookupType = (method: string) => {
  if (method.startsWith('Boolean')) return 'boolean';
  return method === 'Int' ? 'integer' : 'unsigned';
};

// "Group.Key" to type and repeat rule; the group is "*" where shared code reads the key for any group.
function keyRules(root: Node, constants: Map<string, string>) {
  const types = new Map<string, string>();
  const repeats = new Map<string, string>();
  // `key` is a constant or a key's name.
  const record = (group: string, key: string, method: string) => {
    const id = `${group}.${constants.get(key) || key}`;
    // UnitFile.LookupAllRaw clears earlier values on an empty line. LookupAllKeyVal then overwrites by name.
    if (method.startsWith('All') || method === 'KeyVals')
      repeats.set(id, method === 'KeyVals' || method === 'AllKeyVal' ? 'keyed-last-wins' : 'append-empty-resets');
    else types.set(id, lookupType(method));
  };
  const groupOf = (id: string) => id.match(/^([A-Z]\w*)Group$/)?.[1] || '*';
  for (const { method, group, key } of matches(root, LOOKUP)) {
    const name = key.type === 'identifier' ? key.text : string(key);
    if (key.type === 'identifier' ? !/^Key/.test(name) : !/^\w+$/.test(name)) continue;
    record(groupOf(group.text), name, method.text.slice('Lookup'.length));
  }
  for (const { name, keys, declaration } of matches(root, KEY_MAP)) {
    const statement = declaration.nextNamedSibling;
    const call = statement?.descendantsOfType('call_expression')[0];
    const method = call?.childForFieldName('function')?.text.match(/^lookupAndAdd(Boolean|AllStrings|KeyVals)$/)?.[1];
    const args = call?.childForFieldName('arguments');
    if (!method || args?.namedChild(2)?.text !== name.text) continue;
    const group = args.namedChild(1);
    if (group?.type !== 'identifier') continue;
    for (const id of entries(keys)) record(groupOf(group.text), id, method);
  }
  return { types, repeats };
}

// The supported keys and the typed ones, per section.
async function keys(source: string) {
  const root = await parse('go', source);
  const { constants, deprecated } = keyConstants(root);
  const sections = supportedKeys(root, constants);
  return { sections, deprecated, ...keyRules(root, constants) };
}

// Lines of the option files that only say where they are included.
const INCLUDE_NOTE = /^####>.*\n/gm;
// `<< 'quadlet text' if is_quadlet else 'other text' >>`: the first is kept.
const INLINE_CONDITION = /<<\s*'((?:[^'\\]|\\.)*)'\s+if\s+is_quadlet\s+else\s+'(?:[^'\\]|\\.)*'\s*>>/g;
// Splits at `<< if … >>`, `<< else >>` and `<< endif >>`, keeping them.
const BLOCK_TAG = /(<<\s*(?:if\b[^>]*|else|endif)\s*>>)/;
const BLOCK_TAG_PARTS = /^<<\s*(if|else|endif)\b([^>]*?)\s*>>$/;
// `<<container|pod>>`
const EITHER_UNIT = /<<([\w ]+)\|([\w ]+)>>/g;

// The text of the branches of `<< if >>` blocks that are for Quadlet.
function quadletBranches(text: string): string {
  // Whether each open block is in a branch that is kept.
  const stack: boolean[] = [];
  const kept = (part: string) => {
    const tag = part.match(BLOCK_TAG_PARTS);
    if (!tag) return stack.every(Boolean) ? part : '';
    const [, word, condition] = tag;
    if (word === 'if') stack.push(/\bis_quadlet\b/.test(condition) && !/\bnot\s+is_quadlet\b/.test(condition));
    else if (word === 'else') stack.push(!stack.pop());
    else stack.pop();
    return '';
  };
  return text.split(BLOCK_TAG).map(kept).join('');
}

// Resolves the templating of the option files for Quadlet.
function render(text: string, unit: string): string {
  const inlined = text.replace(INCLUDE_NOTE, '').replace(INLINE_CONDITION, '$1');
  return quadletBranches(inlined).replace(EITHER_UNIT, (_, container: string, pod: string) =>
    unit === 'pod' ? pod : container,
  );
}

// `@@option quadlet:name` includes an option file.
const OPTION_INCLUDE = /^@@option quadlet:(\S+)\s*$/gm;
// The "### `Key=…`" heading of a key.
const KEY_HEADING = /^### `(\w+)=.*\n/;

const firstParagraphs = (text: string) =>
  text
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join('\n\n');

// Key to the first paragraphs under its "### `Key=`" heading, `@@option` files included.
function describe(markdown: string, options: Record<string, string>, unit: string): Map<string, string> {
  // A missing option file leaves a heading that names no key.
  const included = markdown.replace(OPTION_INCLUDE, (_, name: string) => options[name] || '### -');
  const text = render(included, unit);
  const found = new Map<string, string>();
  // Split before every heading of the first three levels.
  for (const block of text.split(/^(?=#{1,3} )/m)) {
    const heading = block.match(KEY_HEADING);
    if (!heading) continue;
    const description = firstParagraphs(block.slice(heading[0].length));
    if (description && !found.has(heading[1])) found.set(heading[1], description);
  }
  return found;
}

// Keys and sections starting with `X-` are ignored by systemd.
const EXTENSION = { '^X-': {} };
// These sections are copied into the generated service, so systemd decides what they accept.
const SYSTEMD_SECTION = { type: 'object' };

// The type of a key; one read as text may hold a number or a boolean.
type Parsed = Awaited<ReturnType<typeof keys>>;

function keyType(name: string, key: string, types: Map<string, string>): string | string[] {
  return (
    MIXED[`${name}.${key}`] || types.get(`${name}.${key}`) || types.get(`*.${key}`) || ['string', 'number', 'boolean']
  );
}

// The schema of the Quadlet section `name`, its keys described by `described`.
// `chosen` holds the values of the keys Podman reads as one of a closed set, by `Section.Key`.
function section(
  name: string,
  described: Map<string, string>,
  { sections, types, deprecated }: Parsed,
  chosen: Record<string, string[]> = {},
): Schema {
  const property = (key: string): Schema => {
    const type = keyType(name, key, types);
    const listed = chosen[`${name}.${key}`];
    const value = listed ? { enum: listed } : type === 'unsigned' ? { type: 'integer', minimum: 0 } : { type };
    const description = described.get(key);
    return {
      anyOf: [value, { type: 'array', items: value }],
      ...(description && { description }),
      ...(deprecated.has(key) && { deprecated: true }),
    };
  };
  return {
    type: 'object',
    additionalProperties: false,
    patternProperties: EXTENSION,
    properties: Object.fromEntries((sections.get(name) ?? []).map(key => [key, property(key)])),
  };
}

export function examples(schema: Schema, format: Format, evidence?: Evidence): FormatExample[] {
  const probes: FormatExample[] = [];
  for (const key of Object.keys(format.keys).sort()) {
    const entry = format.keys[key];
    if (entry['x-source'] !== 'observed') continue;
    for (const section of entry.scope ?? []) {
      const id = `${section}.${key}`;
      const sample = evidence?.samples?.[id];
      if (!sample || evidence?.observed[id] !== entry.repeat) continue;
      const [a, b] = sample.pair;
      const base = { ...sample.base };
      let input: string | string[];
      let values: string[];
      if (entry.repeat === 'last-wins') {
        delete base[key];
        input = b;
        values = [b];
      } else if (entry.repeat === 'append-empty-resets' || entry.repeat === 'keyed-last-wins') {
        if (entry.repeat === 'keyed-last-wins' && !sample.replacement) continue;
        values = entry.repeat === 'append-empty-resets' ? [a, '', b] : [a, b, sample.replacement as string];
        // If the probe's setup contains the same key, keep that assignment in the array too.
        input = Object.hasOwn(base, key) ? [base[key], ...values] : values;
      } else continue;
      probes.push({ input: { [section]: { ...base, [key]: input } }, output: probeText(section, key, values, base) });
    }
  }
  return schemaExamples(schema, probes);
}

// `source` is quadlet.go, `docs` maps a unit type (or `quadlet`) to markdown, `options` an option name to its file.
export async function convert(
  source: string,
  docs: Partial<Record<Type | 'quadlet', string>> = {},
  options: Record<string, string> = {},
  version = '',
  chosen: Record<string, string[]> = {},
) {
  const parsed = await keys(source);
  const { sections } = parsed;
  const shared = describe(docs.quadlet || '', options, 'quadlet');
  const unitSchema = (type: Type): Schema => {
    const name = title(type);
    return {
      $schema: DIALECT,
      title: `*.${type}`,
      type: 'object',
      additionalProperties: false,
      patternProperties: EXTENSION,
      properties: {
        [name]: section(name, describe(docs[type] || '', options, type), parsed, chosen),
        ...(sections.has('Quadlet') && { Quadlet: section('Quadlet', shared, parsed) }),
        Unit: SYSTEMD_SECTION,
        Service: SYSTEMD_SECTION,
        Install: SYSTEMD_SECTION,
      },
    };
  };
  const present = (Object.keys(TYPES) as Type[]).filter(type => sections.has(title(type)));
  const schemas = Object.fromEntries(present.map(type => [type, unitSchema(type)]));
  const formats: Record<string, Format> = {};
  const file = new URL(`./repeat/${encodeURIComponent(version)}.json`, import.meta.url);
  const evidence: Evidence | undefined = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
  if (evidence && evidence.version !== version) throw new Error(`Wrong Quadlet release in ${file}`);
  const observed: Record<string, string> = evidence?.observed ?? {};
  for (const type of present) {
    if (type === 'artifact') continue;
    const keys: Schema = {};
    for (const section of [title(type), 'Quadlet']) {
      for (const key of sections.get(section) ?? []) {
        const id = `${section}.${key}`;
        const repeat = parsed.repeats.get(id) ?? parsed.repeats.get(`*.${key}`) ?? 'last-wins';
        if (observed[id] && observed[id] !== repeat)
          throw new Error(`${id}: Quadlet showed ${observed[id]}, source gave ${repeat}`);
        keys[key] = {
          repeat,
          scope: [section],
          'x-source': observed[id] ? 'observed' : 'source',
          ...(VALUES[key] && { 'x-value': VALUES[key] }),
        };
        if (observed[id] === 'last-wins') {
          const properties = schemas[type].properties[section].properties;
          const { anyOf, ...rest } = properties[key];
          properties[key] = { ...anyOf[0], ...rest };
        }
      }
    }
    const format = {
      syntax: 'quadlet',
      upstream: { url: `https://github.com/${REPOSITORY}/tree/${version}`, version },
      keys,
    };
    formats[type] = { ...format, examples: schema => examples(schema, format, evidence) };
  }
  return { schemas, formats };
}

// Podman 6 has one page per unit type; before it, one page had a `## … [Type]` section for each.
async function pages(all: string, context: Context) {
  const part = (name: string) =>
    all.split(/^(?=## )/m).find(text => new RegExp(`^## .*\\[${name}\\]`).test(text)) || '';
  const docs: Partial<Record<Type | 'quadlet', string>> = { quadlet: part('Quadlet') };
  for (const type of Object.keys(TYPES) as Type[]) {
    docs[type] = part(title(type)) || (await context.download(context.raw(`${MARKDOWN}/podman-${type}.unit.5.md.in`)));
  }
  return docs;
}

const MARKDOWN = 'docs/source/markdown';

const generator = defineGenerator({
  app: 'quadlet',
  repository: REPOSITORY,
  versions: githubReleases(REPOSITORY, {
    prerelease: release => release.prerelease || /-rc/.test(release.tag_name),
    versioning: semverVersioning,
  }),
  sources: { quadlet: 'pkg/systemd/quadlet/quadlet.go', units: `${MARKDOWN}/podman-systemd.unit.5.md` },
  // The unit pages name the option files they include.
  async convert({ quadlet, units }, context) {
    const docs = await pages(units, context);
    const names = new Set(
      Object.values(docs).flatMap(text => [...text.matchAll(/^@@option quadlet:(\S+)/gm)].map(match => match[1])),
    );
    const options = Object.fromEntries(
      await Promise.all(
        [...names].map(async name => [name, await context.download(context.raw(`${MARKDOWN}/options/${name}.md`))]),
      ),
    );
    const chosen = await choices(context.checkout(CHOICE_PATHS));
    return convert(quadlet, docs, options, context.release.version, chosen);
  },
  expect: Object.fromEntries(
    Object.entries(TYPES).map(([type, keys]): [string, Expectation] => [
      type,
      { at: `/properties/${title(type)}`, keys, described: 0.5, optional: NEWER.has(type as Type) },
    ]),
  ),
  source: 'quadlet',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
