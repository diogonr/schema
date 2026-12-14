// Apple publishes no schema of the `defaults` domains. Four sources declare some of their keys, and are read statically,
// the first to name a key winning: nix-darwin's `system.defaults` options, Home Manager's `targets.darwin` options and
// Apple's configuration profile payloads, whose types name the domains they manage, and ProfileManifests. That last one
// states no license, so only its domain, key and type facts are taken, none of its text. { domain: { key: value } }.
import type { Schema } from '../../lib/emit.ts';
import { cli, defineGenerator } from '../../lib/generator.ts';
import { document, sorted } from '../../lib/shape.ts';
import { matches, type Node, parse, string } from '../../lib/source.ts';
import { github } from '../../lib/upstream.ts';
import { type Element, parse as parseXml } from '../../lib/xml.ts';
import { documents, profile, releases } from './profiles.ts';

const REPOSITORY = 'nix-darwin/nix-darwin';
const DEFAULTS = 'modules/system/defaults';
const HOME = 'nix-community/home-manager';
const DARWIN = 'modules/targets/darwin';
const MANIFESTS = 'ProfileManifests/ProfileManifests';
const PFM: Record<string, string> = {
  boolean: 'boolean',
  string: 'string',
  integer: 'integer',
  real: 'number',
  float: 'number',
  array: 'array',
  dictionary: 'object',
  data: 'string',
  date: 'string',
};

// The name of an attribute: `dock`, `"com.apple.dock"`.
const attribute = (node: Node): string => (node.type === 'identifier' ? node.text : string(node));
// The names of an attribute path: `system.defaults.dock` as ['system', 'defaults', 'dock'].
const attributes = (attrpath: Node): string[] =>
  attrpath.childrenForFieldName('attr').map(node => attribute(node as Node));

const field = (node: Node, name: string): Node => node.childForFieldName(name) as Node;

// A variable or a selection from one as a dotted name, `lib.types.nullOr`; undefined for any other expression.
function dotted(node: Node | null | undefined): string | undefined {
  if (node?.type === 'variable_expression') return node.text;
  if (node?.type !== 'select_expression' || node.childForFieldName('default')) return;
  const base = dotted(node.childForFieldName('expression'));
  return base && [base, ...attributes(field(node, 'attrpath'))].join('.');
}

// A function application `f a b` as the function and its arguments.
function applied(node: Node): { name: string | undefined; values: Node[] } {
  const values: Node[] = [];
  while (node.type === 'apply_expression') {
    values.unshift(field(node, 'argument'));
    node = field(node, 'function');
  }
  return { name: dotted(node), values };
}

// Each binding of an attribute set by its name, a path of one attribute.
function bindings(attrset: Node): Map<string, Node> {
  const found = new Map<string, Node>();
  for (const set of attrset.namedChildren.filter(child => child?.type === 'binding_set'))
    for (const binding of (set as Node).childrenForFieldName('binding').filter(child => child?.type === 'binding')) {
      const names = attributes(field(binding as Node, 'attrpath'));
      if (names.length === 1) found.set(names[0], field(binding as Node, 'expression'));
    }
  return found;
}

// The whole attribute path of a binding, through the attribute sets it is nested in: `options = { a.b = …; }` as
// ['options', 'a', 'b'].
function bindingPath(binding: Node): string[] {
  const names = attributes(field(binding, 'attrpath'));
  const set = binding.parent?.parent;
  if (set?.type === 'attrset_expression' && set.parent?.type === 'binding')
    return [...bindingPath(set.parent), ...names];
  return names;
}

// `system.defaults.dock.tilesize = mkOption { … }` and the like: the whole path, maker and argument of each option
// declared with one of `makers`.
const DECLARATION = '(binding expression: (apply_expression function: (_) @maker argument: (_) @options)) @binding';
function declarations(root: Node, makers: string[]): { path: string[]; maker: string; options: Node }[] {
  return matches(root, DECLARATION)
    .filter(({ maker }) => makers.includes(dotted(maker)?.replace(/^lib\./, '') as string))
    .map(({ binding, maker, options }) => ({
      path: bindingPath(binding),
      maker: (dotted(maker) as string).replace(/^lib\./, ''),
      options,
    }));
}

