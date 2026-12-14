// The other files of a PostgreSQL installation: pg_hba.conf and pg_ident.conf, read by the server (hba.c), and
// pg_service.conf, read by libpq (fe-connect.c). Names and options come from the parsers, texts from the manual.
// biome-ignore-all lint/suspicious/noThenProperty: `then` is a keyword of JSON Schema.
import { DIALECT, type Schema } from '../../lib/emit.ts';
import { anyCase, escapeRegExp } from '../../lib/shape.ts';
import {
  type Captures,
  children,
  firstBranches,
  functions,
  match,
  matches,
  type Node,
  parse,
  string,
} from '../../lib/source.ts';

// shared: anyCase that also escapes the regular expression characters of a word, as a name or a version may have one.
export const anyCaseEscaped = (word: string): string =>
  [...word].map(c => (/[a-z]/i.test(c) ? anyCase(c) : escapeRegExp(c))).join('');

// Markup that holds no running text.
const UNREAD = /<!--[\s\S]*?-->|<(indexterm|footnote)\b[\s\S]*?<\/\1>/g;
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', mdash: '-', ndash: '-', zwsp: '', nbsp: ' ' };

// A reference to a setting or a connection parameter reads as its name.
const NAMED_REFERENCE = /<xref linkend="(?:guc|libpq-connect)-([\w-]+)"\s*\/>/g;

// SGML as plain text. Another cross-reference has no text of its own, so what holds one is left out.
function plain(sgml: string): string {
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

// Every paragraph of the list item of `name`, outside its notes, or those that match `pattern`.
function entry(sgml: string, name: string, pattern = /./): string | undefined {
  const start = sgml.search(new RegExp(`<term[^>]*><(literal|replaceable)>${name}</\\1></term>`));
  if (start < 0) return;
  const item = sgml.slice(start, sgml.indexOf('</listitem>', start)).replace(/<note>[\s\S]*?<\/note>/g, '');
  const found = [...item.matchAll(new RegExp(PARAGRAPH, 'g'))].filter(([, text], i) => !i || pattern.test(text));
  return found.map(([, text]) => plain(text)).join(' ') || undefined;
}

// The first paragraph after each term; of a term met twice, the first.
function terms(sgml: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of sgml.matchAll(TERM)) {
    const text = sgml.slice(match.index).match(PARAGRAPH)?.[1];
    if (text && !found.has(match[2])) found.set(match[2], plain(text));
  }
  return found;
}

// The `<sect1 id="…">` of that id.
function section(sgml: string, id: string): string {
  const start = sgml.search(new RegExp(`<sect[12] id="${id}"`));
  if (start < 0) throw new Error(`No section ${id}`);
  const level = sgml.slice(start, start + 6).slice(1);
  return sgml.slice(start, sgml.indexOf(`</${level}>`, start));
}

// The paragraph that matches `pattern`.
function paragraph(sgml: string, pattern: RegExp): string {
  const found = sgml.split(/<para>/).find(text => pattern.test(text.replace(/\s+/g, ' ')));
  if (!found) throw new Error(`No paragraph matching ${pattern}`);
  return plain(found.split(/<\/para>|<programlisting/)[0]);
}

const described = (schema: Schema, description: string | undefined): Schema => ({
  ...schema,
  ...(description && { description }),
});
const listed = (values: string[], texts: Map<string, string>): Schema => ({
  type: 'string',
  enum: values,
  ...(values.some(value => texts.has(value)) && {
    enumDescriptions: values.map(value => texts.get(value) || ''),
  }),
});

const DIRECTIVES: Record<string, string> = { include: 'file', include_if_exists: 'file', include_dir: 'directory' };

// The manual's text of the file or directory an include directive names, for both files that have them.
function includeTexts(sgml: string): Map<string, string> {
  const text = paragraph(section(sgml, 'auth-pg-hba-conf'), /The file or directory can be a relative or absolute path/);
  return new Map(Object.values(DIRECTIVES).map(field => [field, text]));
}

