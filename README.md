# VS Code Settings Schema

### AI GENERATED CODE

Unofficial, versioned JSON Schema exports of Visual Studio Code's settings registry. Consumers need no VS Code installation. The exporter temporarily runs the official stable Linux x64 build in CI, with a clean profile and no separately installed extensions.

## Schema URLs

Replace `OWNER` with the GitHub repository owner. The first successful workflow creates these files:

| Scope | Latest schema URL |
| --- | --- |
| User | `https://raw.githubusercontent.com/OWNER/vscode-settings-schema/main/schemas/latest/user.schema.json` |
| Workspace | `https://raw.githubusercontent.com/OWNER/vscode-settings-schema/main/schemas/latest/workspace.schema.json` |
| Folder | `https://raw.githubusercontent.com/OWNER/vscode-settings-schema/main/schemas/latest/folder.schema.json` |
| Default | `https://raw.githubusercontent.com/OWNER/vscode-settings-schema/main/schemas/latest/default.schema.json` |
| Profile | `https://raw.githubusercontent.com/OWNER/vscode-settings-schema/main/schemas/latest/profile.schema.json` |
| Machine | `https://raw.githubusercontent.com/OWNER/vscode-settings-schema/main/schemas/latest/machine.schema.json` |

For a fixed VS Code version, replace `latest` with `versions/VERSION`. Each directory contains `metadata.json`, the schemas, their internal dependencies, and an upstream license notice. The first successful snapshot of each observed release is retained; the `latest` directory is refreshed on manual or exporter-change runs. Releases between scheduled runs may be skipped. Use a commit SHA in the URL for Git-level immutability.

Example (JSON/JSONC tooling that recognizes the `$schema` convention):

```json
{
  "$schema": "https://raw.githubusercontent.com/OWNER/vscode-settings-schema/main/schemas/latest/folder.schema.json",
  "editor.formatOnSave": true
}
```

For external validation use the schema URL directly rather than adding `$schema` to actual settings if your validator rejects it as an unknown setting. VS Code settings allow JSON with comments; choose a JSONC-aware parser or strip comments and trailing commas before standard JSON validation. The exporter does not convert editor-specific annotations into standard validation rules.

## How it works

- The scheduled workflow queries Microsoft's released stable versions endpoint daily, skipping an unchanged version on scheduled runs.
- It downloads the Linux x64 tarball and invokes VS Code's extension-test entry point under Xvfb with temporary user and extensions directories.
- The extractor uses `vscode.workspace.fs.readFile` to read the six internal settings schemas. It waits for core and built-in settings and two consecutive equal snapshots.
- Internal `vscode://schemas/` references are recursively exported and replaced with relative file references. JSON Schema fragments and editor annotations are retained. External HTTP references, if any, remain external.
- The generation job has read-only repository permissions. A separate publishing job commits generated files with write permission. No PAT, Pages setup or npm packages are needed.

The extraction API is internal to VS Code, even though it is accessed using the public filesystem API. If it changes, the job is designed to fail rather than publish a missing or incomplete export. The starter has synthetic unit tests, not a confirmed live export yet.

## Set up

```sh
git init -b main
git add .
git commit -m 'Initial settings schema exporter'
gh auth login
gh repo create vscode-settings-schema --public --source=. --remote=origin --push
```

If already authenticated, skip `gh auth login`. The push should trigger the initial export; if needed, run `gh workflow run publish.yml` and inspect `gh run list` or the repository Actions tab. Repository/organization policies must allow Actions to write contents on the default branch. Branch protection that disallows bot commits requires a different publishing strategy (e.g. a separate generated-data branch).

GitHub can disable scheduled workflows in inactive public repositories, so monitor the last successful run. There is no guarantee that every upstream patch will be observed by a daily schedule.

## Development

```sh
node --test test/*.test.cjs
# On Linux x64 with curl, tar, Xvfb, xauth, Node.js and VS Code runtime libraries:
bash scripts/export.sh VERSION
```

Use a real stable version in place of `VERSION`. The output is written to `dist/`; remove that directory before a second local export. The checked-in workflow uses Ubuntu 24.04 GitHub-hosted runners and assumes the standard desktop runtime libraries are available.

## Scope and compatibility

This exports Linux desktop settings and bundled extensions, not all marketplace extensions, macOS/Windows-only settings or every dynamic setting. Unknown-setting behavior follows VS Code; it is not automatically made strict. VS Code adds nonstandard JSON Schema keywords and may have validation semantics that general-purpose validators do not reproduce. The exporter uses draft-07 as a default dialect if upstream does not specify one; verify compatibility with your chosen validator. It does not promise that every upstream schema passes a standard metaschema or that HTTP dependencies are available offline.

Potential future improvements: per-OS exports, optional extension-specific bundles, actual validator integration tests and SchemaStore catalog submission.

## Upstream attribution and license

Not affiliated with Microsoft or Visual Studio Code. The original exporter code is offered under MIT (see LICENSE). The generated schemas derive from Visual Studio Code and its bundled extensions; the workflow copies the source repository license for the selected release into each snapshot. Microsoft and other upstream contributors retain their respective copyrights. Review bundled extension license notices and any additional applicable redistribution terms before publishing derived files; this project's license does not relicense third-party material.

- [VS Code source](https://github.com/microsoft/vscode)
- [VS Code JSON client](https://github.com/microsoft/vscode/blob/main/extensions/json-language-features/client/src/jsonClient.ts)
- [VS Code configuration registry](https://github.com/microsoft/vscode/blob/main/src/vs/platform/configuration/common/configurationRegistry.ts)
