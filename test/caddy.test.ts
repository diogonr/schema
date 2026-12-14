import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import { generator } from './load.ts';

const caddyGo = await generator('caddy/go');

const caddy = await generator('caddy');

// A Caddyfile in the nested-object view the `caddyfile` schema describes. Tests only: it knows tokens, blocks,
// heredocs and comments, not imports or environment variables.
function tokens(text: string) {
  const lines: string[][] = [];
  let line: string[] = [];
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === '\n') {
      if (line.length) lines.push(line);
      line = [];
      i++;
    } else if (/\s/.test(c)) i++;
    else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) while (i < text.length && text[i] !== '\n') i++;
    else if (c === '"' || c === '`') {
      let j = i + 1,
        value = '';
      while (j < text.length && text[j] !== c) {
        if (c === '"' && text[j] === '\\' && (text[j + 1] === '"' || text[j + 1] === '\\')) j++;
        value += text[j++];
      }
      line.push(value);
      i = j + 1;
    } else if (text.startsWith('<<', i) && /^<<[A-Za-z0-9_-]+\n/.test(text.slice(i))) {
      const marker = text.slice(i + 2).match(/^[A-Za-z0-9_-]+/)?.[0] ?? '';
      const start = text.indexOf('\n', i) + 1;
      const end = text.slice(start).search(new RegExp(`^[ \\t]*${marker}\\b`, 'm')) + start;
      const indent = text.slice(end).match(/^[ \t]*/)?.[0] ?? '';
      line.push(
        text
          .slice(start, end)
          .split('\n')
          .map((row: string) => (row.startsWith(indent) ? row.slice(indent.length) : row))
          .join('\n')
          .replace(/\n$/, ''),
      );
      i = end + indent.length + marker.length;
    } else {
      let j = i;
      while (j < text.length && !/\s/.test(text[j])) j++;
      line.push(text.slice(i, j));
      i = j;
    }
  }
  if (line.length) lines.push(line);
  return lines;
}
// Lines into entries: [name, args, children | undefined].
type Entry = [string, string[], Entry[]?];
function entries(lines: string[][], at = { i: 0 }): Entry[] {
  const out: Entry[] = [];
  while (at.i < lines.length) {
    const line = lines[at.i++];
    if (line.length === 1 && line[0] === '}') return out;
    const open = line.at(-1) === '{';
    const words = open ? line.slice(0, -1) : line;
    // `}` closing one block can share a line with nothing else; a one-line block `a { b }` is rare in the tests.
    out.push([words[0], words.slice(1), open ? entries(lines, at) : undefined]);
  }
  return out;
}
const one = (args: string[]) => (args.length === 0 ? true : args.length === 1 ? args[0] : args);
function block(list: Entry[]) {
  const values = new Map<string, unknown[]>();
  for (const [name, args, children] of list) {
    let value: unknown;
    if (name.startsWith('@') && !children && args.length > 1) value = block([[args[0], args.slice(1)]]);
    else if (name.startsWith('@') && !children) value = args[0];
    else if (children) value = { ...(args.length && { args: one(args) }), ...block(children) };
    else value = one(args);
    if (!values.has(name)) values.set(name, []);
    values.get(name)?.push(value);
  }
  return Object.fromEntries([...values].map(([name, list]) => [name, list.length === 1 ? list[0] : list]));
}
function view(text: string) {
  const list = entries(tokens(text));
  const out: Record<string, unknown> = {};
  let rest = list;
  if (list[0] && list[0][0] === undefined && list[0][2]) {
    out.global = block(list[0][2]);
    rest = list.slice(1);
  }
  // One site without braces: every line is its body after the first.
  if (rest.length && !rest[0][2]) {
    const [first, ...body] = rest;
    out[[first[0], ...first[1]].join(' ')] = block(body);
    return out;
  }
  for (const [name, args, children] of rest) out[[name, ...args].join(' ')] = block(children || []);
  return out;
}

// A small Caddy: core types, two modules, a directive and a global option.
const SOURCE = new Map([
  [
    'caddy.go',
    `package caddy

import "encoding/json"

// Config is the top of the config.
type Config struct {
	Admin *AdminConfig \`json:"admin,omitempty"\`
	// AppsRaw are the apps.
	AppsRaw ModuleMap \`json:"apps,omitempty" caddy:"namespace="\`
	apps map[string]App
}

// AdminConfig configures the admin endpoint.
type AdminConfig struct {
	Listen string \`json:"listen,omitempty"\`
	// Deprecated: use Listen.
	Old bool \`json:"old,omitempty"\`
}

type ModuleMap map[string]json.RawMessage

// Duration is a duration.
type Duration int64

func (d *Duration) UnmarshalJSON(b []byte) error { return nil }
`,
  ],
  [
    'modules/web/app.go',
    `package web

import (
	"encoding/json"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/caddyconfig/httpcaddyfile"
)

func init() {
	httpcaddyfile.RegisterHandlerDirective("static", parseStatic)
	httpcaddyfile.RegisterGlobalOption("grace", parseGrace)
}

// App serves the web.
type App struct {
	Timeout caddy.Duration \`json:"timeout,omitempty"\`
	Handlers []json.RawMessage \`json:"handle,omitempty" caddy:"namespace=web.handlers inline_key=handler"\`
}

func (App) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{ID: "web", New: func() caddy.Module { return new(App) }}
}

// Static responds with a fixed body.
type Static struct {
	Body string \`json:"body,omitempty"\`
	Embedded
}

type Embedded struct {
	Status int \`json:"status,omitempty"\`
}

func (Static) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{ID: "web.handlers.static", New: func() caddy.Module { return new(Static) }}
}

// parseStatic parses the static directive. Syntax:
//
//	static [<body>] {
//	    status <code>
//	}
func parseStatic(h httpcaddyfile.Helper) (caddyhttp.MiddlewareHandler, error) {
	s := new(Static)
	for h.NextBlock(0) {
		switch h.Val() {
		case "status":
			h.NextArg()
		default:
			return nil, h.Errf("unrecognized subdirective %s", h.Val())
		}
	}
	return s, nil
}

func parseGrace(d *caddyfile.Dispenser, _ any) (any, error) { return nil, nil }
`,
  ],
]);