// The records that stand for include directives, which releases from 16 have.
function includes(hba: Server, texts: Map<string, string>): Schema[] {
  const words = new Set(matches(hba.root, COMPARISON).map(found => string(found.word)));
  return Object.entries(DIRECTIVES)
    .filter(([name]) => words.has(name))
    .map(([name, field]) => ({
      type: 'object',
      additionalProperties: false,
      required: ['type', field],
      properties: {
        type: described({ type: 'string', enum: [name] }, texts.get(name)),
        [field]: { type: 'string', description: texts.get(field) || 'UNDOCUMENTED.' },
      },
    }));
}

// A record of the file, or an include directive in its place.
const lines = (record: Schema, directives: Schema[]): Schema => ({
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
const CONNECTIONS: Record<string, string> = { ctLocal: 'local', ctHostSSL: 'hostssl' };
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
function body(root: Node, name: string): Node {
  const found = functions(root).find(fn => fn.name === name)?.body;
  if (!found) throw new Error(`No ${name}()`);
  return found;
}

// What the parsers of hba.c and ifaddr.c give: their trees, and whether a row of hba.c is inside an `#ifdef`.
interface Server {
  root: Node;
  conditional: (row: number) => boolean;
  ifaddr: Node;
}

// An option of the `options` column, as parse_hba_auth_opt() reads it.
interface Option {
  name: string;
  methods: string[];
  hostssl: boolean;
  schema: Schema;
}

// The words compared with `subject` (`token->string`) in `node`, where the test is the condition of an `if` or a part of
// one.
const compared = (node: Node, subject: string): string[] =>
  matches(node, COMPARISON)
    .filter(found => found.subject.text === subject)
    .map(found => string(found.word));

// What parse_hba_auth_opt() says about each option.
function options(hba: Node, methods: Map<string, string>): Option[] {
  return matches(body(hba, 'parse_hba_auth_opt'), OPTION).map(({ name: literal, branch, then }) => {
    const name = string(literal);
    const allowed = new Set<string | undefined>(),
      values = new Set<string>();
    let hostssl = false,
      number = false;
    // The test that starts the branch and what it guards, not the branches that follow it.
    const condition = branch.childForFieldName('condition') as Node;
    const facts = [condition, then].flatMap(node => matches<Partial<Captures>>(node, OPTION_FACTS));
    for (const found of facts) {
      if (found.allowed) allowed.add(methods.get(found.allowed.text));
      if (found.connection) hostssl = true;
      if (found.word) values.add(string(found.word));
      if (found.number) number = true;
    }
    if (!hostssl && !allowed.size) throw new Error(`No method of option ${name}`);
    if (allowed.has(undefined)) throw new Error(`Unknown method of option ${name}`);
    let schema: Schema = { type: 'string' };
    if ([...values].join() === '1') schema = { enum: ['0', '1', 0, 1] };
    else if (values.size) schema = { type: 'string', enum: [...values] };
    // atoi(), of which only zero is refused.
    else if (number) schema = { type: ['integer', 'string'], minimum: 1, pattern: '^0*[1-9][0-9]*$' };
    return { name, methods: [...allowed] as string[], hostssl, schema };
  });
}

// `if` the record has `field`, or gives the option.
const has = (field: string, schema: Schema): Schema => ({ required: [field], properties: { [field]: schema } });
const option = (properties: Schema | undefined, extra: Schema): Schema =>
  has('options', { type: 'object', ...extra, ...(properties && { properties }) });
const gives = (name: string): Schema => option(undefined, { required: [name] });
const uses = (method: string): Schema => has('method', { type: 'string', const: method });
const then = (field: string, schema: Schema): Schema => ({ properties: { [field]: schema } });
// Rules name what is refused, not what is allowed: a value or an option of a later release stays accepted.
const refused = (values: string[]): Schema => ({ type: 'string', not: { enum: values } });
const without = (names: Schema): Schema => then('options', { type: 'object', propertyNames: { not: names } });

// The options no record of that method can lack. Those required only by some builds, inside `#ifdef` or `#ifndef`,
// are not: `conditional` tells whether a row of the file is.
function requirements(hba: Node, methods: Map<string, string>, conditional: (row: number) => boolean): Schema[] {
  const source = body(hba, 'parse_hba_line');
  const mandatory = matches(source, MANDATORY).filter(({ macro }) => !conditional(macro.startPosition.row));
  const out: Schema[] = [];
  for (const method of methods.values()) {
    const names = mandatory.filter(found => string(found.method) === method).map(found => string(found.name));
    if (names.length)
      out.push({
        if: uses(method),
        then: { required: ['options'], ...then('options', { type: 'object', required: names }) },
      });
  }
  // LDAP takes one of several, or a URL that holds it: the error message names them.
  const either = matches(source, '(string_literal) @text')
    .map(({ text }) => string(text))
    .find(text => /requires argument "ldapbasedn".*to be set/.test(text));
  if (either) {
    const listed = either.match(/(?<=requires argument).*/)?.[0] ?? '';
    const names = [...listed.matchAll(/"(\w+)"/g)].map(match => match[1]);
    const anyOf = [...names, 'ldapurl'].map(name => ({ required: [name] }));
    out.push({ if: uses('ldap'), then: { required: ['options'], ...then('options', { type: 'object', anyOf }) } });
  }
  return out;
}

// `if (ldapprefix || ldapsuffix) { if (ldapbasedn || …) ereport(…) }`: the options of one LDAP mode refuse those of the
// other.
const EXCLUSIVE = `(if_statement
  condition: (parenthesized_expression (binary_expression
    left: (field_expression field: (field_identifier) @first)
    operator: "||"
    right: (field_expression field: (field_identifier) @second)))
  consequence: (compound_statement (if_statement condition: (_) @others)))`;
// `if (parsedline->ldapsearchattribute && parsedline->ldapsearchfilter)`: two options that cannot stand together.
const TOGETHER = `(if_statement condition: (parenthesized_expression (binary_expression
  left: (field_expression field: (field_identifier) @first)
  operator: "&&"
  right: (field_expression field: (field_identifier) @second))))`;

// Which options stand together, as parse_hba_line() checks them after reading all.
function exclusions(hba: Node, names: Set<string>): Schema[] {
  const source = body(hba, 'parse_hba_line');
  const out: Schema[] = [];
  for (const { first, second, others } of matches(source, EXCLUSIVE)) {
    const one = [first.text, second.text];
    const other = matches(others, '(field_expression field: (field_identifier) @field)').map(({ field }) => field.text);
    if (![...one, ...other].every(name => names.has(name))) continue;
    const anyOf = one.map(name => ({ required: [name] }));
    out.push({ if: option(undefined, { anyOf }), then: without({ enum: other }) });
  }
  for (const { first, second } of matches(source, TOGETHER)) {
    const required = [first.text, second.text];
    if (required.every(name => names.has(name)))
      out.push({ if: gives(required[0]), then: then('options', { type: 'object', not: { required } }) });
  }
  // `errmsg("%s cannot be used in combination with %s", "map", "delegate_ident_mapping")`: the second is a switch.
  for (const list of calls(source, 'errmsg')) {
    if (!/cannot be used in combination/.test(list[0]?.text ?? '')) continue;
    const [kept, flag] = list.slice(1).map(node => string(node) as string);
    if (names.has(kept) && names.has(flag))
      out.push({ if: option({ [flag]: { enum: ['1', 1] } }, { required: [flag] }), then: without({ enum: [kept] }) });
  }
  return out;
}

// The options each method refuses, one rule for the methods that refuse the same ones. `pattern` is that of a
// validator's own options.
function refusals(
  given: { name: string; allowed: string[] }[],
  methods: string[],
  prefixed: { pattern: string; allowed: string[] }[],
): Schema[] {
  const out = new Map<string, { methods: string[]; names: Schema[] }>();
  for (const method of methods) {
    const names = given.filter(({ allowed }) => allowed.length && !allowed.includes(method)).map(({ name }) => name);
    const patterns = prefixed.filter(({ allowed }) => !allowed.includes(method)).map(({ pattern }) => pattern);
    const refusedNames = [...(names.length ? [{ enum: names }] : []), ...patterns.map(pattern => ({ pattern }))];
    if (!refusedNames.length) continue;
    const key = JSON.stringify(refusedNames);
    if (!out.has(key)) out.set(key, { methods: [], names: refusedNames });
    out.get(key)?.methods.push(method);
  }
  return [...out.values()].map(({ methods, names }) => ({
    if: has('method', { type: 'string', enum: methods }),
    then: without(names.length > 1 ? { anyOf: names } : names[0]),
  }));
}

// An IPv4 address in any of the forms inet_aton() reads, and an IPv6 one with its zone.
const IPV4 = '[0-9]+(\\.[0-9]+){0,3}';
const IPV6 = '[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*(%[^/]+)?';
const BARE = `^(${IPV4}|${IPV6})$`;

// The numbers from 0 to `max`, with leading zeros, for a `max` of 32 or 128: the widths of the two address families.
function upTo(max: number): string {
  const tens = Math.floor(max / 10),
    ones = max % 10;
  if (max < 100) return `0*([0-9]|[1-${tens - 1}][0-9]|${tens}[0-${ones}])`;
  return `0*([1-9]?[0-9]|1[0-${(tens % 10) - 1}][0-9]|1${tens % 10}[0-${ones}])`;
}

// The widest CIDR mask of each address family, from pg_sockaddr_cidr_mask().
function widths(root: Node): number[] {
  const found = matches(
    body(root, 'pg_sockaddr_cidr_mask'),
    '(binary_expression operator: ">" right: (number_literal) @max)',
  );
  const out = found
    .map(({ max }) => Number(max.text))
    .filter(Boolean)
    .sort((a, b) => a - b);
  if (out.length !== 2) throw new Error(`Unread CIDR mask limits: ${out}`);
  return out;
}

// `token_is_keyword(token, "samehost")`
const keywords = (node: Node): (string | undefined)[] =>
  calls(node, 'token_is_keyword').map(([, word]) => string(word));

// The address column: a key word, a host name, or an IP address with its mask length or a netmask beside it.
function addresses(ifaddr: Node): { value: string; rules: Schema[] } {
  const [four, six] = widths(ifaddr);
  const value = `^(${IPV4}/${upTo(four)}|${IPV6}/${upTo(six)}|[^/]+)$`;
  const column = (pattern: string): Schema => ({ type: 'string', pattern });
  const bare = has('address', column(BARE));
  return {
    value,
    rules: [
      // A netmask stands beside a bare IP address only, of the same family.
      { if: bare, then: { required: ['netmask'] } },
      { if: { required: ['netmask'] }, then: then('address', column(BARE)) },
      { if: has('address', column(':')), then: then('netmask', column(':')), else: then('netmask', column('^[^:]*$')) },
    ],
  };
}

// Each property of a condition takes the text of the record's field it looks at.
function annotate<T>(schema: T, texts: Map<string, string>): T {
  if (Array.isArray(schema)) return schema.map(item => annotate(item, texts)) as T;
  if (!schema || typeof schema !== 'object') return schema;
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => {
      if (key !== 'properties') return [key, annotate(value, texts)];
      const entries = Object.entries(value as Schema).map(([name, child]) => [
        name,
        child && described(annotate(child, texts), texts.get(name)),
      ]);
      return [key, Object.fromEntries(entries)];
    }),
  ) as T;
}

