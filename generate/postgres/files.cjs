// The other files of a PostgreSQL installation: pg_hba.conf and pg_ident.conf, read by the server (hba.c), and
// pg_service.conf, read by libpq (fe-connect.c). Names and options come from the parsers, texts from the manual.
// biome-ignore-all lint/suspicious/noThenProperty: `then` is a keyword of JSON Schema.
const { DIALECT } = require('../../lib/schema.cjs');
const { parse, matches, match, string, functions, firstBranches } = require('../../lib/source.cjs');

// Markup that holds no running text.
const UNREAD = /<!--[\s\S]*?-->|<(indexterm|footnote)\b[\s\S]*?<\/\1>/g;
const ENTITIES = { lt: '<', gt: '>', amp: '&', mdash: '-', ndash: '-', zwsp: '', nbsp: ' ' };

// A reference to a setting or a connection parameter reads as its name.
const NAMED_REFERENCE = /<xref linkend="(?:guc|libpq-connect)-([\w-]+)"\s*\/>/g;

// SGML as plain text. Another cross-reference has no text of its own, so what holds one is left out.
function plain(sgml) {
  return sgml
    .replace(UNREAD, '')
    .replace(NAMED_REFERENCE, (_, name) => name.replaceAll('-', '_'))
    .replace(/\s+/g, ' ')
    .replace(/\s*\([^()]*<(?:xref|link)\b[^()]*\)/g, '')
    .split(/(?<=[.!?])\s+(?=[A-Z<])/)
    .filter(sentence => !sentence.includes('<xref'))
    .join(' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(\w+);/g, (all, name) => ENTITIES[name] ?? all)
    .replace(/\s+/g, ' ')
    .trim();
}

// Where the first paragraph of a list item ends: at its end, or where a list or a listing starts inside it.
const PARAGRAPH = /<para>([\s\S]*?)(?=<\/para>|<variablelist|<itemizedlist|<programlisting|<synopsis)/;
// `<term><literal>name</literal>` or `<term><replaceable>name</replaceable>`.
const TERM = /<term[^>]*>\s*<(literal|replaceable)>([\w.-]+)<\/\1>/g;

// The first paragraph after each term; of a term met twice, the first.
function terms(sgml) {
  const found = new Map();
  for (const match of sgml.matchAll(TERM)) {
    const text = sgml.slice(match.index).match(PARAGRAPH)?.[1];
    if (text && !found.has(match[2])) found.set(match[2], plain(text));
  }
  return found;
}

// The `<sect1 id="…">` of that id.
function section(sgml, id) {
  const start = sgml.search(new RegExp(`<sect[12] id="${id}"`));
  if (start < 0) throw new Error(`No section ${id}`);
  const level = sgml.slice(start, start + 6).slice(1);
  return sgml.slice(start, sgml.indexOf(`</${level}>`, start));
}

// The paragraph that matches `pattern`.
function paragraph(sgml, pattern) {
  const found = sgml.split(/<para>/).find(text => pattern.test(text.replace(/\s+/g, ' ')));
  if (!found) throw new Error(`No paragraph matching ${pattern}`);
  return plain(found.split(/<\/para>|<programlisting/)[0]);
}

const described = (schema, description) => ({ ...schema, ...(description && { description }) });
const listed = (values, texts) => ({
  type: 'string',
  enum: values,
  ...(values.some(value => texts.has(value)) && {
    enumDescriptions: values.map(value => texts.get(value) || ''),
  }),
});

const DIRECTIVES = { include: 'file', include_if_exists: 'file', include_dir: 'directory' };

// The records that stand for include directives, which releases from 16 have.
function includes(hba, texts) {
  const words = new Set(matches(hba.root, COMPARISON).map(found => string(found.word)));
  return Object.entries(DIRECTIVES)
    .filter(([name]) => words.has(name))
    .map(([name, field]) => ({
      type: 'object',
      additionalProperties: false,
      required: ['type', field],
      properties: {
        type: described({ type: 'string', enum: [name] }, texts.get(name)),
        [field]: { type: 'string', description: `The ${field} to include.` },
      },
    }));
}

// A record of the file, or an include directive in its place.
const lines = (record, directives) => ({
  type: 'array',
  items: directives.length ? { anyOf: [record, ...directives] } : record,
});

// `strcmp(subject, "word") == 0`, as the condition of an `if` or a part of one.
const COMPARISON = `(binary_expression
  left: (call_expression
    function: (identifier) @function (#eq? @function "strcmp")
    arguments: (argument_list . (_) @subject . (string_literal) @word .))
  operator: "=="
  right: (number_literal) @zero (#eq? @zero "0"))`;
// `if (strcmp(token->string, "gss") == 0) parsedline->auth_method = uaGSS;`: the word, then the symbol of the method.
const METHOD = `(if_statement
  condition: (parenthesized_expression ${COMPARISON})
  consequence: (_) @then)`;
const ASSIGNS_METHOD = `(assignment_expression
  left: (field_expression field: (field_identifier) @field (#eq? @field "auth_method"))
  right: (identifier) @symbol)`;
// `if (parsedline->conntype != ctLocal && parsedline->auth_method == uaPeer) { ereport(…); … }`: a connection type
// that a method cannot have; the body tells an error from a rewrite of the method.
const COMBINATION = `(if_statement
  condition: (parenthesized_expression (binary_expression
    left: (binary_expression
      left: (field_expression field: (field_identifier) @kind (#eq? @kind "conntype"))
      operator: _ @operator
      right: (identifier) @connection)
    operator: "&&"
    right: (binary_expression
      left: (field_expression field: (field_identifier) @method (#eq? @method "auth_method"))
      operator: "=="
      right: (identifier) @symbol)))
  consequence: (compound_statement . (expression_statement (call_expression
    function: (identifier) @report (#eq? @report "ereport")))))`;
const CONNECTIONS = { ctLocal: 'local', ctHostSSL: 'hostssl' };
// `if (strcmp(name, "map") == 0)` or `strncmp(name, "validator.", …)`: the start of the branch of one option.
const OPTION = `(if_statement
  condition: (parenthesized_expression (binary_expression left: (call_expression
    function: (identifier) @function (#match? @function "^strn?cmp$")
    arguments: (argument_list . (identifier) @subject (#eq? @subject "name") . (string_literal) @name))))
  consequence: (_) @then) @branch`;
// What a branch says about the methods and connections that may have its option, and about its value.
const OPTION_FACTS = `
  (call_expression function: (identifier) @require (#eq? @require "REQUIRE_AUTH_OPTION")
    arguments: (argument_list . (identifier) @allowed))
  (binary_expression
    left: (field_expression field: (field_identifier) @field (#eq? @field "auth_method"))
    operator: "!="
    right: (identifier) @allowed)
  (binary_expression
    left: (field_expression field: (field_identifier) @field (#eq? @field "conntype"))
    operator: "!="
    right: (identifier) @connection (#eq? @connection "ctHostSSL"))
  (call_expression function: (identifier) @compare (#eq? @compare "strcmp")
    arguments: (argument_list . (identifier) @value (#eq? @value "val") . (string_literal) @word))
  (call_expression function: (identifier) @atoi (#eq? @atoi "atoi")
    arguments: (argument_list . (identifier) @number (#eq? @number "val") .))`;
// `MANDATORY_AUTH_ARG(parsedline->ldapserver, "ldapserver", "ldap")`: an option a method needs.
const MANDATORY = `(call_expression function: (identifier) @macro (#eq? @macro "MANDATORY_AUTH_ARG")
  arguments: (argument_list (_) . (string_literal) @name . (string_literal) @method .))`;

// The body of a function of the source.
function body(root, name) {
  const found = functions(root).find(fn => fn.name === name)?.body;
  if (!found) throw new Error(`No ${name}()`);
  return found;
}

// The words compared with `subject` (`token->string`) in `node`, where the test is the condition of an `if` or a part of
// one.
const compared = (node, subject) =>
  matches(node, COMPARISON)
    .filter(found => found.subject.text === subject)
    .map(found => string(found.word));

// What parse_hba_auth_opt() says about each option.
function options(hba, methods) {
  return matches(body(hba, 'parse_hba_auth_opt'), OPTION).map(({ name: literal, branch, then }) => {
    const name = string(literal);
    const allowed = new Set(),
      values = new Set();
    let hostssl = false,
      number = false;
    // The test that starts the branch and what it guards, not the branches that follow it.
    const condition = branch.childForFieldName('condition');
    for (const found of [condition, then].flatMap(node => matches(node, OPTION_FACTS))) {
      if (found.allowed) allowed.add(methods.get(found.allowed.text));
      if (found.connection) hostssl = true;
      if (found.word) values.add(string(found.word));
      if (found.number) number = true;
    }
    if (!hostssl && !allowed.size) throw new Error(`No method of option ${name}`);
    if (allowed.has(undefined)) throw new Error(`Unknown method of option ${name}`);
    let schema = { type: 'string' };
    if ([...values].join() === '1') schema = { enum: ['0', '1', 0, 1] };
    else if (values.size) schema = { type: 'string', enum: [...values] };
    else if (number) schema = { type: ['integer', 'string'], minimum: 1, maximum: 65535, pattern: '^[0-9]+$' };
    return { name, methods: [...allowed], hostssl, schema };
  });
}

// `if` the record gives the option.
const gives = name => ({ required: ['options'], properties: { options: { required: [name] } } });
const uses = method => ({ required: ['method'], properties: { method: { const: method } } });

// The options no record of that method can lack. Those required only by some builds, inside `#ifdef` or `#ifndef`,
// are not: `conditional` tells whether a row of the file is.
function requirements(hba, methods, conditional) {
  const source = body(hba, 'parse_hba_line');
  const mandatory = matches(source, MANDATORY).filter(({ macro }) => !conditional(macro.startPosition.row));
  const out = [];
  for (const method of methods.values()) {
    const names = mandatory.filter(found => string(found.method) === method).map(found => string(found.name));
    if (names.length)
      out.push({ if: uses(method), then: { required: ['options'], properties: { options: { required: names } } } });
  }
  // LDAP takes one of several, or a URL that holds it: the error message names them.
  const either = matches(source, '(string_literal) @text')
    .map(({ text }) => string(text))
    .find(text => /requires argument "ldapbasedn".*to be set/.test(text));
  if (either) {
    const names = [...either.match(/(?<=requires argument).*/)[0].matchAll(/"(\w+)"/g)].map(match => match[1]);
    const anyOf = [...names, 'ldapurl'].map(name => ({ required: [name] }));
    out.push({ if: uses('ldap'), then: { required: ['options'], properties: { options: { anyOf } } } });
  }
  return out;
}

// The rows of hba.c inside an `#ifdef` or `#ifndef`, read from the file as it is.
async function ifdefRows(text) {
  const rows = new Set();
  for (const { block } of matches(await parse('c', text), '(preproc_ifdef) @block')) {
    for (let row = block.startPosition.row; row <= block.endPosition.row; row++) rows.add(row);
  }
  return row => rows.has(row);
}

function hbaConf(hba, sgml) {
  const manual = section(sgml, 'auth-pg-hba-conf');
  const texts = terms(manual);
  // UserAuth symbol to the name a record writes.
  const methods = new Map();
  for (const { subject, word, then } of matches(hba.root, METHOD)) {
    const symbol = subject.text === 'token->string' && match(then, ASSIGNS_METHOD)?.symbol.text;
    if (symbol) methods.set(symbol, string(word));
  }
  const types = [...new Set(compared(hba.root, 'token->string').filter(word => /^(local|host)\w*$/.test(word)))];
  const names = [...methods.values()];
  if (!types.length || !names.length) throw new Error('No connection types or methods in hba.c');

  const all = terms(sgml);
  all.set('clientcert', paragraph(manual, /method-independent authentication option <literal>clientcert/));
  all.set('clientname', paragraph(manual, /<literal>clientname<\/literal> option/));
  const given = options(hba.root, methods);
  const properties = {};
  const patternProperties = {};
  const rules = [
    {
      if: { required: ['type'], properties: { type: { const: 'local' } } },
      then: { properties: { address: false, netmask: false } },
    },
    {
      if: { required: ['type'], properties: { type: { enum: types.filter(type => type !== 'local') } } },
      then: { required: ['address'] },
    },
  ];
  for (const { operator, connection: identifier, symbol: method } of matches(hba.root, COMBINATION)) {
    const [connection, symbol] = [identifier.text, method.text];
    const type = CONNECTIONS[connection];
    if (!type || !methods.has(symbol)) throw new Error(`Unknown combination: ${connection} ${symbol}`);
    const allowed = operator.text === '!=' ? { const: type } : { not: { const: type } };
    rules.push({ if: uses(methods.get(symbol)), then: { properties: { type: allowed } } });
  }
  for (const { name, methods: allowed, hostssl, schema } of given) {
    // A prefix: a validator's own options.
    if (name.endsWith('.')) {
      const pattern = `^${name.replace('.', '\\.')}[A-Za-z0-9_-]+$`;
      patternProperties[pattern] = { type: 'string', description: 'An option of the OAuth validator module.' };
      const none = { properties: { options: { propertyNames: { not: { pattern } } } } };
      rules.push({ if: uses(allowed[0]), else: none });
      continue;
    }
    properties[name] = described(schema, all.get(name));
    const then = {
      properties: {
        ...(allowed.length && { method: { enum: allowed } }),
        ...(hostssl && { type: { const: 'hostssl' } }),
      },
    };
    rules.push({ if: gives(name), then });
  }
  rules.push(...requirements(hba.root, methods, hba.conditional));
  const messages = matches(hba.root, '(string_literal) @text').map(({ text }) => string(text));
  if (messages.some(text => text.includes('clientcert only accepts')) && methods.has('uaCert')) {
    const full = { properties: { options: { properties: { clientcert: { const: 'verify-full' } } } } };
    rules.push({ if: uses('cert'), then: full });
  }

  const name = { type: 'string', minLength: 1 };
  const list = { anyOf: [name, { type: 'array', minItems: 1, items: name }] };
  const record = {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'database', 'user', 'method'],
    properties: {
      type: described(listed(types, texts), 'The kind of connection the record matches.'),
      database: described(list, texts.get('database')),
      user: described(list, texts.get('user')),
      address: described(name, texts.get('address')),
      netmask: described(name, texts.get('IP-mask')),
      method: described(listed(names, texts), texts.get('auth-method')),
      options: described(
        {
          type: 'object',
          additionalProperties: false,
          properties,
          ...(Object.keys(patternProperties).length && { patternProperties }),
        },
        texts.get('auth-options'),
      ),
    },
    dependencies: { netmask: ['address'] },
    allOf: rules,
  };
  return {
    $schema: DIALECT,
    title: 'pg_hba.conf',
    description:
      'The records of pg_hba.conf in file order; the first that matches a connection is used. A comma-separated list ' +
      'is an array. Write a name that the file quotes with its double quotes.',
    ...lines(record, includes(hba, texts)),
  };
}

