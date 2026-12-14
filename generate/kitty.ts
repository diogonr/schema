// kitty publishes no schema. definition.py declares its options, read here as a syntax tree: nothing of kitty's is run.
import type { Schema } from '../lib/emit.ts';
import { cli, defineGenerator } from '../lib/generator.ts';
import { choice, deprecated, document, many } from '../lib/shape.ts';
import { children, match, matches, type Node, parse } from '../lib/source.ts';
import { githubReleases, numeric } from '../lib/versions.ts';

const REPOSITORY = 'kovidgoyal/kitty';
const SCALAR = ['string', 'number', 'boolean'];
const TRUE = ['y', 'yes', 'true'];

// What each parser of a value takes. Parsers that are not listed leave the value open.
const TYPES: Record<string, string[]> = Object.fromEntries(
  Object.entries({
    boolean: 'to_bool clear_all_mouse_actions clear_all_shortcuts',
    integer: 'int positive_int scrollback_lines tab_bar_min_tabs',
    number: 'float positive_float unit_float signed_unit_float to_font_size scrollback_pager_history_size',
    'number string':
      'edge_width optional_edge_width window_border_width window_logo_scale mouse_hide_wait cursor_blink_interval ' +
      'visual_bell_duration resize_debounce_time cursor_trail_start_threshold underline_exclusion text_fg_override_threshold tab_fade',
    'integer string': 'window_size confirm_close',
    'boolean string': 'allow_hyperlinks bell_on_tab copy_on_select macos_option_as_alt hide_window_decorations',
    'boolean integer string': 'tab_title_wrap',
    string:
      'str to_color to_color_or_none to_cmdline python_string parse_font_spec config_or_absolute_path cursor_text_color ' +
      'disable_ligatures url_style tab_bar_edge tab_font_style tab_title_template active_tab_title_template tab_activity_symbol ' +
      'tab_separator tab_bar_margin_height titlebar_color macos_titlebar_color scrollbar_color url_prefixes to_modifiers ' +
      'to_layout_names shell_integration paste_actions clipboard_control notify_on_cmd_finish pointer_shape_when_dragging ' +
      'cursor_trail_decay box_drawing_scale visual_window_select_characters background_images custom_shaders ' +
      'transparent_background_colors clone_source_strategies remap_modifiers',
  }).flatMap(([type, parsers]) => parsers.split(' ').map(parser => [parser, type.split(' ')])),
);

// A directive that may be written more than once.
const repeatable = (): Schema => many({ type: 'string' });

// The deprecated names: what the function that reads each still takes.
const DEPRECATED: Record<string, Schema> = {
  deprecated_hide_window_decorations_aliases: { type: 'boolean' },
  deprecated_macos_show_window_title_in_menubar_alias: { type: 'boolean' },
  deprecated_send_text: repeatable(),
  deprecated_adjust_line_height: { type: ['integer', 'string'] },
  deprecated_scrollback_indicator_opacity: { type: 'number' },
};

// Local: kitty's reader keeps unknown escapes as written, joins a line ended by a backslash with the next and reads
// nothing of an f-string; litellm's reads triple-quoted text as written, so no one option set covers both.
const ESCAPES: Record<string, string> = { '\n': '', n: '\n', t: '\t', '\\': '\\', "'": "'", '"': '"' };
function unquote(node: Node): string | undefined {
  const first = node.namedChild(0);
  const prefix = first?.type === 'string_start' ? first.text : '';
  if (/f/i.test(prefix)) return;
  return children(node)
    .filter(part => part.type === 'string_content')
    .map(content => {
      if (/r/i.test(prefix)) return content.text;
      let text = '';
      let at = content.startIndex;
      for (const escape of children(content).filter(child => child.type === 'escape_sequence')) {
        text += content.text.slice(at - content.startIndex, escape.startIndex - content.startIndex);
        text += ESCAPES[escape.text[1]] ?? escape.text;
        at = escape.endIndex;
      }
      return text + content.text.slice(at - content.startIndex);
    })
    .join('');
}

