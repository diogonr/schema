// kitty publishes no schema. definition.py declares its options, read here as text: nothing of kitty's is run.
const path = require('node:path');
const fs = require('node:fs');
const { DIALECT, download, github, write, metadata } = require('../lib/schema.cjs');

const REPOSITORY = 'kovidgoyal/kitty';
const SCALAR = ['string', 'number', 'boolean'];
const TRUE = ['y', 'yes', 'true'];

// What each parser of a value takes. Parsers that are not listed leave the value open.
const TYPES = Object.fromEntries(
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

// The deprecated names: what the function that reads each still takes.
const DEPRECATED = {
  deprecated_hide_window_decorations_aliases: { type: 'boolean' },
  deprecated_macos_show_window_title_in_menubar_alias: { type: 'boolean' },
  deprecated_send_text: repeatable(),
  deprecated_adjust_line_height: { type: ['integer', 'string'] },
  deprecated_scrollback_indicator_opacity: { type: 'number' },
};

// A directive that may be written more than once.
function repeatable() {
  return { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };
}

// Comments and strings are matched as whole tokens, so that neither is read inside the other.
const TOKEN =
  /\s+|#[^\n]*|([rRfFbBuU]{0,2}(?:'''(?:\\[\s\S]|[^\\])*?'''|"""(?:\\[\s\S]|[^\\])*?"""|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"))|([\w.]+)|([\s\S])/y;
// A Python string literal's text, or nothing for an f-string.
function unquote(token) {
  const [, prefix, rest] = token.match(/^(\w*)([\s\S]*)$/);
  if (/f/i.test(prefix)) return;
  const quote = /^('''|""")/.test(rest) ? 3 : 1;
  const body = rest.slice(quote, -quote);
  return /r/i.test(prefix)
    ? body
    : body.replace(/\\(\n|.)/g, (all, c) => ({ '\n': '', n: '\n', t: '\t', '\\': '\\', "'": "'", '"': '"' })[c] ?? all);
}

// The arguments of the call whose `(` ends at `start`: each a list of tokens.
function args(source, start) {
  const found = [[]];
  let depth = 0;
  TOKEN.lastIndex = start;
  for (let match; (match = TOKEN.exec(source)); ) {
    const [, string, word, symbol] = match;
    if (symbol && '([{'.includes(symbol)) depth++;
    else if (symbol && ')]}'.includes(symbol) && !depth--) return found.filter(tokens => tokens.length);
    if (symbol === ',' && !depth) found.push([]);
    else if (string || word || symbol) found.at(-1).push({ string, word, symbol });
  }
  throw new Error('Unterminated call in definition.py');
}
// Adjacent string literals as one string, or nothing when anything else takes part.
function literal(tokens = []) {
  if (!tokens.length || !tokens.every(token => token.string)) return;
  const parts = tokens.map(token => unquote(token.string));
  return parts.includes(undefined) ? undefined : parts.join('');
}
const strings = tokens => tokens.filter(token => token.string).map(token => unquote(token.string));

// The `opt(...)` calls, in order.
function options(source) {
  return [...source.matchAll(/^[ \t]*opt\(/gm)].map(match => {
    const positional = [],
      named = {};
    for (const tokens of args(source, match.index + match[0].length)) {
      if (tokens[1]?.symbol === '=') named[tokens[0].word] = tokens.slice(2);
      else positional.push(tokens);
    }
    return { name: literal(positional[0]), value: literal(positional[1]), raw: positional[0], named };
  });
}

// reStructuredText roles and directives, as plain Markdown.
const plain = text =>
  text
    .replace(/:link:`([^`<]+?)\s*<([^`>]+)>`(?:__)?/g, '[$1]($2)')
    .replace(/`([^`<]+?)\s*<(https?:[^`>]+)>`__/g, '[$1]($2)')
    .replace(/:[a-z:]+:`([^`<]+?)\s*<[^`>]+>`/g, '$1')
    .replace(/:[a-z:]+:`~?([^`]+)`/g, '`$1`')
    .replace(/``([^`]+)``/g, '`$1`')
    .replace(/^[ \t]*\.\. (?:code-block|highlight)::.*\n/gm, '')
    .replace(/^([ \t]*)\.\. (\w+)::/gm, (_, indent, name) => `${indent}${name[0].toUpperCase()}${name.slice(1)}:`)
    .replace(/::$/gm, ':')
    .trim();

// The keys of a dict or the members of a tuple assigned at the top of utils.py.
function names(utils, name, pattern) {
  const body = utils.match(new RegExp(`^${name} = ${pattern}`, 'm'))?.[1];
  if (!body) throw new Error(`No ${name} in utils.py`);
  return body;
}
const members = (utils, name) =>
  [...names(utils, name, '\\(([\\s\\S]*?)^\\)').matchAll(/^\s*'([^']+)',/gm)].map(m => m[1]);
const keys = (utils, name) => [...names(utils, name, '\\{([^}]*)\\}').matchAll(/'([^']+)':/g)].map(m => m[1]);
const body = (utils, name) => utils.match(new RegExp(`^def ${name}\\(.*\\n(?:(?:[ \\t].*)?\\n)*`, 'm'))?.[0] || '';

// A choice list. kitty spells flags `yes`/`no`, which the JSON view may give as booleans.
function choice(choices) {
  return choices.includes('yes') || choices.includes('no')
    ? { type: ['string', 'boolean'], enum: [...choices, true, false] }
    : { type: 'string', enum: choices };
}

// The default as the JSON view would write it.
function typed(value, type) {
  const lower = value.toLowerCase();
  if (type.includes('boolean') && (type.length === 1 || [...TRUE, 'n', 'no', 'false'].includes(lower)))
    return TRUE.includes(lower);
  if ((type.includes('number') || type.includes('integer')) && /^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return type.includes('string') ? value : undefined;
}

function convert(definition, utils, loader = '') {
  const shapes = {
    to_cursor_shape: () => keys(utils, 'cshapes'),
    to_cursor_unfocused_shape: () => keys(utils, 'cshapes_unfocused'),
    show_hyperlink_targets: () =>
      [...body(utils, 'show_hyperlink_targets').matchAll(/\bif q (?:in \(([^)]*)\)|== ('[^']*'))/g)].flatMap(
        ([, list, one]) => [...(list || one).matchAll(/'([^']*)'/g)].map(m => m[1]),
      ),
  };
  const properties = {},
    patternProperties = {};
  // kitty documents an option without a text of its own together with the one before it.
  let text;
  for (const { name, value, raw, named } of options(definition)) {
    if (name === undefined) {
      // color16 to color255 come from a loop.
      const prefix = raw?.[0]?.string?.match(/^f'(\w+)\{i\}'$/)?.[1];
      if (prefix !== 'color' || !/for i in range\(16, 256\):\s+opt\(f'color\{i\}'/.test(definition))
        throw new Error('Unknown computed option name');
      patternProperties['^color(1[6-9]|[2-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])$'] = {
        type: 'string',
        description: 'A color of the 256 color table.',
      };
      continue;
    }
    const multiple = name.startsWith('+');
    const key = multiple ? name.slice(1) : name;
    const own = literal(named.long_text)?.trim();
    if (multiple) {
      // Its later lines add defaults only.
      properties[key] ||= { ...repeatable(), ...(own && { description: plain(own) }) };
      continue;
    }
    if (literal(named.documented) === undefined && named.documented?.[0].word !== 'False') text = own || text;
    const description = named.documented?.[0].word === 'False' ? own : text;
    const parser = literal(named.option_type) || 'str';
    let schema;
    if (named.choices) {
      const list = named.choices[0].symbol === '(' ? strings(named.choices) : members(utils, named.choices[0].word);
      if (!list.length) throw new Error(`No choices for ${key}`);
      schema = choice(list);
    } else if (shapes[parser]) {
      const list = shapes[parser]();
      if (!list.length) throw new Error(`No choices for ${key}`);
      schema = choice(list);
    } else {
      const type = TYPES[parser] || SCALAR;
      schema = { type: type.length === 1 ? type[0] : type };
    }
    // A default that is computed, or differs on macOS, is left out.
    const fallback = value === undefined || named.macos_default ? undefined : typed(value, [schema.type].flat());
    properties[key] = {
      ...schema,
      ...(description && { description: plain(description) }),
      ...(fallback !== undefined && { default: fallback }),
    };
  }

  // `map` and `mouse_map`.
  for (const match of definition.matchAll(/\bAction\(\s*'(\w+)'/g)) {
    const help = match[1] === 'map' ? 'A keyboard shortcut.' : 'A mouse action.';
    properties[match[1]] = { ...repeatable(), description: help };
  }
  // Directives of the file loader.
  const includes = loader.match(/^include_keys = (.+)$/m)?.[1] || '';
  for (const [, name] of includes.matchAll(/'(\w+)'/g))
    properties[name] = { ...repeatable(), description: 'Reads more configuration.' };
  for (const match of definition.matchAll(/\bdefinition\.add_deprecation\(/g)) {
    const [parser, ...aliases] = args(definition, match.index + match[0].length).map(literal);
    const instead = body(utils, parser)
      .match(/is deprecated\. Use ([\w ]+?) instead/)?.[1]
      .replaceAll(' ', '_');
    for (const alias of aliases) {
      const message = instead ? `Deprecated: use ${instead}.` : 'Deprecated.';
      properties[alias] = {
        ...(DEPRECATED[parser] || { anyOf: [{ type: SCALAR }, { type: 'array' }] }),
        description: message,
        deprecated: true,
        deprecationMessage: message,
      };
    }
  }
  return {
    $schema: DIALECT,
    title: 'kitty options',
    type: 'object',
    properties,
    ...(Object.keys(patternProperties).length && { patternProperties }),
    additionalProperties: false,
  };
}

// Releases, newest version first. The `nightly` release is no version.
async function releases() {
  return (await github(`${REPOSITORY}/releases?per_page=100`))
    .filter(release => !release.draft && /^v\d+\.\d+\.\d+$/.test(release.tag_name))
    .map(release => ({
      version: release.tag_name,
      prerelease: release.prerelease,
      published: Date.parse(release.published_at),
    }))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
}
async function recent(since) {
  const all = await releases();
  const found = all.filter(release => release.published >= since);
  const list = found.length ? found : all.filter(release => !release.prerelease).slice(0, 1);
  if (!list.length) throw new Error('No kitty release');
  return list.map(({ version, prerelease }) => ({ version, prerelease }));
}

async function main(version, out = path.join(__dirname, '../kitty')) {
  version ||= (await releases()).find(release => !release.prerelease)?.version;
  if (!version) throw new Error('No kitty release');
  const raw = `https://raw.githubusercontent.com/${REPOSITORY}/${version}/kitty/`;
  const source = `${raw}options/definition.py`;
  const [definition, utils, loader] = await Promise.all(
    [source, `${raw}options/utils.py`, `${raw}conf/utils.py`].map(download),
  );
  const schema = convert(definition, utils, loader);
  const count = Object.keys(schema.properties).length;
  if (count < 200 || !['font_size', 'foreground', 'map', 'env', 'include'].every(key => schema.properties[key])) {
    throw new Error(`Incomplete definition.py parse: ${count} options`);
  }
  fs.rmSync(out, { recursive: true, force: true });
  const files = write(out, 'config', new Map([['config', schema]]));
  fs.writeFileSync(
    path.join(out, 'UPSTREAM-LICENSE.txt'),
    await download(`https://raw.githubusercontent.com/${REPOSITORY}/${version}/LICENSE`),
  );
  files.push('UPSTREAM-LICENSE.txt');
  metadata(out, { version, source, files: files.sort() });
  console.log(`kitty ${version}: ${count} options`);
}
module.exports = { convert, main, recent };
if (require.main === module) main(process.argv[2]);