function identConf(hba, sgml) {
  const manual = section(sgml, 'auth-username-maps');
  // The paragraph that matches, from its sentence about the field on.
  const text = (pattern, start) => {
    const found = paragraph(manual, pattern);
    const description = found.slice(Math.max(0, found.indexOf(start))).replace(/ For example, these entries$/, '');
    return { type: 'string', minLength: 1, description };
  };
  const record = {
    type: 'object',
    additionalProperties: false,
    required: ['map', 'system_username', 'pg_username'],
    properties: {
      map: text(/<replaceable>map-name<\/replaceable> is an arbitrary name/, 'The map-name is'),
      system_username: text(
        /If the <replaceable>system-username<\/replaceable> field starts with a slash/,
        'If the system-username',
      ),
      pg_username: text(/connection will be allowed if there is any map entry/, 'The connection will be allowed'),
    },
  };
  return {
    $schema: DIALECT,
    title: 'pg_ident.conf',
    description: 'The user name maps of pg_ident.conf, one entry for each line, in file order.',
    ...lines(record, includes(hba, new Map())),
  };
}

// `PQconninfoOptions[] = { … }`: a row of each connection parameter.
const PARAMETERS = `(init_declarator
  declarator: (array_declarator declarator: (identifier) @name (#eq? @name "PQconninfoOptions"))
  value: (initializer_list) @table)`;
