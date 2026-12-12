# Configuration schemas

### AI GENERATED CODE

Unofficial JSON Schemas for applications that publish none you can download.

| Schemas in | Describe | Generated from |
| --- | --- | --- |
| `vscode/schemas` `user`, `workspace`, `profile`, `machine` | VS Code `settings.json`; `user` also covers default settings, `workspace` also folder ones | The settings registry of a clean stable VS Code |
| `zed/schemas` `settings`, `project-settings`, `keymap`, `tasks`, `debug` | `~/.config/zed/*.json`, `.zed/settings.json` | What the installed Zed gives its JSON language server |
| `chromium/schemas` `policies` | Chromium managed policy JSON | Policy definitions of the stable Chromium |
| `brave/schemas` `policies` | Brave managed policy JSON | Chromium's definitions and Brave's own, for the stable Brave |
| `goland/schemas`, `idea/schemas` `registry`, `advanced-settings` | JetBrains registry keys and advanced settings, as a JSON object | The IDE's jars |
| the same, `qodana`, `http-client-env`, `http-client-private-env` | `qodana.yaml`, `http-client.env.json` | Schemas the IDE ships |
| `ghostty/schemas` `config` | `ghostty/config` keys and values | `Config.zig` |
| `topgrade/schemas` `topgrade` | `topgrade.toml` | `config.rs` and `step.rs` |
| `containers/schemas` `containers`, `storage` | `containers.conf`, `storage.conf` | The annotated files upstream ships |

Each name is two files: `NAME.schema.json` with descriptions, and the smaller `NAME.lean.schema.json`, which only
validates. `metadata.json` records the version and source.

```text
https://raw.githubusercontent.com/OWNER/REPOSITORY/main/brave/schemas/policies.schema.json
```

## Versions

Each upstream version has a tag, `APP/VERSION`, whose tree holds only that version's schemas. `main` holds the newest
stable one of each app. Tags cover the last 31 days of releases, pre-releases included (`metadata.json` says
`"prerelease": true`); an app with no release in that time gets its newest one.

```text
https://raw.githubusercontent.com/OWNER/REPOSITORY/brave/v1.101.65/policies.schema.json
```

## Generate

Every app is one command, `node APP/generate.cjs [VERSION]`, taking the latest stable version by default. Needs Node 26.

```sh
npm ci --ignore-scripts
node brave/generate.cjs
npm test
node publish.cjs build brave topgrade   # missing versions into dist/
node publish.cjs tag                    # tag them; --push sends the tags
```