// `userDefaultsToList "com.apple.dock" cfg.dock` or `defaultsToList "…" cfg."com.apple.x"`: domain and option group.
const WRITE = `(apply_expression
  function: (apply_expression
    function: (variable_expression) @writer
    argument: (string_expression) @domain)
  argument: (_) @group)`;
const WRITERS = ['defaultsToList', 'userDefaultsToList'];

// The option group a writer's argument holds: `cfg.dock`, or a variable bound to an expression of it, such as the
// dock's `dockFiltered = builtins.removeAttrs cfg.dock [ … ]`.
function group(node: Node, root: Node): string | undefined {
  const name = dotted(node);
  if (name?.startsWith('cfg.')) return attribute(field(node, 'attrpath').namedChild(0) as Node);
  if (node.type !== 'variable_expression') return;
  const binding = matches(root, '(binding attrpath: (attrpath) @path expression: (_) @value)').find(
    ({ path }) => attributes(path).join('.') === name,
  );
  const selection =
    binding &&
    matches(binding.value, '(select_expression) @selection').find(({ selection }) =>
      dotted(selection)?.startsWith('cfg.'),
    )?.selection;
  return selection && group(selection, root);
}

// Option group to the domains `defaults-write.nix` writes it to.
async function domains(writer: string): Promise<Map<string, string[]>> {
  const root = await parse('nix', writer);
  const found = new Map<string, string[]>();
  for (const { writer: name, domain: target, group: argument } of matches(root, WRITE)) {
    const options = WRITERS.includes(name.text) && group(argument, root);
    if (!options) continue;
    // `-g` is the global domain; a path such as `/Library/Preferences/com.apple.x` ends in the domain.
    const written = string(target);
    const domain = written === '-g' ? 'NSGlobalDomain' : (written.split('/').at(-1) as string);
    found.set(options, [...(found.get(options) ?? []), domain]);
  }
  return found;
}

// `lib.mdDoc ''…''` and `literalMD "…"` mark a string as Markdown, which it is either way.
const MARKDOWN = /^(?:lib\.)?(?:mdDoc|literalMD)$/;