// The manual's entry of one keyword.
const KEYWORD = /<varlistentry id="libpq-[^"]*"[^>]*>\s*(?=<term[^>]*>\s*<literal>(\w+)<\/literal>)/g;

// A call that compares or reads something: `strcmp(conn->sslmode, "disable")`, `pqParseIntParam(…, "port")`.
const CALL = `(call_expression function: (identifier) @function arguments: (argument_list) @arguments)`;
// The calls of `name` under `node`, each as its list of arguments.
const calls = (node, name) =>
  matches(node, CALL)
    .filter(found => found.function.text === name)
    .map(found => found.arguments.namedChildren.filter(argument => argument.type !== 'comment'));
// The words that calls of `name` compare `subject` with.
const words = (node, name, subject, pattern = /^[\w.]+$/) =>
  calls(node, name)
    .filter(([first, second]) => first?.text === subject && second?.type === 'string_literal')
    .map(([, second]) => string(second))
    .filter(word => pattern.test(word));

// The error libpq gives for a value it does not know, `"invalid %s value: \"%s\""` with the name as the next argument;
// releases before 16 end the message with a newline and translate it with a call, and older ones name the parameter in
// the message.
const REFUSAL = /^invalid %s value: "%s"\n?$/;
const NAMED_REFUSAL = /invalid (\w+) value: /;

