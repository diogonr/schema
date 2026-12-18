# Configuration schemas

### AI GENERATED CODE

Unofficial JSON Schemas for applications that publish none you can download.

| Schemas in                                                                                                                                                               | Describe                                                                                                              | Generated from                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vscode/` `user`, `workspace`, `profile`, `machine`                                                                                                                      | VS Code `settings.json`; `user` also covers default settings, `workspace` also folder ones                            | The settings registry of a clean stable VS Code                                                                                                                                                                  |
| `zed/` `settings`, `project-settings`, `keymap`, `tasks`, `debug`                                                                                                        | `~/.config/zed/*.json`, `.zed/settings.json`                                                                          | What the installed Zed gives its JSON language server                                                                                                                                                            |
| `chromium/` `policies`                                                                                                                                                   | Chromium managed policy JSON                                                                                          | Policy definitions of the stable Chromium                                                                                                                                                                        |
| `brave/` `policies`                                                                                                                                                      | Brave managed policy JSON                                                                                             | Chromium's definitions and Brave's own, for the stable Brave                                                                                                                                                     |
| `jetbrains/goland/`, `jetbrains/idea/` `registry`, `advanced-settings`                                                                                                   | JetBrains registry keys and advanced settings, as a JSON object                                                       | The IDE's jars                                                                                                                                                                                                   |
| `jetbrains/goland/`, `jetbrains/idea/` `options`                                                                                                                         | The XML files under `options/` and `.idea/`, as `{file: {component: {option: value}}}`                                | The state classes, read by running the IDE                                                                                                                                                                       |
| `jetbrains/goland/`, `jetbrains/idea/` `idea-properties`                                                                                                                 | `idea.properties`, as a JSON object                                                                                   | `bin/idea.properties` and the JetBrains reference page                                                                                                                                                           |
| the same, `qodana`, `http-client-env`, `http-client-private-env`                                                                                                         | `qodana.yaml`, `http-client.env.json`                                                                                 | Schemas the IDE ships                                                                                                                                                                                            |
| `systemd/` `service`, `timer`, `path`, `socket`, `mount`, `resolved`, `journald`                                                                                         | Unit and daemon ini files, as `{Section: {Key: value}}`                                                               | systemd's gperf tables, parser source and manuals                                                                                                                                                                |
| `podman/quadlet/` `container`, `network`, `volume`, `image`, `build`, `pod`, `kube`, `artifact`                                                                          | Podman Quadlet files                                                                                                  | `quadlet.go`                                                                                                                                                                                                     |
| `sysctl/` `sysctl`                                                                                                                                                       | `sysctl.d` keys                                                                                                       | Keys, types and ranges from the kernel's `ctl_table` entries, descriptions from its docs                                                                                                                         |
| `openssh/` `sshd_config`, `ssh_config`                                                                                                                                   | Their keywords                                                                                                        | OpenSSH's parsers and manuals                                                                                                                                                                                    |
| `tmux/` `options`                                                                                                                                                        | `tmux.conf` options                                                                                                   | `options-table.c`                                                                                                                                                                                                |
| `git/` `config`                                                                                                                                                          | git config keys                                                                                                       | Types and values from git's C source, descriptions from its docs; [Delta](https://github.com/dandavison/delta)'s source                                                                                          |
| `readline/` `inputrc`                                                                                                                                                    | `inputrc` variables                                                                                                   | `bind.c` and the manual                                                                                                                                                                                          |
| `sanoid/` `sanoid`                                                                                                                                                       | `sanoid.conf`                                                                                                         | `sanoid.defaults.conf`                                                                                                                                                                                           |
| `kde/` `kwinrc`, `kdeglobals`, `dolphinrc`, `kscreenlockerrc`, `kwalletrc`, `plasma-localerc`, `kcminputrc`, `kded5rc`, `kglobalshortcutsrc`, `kicker-extra-favoritesrc` | KDE config files, groups nested                                                                                       | KConfigXT files, and the C++ that reads the rest                                                                                                                                                                 |
| `grafana/mimir/` `mimir`                                                                                                                                                 | Mimir YAML                                                                                                            | Its config descriptor                                                                                                                                                                                            |
| `ghostty/` `config`                                                                                                                                                      | `ghostty/config` keys and values                                                                                      | `Config.zig`                                                                                                                                                                                                     |
| `topgrade/` `topgrade`                                                                                                                                                   | `topgrade.toml`                                                                                                       | `config.rs` and `step.rs`                                                                                                                                                                                        |
| `podman/containers/` `containers`, `storage`                                                                                                                             | `containers.conf`, `storage.conf`                                                                                     | The annotated files upstream ships and its Go structs                                                                                                                                                            |
| `apple/profiles/` `mobileconfig`, `declaration`                                                                                                                          | Configuration profiles and declarative management, as JSON                                                            | [apple/device-management](https://github.com/apple/device-management)                                                                                                                                            |
| `apple/profiles/` `launchd`                                                                                                                                              | `launchd.plist`, as JSON                                                                                              | The launchd.plist(5) manual of open-source launchd                                                                                                                                                               |
| `apple/macos/` `defaults`                                                                                                                                                | macOS `defaults` domains, as `{domain: {key: value}}`                                                                 | [nix-darwin](https://github.com/nix-darwin/nix-darwin) and [Home Manager](https://github.com/nix-community/home-manager) options, [apple/device-management](https://github.com/apple/device-management) payloads |
| `firefox/` `prefs`, `policies`                                                                                                                                           | `user.js` prefs as a JSON object, `policies.json`                                                                     | `StaticPrefList.yaml`, `all.js`, `firefox.js`, `policies-schema.json`                                                                                                                                            |
| `neovim/` `options`                                                                                                                                                      | Neovim options (`vim.o`, `vim.opt`), as a JSON object                                                                 | `src/nvim/options.lua`                                                                                                                                                                                           |
| `kitty/` `config`                                                                                                                                                        | `kitty.conf` options                                                                                                  | `kitty/options/definition.py`                                                                                                                                                                                    |
| `rabbitmq/` `rabbitmq`                                                                                                                                                   | `rabbitmq.conf` keys, as a JSON object                                                                                | The server's cuttlefish schemas                                                                                                                                                                                  |
| `litellm/` `config`                                                                                                                                                      | LiteLLM proxy `config.yaml`                                                                                           | Its Python classes and signatures                                                                                                                                                                                |
| `clickhouse/` `server`, `users`                                                                                                                                          | `config.d` and `users.d`, as YAML or XML as JSON                                                                      | The settings tables and users parser                                                                                                                                                                             |
| `grafana/grafana/` `grafana`, `datasources`, `dashboards`                                                                                                                | `grafana.ini` as `{section: {key: value}}`, data source and dashboard provisioning                                    | `conf/defaults.ini`, provisioning structs and samples                                                                                                                                                            |
| `nats/server/` `server`                                                                                                                                                  | `nats-server.conf` as a JSON object                                                                                   | `server/opts.go`                                                                                                                                                                                                 |
| `postgres/` `postgresql`                                                                                                                                                 | `postgresql.conf` parameters, as a JSON object                                                                        | `guc_parameters.dat`, or `guc_tables.c` before 19                                                                                                                                                                |
| `postgres/` `pg_hba`, `pg_ident`                                                                                                                                         | `pg_hba.conf` and `pg_ident.conf`, as lists of records                                                                | `hba.c` and the client authentication chapter                                                                                                                                                                    |
| `postgres/` `pg_service`                                                                                                                                                 | `pg_service.conf`, as `{service: {parameter: value}}`                                                                 | `fe-connect.c` and the libpq chapter                                                                                                                                                                             |
| `pgbouncer/` `pgbouncer`                                                                                                                                                 | `pgbouncer.ini`, as `{section: {key: value}}`                                                                         | `src/main.c`, `src/loader.c` and `doc/config.md`                                                                                                                                                                 |
| `temporal/` `dynamicconfig`                                                                                                                                              | Temporal server dynamic config                                                                                        | `common/dynamicconfig/constants.go`                                                                                                                                                                              |
| `valkey/` `valkey`                                                                                                                                                       | `valkey.conf` directives, as a JSON object                                                                            | `src/config.c` and the annotated `valkey.conf`                                                                                                                                                                   |
| `freedesktop/` `desktop`, `mimeapps`, `basedir`, `user-dirs`, `icon-theme`, `sound-theme`                                                                                | `.desktop` files, `mimeapps.list`, XDG variables, `user-dirs.dirs`, theme indexes                                     | The freedesktop.org specifications                                                                                                                                                                               |
| `caddy/` `caddyfile`, `config`                                                                                                                                           | A Caddyfile as nested objects (below); Caddy's JSON config                                                            | Caddy's Go source: Caddyfile parsers, module IDs, `json:` and `caddy:` struct tags, doc comments                                                                                                                 |
| `systemd/` `network`, `netdev`, `link`, `nspawn`, `system`, `logind` and other daemon files                                                                              | networkd, nspawn and daemon ini files                                                                                 | systemd's parser tables, parser source and manuals                                                                                                                                                               |
| `1password/app/` `policies`, `settings`, `agent`, `environments`                                                                                                         | 1Password managed settings (MDM, ADMX), `settings.json`, the SSH agent's `agent.toml`, `.1password/environments.toml` | The ADMX template of each Windows release, the MDM article, the SSH agent page and [agent-hooks](https://github.com/1Password/agent-hooks)                                                                       |
| `1password/secrets-injector/`, `1password/scim-bridge/` `values`                                                                                                         | Helm values of the Secrets Injector and SCIM bridge charts                                                            | Each chart's `values.yaml`: comments and defaults                                                                                                                                                                |
| `1password/operator/` `onepassworditem`                                                                                                                                  | `OnePasswordItem` manifests                                                                                           | The operator's CRDs                                                                                                                                                                                              |

Each name is two files: `NAME.schema.json` with descriptions, and the smaller `NAME.lean.schema.json`, which only
validates. `metadata.json` records the version and source, and gives the URL of `versions.json`, which lists every published version
with the URL of its folder.

```text
https://raw.githubusercontent.com/diogonr/schemas/main/brave/policies.schema.json
```

Where most keys are dotted (VS Code, JetBrains, git, sysctl), `NAME.nested.schema.json` also describes them split into objects (`a.b.c` as `a` → `b` → `c`). Each value names its real key in `x-path`, and `_` holds the value of a key that is also a prefix of others. Keys with placeholders are not listed there, except git's aliases, diff drivers and Delta features; git's keys are listed in lower case too, as git reads them in any case.

For example, git has both `color.advice` and `color.advice.hint`. The flat and nested views of the same configuration are:

```json
{ "color.advice": true, "color.advice.hint": false }
```

```json
{ "color": { "advice": { "_": true, "hint": false } } }
```

and the nested schema says which key each value is (descriptions left out):

```json
{
  "color": {
    "type": "object",
    "properties": {
      "advice": {
        "type": "object",
        "properties": {
          "_": { "type": ["boolean", "string"], "x-path": "color.advice" },
          "hint": { "x-path": "color.advice.hint" }
        }
      }
    }
  }
}
```

The mapping is reversible through `x-path`, not through the object names:

- `x-path` is the key exactly as the flat schema has it, with no escaping. Escape it (`~` as `~0`, `/` as `~1`) only to
  build a JSON Pointer such as `#/properties/...`.
- Keys are split at every `.`, so an empty segment is a property named `""`.
- Where a key is also the prefix of others (`a` and `a.b`), its value is `_` inside `a`. If `a._` is a key too, the
  value moves to `__`, and so on: read `x-path`, not the name.
- Placeholders (`a.<name>.b`, described by `patternProperties`) have no fixed path, so only the flat schema has them.
  An object is closed in the nested view only where the flat schema is closed and has no patterns.

`metadata.json` follows [`metadata.schema.json`](metadata.schema.json): upstream version and source, the file format and
file names of each schema, the generator's commit and method, the SHA-256 of everything downloaded, and `coverage`,
which counts properties left untyped or without a description and objects that accept unknown keys. It does not list
upstream settings a generator skipped.

## Format files

A schema checks the JSON view of a file, not how that view is written back as the file, and SchemaStore's validator
refuses keywords it does not know. So `NAME.format.json`, beside the schema and listed in `metadata.json`, says per
key how repeated lines combine (`repeat`: `first-wins`, `last-wins`, `append`, `append-empty-resets`, `keyed-first-wins` or
`keyed-last-wins`), whether that rule was seen on the program itself or only read from its source (`x-source`: `observed` or
`source`), what separates an array's items written on one line (`join`), the blocks it may stand in (`scope`), what its value is (`x-value`: `path`, `unit`, `image` or
`command`) and where it is documented (`x-docs`). It follows [`format.schema.json`](format.schema.json). `openssh/sshd_config` has one, its rules shown by `sshd -T` of the release, built in a container, where it can show them and read from `servconf.c` where it cannot (`node test/oracle/sshd.ts` checks it against this machine's sshd), and so does each
systemd unit type, its rules shown by a running systemd where it can show them.

Some formats also have `NAME.format.examples.json`, listed in the same `metadata.json` and served beside the format
file at the same release URL. Each entry of its `examples` array contains an `input` in the schema's JSON view and
an `output` string with the exact native text a writer should emit, including line endings and empty assignments.
A writer can use these as fixtures, comparing its output for each input byte for byte. The examples are generated from the
OpenSSH, systemd and Quadlet oracle recordings of the release, for each directive with an observed rule and a
sample expressible in its JSON schema. Native output reuses the probes' lines; single-valued directives emit their
winning value. The checks validate inputs against the published schema and the directive names and scopes in the
format. The output is a configuration fragment; probes may require additional setup to run upstream. Source-only
rules and structure probes without JSON values (such as Match and Include) have no examples.

`node test/oracle/pg_hba.ts` checks `postgres/pg_hba` against the server itself: it puts many records into the
`pg_hba.conf` of a PostgreSQL in Docker and compares what `pg_hba_file_rules` rejects with what the schema does.

Quadlet formats cover container, volume, network, kube, pod, image and build units. They describe the unit's own
section and `[Quadlet]`. For sections passed through to systemd, see the service format. In a disposable Linux
container with Podman installed, `node test/oracle/quadlet.ts` prints the release and the rules shown by
`quadlet -dryrun`. Save that output, including its probe samples, in `generate/podman/repeat/VERSION.json`.
Other rules come from the lookup methods in `quadlet.go`. Only observed last-wins keys lose the array form.

The systemd unit types (`service`, `socket`, `mount`, …) have one too. An ini file's keys stand
under sections, which `scope` names. systemd's rules come from systemd itself:
[`generate/systemd/oracle.cjs`](generate/systemd/oracle.cjs) builds the release from its tag in a container, runs it as
PID 1, and reads what units that repeat each key hold with `systemctl show`. That needs Docker; what it saw is kept in
`generate/systemd/repeat/VERSION.json`, and a key it could not try (absent there) takes the rule the parser's C source
gives. `node test/oracle/systemd.ts` checks `systemd/` against the running release. In a unit type's schema, a key whose lines do not
add up (`last-wins`, `first-wins`) takes one value, not an array, where systemd showed that rule (`x-source` observed); a key
whose rule only the source reading gives keeps the array.

## Caddyfile view

`caddy/caddyfile` describes a Caddyfile as nested objects: `global` is the global options block, `(name)` a snippet,
`&(name)` a named route, and any other key a site address (or a comma list of them). In a block a key is a directive,
or `@name` for a named matcher. A value is `true` (no arguments), a string or number (one argument), a list of
arguments, or an object of subdirectives with the line's arguments under `args`; a directive given more than once is a
list of those. Blocks that hold directives (`handle`, `route`, `handle_path`, …) take directives again.

```json
{
  "global": { "email": "a@b.c" },
  "example.com": {
    "@api": { "path": "/api/*" },
    "encode": ["zstd", "gzip"],
    "reverse_proxy": { "args": ["@api", "localhost:9000"], "header_up": "Host {host}" }
  }
}
```

## Versions

Each upstream version has a tag, `APP/VERSION`, whose tree holds only that version's schemas. `main` holds the newest
stable one of each app. Tags cover the last 31 days of releases, pre-releases included (`metadata.json` says
`"prerelease": true`); an app with no release in that time gets its newest one.

```text
https://raw.githubusercontent.com/diogonr/schemas/brave/v1.101.65/policies.schema.json
```

One tag per upstream version. When the same version is generated differently, its tag moves to the new output, as a
child of the old commit: pin the commit URL from `versions.json` to keep the exact files. Every schema names its own release in `$id`, and
`changes.json` in a tag lists what was added, removed, deprecated or modified since the previous version, which changes
can reject a file that was valid before, and which files grew by more than a quarter. The comparison is approximate:
unions are read as the union of their branches.

[`index.json`](index.json) lists every file of every tag: application, version, platform, file scope,
variant, format, URL pinned to its commit, size and SHA-256. [`catalog.json`](catalog.json) follows the
[SchemaStore catalog](https://json.schemastore.org/schema-catalog.json) format, with file matches where an editor can
validate the file itself (JSON, JSONC, YAML, TOML). For other formats the schema describes a JSON view, set out in
[`lib/catalog.ts`](lib/catalog.ts) with the file names of each format.

## Generate

Every app is one command, `node generate/APP.cjs [VERSION]` (or `generate/APP.ts`, for the generators [declared](#generators) with `defineGenerator`), taking the latest stable version by default. Needs Node 26. Related apps share a vendor folder (`jetbrains/`, `grafana/`, `podman/`, `apple/`, `nats/`, `1password/`); there, use `VENDOR/APP`. Version tags keep the app's name (`idea/VERSION`).

```sh
npm ci --ignore-scripts
node generate/brave.cjs
npm test
uv run --with-requirements test/requirements.txt python test/check_schemas.py   # a second validator
npm run format                          # Biome: format and lint (npm run lint only checks)
node publish.ts build brave topgrade   # missing versions into dist/
node publish.ts tag                    # tag them; --push sends the tags
node publish.ts index                  # index.json and catalog.json from the tags
node publish.ts verify                 # download what the index and catalog name, and compare
```

| App                                   | Also needs                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `chromium`, `brave`, `apple/profiles` | `tar`                                                                                                                     |
| `vscode`                              | Xvfb on Linux (`xvfb-run -a`), or `VSCODE_BIN` set to an installed VS Code's executable                                   |
| `jetbrains/goland`, `jetbrains/idea`  | `tar` and over 1 GB of download, or `IDE_HOME` set to an installed IDE (`GoLand.app/Contents`)                            |
| `zed`                                 | An installed Zed (`ZED_BIN` if it is somewhere unusual), which ignores the version; without one, on Linux, `tar` and Xvfb |

`vscode` and `zed` open a window with a throwaway profile for a few seconds on macOS. A daily workflow publishes everything except `goland`, `idea` and `zed`, which download a whole IDE or editor: build those by naming them. `GITHUB_TOKEN` avoids GitHub's low anonymous rate limit.

### Generators

A generator in TypeScript declares only what is specific to its app with `defineGenerator`
([`lib/generator.ts`](lib/generator.ts)): its `versions`, the upstream `sources` to read, how to `convert` them, and
what a complete result has (`expect`: a key count, keys that must be there, the share described). The runner chooses the
versions (those published in the last 31 days, else the newest stable one), downloads and records the sources, checks
the result, and writes the release. Shared release lists are in [`lib/versions.ts`](lib/versions.ts). Node 26 runs the
TypeScript as it is, so only syntax it can strip is allowed (`erasableSyntaxOnly`); `npm run lint` also runs `tsc`.
Generators still written as `generate/APP.cjs` export `main(version, out)` and `recent(since)` and move over in turn.

[`lib/minimize.ts`](lib/minimize.ts) keeps the output small: one self-contained file, no indentation, repeated
subschemas shared, union branches that differ only in values merged, and registry bookkeeping dropped. A `$ref` with
sibling keys becomes `allOf`, so strict draft-07 validators read it as VS Code does.

## Strictness

The schemas follow [SchemaStore's authoring rules](https://github.com/SchemaStore/schemastore/blob/master/CONTRIBUTING.md):
a program upgraded without repinning its schema must not fail validation. Unknown keys are accepted, every list of
strings or numbers falls back to any value of its type, and `oneOf` is written as `anyOf`
([`lib/lenient.cjs`](lib/lenient.cjs)). What is left rejects wrong types, ranges and formats, not typos.

Each fallback branch this adds is written `{"type": "string", "$comment": "lenient"}` (or `"number"`), after the
listed values and never behind a `$ref`, in the full and the lean variant. It is a contract consumers rely on:
`$comment` with exactly the value `lenient` marks a branch upstream does not list, so a consumer that pins a release
can read the values beside it as the closed set. A branch of any type without that mark is upstream's own. No other
`$comment` in a published schema has that value. The output also
compiles under Ajv's strict mode once editor keywords and formats are declared ([`lib/strict.cjs`](lib/strict.cjs)).

## Limits

- **nats**: the server keys have no descriptions, and `$VARIABLE` values in non-string fields are rejected.
- **temporal**: settings declared outside `constants.go` are accepted but not described.
- **macos**: Apple has no list of `defaults` keys. These are the ones nix-darwin, Home Manager, Apple's profile payloads and ProfileManifests declare; other keys are allowed but not described.
- **firefox**: conditional and build-dependent defaults are left out. Ajv needs a larger stack (`node --stack-size=30000`) to compile `prefs`.
- **apple**: launchd's source stops at launchd-842, so keys added by later macOS releases (such as `AssociatedBundleIdentifiers`) are allowed but not described.
- **VS Code**: bundled extensions only. Formatter and theme settings complete the built-in names and accept any other.
  A local export on macOS records macOS settings.
- **Zed**: language server options are open objects, since each comes from an installed server. Font and theme names
  accept any text.
- **Chromium, Brave**: desktop policies only, not ChromeOS or mobile.
- **Ghostty**: options with their own parser accept any scalar.
- **JetBrains**: the IDE stores registry and advanced settings as XML, so those two schemas describe a JSON view of
  them. Enum settings give only their default. Options of `.idea/*.xml`, inspections and `.editorconfig` `ij_*` keys
  are not covered.
- **ini, sysctl, ssh and tmux files** are not JSON: their schemas describe a JSON view of them.
- **systemd**: booleans, enum choices and number ranges come from the parsers' C source and systemd's own table of parser types, and a value is narrowed only where every use of it is understood. Time spans, sizes, lists, paths and other keys take text, a number or a boolean. Numbers written in hexadecimal are not accepted where a key is an integer.
- **quadlet**: a type is narrowed only where the parser makes it certain; every other key takes text, a number or a boolean.
- **sysctl**: only the networking documents state types. **git**: most keys are untyped. Both allow unknown keys.
- **openssh**: `Host` and `Match` blocks cannot be expressed.
- **kde**: only what `.kcfg` files declare, plus a short list of keys that C++ reads by hand, so colour sections of `kdeglobals` are missing.
- **caddy**: keys are matched in their exact case, though Go also takes other cases.
  Types from outside the repository, such as acmez's `acme.EAB`, are left open. `caddyfile` types the names of
  directives, global options, matchers and subdirectives, not their arguments.
- **mimir**: hidden settings are not in the descriptor, so they are not described.
- **1password**: 1Password documents no key of `settings.json`. `settings` names the managed-setting keys, assumed to be
  the same there, types only their switches and numbers, and leaves every other key and value open. `browsers.extension.enabled`
  and `developers.experience.enabled` are listed untyped, as undocumented. The CLI's `op/config` and shell plugin files
  are undocumented and not covered.
- **1Password Helm charts**: values are typed from their defaults, objects stay open, and Kubernetes pass-through values
  (resources, security contexts, labels, …) are typed only as objects or lists. The Connect chart publishes its own
  `values.schema.json` and is left out.
- **containers**: keys come from upstream's example files and the Go structs that decode them; unknown keys are allowed.

## Schemas published elsewhere

[mise](https://mise.jdx.dev/schema/mise.json), [fnox](https://fnox.jdx.dev/schema.json),
[Starship](https://starship.rs/config-schema.json), [OpenCode](https://opencode.ai/config.json),
[Docker daemon](https://www.schemastore.org/dockerd.json), [BlueBuild](https://schema.blue-build.org/recipe-v1.json),
[Authelia](https://www.authelia.com/latest/json-schema/configuration.json),
[JetStream streams and consumers](https://github.com/nats-io/jsm.go/tree/main/schemas/jetstream/api/v1),
[TeamCity](https://github.com/JetBrains/teamcity-cli/tree/main/schemas).

## Attribution and license

Not affiliated with any of these projects. The code here is MIT (see [LICENSE](LICENSE)). The generated schemas derive
from their upstreams, documentation text included, and keep those licenses: VS Code (MIT), Zed (GPL-3.0 and
Apache-2.0), Chromium (BSD-3-Clause), Brave (MPL-2.0), Ghostty (MIT), topgrade (GPL-3.0), containers (Apache-2.0). JetBrains
schemas come from the IDE distributions, which are not all open source.
systemd (LGPL-2.1+), Podman
(Apache-2.0), Linux and git (GPL-2.0), Delta (MIT), OpenSSH (BSD), tmux (ISC), readline and sanoid (GPL-3.0), KDE (GPL/LGPL) and
Mimir (AGPL-3.0) apply to theirs. Check them before publishing generated files.

`apple/profiles/` comes from apple/device-management (MIT, `apple/profiles/UPSTREAM-LICENSE.txt`) and the Apache-2.0 launchd manual.

`apple/macos/` comes from nix-darwin, Home Manager and apple/device-management (all MIT), plus domain, key and type names from ProfileManifests, which states no license, `firefox/` from Firefox (MPL-2.0), `kitty/` from kitty (GPL-3.0), each with the license beside it; `neovim/` from Neovim (Apache-2.0) and `rabbitmq/` from RabbitMQ (MPL-2.0).

`nats/server/` comes from nats-server (Apache-2.0), `postgres/` from PostgreSQL, `pgbouncer/` from PgBouncer (ISC), `temporal/` from Temporal (MIT), `valkey/` from Valkey (BSD-3-Clause), `freedesktop/` from the freedesktop.org specifications.

`caddy/` comes from Caddy (Apache-2.0, with the license beside it). `1password/` comes from 1Password's documentation and ADMX template, which state no license, and agent-hooks (MIT); its charts and operator are MIT, with the license beside them. `litellm/` comes from LiteLLM (MIT), `clickhouse/` from ClickHouse (Apache-2.0), `grafana/grafana/` from Grafana (AGPL-3.0, with the license beside it).