// The rows of hba.c inside an `#ifdef` or `#ifndef`, read from the file as it is.
async function ifdefRows(text: string): Promise<(row: number) => boolean> {
  const rows = new Set<number>();
  for (const { block } of matches(await parse('c', text), '(preproc_ifdef) @block')) {
    for (let row = block.startPosition.row; row <= block.endPosition.row; row++) rows.add(row);
  }
  return row => rows.has(row);
}

function hbaConf(hba: Server, sgml: string): Schema {
  const manual = section(sgml, 'auth-pg-hba-conf');
  const texts = terms(manual);
  for (const name of ['database', 'user']) texts.set(name, entry(manual, name) as string);
  texts.set('address', entry(manual, 'address', /samehost|CIDR/) as string);
  for (const [field, text] of includeTexts(sgml)) texts.set(field, text);
  // UserAuth symbol to the name a record writes.
  const methods = new Map();
  for (const { subject, word, then } of matches(hba.root, METHOD)) {
    const symbol = subject.text === 'token->string' && match(then, ASSIGNS_METHOD)?.symbol.text;
    if (symbol) methods.set(symbol, string(word));
  }
  const types = [...new Set(compared(hba.root, 'token->string').filter(word => /^(local|host)\w*$/.test(word)))];
  const names = [...methods.values()];
  if (!types.length || !names.length) throw new Error('No connection types or methods in hba.c');
  const special = keywords(body(hba.root, 'parse_hba_line'));

  const all = terms(sgml);
  all.set('clientcert', paragraph(manual, /method-independent authentication option <literal>clientcert/));
  all.set('clientname', paragraph(manual, /<literal>clientname<\/literal> option/));
  const given = options(hba.root, methods);
  const address = addresses(hba.ifaddr);
  const properties: Record<string, Schema> = {};
  const patternProperties: Record<string, Schema> = {};
  const prefixed: { pattern: string; allowed: string[] }[] = [];
  const hostOnly = types.filter(type => type !== 'local');
  const rules = [
    { if: has('type', { type: 'string', const: 'local' }), then: { properties: { address: false, netmask: false } } },
    { if: has('type', { type: 'string', enum: hostOnly }), then: { required: ['address'] } },
    ...address.rules,
  ];
  for (const { operator, connection: identifier, symbol: method } of matches(hba.root, COMBINATION)) {
    const [connection, symbol] = [identifier.text, method.text];
    const type = CONNECTIONS[connection];
    if (!type || !methods.has(symbol)) throw new Error(`Unknown combination: ${connection} ${symbol}`);
    const wrong = operator.text === '!=' ? types.filter(other => other !== type) : [type];
    rules.push({ if: uses(methods.get(symbol)), then: then('type', refused(wrong)) });
  }
  const hostssl: string[] = [];
  for (const { name, methods: allowed, hostssl: ssl, schema } of given) {
    // A prefix: a validator's own options.
    if (name.endsWith('.')) {
      const pattern = `^${name.replace('.', '\\.')}[A-Za-z0-9_-]+$`;
      const text = paragraph(sgml, /Validator modules may <link/);
      patternProperties[pattern] = { type: 'string', description: text };
      prefixed.push({ pattern, allowed });
      continue;
    }
    properties[name] = { ...schema, description: all.get(name) || 'UNDOCUMENTED.' };
    if (ssl) hostssl.push(name);
  }
  const plainOptions = given.filter(({ name }) => !name.endsWith('.'));
  rules.push(
    ...refusals(
      plainOptions.map(({ name, methods: allowed }) => ({ name, allowed })),
      names,
      prefixed,
    ),
  );
  if (hostssl.length) {
    const others = types.filter(type => type !== 'hostssl');
    rules.push({ if: has('type', { type: 'string', enum: others }), then: without({ enum: hostssl }) });
  }
  rules.push(...requirements(hba.root, methods, hba.conditional));
  rules.push(...exclusions(hba.root, new Set(Object.keys(properties))));
  const messages = matches(hba.root, '(string_literal) @text').map(({ text }) => string(text));
  if (messages.some(text => text.includes('clientcert only accepts')) && methods.has('uaCert')) {
    const others = (properties.clientcert.enum as string[]).filter(value => value !== 'verify-full');
    rules.push({
      if: uses('cert'),
      then: then('options', { type: 'object', ...then('clientcert', refused(others)) }),
    });
  }

  const name = { type: 'string', minLength: 1 };
  const list = { anyOf: [name, { type: 'array', minItems: 1, items: name }] };
  const field = (schema: Schema, key: string): Schema => ({
    ...schema,
    description: texts.get(key) || 'UNDOCUMENTED.',
  });
  const fields: Record<string, Schema> = {
    type: field(listed(types, texts), 'type'),
    database: field(list, 'database'),
    user: field(list, 'user'),
    address: {
      ...field({ type: 'string', minLength: 1, pattern: address.value }, 'address'),
      ...(special.length && { examples: special }),
    },
    netmask: field({ type: 'string', pattern: BARE }, 'IP-mask'),
    method: field(listed(names, texts), 'auth-method'),
    options: field(
      {
        type: 'object',
        additionalProperties: false,
        properties,
        ...(Object.keys(patternProperties).length && { patternProperties }),
      },
      'auth-options',
    ),
  };
  fields.type.description = 'The kind of connection the record matches.';
  const fieldTexts = new Map(
    Object.entries({ ...properties, ...fields }).map(([key, value]) => [key, value.description]),
  );
  const record = {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'database', 'user', 'method'],
    properties: fields,
    dependencies: { netmask: ['address'] },
    allOf: annotate(rules, fieldTexts),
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

function identConf(hba: Server, sgml: string): Schema {
  const manual = section(sgml, 'auth-username-maps');
  // The paragraph that matches, from its sentence about the field on.
  const text = (pattern: RegExp, start: string): Schema => {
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
    ...lines(record, includes(hba, includeTexts(sgml))),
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
const calls = (node: Node, name: string): Node[][] =>
  matches(node, CALL)
    .filter(found => found.function.text === name)
    .map(found => found.arguments.namedChildren.filter(argument => argument.type !== 'comment'));
// The words that calls of `name` compare `subject` with.
const words = (node: Node, name: string, subject: string, pattern = /^[\w.]+$/): string[] =>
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
function argument(node: Node): Node {
  const call = node.parent?.parent;
  const translated = call?.type === 'call_expression' && call.parent?.type === 'argument_list';
  return translated && call && node.parent?.namedChildren.length === 1 ? call : node;
}

// The words libpq accepts, for the parameters it refuses any other value of.
function enums(root: Node): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const names: string[] = [];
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

function tlsVersions(root: Node): Schema {
  const compared = words(body(root, 'sslVerifyProtocolVersion'), 'pg_strcasecmp', 'version');
  return { type: 'string', pattern: `^(${compared.map(anyCaseEscaped).join('|')})?$` };
}

// A row of PQconninfoOptions: keyword, environment variable, compiled-in default, then after the label and the
// display character, how many characters a dialog shows. The terminating row has no keyword.
function parameter(row: Node): { name: string; value: string | undefined; size: string } | undefined {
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

function serviceConf(root: Node, sgml: string): Schema {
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
  const rows = children(table)
    .filter(row => row.type === 'initializer_list')
    .map(parameter);
  const properties: Record<string, Schema> = {};
  for (const { name, value, size } of rows.filter(row => row !== undefined)) {
    // A service cannot name another.
    if (name === 'service') continue;
    let schema: Schema = { type: 'string' };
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

export const SOURCES = {
  hba: 'src/backend/libpq/hba.c',
  libpq: 'src/interfaces/libpq/fe-connect.c',
  ifaddr: 'src/backend/libpq/ifaddr.c',
  auth: 'doc/src/sgml/client-auth.sgml',
  manual: 'doc/src/sgml/libpq.sgml',
};

// The three schemas from the texts of SOURCES. The C files are read as a build with every option on compiles them.
export async function convert({ hba, ifaddr, libpq, auth, manual }: Record<keyof typeof SOURCES, string>) {
  const server = {
    root: await parse('c', firstBranches(hba)),
    conditional: await ifdefRows(hba),
    ifaddr: await parse('c', firstBranches(ifaddr)),
  };
  return {
    pg_hba: hbaConf(server, auth),
    pg_ident: identConf(server, auth),
    pg_service: serviceConf(await parse('c', firstBranches(libpq)), manual),
  };
}