// The argument of a call that `node` is: itself, or the call that translates it.
function argument(node) {
  const call = node.parent?.parent;
  const translated = call?.type === 'call_expression' && call.parent?.type === 'argument_list';
  return translated && node.parent.namedChildren.length === 1 ? call : node;
}

// The words libpq accepts, for the parameters it refuses any other value of.
function enums(root) {
  const found = new Map();
  const names = [];
  for (const { text } of matches(root, '(argument_list (string_literal) @text)')) {
    if (!REFUSAL.test(string(text))) continue;
    let next = argument(text).nextNamedSibling;
    while (next?.type === 'comment') next = next.nextNamedSibling;
    if (next?.type === 'string_literal' && /^\w+$/.test(string(next))) names.push(string(next));
  }
  for (const { text } of matches(root, '(string_literal) @text')) {
    const named = string(text).match(NAMED_REFUSAL)?.[1];
    if (named) names.push(named);
  }
  for (const name of names) {
    const values = [...new Set(words(root, 'strcmp', `conn->${name}`, /^[\w.-]+$/))];
    if (values.length) found.set(name, values);
  }
  // Protocol versions are read by one function for both parameters, TLS versions by another, in any case.
  // Releases from 18 have them.
  const parser = functions(root).find(fn => fn.name === 'pqParseProtocolVersion');
  const protocol = parser ? words(parser.body, 'strcmp', 'value') : [];
  if (protocol.length) for (const name of ['min_protocol_version', 'max_protocol_version']) found.set(name, protocol);
  return found;
}