// Python's adjacent string literals as one string, or nothing for any other expression.
function literal(node: Node | null | undefined): string | undefined {
  if (node?.type === 'string') return unquote(node);
  if (node?.type !== 'concatenated_string') return;
  const parts = children(node).map(literal);
  return parts.includes(undefined) ? undefined : parts.join('');
}
// The text of each string literal in an expression such as a tuple.
const strings = (node: Node): string[] =>
  children(node)
    .filter(child => child.type === 'string')
    .map(child => unquote(child) as string);

// An `opt(…)` statement, which definition.py also writes inside a loop.
const OPTION_CALL = `(expression_statement (call
  function: (identifier) @function (#eq? @function "opt")
  arguments: (argument_list) @arguments))`;

// The positional arguments of a call, and its keyword arguments by name.
function callArguments(list: Node): { positional: Node[]; named: Record<string, Node> } {
  const positional: Node[] = [];
  const named: Record<string, Node> = {};
  for (const argument of children(list)) {
    const name = argument.childForFieldName('name');
    const value = argument.childForFieldName('value');
    if (argument.type === 'keyword_argument' && name && value) named[name.text] = value;
    else positional.push(argument);
  }
  return { positional, named };
}

interface Option {
  name: string | undefined;
  value: string | undefined;
  // The node of the name, for one that is computed.
  raw: Node | undefined;
  named: Record<string, Node>;
}

// One `opt('name', 'default', keyword=…)` call.
function optionCall(list: Node): Option {
  const { positional, named } = callArguments(list);
  return { name: literal(positional[0]), value: literal(positional[1]), raw: positional[0], named };
}

// The `opt(...)` calls, in order.
const options = (root: Node): Option[] => matches(root, OPTION_CALL).map(({ arguments: list }) => optionCall(list));

// reStructuredText roles and directives, as plain Markdown.
const plain = (text: string) =>
  text
    // :link:`text <url>`
    .replace(/:link:`([^`<]+?)\s*<([^`>]+)>`(?:__)?/g, '[$1]($2)')
    // `text <https://…>`__
    .replace(/`([^`<]+?)\s*<(https?:[^`>]+)>`__/g, '[$1]($2)')
    // :role:`text <target>` keeps the text.
    .replace(/:[a-z:]+:`([^`<]+?)\s*<[^`>]+>`/g, '$1')
    // :role:`target` or :role:`~target`
    .replace(/:[a-z:]+:`~?([^`]+)`/g, '`$1`')
    // ``code``
    .replace(/``([^`]+)``/g, '`$1`')
    // The directive line above a code block goes, the block stays.
    .replace(/^[ \t]*\.\. (?:code-block|highlight)::.*\n/gm, '')
    // `.. note::` becomes `Note:`.
    .replace(/^([ \t]*)\.\. (\w+)::/gm, (_, indent, name) => `${indent}${name[0].toUpperCase()}${name.slice(1)}:`)
    .replace(/::$/gm, ':')
    .trim();

// `name = …` at the top of a module: what it holds.
const ASSIGNMENT = `(module (expression_statement (assignment left: (identifier) @name right: (_) @value)))`;
const assignment = (root: Node, name: string): Node | undefined =>
  matches(root, ASSIGNMENT).find(found => found.name.text === name)?.value;
function assigned(root: Node, name: string, type: string): Node {
  const value = assignment(root, name);
  if (value?.type !== type) throw new Error(`No ${name} in utils.py`);
  return value;
}
// The strings of a tuple.
const members = (utils: Node, name: string) => strings(assigned(utils, name, 'tuple'));
// The string keys of a dict.
const keys = (utils: Node, name: string): string[] =>
  children(assigned(utils, name, 'dictionary'))
    .filter(pair => pair.type === 'pair')
    .map(pair => literal(pair.childForFieldName('key')))
    .filter(key => key !== undefined);

// A function at the top of a module, or undefined.
const FUNCTION = '(module (function_definition name: (identifier) @name) @function)';
const definedFunction = (root: Node, name: string): Node | undefined =>
  matches(root, FUNCTION).find(found => found.name.text === name)?.function;

