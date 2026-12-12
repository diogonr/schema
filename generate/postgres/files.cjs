// The other files of a PostgreSQL installation: pg_hba.conf and pg_ident.conf, read by the server (hba.c), and
// pg_service.conf, read by libpq (fe-connect.c). Names and options come from the parsers, texts from the manual.
// biome-ignore-all lint/suspicious/noThenProperty: `then` is a keyword of JSON Schema.
const { DIALECT } = require('../../lib/schema.cjs');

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
  return Object.entries(DIRECTIVES)
    .filter(([name]) => hba.includes(`"${name}") == 0`))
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

// `strcmp(token->string, "gss") == 0)` and, lines later, `parsedline->auth_method = uaGSS;`.
const METHOD = /strcmp\(token->string, "([\w-]+)"\) == 0\)(?:(?!strcmp\()[\s\S])*?auth_method = (ua\w+);/g;
const CONNECTION_TYPE = /strcmp\(token->string, "((?:local|host)\w*)"\) == 0/g;
// A connection type that a method cannot have; the body tells an error from a rewrite of the method.
const COMBINATION =
  /if \(parsedline->conntype (==|!=) (ct\w+) &&\s*parsedline->auth_method == (ua\w+)\)\s*\{\s*ereport/g;
const CONNECTIONS = { ctLocal: 'local', ctHostSSL: 'hostssl' };
// The start of the branch of one option.
const OPTION = /if \(strn?cmp\(name, "([\w.]+)"/g;
// Methods that a branch allows.
const ALLOWED = /(?:REQUIRE_AUTH_OPTION\(|auth_method != )(ua\w+)/g;

// The body of a function of the source.
function body(source, name) {
  const found = source.match(new RegExp(`^${name}\\([\\s\\S]*?^\\}`, 'm'))?.[0];
  if (!found) throw new Error(`No ${name}()`);
  return found;
}

// What parse_hba_auth_opt() says about each option.
function options(hba, methods) {
  const source = body(hba, 'parse_hba_auth_opt');
  const starts = [...source.matchAll(OPTION)];
  return starts.map((match, index) => {
    const code = source.slice(match.index, starts[index + 1]?.index);
    const name = match[1];
    const allowed = [...new Set([...code.matchAll(ALLOWED)].map(([, symbol]) => methods.get(symbol)))];
    const hostssl = code.includes('conntype != ctHostSSL');
    if (!hostssl && !allowed.length) throw new Error(`No method of option ${name}`);
    if (allowed.includes(undefined)) throw new Error(`Unknown method of option ${name}`);
    const values = [...new Set([...code.matchAll(/strcmp\(val, "([\w-]+)"\)/g)].map(([, value]) => value))];
    let schema = { type: 'string' };
    if (values.join() === '1') schema = { enum: ['0', '1', 0, 1] };
    else if (values.length) schema = { type: 'string', enum: values };
    else if (code.includes('atoi(val)'))
      schema = { type: ['integer', 'string'], minimum: 1, maximum: 65535, pattern: '^[0-9]+$' };
    return { name, methods: allowed, hostssl, schema };
  });
}

// `if` the record gives the option.
const gives = name => ({ required: ['options'], properties: { options: { required: [name] } } });
const uses = method => ({ required: ['method'], properties: { method: { const: method } } });

// The options no record of that method can lack. Those required only by some builds are not.
function requirements(hba, methods) {
  const source = body(hba, 'parse_hba_line').replace(/^#ifn?def[\s\S]*?^#endif.*$/gm, '');
  const out = [];
  for (const method of methods.values()) {
    const names = [...source.matchAll(/MANDATORY_AUTH_ARG\([^,]+, "(\w+)", "([\w-]+)"\)/g)]
      .filter(match => match[2] === method)
      .map(match => match[1]);
    if (names.length)
      out.push({ if: uses(method), then: { required: ['options'], properties: { options: { required: names } } } });
  }
  // LDAP takes one of several, or a URL that holds it.
  const either = source.match(/requires argument \\"ldapbasedn\\"[^;]*?to be set/)?.[0];
  if (either) {
    const names = [...either.match(/(?<=requires argument).*/)[0].matchAll(/\\"(\w+)\\"/g)].map(match => match[1]);
    const anyOf = [...names, 'ldapurl'].map(name => ({ required: [name] }));
    out.push({ if: uses('ldap'), then: { required: ['options'], properties: { options: { anyOf } } } });
  }
  return out;
}

function hbaConf(hba, sgml) {
  const manual = section(sgml, 'auth-pg-hba-conf');
  const texts = terms(manual);
  // UserAuth symbol to the name a record writes.
  const methods = new Map([...hba.matchAll(METHOD)].map(([, name, symbol]) => [symbol, name]));
  const types = [...new Set([...hba.matchAll(CONNECTION_TYPE)].map(match => match[1]))];
  const names = [...methods.values()];
  if (!types.length || !names.length) throw new Error('No connection types or methods in hba.c');

  const all = terms(sgml);
  all.set('clientcert', paragraph(manual, /method-independent authentication option <literal>clientcert/));
  all.set('clientname', paragraph(manual, /<literal>clientname<\/literal> option/));
  const given = options(hba, methods);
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
  for (const [, operator, connection, symbol] of hba.matchAll(COMBINATION)) {
    const type = CONNECTIONS[connection];
    if (!type || !methods.has(symbol)) throw new Error(`Unknown combination: ${connection} ${symbol}`);
    const allowed = operator === '!=' ? { const: type } : { not: { const: type } };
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
  rules.push(...requirements(hba, methods));
  if (hba.includes('clientcert only accepts') && methods.has('uaCert')) {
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

// A row of PQconninfoOptions: keyword, compiled-in default, and how many characters a dialog shows.
const PARAMETER = /\{"(\w+)", (?:"\w+"|NULL),\s*("[^"]*"|\w+), NULL,\s*"[\w-]+", "[*D]?", (\w+)/g;
// The manual's entry of one keyword.
const KEYWORD = /<varlistentry id="libpq-[^"]*"[^>]*>\s*(?=<term[^>]*>\s*<literal>(\w+)<\/literal>)/g;

// The error libpq gives for a value it does not know; releases before 16 end the message with a newline.
const REFUSAL = /invalid %s value: \\"%s\\"(?:\\n)?"\)?,\s*"(\w+)"|invalid (\w+) value: /g;

// The words libpq accepts, for the parameters it refuses any other value of.
function words(source) {
  const found = new Map();
  for (const [, named, written] of source.matchAll(REFUSAL)) {
    const name = named || written;
    const compared = new RegExp(`strcmp\\(conn->${name}, "([\\w.-]+)"\\)`, 'g');
    const values = [...new Set([...source.matchAll(compared)].map(match => match[1]))];
    if (values.length) found.set(name, values);
  }
  // Protocol versions are read by one function for both parameters, TLS versions by another, in any case.
  // Releases from 18 have them.
  const parser = source.match(/^pqParseProtocolVersion\([\s\S]*?^\}/m)?.[0] ?? '';
  const protocol = [...parser.matchAll(/strcmp\(value, "([\w.]+)"\)/g)];
  if (protocol.length)
    for (const name of ['min_protocol_version', 'max_protocol_version'])
      found.set(
        name,
        protocol.map(match => match[1]),
      );
  return found;
}

function tlsVersions(source) {
  const compared = body(source, 'sslVerifyProtocolVersion').matchAll(/pg_strcasecmp\(version, "([\w.]+)"\)/g);
  const anyCase = word =>
    [...word].map(c => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c.replace('.', '\\.'))).join('');
  return { type: 'string', pattern: `^(${[...compared].map(match => anyCase(match[1])).join('|')})?$` };
}

function serviceConf(source, sgml) {
  const table = source.match(/PQconninfoOptions\[\] = \{([\s\S]*?)Terminating/)?.[1];
  if (!table) throw new Error('No PQconninfoOptions');
  const manual = section(sgml, 'libpq-paramkeywords');
  const texts = new Map();
  for (const match of manual.matchAll(KEYWORD)) {
    const text = manual.slice(match.index).match(PARAGRAPH)?.[1];
    if (text) texts.set(match[1], plain(text));
  }
  const enums = words(source);
  const numbers = new Set([...source.matchAll(/pqParseIntParam\([^;]*?"(\w+)"\)/g)].map(match => match[1]));
  const rows = [...table.matchAll(PARAMETER)];
  if (rows.length !== table.match(/\{"\w+",/g).length) throw new Error('Unread rows of PQconninfoOptions');
  const properties = {};
  for (const [, name, fallback, size] of rows) {
    // A service cannot name another.
    if (name === 'service') continue;
    let schema = { type: 'string' };
    if (numbers.has(name)) schema = { type: ['integer', 'string'], pattern: '^\\s*[+-]?[0-9]+\\s*$' };
    else if (size === '1') schema = { enum: ['0', '1', 0, 1] };
    else if (name === 'port') schema = { type: ['integer', 'string'] };
    else if (name.startsWith('ssl_') && name.endsWith('_protocol_version')) schema = tlsVersions(source);
    else if (enums.has(name)) schema = { type: 'string', enum: enums.get(name) };
    const value = fallback.startsWith('"') ? fallback.slice(1, -1) : undefined;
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

// The three schemas from the texts of SOURCES.
function convert({ hba, libpq, auth, manual }) {
  return {
    pg_hba: hbaConf(hba, auth),
    pg_ident: identConf(hba, auth),
    pg_service: serviceConf(libpq, manual),
  };
}

module.exports = { SOURCES, convert };