function tlsVersions(root) {
  const compared = words(body(root, 'sslVerifyProtocolVersion'), 'pg_strcasecmp', 'version');
  const anyCase = word =>
    [...word].map(c => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c.replace('.', '\\.'))).join('');
  return { type: 'string', pattern: `^(${compared.map(anyCase).join('|')})?$` };
}

// A row of PQconninfoOptions: keyword, environment variable, compiled-in default, then after the label and the
// display character, how many characters a dialog shows. The terminating row has no keyword.
function parameter(row) {
  const [keyword, , fallback, , label, display, size] = row.namedChildren.filter(child => child.type !== 'comment');
  if (keyword?.type !== 'string_literal') return;
  if (label?.type !== 'string_literal' || display?.type !== 'string_literal' || !size)
    throw new Error(`Unread row of PQconninfoOptions: ${row.text}`);
  return {
    name: string(keyword),
    value: fallback?.type === 'string_literal' ? string(fallback) : undefined,
    size: size.text,
  };
}

function serviceConf(root, sgml) {
  const table = match(root, PARAMETERS)?.table;
  if (!table) throw new Error('No PQconninfoOptions');
  const manual = section(sgml, 'libpq-paramkeywords');
  const texts = new Map();
  for (const match of manual.matchAll(KEYWORD)) {
    const text = manual.slice(match.index).match(PARAGRAPH)?.[1];
    if (text) texts.set(match[1], plain(text));
  }
  const values = enums(root);
  const numbers = new Set(
    calls(root, 'pqParseIntParam')
      .map(list => list.at(-1))
      .filter(last => last?.type === 'string_literal')
      .map(string),
  );
  const rows = table.namedChildren.filter(row => row.type === 'initializer_list').map(parameter);
  const properties = {};
  for (const { name, value, size } of rows.filter(Boolean)) {
    // A service cannot name another.
    if (name === 'service') continue;
    let schema = { type: 'string' };
    if (numbers.has(name)) schema = { type: ['integer', 'string'], pattern: '^\\s*[+-]?[0-9]+\\s*$' };
    else if (size === '1') schema = { enum: ['0', '1', 0, 1] };
    else if (name === 'port') schema = { type: ['integer', 'string'] };
    else if (name.startsWith('ssl_') && name.endsWith('_protocol_version')) schema = tlsVersions(root);
    else if (values.has(name)) schema = { type: 'string', enum: values.get(name) };
    properties[name] = described({ ...schema, ...(value && { default: value }) }, texts.get(name));
  }
  return {
    $schema: DIALECT,
    title: 'pg_service.conf',
    description: 'The services of pg_service.conf, each a set of libpq connection parameters.',
    type: 'object',
    additionalProperties: { $ref: '#/definitions/service' },
    definitions: { service: { type: 'object', additionalProperties: false, properties } },
  };
}

const SOURCES = {
  hba: 'src/backend/libpq/hba.c',
  libpq: 'src/interfaces/libpq/fe-connect.c',
  auth: 'doc/src/sgml/client-auth.sgml',
  manual: 'doc/src/sgml/libpq.sgml',
};

// The three schemas from the texts of SOURCES. The C files are read as a build with every option on compiles them.
async function convert({ hba, libpq, auth, manual }) {
  const server = { root: await parse('c', firstBranches(hba)), conditional: await ifdefRows(hba) };
  return {
    pg_hba: hbaConf(server, auth),
    pg_ident: identConf(server, auth),
    pg_service: serviceConf(await parse('c', firstBranches(libpq)), manual),
  };
}

module.exports = { SOURCES, convert };
