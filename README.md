# Configuration schemas

### AI GENERATED CODE

Unofficial JSON Schemas for applications that publish none you can download.

| Schemas in | Describe | Generated from |
| --- | --- | --- |
| `vscode/schemas` `user`, `workspace`, `profile`, `machine` | VS Code `settings.json`; `user` also covers default settings, `workspace` also folder ones | The settings registry of a clean stable VS Code |
| `zed/schemas` `settings`, `project-settings`, `keymap`, `tasks`, `debug` | `~/.config/zed/*.json`, `.zed/settings.json` | What the installed Zed gives its JSON language server |
| `chromium/schemas` `policies` | Chromium managed policy JSON | Policy definitions of the stable Chromium |
| `brave/schemas` `policies` | Brave managed policy JSON | Chromium's definitions and Brave's own, for the stable Brave |
| `jetbrains/goland/schemas`, `jetbrains/idea/schemas` `registry`, `advanced-settings` | JetBrains registry keys and advanced settings, as a JSON object | The IDE's jars |
| `jetbrains/goland/schemas`, `jetbrains/idea/schemas` `options` | The XML files under `options/` and `.idea/`, as `{file: {component: {option: value}}}` | The state classes, read by running the IDE |
| `jetbrains/goland/schemas`, `jetbrains/idea/schemas` `idea-properties` | `idea.properties`, as a JSON object | `bin/idea.properties` and the JetBrains reference page |
| the same, `qodana`, `http-client-env`, `http-client-private-env` | `qodana.yaml`, `http-client.env.json` | Schemas the IDE ships |
| `systemd/schemas` `service`, `timer`, `path`, `socket`, `mount`, `resolved`, `journald` | Unit and daemon ini files, as `{Section: {Key: value}}` | systemd's gperf tables and manuals |
| `podman/quadlet/schemas` `container`, `network`, `volume`, `image`, `build`, `pod`, `kube`, `artifact` | Podman Quadlet files | `quadlet.go` |
| `sysctl/schemas` `sysctl` | `sysctl.d` keys | Linux documentation |
| `openssh/schemas` `sshd_config`, `ssh_config` | Their keywords | OpenSSH's parsers and manuals |
| `tmux/schemas` `options` | `tmux.conf` options | `options-table.c` |
| `git/schemas` `config` | git config keys | git's documentation |
| `readline/schemas` `inputrc` | `inputrc` variables | `bind.c` and the manual |
| `sanoid/schemas` `sanoid` | `sanoid.conf` | `sanoid.defaults.conf` |
| `kde/schemas` `kwinrc`, `kdeglobals`, `dolphinrc`, `kscreenlockerrc`, `kwalletrc` | KDE config files | KConfigXT files |
| `grafana/mimir/schemas` `mimir` | Mimir YAML | Its config descriptor |
| `ghostty/schemas` `config` | `ghostty/config` keys and values | `Config.zig` |
| `topgrade/schemas` `topgrade` | `topgrade.toml` | `config.rs` and `step.rs` |
| `podman/containers/schemas` `containers`, `storage` | `containers.conf`, `storage.conf` | The annotated files upstream ships |
| `apple/profiles/schemas` `mobileconfig`, `declaration` | Configuration profiles and declarative management, as JSON | [apple/device-management](https://github.com/apple/device-management) |
| `apple/profiles/schemas` `launchd` | `launchd.plist`, as JSON | The launchd.plist(5) manual of open-source launchd |
| `apple/macos/schemas` `defaults` | macOS `defaults` domains, as `{domain: {key: value}}` | [nix-darwin](https://github.com/nix-darwin/nix-darwin) and [Home Manager](https://github.com/nix-community/home-manager) options, [apple/device-management](https://github.com/apple/device-management) payloads |
| `firefox/schemas` `prefs`, `policies` | `user.js` prefs as a JSON object, `policies.json` | `StaticPrefList.yaml`, `all.js`, `firefox.js`, `policies-schema.json` |
| `neovim/schemas` `options` | Neovim options (`vim.o`, `vim.opt`), as a JSON object | `src/nvim/options.lua` |
| `kitty/schemas` `config` | `kitty.conf` options | `kitty/options/definition.py` |
| `rabbitmq/schemas` `rabbitmq` | `rabbitmq.conf` keys, as a JSON object | The server's cuttlefish schemas |
| `litellm/schemas` `config` | LiteLLM proxy `config.yaml` | Its Python classes and signatures |
| `clickhouse/schemas` `server`, `users` | `config.d` and `users.d`, as YAML or XML as JSON | The settings tables and users parser |
| `grafana/grafana/schemas` `grafana`, `datasources`, `dashboards` | `grafana.ini` as `{section: {key: value}}`, data source and dashboard provisioning | `conf/defaults.ini`, provisioning structs and samples |
| `nats/server/schemas` `server` | `nats-server.conf` as a JSON object | `server/opts.go` |
| `nats/jetstream/schemas` `stream`, `consumer` | JetStream stream and consumer configs | [jsm.go](https://github.com/nats-io/jsm.go)'s schemas |
| `postgres/schemas` `postgresql` | `postgresql.conf` parameters, as a JSON object | `guc_parameters.dat`, or `guc_tables.c` before 19 |
| `temporal/schemas` `dynamicconfig` | Temporal server dynamic config | `common/dynamicconfig/constants.go` |
| `valkey/schemas` `valkey` | `valkey.conf` directives, as a JSON object | `src/config.c` and the annotated `valkey.conf` |
| `freedesktop/schemas` `desktop`, `mimeapps`, `basedir`, `user-dirs`, `icon-theme`, `sound-theme` | `.desktop` files, `mimeapps.list`, XDG variables, `user-dirs.dirs`, theme indexes | The freedesktop.org specifications |
| `systemd/schemas` `network`, `netdev`, `link`, `nspawn`, `system`, `logind` and other daemon files | networkd, nspawn and daemon ini files | systemd's parser tables and manuals |

Each name is two files: `NAME.schema.json` with descriptions, and the smaller `NAME.lean.schema.json`, which only
validates. `metadata.json` records the version and source.

```text
https://raw.githubusercontent.com/diogonr/schema/main/brave/schemas/policies.schema.json
```

Where most keys are dotted (VS Code, JetBrains, git, sysctl), `NAME.nested.schema.json` also describes them split into objects (`a.b.c` as `a` → `b` → `c`). Each value names its real key in `x-path`, and `_` holds the value of a key that is also a prefix of others. Keys with placeholders are not listed there.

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
  "color": { "type": "object", "properties": {
    "advice": { "type": "object", "properties": {
      "_": { "type": ["boolean", "string"], "x-path": "color.advice" },
      "hint": { "x-path": "color.advice.hint" }
    } }
  } }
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

## Versions

Each upstream version has a tag, `APP/VERSION`, whose tree holds only that version's schemas. `main` holds the newest
stable one of each app. Tags cover the last 31 days of releases, pre-releases included (`metadata.json` says
`"prerelease": true`); an app with no release in that time gets its newest one.

```text
https://raw.githubusercontent.com/diogonr/schema/brave/v1.101.65/policies.schema.json
```

A tag is never moved. When the same upstream version is generated differently, the new output is tagged
`APP/VERSION-r2`, then `-r3`, and the earlier tags stay. Every schema names its own release in `$id`, and
`changes.json` in a tag lists what was added, removed, deprecated or modified since the previous version, which changes
can reject a file that was valid before, and which files grew by more than a quarter. The comparison is approximate:
unions are read as the union of their branches.

[`index.json`](index.json) lists every file of every tag: application, version, revision, platform, file scope,
variant, format, URL pinned to the tag's commit, size and SHA-256. [`catalog.json`](catalog.json) follows the
[SchemaStore catalog](https://json.schemastore.org/schema-catalog.json) format, with file matches where an editor can
validate the file itself (JSON, JSONC, YAML, TOML). For other formats the schema describes a JSON view, set out in
[`lib/catalog.cjs`](lib/catalog.cjs) with the file names of each format.

## Generate

Every app is one command, `node APP/generate.cjs [VERSION]`, taking the latest stable version by default. Needs Node 26. Related apps share a vendor folder (`jetbrains/`, `grafana/`, `podman/`, `apple/`, `nats/`); there, use `VENDOR/APP`. Version tags keep the app's name (`idea/VERSION`).

```sh
npm ci --ignore-scripts
node brave/generate.cjs
npm test
node publish.cjs build brave topgrade   # missing versions into dist/
node publish.cjs tag                    # tag them; --push sends the tags
node publish.cjs index                  # index.json and catalog.json from the tags
node publish.cjs verify                 # download what the index and catalog name, and compare
```

| App | Also needs |
| --- | --- |
| `chromium`, `brave` | `tar` and [mikefarah's `yq`](https://github.com/mikefarah/yq) |
| `apple/profiles` | `tar` and `yq` |
| `vscode` | Xvfb on Linux (`xvfb-run -a`), or `VSCODE_BIN` set to an installed VS Code's executable |
| `jetbrains/goland`, `jetbrains/idea` | `tar` and over 1 GB of download, or `IDE_HOME` set to an installed IDE (`GoLand.app/Contents`) |
| `zed` | An installed Zed (`ZED_BIN` if it is somewhere unusual), which ignores the version; without one, on Linux, `tar` and Xvfb |

`vscode` and `zed` open a window with a throwaway profile for a few seconds on macOS. A daily workflow publishes everything. `GITHUB_TOKEN` avoids GitHub's low anonymous rate limit.

[`lib/minimize.cjs`](lib/minimize.cjs) keeps the output small: one self-contained file, no indentation, repeated
subschemas shared, union branches that differ only in values merged, and registry bookkeeping dropped. A `$ref` with
sibling keys becomes `allOf`, so strict draft-07 validators read it as VS Code does.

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
- **Chromium, Brave**: desktop policies only, not ChromeOS or mobile. Unknown keys are rejected.
- **Ghostty**: options with their own parser accept any scalar.
- **topgrade** follows its parser, so it rejects unknown keys.
- **JetBrains**: the IDE stores registry and advanced settings as XML, so those two schemas describe a JSON view of
  them. Enum settings give only their default. Options of `.idea/*.xml`, inspections and `.editorconfig` `ij_*` keys
  are not covered.
- **ini, sysctl, ssh and tmux files** are not JSON: their schemas describe a JSON view of them.
- **systemd, quadlet**: a type is narrowed only where the parser makes it certain; every other key takes text, a number or a boolean.
- **sysctl**: only the networking documents state types. **git**: most keys are untyped. Both allow unknown keys.
- **openssh**: `Host` and `Match` blocks cannot be expressed.
- **kde**: only what `.kcfg` files declare, so colour sections of `kdeglobals` are missing.
- **mimir**: hidden settings are not in the descriptor, so they are rejected.
- **containers**: types come from the example values, and unknown keys are allowed.

## Schemas published elsewhere

[mise](https://mise.jdx.dev/schema/mise.json), [fnox](https://fnox.jdx.dev/schema.json),
[Starship](https://starship.rs/config-schema.json), [OpenCode](https://opencode.ai/config.json),
[Docker daemon](https://www.schemastore.org/dockerd.json), [BlueBuild](https://schema.blue-build.org/recipe-v1.json),
[Authelia](https://www.authelia.com/schemas/latest/json-schema/configuration.json).

## Standard Schema (JavaScript and TypeScript)

[`standard/index.mjs`](standard/index.mjs), with [declarations](standard/index.d.mts), loads any schema here through the
[Standard Schema](https://standardschema.dev/) interfaces. It has no dependencies; validation needs `ajv`. It is not on
npm, so copy the two files into your project.

```js
import { loadStandardSchema } from "./index.mjs";

const zed = await loadStandardSchema({ editor: "zed", scope: "keymap" }); // also version: "1.32.0", lean: true
const result = zed["~standard"].validate([]);
```

## Attribution and license

Not affiliated with any of these projects. The code here is MIT (see [LICENSE](LICENSE)). The generated schemas derive
from their upstreams, documentation text included, and keep those licenses: VS Code (MIT), Zed (GPL-3.0 and
Apache-2.0), Chromium (BSD-3-Clause), Brave (MPL-2.0), Ghostty (MIT), topgrade (GPL-3.0), containers (Apache-2.0). JetBrains
schemas come from the IDE distributions, which are not all open source.
systemd (LGPL-2.1+), Podman
(Apache-2.0), Linux and git (GPL-2.0), OpenSSH (BSD), tmux (ISC), readline and sanoid (GPL-3.0), KDE (GPL/LGPL) and
Mimir (AGPL-3.0) apply to theirs. Check them before publishing generated files.

`apple/profiles/schemas` comes from apple/device-management (MIT, `apple/profiles/schemas/UPSTREAM-LICENSE.txt`) and the Apache-2.0 launchd manual.

`apple/macos/schemas` comes from nix-darwin, Home Manager and apple/device-management (all MIT), plus domain, key and type names from ProfileManifests, which states no license, `firefox/schemas` from Firefox (MPL-2.0), `kitty/schemas` from kitty (GPL-3.0), each with the license beside it; `neovim/schemas` from Neovim (Apache-2.0) and `rabbitmq/schemas` from RabbitMQ (MPL-2.0).

`nats/server/schemas` comes from nats-server and `nats/jetstream/schemas` from jsm.go (Apache-2.0), `postgres/schemas` from PostgreSQL, `temporal/schemas` from Temporal (MIT), `valkey/schemas` from Valkey (BSD-3-Clause), `freedesktop/schemas` from the freedesktop.org specifications.

`litellm/schemas` comes from LiteLLM (MIT), `clickhouse/schemas` from ClickHouse (Apache-2.0), `grafana/grafana/schemas` from Grafana (AGPL-3.0, with the license beside it).