const compile = (schema: object) => new Ajv({ strict: false }).compile(schema);

test('caddy config: modules by inline key as a union, by name open, closed structs, readable names', async () => {
  const { config } = await caddy.convert(SOURCE);
  assert.deepEqual(config.open, []);
  const valid = compile(config.schema);
  const handler = { handler: 'static', body: 'hi', status: 200 };
  assert.ok(valid({ admin: { listen: ':2019', '@id': 'a' }, apps: { web: { timeout: '1.5h', handle: [handler] } } }));
  assert.ok(valid({ apps: { web: { timeout: 5, handle: [{ handler: 'plugin', anything: 1 }] }, plugin: { x: 1 } } }));
  const { definitions } = config.schema;
  assert.deepEqual(definitions['web.handlers'].anyOf, [
    { $ref: '#/definitions/web.handlers.static' },
    { $ref: '#/definitions/web.handlers.plugin' },
  ]);
  assert.deepEqual(definitions['web.handlers.static'].properties.handler, { const: 'static' });
  assert.deepEqual(definitions['web.handlers.static'].required, ['handler']);
  assert.equal(definitions.web.properties.handle.items.$ref, '#/definitions/web.handlers');
  assert.ok(!valid({ admin: { lisen: ':2019' } }));
  assert.ok(!valid({ apps: { web: { handle: [{ ...handler, stauts: 200 }] } } }));
  assert.ok(!valid({ apps: { web: { timeout: '5 minutes' } } }));
  assert.ok(!valid({ apps: { web: { handle: [{ body: 'no handler' }] } } }));
  assert.ok(definitions['caddy.AdminConfig'].properties.old.deprecated);
});

test('caddy caddyfile: directives, subdirectives and options typed, plugins and unlisted names accepted', async () => {
  const schema = caddy.caddyfile(await caddyGo.read(SOURCE, 'github.com/caddyserver/caddy/v2'));
  const valid = compile(schema);
  const file = view(`{
	grace 10s
}

(common) {
	static ok
}

example.com {
	@api path /api/*
	static "Hello" {
		status 200
	}
	rate_limit 10
}
`);
  assert.deepEqual((file['example.com'] as Record<string, unknown>)['@api'], { path: '/api/*' });
  assert.ok(valid(file), JSON.stringify(compile(schema).errors));
  assert.match(schema.definitions.site.properties.static.description, /static \[<body>\]/);
  // A later release may add a name close to one it has.
  assert.ok(valid({ 'example.com': { statc: true } }));
  assert.ok(!valid({ 'example.com': { static: false } }));
});

// With CADDY_SOURCE set to an unpacked Caddy release, both schemas are generated from it and checked against the
// adapter tests: the JSON halves against `config`, the Caddyfile halves in the nested view against `caddyfile`.
test('caddy: the adapter tests of a Caddy release validate', { skip: !process.env.CADDY_SOURCE }, async () => {
  const root = process.env.CADDY_SOURCE as string;
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith('.go')) files.set(file, fs.readFileSync(path.join(root, file), 'utf8'));
    }
  };
  walk('');
  const schemas = await caddy.convert(files);
  const config = compile(schemas.config.schema);
  const caddyfile = compile(schemas.caddyfile);
  const dir = path.join(root, 'caddytest/integration/caddyfile_adapt');
  const failed: string[] = [];
  let tried = 0;
  for (const name of fs.readdirSync(dir).sort()) {
    const [text, json = ''] = fs.readFileSync(path.join(dir, name), 'utf8').split(/^-{10,}$/m);
    // Tests of adapter errors have no JSON.
    if (!json.trim().startsWith('{')) continue;
    tried++;
    if (!config(JSON.parse(json))) failed.push(`${name} config: ${JSON.stringify(config.errors?.[0])}`);
    if (!caddyfile(view(text))) failed.push(`${name} caddyfile: ${JSON.stringify(caddyfile.errors?.[0])}`);
  }
  console.log(`caddy: ${tried} adapter tests, ${failed.length} failures`);
  assert.deepEqual(failed, []);
});