// The text of a `''…''` or `"…"` string node, without its common indentation.
function text(node: Node | undefined): string | undefined {
  if (node?.type === 'apply_expression' && MARKDOWN.test(dotted(field(node, 'function')) ?? ''))
    return text(field(node, 'argument'));
  if (node?.type === 'parenthesized_expression') return text(field(node, 'expression'));
  if (node?.type === 'string_expression')
    return node.text.slice(1, -1).replace(/\\n/g, '\n').replace(/\\(.)/g, '$1').trim();
  if (node?.type !== 'indented_string_expression') return;
  const lines = node.text.slice(2, -2).replaceAll("''${", '${').split('\n');
  const margins = lines.filter(line => line.trim()).map(line => (line.match(/^ */) as RegExpMatchArray)[0].length);
  const indent = Math.min(...margins);
  return (
    lines
      .map(line => line.slice(indent))
      .join('\n')
      // A role such as {option}`x` leaves the backticked name.
      .replace(/\{[a-z]+\}`/g, '`')
      .trim()
  );
}

// Option types that map to a schema as they are.
const NIX_TYPES: Record<string, Schema> = {
  bool: { type: 'boolean' },
  str: { type: 'string' },
  path: { type: 'string' },
  int: { type: 'integer' },
  float: { type: 'number' },
  floatWithDeprecationError: { type: 'number' },
  'ints.positive': { type: 'integer', minimum: 1 },
  'ints.unsigned': { type: 'integer', minimum: 0 },
};
// `types.bool` or `lib.types.bool` as `bool`.
const typeName = (node: Node) => dotted(node)?.replace(/^(?:lib\.)?types\./, '');

// A whole number or string literal of an option type, `16` or `"left"`; undefined for anything else.
function literal(node: Node): string | number | undefined {
  if (node.type === 'string_expression') return string(node);
  if (node.type === 'integer_expression') return Number(node.text);
  if (node.type === 'unary_expression' && node.text.startsWith('-')) {
    const value = literal(field(node, 'argument'));
    return typeof value === 'number' ? -value : undefined;
  }
}

// The schema of a Nix option type, {} where it is not a plain value.
function typed(node: Node | undefined): Schema {
  if (!node) return {};
  if (node.type === 'parenthesized_expression') return typed(field(node, 'expression'));
  // `with types; bool`
  if (node.type === 'with_expression') return typed(field(node, 'body'));
  const name = typeName(node);
  if (name && Object.hasOwn(NIX_TYPES, name)) return { ...NIX_TYPES[name] };
  const { name: maker, values } = applied(node);
  const made = maker?.replace(/^(?:lib\.)?types\./, '');
  // `types.nullOr (types.ints.between 16 128)`: null is what an unset option is, not a value of the key.
  if (made === 'nullOr' && values.length === 1) return typed(values[0]);
  if (made === 'ints.between' && values.length === 2) {
    const [minimum, maximum] = values.map(literal);
    if (typeof minimum === 'number' && typeof maximum === 'number') return { type: 'integer', minimum, maximum };
  }
  // `enum [ "left" "right" ]` or `enum [ 0 1 2 ]`
  if (made === 'enum' && values.length === 1 && values[0].type === 'list_expression') {
    const choices = values[0]
      .childrenForFieldName('element')
      .map(element => literal(element as Node))
      .filter(value => value !== undefined);
    return { type: typeof choices[0] === 'number' ? 'integer' : 'string', enum: choices };
  }
  return {};
}

// The type and description of an option's `{ type = …; description = …; }`.
function described(options: Map<string, Node>): Schema {
  const description = text(options.get('description'));
  return { ...typed(options.get('type')), ...(description && { description }) };
}

// Home Manager declares `"domain" = { key = mkNullableOption { … }; }` or `"domain".key = …` under `options`, through
// two helpers of its own: mkNullableOption, whose type the helper makes nullable, and mkNullableEnableOption, whose
// argument names what a boolean enables.
export async function home(files: string[]): Promise<Record<string, Record<string, Schema>>> {
  const found: Record<string, Record<string, Schema>> = {};
  for (const file of files) {
    const root = await parse('nix', file);
    for (const { path, maker, options } of declarations(root, ['mkNullableOption', 'mkNullableEnableOption'])) {
      // Only the direct attributes of a domain.
      if (path.length !== 3 || path[0] !== 'options') continue;
      const [, domain, key] = path;
      let schema: Schema;
      if (maker === 'mkNullableEnableOption') {
        const what = text(options);
        schema = { type: 'boolean', ...(what && { description: `Whether to enable ${what}.` }) };
      } else if (options.type === 'attrset_expression') schema = described(bindings(options));
      else continue;
      (found[domain] ||= {})[key] = schema;
    }
  }
  return found;
}

// The keys of the profile payloads, one domain per payload type.
function profiles(profile: Schema): Record<string, Record<string, Schema>> {
  return Object.fromEntries(
    profile.properties.PayloadContent.items.allOf.map(({ if: when, then }: Schema) => [
      when.properties.PayloadType.const,
      then.properties,
    ]),
  );
}

// Adds the domains and keys `schema` lacks: what a source declared first stays.
export function extend(schema: Schema, domains: Record<string, Record<string, Schema>>): Schema {
  for (const [domain, keys] of Object.entries(domains)) {
    if (!Object.keys(keys).length) continue;
    const known = (schema.properties[domain] ||= { type: 'object', additionalProperties: true, properties: {} });
    for (const [key, value] of Object.entries(keys)) known.properties[key] ||= value;
  }
  schema.properties = sorted(schema.properties);
  return schema;
}

// A parsed preference manifest.
interface Manifest {
  pfm_domain?: string;
  pfm_subkeys?: { pfm_name?: string; pfm_type?: string }[];
}

// One parsed manifest to { domain: { key: { type } } }.
export function manifest({ pfm_domain: domain, pfm_subkeys: keys }: Manifest): Record<string, Record<string, Schema>> {
  if (!domain || !Array.isArray(keys)) return {};
  return {
    [domain]: Object.fromEntries(
      keys
        .filter(key => /^(?!Payload|PFC_)\S/.test(key.pfm_name || ''))
        .map(key => [key.pfm_name, key.pfm_type && PFM[key.pfm_type] ? { type: PFM[key.pfm_type] } : {}]),
    ),
  };
}

// The value of a property list element: `<dict>` holds `<key>` and value pairs, `<array>` values; `<string/>` and
// the like are empty text.
function value(element: Element): unknown {
  const children = element.children.filter((child): child is Element => typeof child !== 'string');
  switch (element.name) {
    case 'dict': {
      const out: Record<string, unknown> = {};
      for (let i = 0; i + 1 < children.length; i += 2) out[children[i].text] = value(children[i + 1]);
      return out;
    }
    case 'array':
      return children.map(value);
    case 'integer':
    case 'real':
      return Number(element.text);
    case 'true':
    case 'false':
      return element.name === 'true';
    default:
      return element.text;
  }
}

// The manifests are property lists: the value inside `<plist>`.
export function plist(xml: string): Manifest | undefined {
  const root = parseXml(xml);
  const top = root.name === 'plist' ? root.children.find((child): child is Element => typeof child !== 'string') : root;
  return top && (value(top) as Manifest);
}

// `system.defaults.dock.tilesize = mkOption { … }`: option group, key and schema of each option of a module.
async function declared(file: string): Promise<{ group: string; key: string; schema: Schema }[]> {
  const root = await parse('nix', file);
  return declarations(root, ['mkOption'])
    .map(({ path, options }) => ({ path: path[0] === 'options' ? path.slice(1) : path, options }))
    .filter(
      ({ path, options }) =>
        path.length === 4 && path[0] === 'system' && path[1] === 'defaults' && options.type === 'attrset_expression',
    )
    .map(({ path: [, , group, key], options }) => {
      const attributes = bindings(options);
      // `apply` rewrites the value before it is written, so the option's type is not the key's.
      const { description, ...schema } = described(attributes);
      return {
        group,
        key,
        schema: { ...(attributes.has('apply') ? {} : schema), ...(description && { description }) },
      };
    });
}

const domainSchema = (): Schema => ({ type: 'object', additionalProperties: true, properties: {} });

// `files` are the option modules, `writer` is defaults-write.nix.
export async function convert(files: string[], writer: string): Promise<Schema> {
  const groups = await domains(writer);
  const properties: Record<string, Schema> = {};
  const options = (await Promise.all(files.map(declared))).flat();
  for (const { group, key, schema } of options) {
    const written = groups.get(group);
    if (!written) throw new Error(`Unknown defaults group: ${group}`);
    for (const domain of written) {
      properties[domain] ||= domainSchema();
      properties[domain].properties[key] = { ...schema };
    }
  }
  return document({ title: 'macOS defaults', properties: sorted(properties) });
}

// Neither Nix project tags releases: a version is the day the newest source changed and nix-darwin's commit.
async function commit(repository: string, directory: string, until?: string): Promise<{ sha: string; date: string }> {
  const [found] = await github<{ sha: string; commit: { committer: { date: string } } }[]>(
    `${repository}/commits?path=${directory}&per_page=1${until ? `&until=${until}T23:59:59Z` : ''}`,
  );
  return { sha: found.sha, date: found.commit.committer.date };
}

// ProfileManifests changes daily, so its date does not make a new version.
async function newest(): Promise<string> {
  const [nix, hm, [profile]] = [await commit(REPOSITORY, DEFAULTS), await commit(HOME, DARWIN), await releases()];
  const date = [nix.date, hm.date, new Date(profile.date).toISOString()].sort().at(-1) as string;
  return `${date.slice(0, 10)}-${nix.sha.slice(0, 10)}`;
}

// The Nix files directly in a directory.
const direct = (directory: string) => (file: string) =>
  file.startsWith(`${directory}/`) && file.endsWith('.nix') && !file.slice(directory.length + 1).includes('/');

// Their texts, in the order of their paths.
const nixFiles = (files: Map<string, string>, directory: string): string[] =>
  [...files.keys()]
    .filter(direct(directory))
    .sort()
    .map(file => files.get(file) as string);

const keysOf = (schema: Schema): Schema[] =>
  Object.values<Schema>(schema.properties).flatMap(domain => Object.values<Schema>(domain.properties));

// The fewest each source gives. The final check sees the sources together, so each is counted on its own.
const MINIMUMS = { 'nix-darwin keys': 150, 'Home Manager domains': 3, 'ProfileManifests read': 200 };

// nix-darwin's options of a checkout.
const nixDarwin = (files: Map<string, string>): Promise<Schema> =>
  convert(nixFiles(files, DEFAULTS), files.get('modules/system/defaults-write.nix') as string);

// Home Manager's options of a checkout.
const homeManager = (files: Map<string, string>): Promise<Record<string, Record<string, Schema>>> =>
  home(nixFiles(files, `${DARWIN}/user-defaults`));

// Adds what the manifests of a checkout declare, in the order of their paths.
function addManifests(schema: Schema, files: Map<string, string>): number {
  let count = 0;
  for (const file of [...files.keys()].sort()) {
    const found = manifest(plist(files.get(file) as string) || {});
    count += Object.keys(found).length;
    extend(schema, found);
  }
  return count;
}

const generator = defineGenerator({
  app: 'macos',
  repository: REPOSITORY,
  versions: async () => [{ version: await newest(), prerelease: false }],
  ref: ({ version }) => version.split('-').at(-1) as string,
  sources: {},
  async convert(_, context) {
    const date = context.release.version.slice(0, 10);
    // The other sources as they were on that day.
    const hm = (await commit(HOME, DARWIN, date)).sha;
    const community = (await commit(MANIFESTS, 'Manifests', date)).sha;
    const all = await releases();
    const endOfDay = Date.parse(`${date}T23:59:59Z`);
    const apple = all.find(release => release.date <= endOfDay) || (all.at(-1) as (typeof all)[number]);

    const nix = await context.tree(
      file => file === 'LICENSE' || file === 'modules/system/defaults-write.nix' || direct(DEFAULTS)(file),
      { archive: 'tar.gz' },
    );
    const schema = await nixDarwin(nix);
    const counts = { 'nix-darwin keys': keysOf(schema).length, 'Home Manager domains': 0, 'ProfileManifests read': 0 };
    const manager = await context.tree(file => file === 'LICENSE' || direct(`${DARWIN}/user-defaults`)(file), {
      repository: HOME,
      ref: hm,
      archive: 'tar.gz',
    });
    const options = await homeManager(manager);
    counts['Home Manager domains'] = Object.keys(options).length;
    extend(schema, options);
    const device = await context.tree(file => file === 'LICENSE.txt' || /^mdm\/profiles\/.*\.yaml$/.test(file), {
      repository: 'apple/device-management',
      ref: apple.sha,
      archive: 'tar.gz',
    });
    extend(schema, profiles(profile(documents(device, 'mdm/profiles'))));
    const manifests = await context.tree(file => /^Manifests\/.*\.plist$/.test(file), {
      repository: MANIFESTS,
      ref: community,
      archive: 'tar.gz',
    });
    counts['ProfileManifests read'] = addManifests(schema, manifests);
    return {
      schemas: { defaults: schema },
      counts,
      license: [nix.get('LICENSE'), manager.get('LICENSE'), device.get('LICENSE.txt')].join('\n\n'),
      details: {
        also: [
          `https://github.com/${HOME}/tree/${hm}/${DARWIN}`,
          `https://github.com/apple/device-management/tree/${apple.sha}/mdm/profiles`,
          `https://github.com/${MANIFESTS}/tree/${community}/Manifests`,
        ],
      },
    };
  },
  expect: ({ schemas: { defaults }, counts = {} }) => {
    const keys = keysOf(defaults);
    const typed = keys.filter(key => key.type).length;
    const problems = Object.entries(MINIMUMS).flatMap(([what, least]) =>
      (counts[what] ?? 0) < least ? [`${counts[what] ?? 0} ${what}, fewer than ${least}`] : [],
    );
    if (keys.length < 4000 || typed < 3800) problems.push(`${keys.length} keys, ${typed} typed`);
    return { problems, counts: { ...counts, keys: keys.length, typed } };
  },
  source: ({ ref }) => `https://github.com/${REPOSITORY}/tree/${ref}/${DEFAULTS}`,
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
