// Quadlet hands most keys to Podman's options as they are, and Podman reads some of them as one of a closed set. Its
// source lists each set where the CLI completes the option, or in the constants its parser accepts; this reads them
// from there. A key whose set is open (a network by name, a driver from a plugin) has no entry.
import path from 'node:path';
import { matches, type Node, parse, string } from '../../lib/source.ts';
import type { Checkout } from '../../lib/upstream.ts';

const COMPLETION = 'cmd/podman/common/completion.go';

type Source = { readonly file: string } & ({ readonly completes: string } | { readonly constants: readonly string[] });

// A key, by `Section.Key`, to where Podman lists its values: the function that completes the option, or the constants
// its parser accepts when nothing completes it.
export const CHOICES: Record<string, Source> = {
  'Container.Pull': { file: COMPLETION, completes: 'AutocompletePullOption' },
  'Build.Pull': { file: COMPLETION, completes: 'AutocompletePullOption' },
  'Container.CgroupsMode': { file: COMPLETION, completes: 'AutocompleteCgroupMode' },
  'Container.ImageVolume': { file: COMPLETION, completes: 'AutocompleteImageVolume' },
  'Container.LogDriver': { file: COMPLETION, completes: 'AutocompleteLogDriver' },
  'Kube.LogDriver': { file: COMPLETION, completes: 'AutocompleteLogDriver' },
  'Container.HealthOnFailure': { file: COMPLETION, completes: 'AutocompleteHealthOnFailure' },
  'Network.IPAMDriver': { file: COMPLETION, completes: 'AutocompleteNetworkIPAMDriver' },
  'Container.AutoUpdate': {
    file: 'pkg/autoupdate/autoupdate.go',
    constants: ['PolicyDefault', 'PolicyRegistryImage', 'PolicyLocalImage'],
  },
  'Kube.AutoUpdate': {
    file: 'pkg/autoupdate/autoupdate.go',
    constants: ['PolicyDefault', 'PolicyRegistryImage', 'PolicyLocalImage'],
  },
  'Kube.ExitCodePropagation': {
    file: 'libpod/define/exit_code_propagation.go',
    constants: ['strKubeECPNone', 'strKubeECPAll', 'strKubeECPAny'],
  },
};

// What to check out: the files above and the packages their constants come from, vendored or Podman's own.
export const CHOICE_PATHS = [
  '/go.mod',
  `/${COMPLETION}`,
  '/libpod/define/',
  '/pkg/autoupdate/',
  '/vendor/**/common/libnetwork/types/',
];

const DECLARED = `[(const_spec name: (identifier) @name value: (expression_list . (_) @value .))
  (var_spec name: (identifier) @name value: (expression_list . (_) @value .))]`;
const IMPORT = '(import_spec name: (package_identifier)? @alias path: (interpreted_string_literal) @path)';
const FUNCTION = '(function_declaration name: (identifier) @name body: (block) @body)';
// In a completion: the lists it builds, what it appends to them, and a package's list it returns.
const LISTED = `[(composite_literal type: (slice_type) body: (literal_value) @list)
  (call_expression function: (identifier) @append (#eq? @append "append") arguments: (argument_list . (_) (_)+ @items))
  (return_statement (expression_list . (selector_expression) @named))]`;

// Reads the value sets of `CHOICES` from a checkout of Podman's source, recording the files it used.
export async function choices(checked: Pick<Checkout, 'files' | 'record'>): Promise<Record<string, string[]>> {
  const files = checked.files(file => file.endsWith('.go') && !file.endsWith('_test.go'));
  const module = /^module\s+(\S+)/m.exec(checked.files(file => file === 'go.mod').get('go.mod') ?? '')?.[1];
  if (!module) throw new Error('quadlet choices: no go.mod');
  const trees = new Map<string, Promise<Node>>();
  const tree = (file: string): Promise<Node> => {
    const text = files.get(file);
    if (text === undefined) throw new Error(`quadlet choices: ${file} is not checked out`);
    if (!trees.has(file)) trees.set(file, parse('go', text));
    return trees.get(file) as Promise<Node>;
  };
  // Only the files a value or a list came from are sources.
  const used = new Set<string>();
  // The package directory an import names, Podman's own or vendored.
  const directory = (imported: string) =>
    imported.startsWith(`${module}/`) ? imported.slice(module.length + 1) : `vendor/${imported}`;
  // The value a package declares under `name`, from any of its files.
  const declared = async (dir: string, name: string): Promise<{ file: string; value: Node }> => {
    for (const file of files.keys()) {
      if (path.dirname(file) !== dir) continue;
      const found = matches<{ name: Node; value: Node }>(await tree(file), DECLARED).find(
        match => match.name.text === name,
      );
      if (found) {
        used.add(file);
        return { file, value: found.value };
      }
    }
    throw new Error(`quadlet choices: ${dir} declares no ${name}`);
  };
  const strings = async (file: string, node: Node): Promise<string[]> => {
    if (node.type === 'interpreted_string_literal' || node.type === 'raw_string_literal') return [string(node)];
    if (node.type === 'literal_element') return strings(file, node.namedChildren[0] as Node);
    if (node.type === 'literal_value') {
      const items = await Promise.all(node.namedChildren.map(child => strings(file, child as Node)));
      return items.flat();
    }
    if (node.type === 'composite_literal') return strings(file, node.childForFieldName('body') as Node);
    if (node.type === 'identifier') {
      const found = await declared(path.dirname(file), node.text);
      return strings(found.file, found.value);
    }
    if (node.type === 'selector_expression') {
      const alias = node.childForFieldName('operand')?.text;
      const imported = matches<{ alias?: Node; path: Node }>(await tree(file), IMPORT).find(
        spec => (spec.alias?.text ?? path.posix.basename(string(spec.path))) === alias,
      );
      if (!imported) throw new Error(`quadlet choices: ${file} imports no ${alias}`);
      const found = await declared(directory(string(imported.path)), node.childForFieldName('field')?.text as string);
      return strings(found.file, found.value);
    }
    throw new Error(`quadlet choices: ${file}: cannot read ${node.type} \`${node.text}\` as text`);
  };
  const out: Record<string, string[]> = {};
  for (const [key, source] of Object.entries(CHOICES)) {
    const root = await tree(source.file);
    used.add(source.file);
    let values: string[];
    if ('constants' in source) {
      const dir = path.dirname(source.file);
      values = (
        await Promise.all(
          source.constants.map(async name => {
            const found = await declared(dir, name);
            return strings(found.file, found.value);
          }),
        )
      ).flat();
    } else {
      const body = matches<{ name: Node; body: Node }>(root, FUNCTION).find(
        match => match.name.text === source.completes,
      )?.body;
      if (!body) throw new Error(`quadlet choices: ${source.file} has no ${source.completes}`);
      const listed = matches<{ list?: Node; items?: Node[]; named?: Node }>(body, LISTED);
      const nodes = listed.flatMap(match => [match.list, ...(match.items ?? []), match.named]).filter(Boolean);
      values = (await Promise.all(nodes.map(node => strings(source.file, node as Node)))).flat();
    }
    values = [...new Set(values)];
    if (values.length < 2) throw new Error(`quadlet choices: ${key} lists ${values.length} values`);
    out[key] = values;
  }
  for (const file of [...used].sort()) checked.record(file);
  return out;
}