| App | Also needs |
| --- | --- |
| `chromium`, `brave` | `tar` and [mikefarah's `yq`](https://github.com/mikefarah/yq) |
| `vscode` | Xvfb on Linux (`xvfb-run -a`), or `VSCODE_BIN` set to an installed VS Code's executable |
| `goland`, `idea` | `tar` and over 1 GB of download, or `IDE_HOME` set to an installed IDE (`GoLand.app/Contents`) |
| `zed` | An installed Zed on a desktop (`ZED_BIN` if it is somewhere unusual); takes no version |

`vscode` and `zed` open a window with a throwaway profile for a few seconds on macOS. A daily workflow publishes
everything except Zed. `GITHUB_TOKEN` avoids GitHub's low anonymous rate limit.

[`lib/minimize.cjs`](lib/minimize.cjs) keeps the output small: one self-contained file, no indentation, repeated
subschemas shared, union branches that differ only in values merged, and registry bookkeeping dropped. A `$ref` with
sibling keys becomes `allOf`, so strict draft-07 validators read it as VS Code does.

## Limits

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
- **containers**: types come from the example values, and unknown keys are allowed.

## Schemas published elsewhere

[mise](https://mise.jdx.dev/schema/mise.json), [fnox](https://fnox.jdx.dev/schema.json),
[Starship](https://starship.rs/config-schema.json), [OpenCode](https://opencode.ai/config.json),
[Docker daemon](https://www.schemastore.org/dockerd.json), [BlueBuild](https://schema.blue-build.org/recipe-v1.json),
[Authelia](https://www.authelia.com/schemas/latest/json-schema/configuration.json).

## Multi-platform VS Code, Zed and Standard Schema exports

The `schemas/` tree, with its own workflows.

Unofficial, versioned JSON Schema exports of Visual Studio Code and Zed. Consumers need neither editor installed. The exporters temporarily run pinned official stable builds in CI with isolated profiles and no separately installed extensions. The repository name and existing VS Code URLs are unchanged.

### VS Code schema URLs

Every successful export publishes six settings scopes for each native desktop platform.

Base URL: `https://raw.githubusercontent.com/diogonr/vscode-settings-schema/main/schemas/`

| Scope | Rolling path (Linux example) |
| --- | --- |
| User | `latest/linux/user.schema.json` |
| Workspace | `latest/linux/workspace.schema.json` |
| Folder | `latest/linux/folder.schema.json` |
| Default | `latest/linux/default.schema.json` |
| Profile | `latest/linux/profile.schema.json` |
| Machine | `latest/linux/machine.schema.json` |

Replace `linux` with `macos` or `windows` for the native variants. The matrix runs Linux x64, macOS arm64, and Windows x64; these are OS variants, not every architecture.

- [Latest Linux folder schema](https://raw.githubusercontent.com/diogonr/vscode-settings-schema/main/schemas/latest/linux/folder.schema.json)
- [Latest macOS folder schema](https://raw.githubusercontent.com/diogonr/vscode-settings-schema/main/schemas/latest/macos/folder.schema.json)
- [Latest Windows folder schema](https://raw.githubusercontent.com/diogonr/vscode-settings-schema/main/schemas/latest/windows/folder.schema.json)
- [Version catalog](https://raw.githubusercontent.com/diogonr/vscode-settings-schema/main/schemas/index.json)

To pin a release, replace `latest` with `versions/VERSION`, e.g. `versions/1.150.0/macos/folder.schema.json`. Unqualified paths such as `latest/folder.schema.json` are copies of Linux for backward compatibility. Each platform directory contains metadata, the schemas, internal dependencies and an upstream license notice. URLs are available only after successful publication.

```json
{
  "$schema": "https://raw.githubusercontent.com/diogonr/vscode-settings-schema/main/schemas/latest/macos/folder.schema.json",
  "editor.formatOnSave": true
}
```

For external validation use the schema URL directly rather than adding `$schema` to actual settings if your validator rejects it as an unknown setting. Choose a JSONC-aware parser or strip comments and trailing commas before standard JSON validation.

### Strict VS Code variants

Replace `folder.schema.json` (or any of the six scope filenames) with `folder.strict.schema.json` for a derived strict variant. These require an object at the root and reject unknown top-level settings, while allowing a string-valued `$schema` and preserving language override patterns. They are not recursively strict: extension maps and nested free-form settings retain their upstream behavior. Dynamic enums (such as available terminal profiles) remain runner-specific in both forms. Original native schemas remain unchanged. Versioned strict variants derive from the first-published native schemas.

### Zed schema URLs

Zed has separate user and project settings schemas. The first export runs on Linux x64 and uses Zed's built-in `zed://schemas/settings` and `zed://schemas/project_settings` views. It is not a reconstruction from defaults.

| Scope | Rolling path |
| --- | --- |
| User settings | `zed/latest/settings.schema.json` |
| Project settings | `zed/latest/project.schema.json` |
| Metadata | `zed/latest/metadata.json` |
| Version catalog | `zed/index.json` |

Use the same base URL above. For a pinned release, replace `zed/latest` with `zed/versions/VERSION`, e.g. `zed/versions/1.32.0/project.schema.json`. These URLs become available only after successful publication.

Zed's runtime LSP-specific initialization and settings payloads can reference schemas provided dynamically by language servers. The portable export removes only those specific internal references, leaving their payloads unvalidated and recording the exact omitted references in metadata and schema comments. Other unexpected internal references cause the export to fail. Fonts, themes, languages and other dynamic enumerations reflect the clean Linux runner and bundled resources. Separate macOS and Windows Zed variants, keymaps and tasks are not published yet.

```sh
gh workflow run publish-zed.yml -f version=1.32.0
```

Omit the version to export the current stable release. Zed releases are checked independently every day; versioned snapshots are preserved and backfills do not replace latest. The release archive is verified against the SHA-256 digest published by GitHub before execution.

### Standard Schema / Standard JSON Schema (JavaScript and TypeScript)

The static JSON files above remain the canonical editor exports. [Standard Schema](https://standardschema.dev/) is a JavaScript interface, not a JSON file format. The public [ES module](https://raw.githubusercontent.com/diogonr/vscode-settings-schema/main/standard/index.mjs) and its [TypeScript declarations](https://raw.githubusercontent.com/diogonr/vscode-settings-schema/main/standard/index.d.mts) expose both V1 interfaces. No npm registry package is published yet.

For Node.js 20+ (ES modules), download the adapter into your project:

~~~sh
curl -fsSL https://raw.githubusercontent.com/diogonr/vscode-settings-schema/main/standard/index.mjs -o editor-schemas.mjs
curl -fsSL https://raw.githubusercontent.com/diogonr/vscode-settings-schema/main/standard/index.d.mts -o editor-schemas.d.mts
npm install ajv
~~~

~~~js
import { loadStandardSchema, loadStandardJSONSchema } from "./editor-schemas.mjs";

const vscode = await loadStandardSchema({
  editor: "vscode",
  platform: "macos",
  scope: "folder",
  version: "latest",
  strict: true,
});

console.log(vscode["~standard"].validate({ "editor.formatOnSave": true }));
console.log(vscode["~standard"].jsonSchema.input({ target: "draft-07" }));

const zed = await loadStandardJSONSchema({
  editor: "zed",
  scope: "project",
  version: "1.32.0",
});
const schema = zed["~standard"].jsonSchema.output({ target: "draft-2019-09" });
~~~

Use `loadStandardJSONSchema` if you only need schema conversion: it has no runtime dependencies. Use `loadStandardSchema` for both interfaces: the default compiler is Ajv 8, loaded only when validation is requested. You may instead provide `{ compile: (schema, target) => validator }` with a synchronous boolean-returning validator and optional Ajv-style errors. Loading is asynchronous; conversion and validation of the loaded object are synchronous. Validation does not coerce values or apply defaults. The default compiler ignores unknown editor-specific keywords and treats formats as annotations. It disables its metaschema precheck to accommodate known upstream deviations, uses legacy ECMAScript regex mode for VS Code, and expresses empty dynamic enums as false constraints only in the validation copy. Compilation errors still propagate.

The adapter bundles sibling JSON documents on load, preserving local pointer targets and cycles, and refuses mixed dialects, unsupported resource identities during relocation, and missing references. It leaves absolute HTTP(S) references unchanged (not fetched automatically). Zed's current schemas are already standalone. Only the source dialect is exposed (VS Code draft-07, Zed 2019-09); requesting a different target throws rather than relabeling the schema. Input and output have the same schema because validation does not transform values. The TypeScript interface declares unknown input/output, not invented static types for thousands of settings.

An optional `{ fold: true }` compacts simple primitive const/enum alternatives after bundling. It is conservative: overlapping oneOf alternatives and potentially referenced alternative positions are not moved. Object discriminators and annotated alternatives are left unchanged. This is a separate representation, not a change to the original schema. It does not promise a specific size reduction.

### Validation

Before publication, both exporters parse every declared schema and check local and cross-file JSON references. The Python `jsonschema` validator tests representative valid and invalid settings, and reports upstream metaschema compatibility warnings. VS Code additionally tests the strict root behavior. HTTP references are reported, not fetched as part of graph validation. After publication the workflows smoke-test public raw HTTPS URLs. This is not exhaustive validation of every possible setting or external dependency.

### Publishing VS Code

The daily GitHub Actions workflow queries Microsoft's released stable versions endpoint. If the latest release is already available for all three platforms, scheduled runs skip generation. The generation jobs run native VS Code instances with isolated profiles and no separately installed extensions. They extract the six internal settings schemas using `vscode.workspace.fs.readFile`, wait for the full schema set to stabilize, and recursively rewrite internal references into relative file references. The publishing job runs only after every platform succeeds.

The first successful snapshot of each observed version and platform is preserved. Manual and source-change runs can regenerate the rolling URLs. Historical versions can be exported on demand without replacing `latest`:

```sh
gh workflow run publish.yml -f version=1.150.0
gh run watch
```

Omit the version to export the current stable release. Older versions must still be listed in Microsoft's stable release API and run on the chosen operating systems. There is no automatic full-history backfill; daily schedules may skip intermediate releases. A commit SHA in a raw URL provides Git-level immutability. GitHub may disable scheduled workflows on inactive public repositories.

### Development

```sh
node --test test/*.test.cjs
python -m unittest discover -s test -p 'test_*.py'
python scripts/export.py VERSION
python -m pip install jsonschema==4.25.1
python scripts/validate_schemas.py dist --editor vscode --strict --smoke
```

Use a real stable version in place of VERSION. Requires Python 3, curl, native desktop runtime libraries, and on Linux tar, Xvfb and a correctly configured Chromium sandbox helper. macOS uses ditto to unpack the official archive. Remove dist/ before exporting again. The exporter writes dist/ and verifies the native platform and version.

The extraction API is internal to VS Code, even though it is accessed using the public filesystem API. If it changes, the job is designed to fail rather than publish a missing or incomplete export.

### Scope and compatibility

The published schemas cover native desktop stable releases and bundled extensions. They do not include arbitrary marketplace extensions, Insiders, VSCodium or remote/web-specific settings registries. Native unknown-setting behavior follows VS Code; use the optional strict roots for top-level validation. VS Code adds nonstandard JSON Schema keywords and may have validation semantics that general-purpose validators do not reproduce. The exporter defaults to draft-07 if upstream does not specify a dialect; HTTP dependencies remain external.

Potential future improvements: Insiders, VSCodium, Zed platform variants, optional extension-specific bundles and SchemaStore catalog submission.

### Upstream attribution and license

Not affiliated with Microsoft, Visual Studio Code, or Zed Industries. The original exporter code is offered under MIT (see LICENSE). The generated schemas derive from Visual Studio Code and its bundled extensions; the workflow copies the source repository license for the selected release into each snapshot. Microsoft and other upstream contributors retain their respective copyrights. Review bundled extension license notices and any additional applicable redistribution terms before publishing derived files; this project's license does not relicense third-party material.

Zed schema descriptions and structures are derived from Zed's upstream GPL-licensed settings code. The Zed output carries the upstream GPL license and exact source version in metadata; this project's MIT license applies only to original exporter code, not upstream material.

- [Zed source](https://github.com/zed-industries/zed)
- [VS Code source](https://github.com/microsoft/vscode)
- [VS Code JSON client](https://github.com/microsoft/vscode/blob/main/extensions/json-language-features/client/src/jsonClient.ts)
- [VS Code configuration registry](https://github.com/microsoft/vscode/blob/main/src/vs/platform/configuration/common/configurationRegistry.ts)

## Attribution and license

Not affiliated with any of these projects. The code here is MIT (see [LICENSE](LICENSE)). The generated schemas derive
from their upstreams, documentation text included, and keep those licenses: VS Code (MIT), Zed (GPL-3.0 and
Apache-2.0), Chromium (BSD-3-Clause), Brave (MPL-2.0), Ghostty (MIT), topgrade (GPL-3.0), containers (Apache-2.0). JetBrains
schemas come from the IDE distributions, which are not all open source.
Check them before publishing generated files.
