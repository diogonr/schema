#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version="${1:?Provide a VS Code stable version}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/code" "$work/workspace"
curl --fail --silent --show-error --location --retry 3 \
  "https://update.code.visualstudio.com/$version/linux-x64/stable" -o "$work/code.tar.gz"
tar -xzf "$work/code.tar.gz" -C "$work/code" --strip-components=1
export VSCODE_VERSION="$version"
export SCHEMA_OUTPUT="$PWD/dist"
mkdir -p "$SCHEMA_OUTPUT"
timeout 5m xvfb-run -a "$work/code/code" "$work/workspace" \
  --user-data-dir="$work/user-data" --extensions-dir="$work/extensions" \
  --extensionDevelopmentPath="$PWD/extractor" \
  --extensionTestsPath="$PWD/extractor/export.cjs" \
  --skip-welcome --skip-release-notes --disable-updates --disable-workspace-trust --disable-gpu
node -e 'const fs=require("node:fs"); const m=JSON.parse(fs.readFileSync("dist/metadata.json")); if(m.version!==process.env.VSCODE_VERSION) process.exit(1); for(const f of m.files) JSON.parse(fs.readFileSync("dist/"+f));'
# Preserve upstream copyright and license notices alongside the derived schemas.
curl --fail --silent --show-error --location --retry 3 \
  "https://raw.githubusercontent.com/microsoft/vscode/$version/LICENSE.txt" -o dist/UPSTREAM-LICENSE.txt