// The default as the JSON view would write it.
function typed(value: string, type: string[]): boolean | number | string | undefined {
  const lower = value.toLowerCase();
  if (type.includes('boolean') && (type.length === 1 || [...TRUE, 'n', 'no', 'false'].includes(lower)))
    return TRUE.includes(lower);
  if ((type.includes('number') || type.includes('integer')) && /^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return type.includes('string') ? value : undefined;
}

// `if q in ('a', 'b')` or `if q == 'a'`: the tuple or the string.
const COMPARISON = `(if_statement condition: (comparison_operator
  . (identifier) @subject (#eq? @subject "q")
  [(tuple) (string)] @values))`;

// Parsers whose choices are in utils.py: the function that lists them.
const SHAPES: Record<string, (utils: Node) => string[]> = {
  to_cursor_shape: utils => keys(utils, 'cshapes'),
  to_cursor_unfocused_shape: utils => keys(utils, 'cshapes_unfocused'),
  show_hyperlink_targets: utils => {
    const found = definedFunction(utils, 'show_hyperlink_targets');
    return (found ? matches(found, COMPARISON) : []).flatMap(({ values }) =>
      values.type === 'string' ? [unquote(values) as string] : strings(values),
    );
  },
};

// `for i in range(16, 256):` around an option.
const COLOR_LOOP = `(for_statement
  left: (identifier) @variable (#eq? @variable "i")
  right: (call function: (identifier) @range (#eq? @range "range")
    arguments: (argument_list . (integer) @from (#eq? @from "16") . (integer) @to (#eq? @to "256") .)))`;

// The only computed name: color16 to color255 come from a loop.
function colorTable(raw: Node | undefined): Record<string, Schema> {
  let loop = raw?.parent;
  while (loop && loop.type !== 'for_statement') loop = loop.parent;
  // f'color{i}': a text, then `i` interpolated.
  const [text, interpolation] = raw?.type === 'string' ? raw.namedChildren.slice(1, -1) : [];
  const named =
    text?.type === 'string_content' &&
    interpolation?.type === 'interpolation' &&
    raw?.namedChildCount === 4 &&
    interpolation.childForFieldName('expression')?.text === 'i';
  if (!named || text.text !== 'color' || !loop || !match(loop, COLOR_LOOP))
    throw new Error('Unknown computed option name');
  return {
    '^color(1[6-9]|[2-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])$': {
      type: 'string',
      description: 'A color of the 256 color table.',
    },
  };
}

// The values an option takes, from its `choices=` or its parser. kitty spells flags `yes`/`no`, which the JSON view may
// give as booleans.
function valueSchema(key: string, named: Record<string, Node>, utils: Node): Schema {
  const parser = literal(named.option_type) || 'str';
  let list: string[];
  if (named.choices) {
    // A tuple written there, or the name of one in utils.py.
    list = named.choices.type === 'tuple' ? strings(named.choices) : members(utils, named.choices.text);
  } else if (SHAPES[parser]) list = SHAPES[parser](utils);
  else {
    const type = TYPES[parser] || SCALAR;
    return { type: type.length === 1 ? type[0] : type };
  }
  if (!list.length) throw new Error(`No choices for ${key}`);
  return choice(list, { booleans: ['yes', 'no'] });
}

// The properties the `opt()` calls declare, and the patterns.
function declaredOptions(definition: Node, utils: Node) {
  const properties: Record<string, Schema> = {};
  const patternProperties: Record<string, Schema> = {};
  // kitty documents an option without a text of its own together with the one before it.
  let text: string | undefined;
  for (const { name, value, raw, named } of options(definition)) {
    if (name === undefined) {
      Object.assign(patternProperties, colorTable(raw));
      continue;
    }
    // `+name` may be written more than once.
    const multiple = name.startsWith('+');
    const key = multiple ? name.slice(1) : name;
    const own = literal(named.long_text)?.trim();
    if (multiple) {
      // Its later lines add defaults only.
      properties[key] ||= { ...repeatable(), ...(own && { description: plain(own) }) };
      continue;
    }
    // `documented=False` leaves an option out of its neighbour's text.
    const undocumented = named.documented?.type === 'false';
    if (literal(named.documented) === undefined && !undocumented) text = own || text;
    const description = undocumented ? own : text;
    const schema = valueSchema(key, named, utils);
    // A default that is computed, or differs on macOS, is left out.
    const fallback = value === undefined || named.macos_default ? undefined : typed(value, [schema.type].flat());
    properties[key] = {
      ...schema,
      ...(description && { description: plain(description) }),
      ...(fallback !== undefined && { default: fallback }),
    };
  }
  return { properties, patternProperties };
}

// `definition.add_deprecation('parser', 'alias', …)`
const DEPRECATION = `(call
  function: (attribute
    object: (identifier) @object (#eq? @object "definition")
    attribute: (identifier) @method (#eq? @method "add_deprecation"))
  arguments: (argument_list) @arguments)`;

// The deprecated names, from `definition.add_deprecation('parser', 'alias', …)`.
function deprecations(definition: Node, utils: Node): Record<string, Schema> {
  const properties: Record<string, Schema> = {};
  for (const { arguments: list } of matches(definition, DEPRECATION)) {
    const [parser, ...aliases] = children(list).map(literal) as string[];
    // The message the function logs names the option to use instead.
    const instead = (definedFunction(utils, parser)?.text || '')
      .match(/is deprecated\. Use ([\w ]+?) instead/)?.[1]
      .replaceAll(' ', '_');
    for (const alias of aliases) {
      const message = instead ? `Deprecated: use ${instead}.` : 'Deprecated.';
      const schema = DEPRECATED[parser] || { anyOf: [{ type: SCALAR }, { type: 'array' }] };
      properties[alias] = deprecated({ ...schema, description: message }, message);
    }
  }
  return properties;
}

// `Action('map', …)` and `Action('mouse_map', …)`.
const ACTION = `(call
  function: (identifier) @function (#eq? @function "Action")
  arguments: (argument_list . (string) @name))`;

// `definitionSource` is options/definition.py, `utilsSource` options/utils.py and `loaderSource` conf/utils.py.
export async function convert(definitionSource: string, utilsSource: string, loaderSource = ''): Promise<Schema> {
  const [definition, utils, loader] = await Promise.all(
    [definitionSource, utilsSource, loaderSource].map(source => parse('python', source)),
  );
  const { properties, patternProperties } = declaredOptions(definition, utils);
  for (const { name } of matches(definition, ACTION)) {
    const action = unquote(name) as string;
    const help = action === 'map' ? 'A keyboard shortcut.' : 'A mouse action.';
    properties[action] = { ...repeatable(), description: help };
  }
  // Directives of the file loader: `include_keys = 'include', 'globinclude', …`.
  const includes = assignment(loader, 'include_keys');
  for (const name of includes ? strings(includes) : [])
    properties[name] = { ...repeatable(), description: 'Reads more configuration.' };
  Object.assign(properties, deprecations(definition, utils));
  return document({
    title: 'kitty options',
    properties,
    ...(Object.keys(patternProperties).length && { patternProperties }),
    additionalProperties: false,
  });
}

const generator = defineGenerator({
  app: 'kitty',
  repository: REPOSITORY,
  // Releases, newest version first. The `nightly` release is no version.
  versions: githubReleases(REPOSITORY, {
    versioning: numeric,
    filter: release => /^v\d+\.\d+\.\d+$/.test(release.tag_name),
  }),
  sources: {
    definition: 'kitty/options/definition.py',
    utils: 'kitty/options/utils.py',
    loader: 'kitty/conf/utils.py',
  },
  convert: async ({ definition, utils, loader }) => ({ schemas: { config: await convert(definition, utils, loader) } }),
  expect: { config: { keys: 200, has: ['font_size', 'foreground', 'map', 'env', 'include'] } },
  license: 'LICENSE',
  source: 'definition',
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
