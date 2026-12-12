# VS Code Settings Schema

### AI GENERATED CODE

Unofficial, versioned JSON Schema exports of Visual Studio Code's settings registry. Consumers need no VS Code installation. The exporter temporarily runs the official stable desktop builds in CI, with a clean profile and no separately installed extensions.

## Schema URLs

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

## Publishing

The daily GitHub Actions workflow queries Microsoft's released stable versions endpoint. If the latest release is already available for all three platforms, scheduled runs skip generation. The generation jobs run native VS Code instances with isolated profiles and no separately installed extensions. They extract the six internal settings schemas using `vscode.workspace.fs.readFile`, wait for the full schema set to stabilize, and recursively rewrite internal references into relative file references. The publishing job runs only after every platform succeeds.

The first successful snapshot of each observed version and platform is preserved. Manual and source-change runs can regenerate the rolling URLs. Historical versions can be exported on demand without replacing `latest`:

```sh
gh workflow run publish.yml -f version=1.150.0
gh run watch
```

Omit the version to export the current stable release. Older versions must still be listed in Microsoft's stable release API and run on the chosen operating systems. There is no automatic full-history backfill; daily schedules may skip intermediate releases. A commit SHA in a raw URL provides Git-level immutability. GitHub may disable scheduled workflows on inactive public repositories.

## Development

```sh
node --test test/*.test.cjs
python scripts/export.py VERSION
```

Use a real stable version in place of VERSION. Requires Python 3, curl, native desktop runtime libraries, and on Linux tar, Xvfb and a correctly configured Chromium sandbox helper. macOS uses ditto to unpack the official archive. Remove dist/ before exporting again. The exporter writes dist/ and verifies the native platform and version.

The extraction API is internal to VS Code, even though it is accessed using the public filesystem API. If it changes, the job is designed to fail rather than publish a missing or incomplete export.

## Scope and compatibility

The published schemas cover native desktop stable releases and bundled extensions. They do not include arbitrary marketplace extensions, Insiders, VSCodium or remote/web-specific settings registries. Unknown-setting behavior follows VS Code; it is not automatically made strict. VS Code adds nonstandard JSON Schema keywords and may have validation semantics that general-purpose validators do not reproduce. The exporter defaults to draft-07 if upstream does not specify a dialect; HTTP dependencies remain external.

Potential future improvements: Insiders, VSCodium, optional extension-specific bundles, actual validator integration tests and SchemaStore catalog submission.

## Upstream attribution and license

Not affiliated with Microsoft or Visual Studio Code. The original exporter code is offered under MIT (see LICENSE). The generated schemas derive from Visual Studio Code and its bundled extensions; the workflow copies the source repository license for the selected release into each snapshot. Microsoft and other upstream contributors retain their respective copyrights. Review bundled extension license notices and any additional applicable redistribution terms before publishing derived files; this project's license does not relicense third-party material.

- [VS Code source](https://github.com/microsoft/vscode)
- [VS Code JSON client](https://github.com/microsoft/vscode/blob/main/extensions/json-language-features/client/src/jsonClient.ts)
- [VS Code configuration registry](https://github.com/microsoft/vscode/blob/main/src/vs/platform/configuration/common/configurationRegistry.ts)
