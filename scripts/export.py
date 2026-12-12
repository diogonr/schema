#!/usr/bin/env python3
"""Download and run a pinned stable VS Code release on its native OS."""
import json
import os
import platform
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "dist"
BASE = "https://update.code.visualstudio.com"
TARGETS = {
    ("Linux", "x86_64"): ("linux-x64", "code", "linux"),
    ("Linux", "aarch64"): ("linux-arm64", "code", "linux"),
    ("Darwin", "arm64"): ("darwin-arm64", None, "macos"),
    ("Darwin", "x86_64"): ("darwin", None, "macos"),
    ("Windows", "amd64"): ("win32-x64-archive", "Code.exe", "windows"),
    ("Windows", "arm64"): ("win32-arm64-archive", "Code.exe", "windows"),
}
SCOPES = ("user", "workspace", "folder", "default", "profile", "machine")


def run(*args, **kwargs):
    subprocess.run([str(a) for a in args], check=True, **kwargs)


def download(url, dest):
    run("curl.exe" if os.name == "nt" else "curl", "--fail", "--silent",
        "--show-error", "--location", "--retry", "3", url, "-o", dest)


def macos_executable(install):
    # The bundle's name and executable can change across upstream releases.
    # Only inspect top-level application bundles (not nested Electron helpers).
    bundles = sorted(install.glob("*.app"))
    if not bundles:
        bundles = sorted(install.glob("*/*.app"))
    if len(bundles) != 1:
        raise RuntimeError(f"Expected one VS Code app in {install}, found {bundles}")
    contents = bundles[0] / "Contents"
    with (contents / "Info.plist").open("rb") as stream:
        info = plistlib.load(stream)
    executable = info["CFBundleExecutable"]
    if not isinstance(executable, str) or not executable or Path(executable).name != executable:
        raise RuntimeError(f"Invalid CFBundleExecutable: {executable!r}")
    binary = contents / "MacOS" / executable
    if not binary.is_file() or not os.access(binary, os.X_OK):
        raise RuntimeError(f"Missing or non-executable VS Code binary: {binary}")
    print(f"Using macOS executable: {binary}", flush=True)
    return binary


def main():
    if len(sys.argv) != 2 or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", sys.argv[1]):
        raise SystemExit("Usage: python scripts/export.py VERSION (stable version)")
    version = sys.argv[1]
    system = platform.system()
    target, executable, variant = TARGETS[(system, platform.machine().lower())]
    if OUT.exists():
        raise SystemExit("Remove dist/ before exporting again")
    with tempfile.TemporaryDirectory(prefix="vscode-schema-") as temp:
        work = Path(temp)
        install = work / "code"
        install.mkdir()
        workspace = work / "workspace"
        workspace.mkdir()
        archive = work / ("code.tar.gz" if system == "Linux" else "code.zip")
        download(f"{BASE}/{version}/{target}/stable", archive)
        if system == "Linux":
            run("tar", "-xzf", archive, "-C", install, "--strip-components=1")
            # GitHub's ephemeral Linux runners need the official Chromium SUID
            # helper configured. Keep Electron sandboxing enabled.
            if os.environ.get("GITHUB_ACTIONS") == "true":
                helper = install / "chrome-sandbox"
                run("sudo", "chown", "root:root", helper)
                run("sudo", "chmod", "4755", helper)
        elif system == "Darwin":
            run("ditto", "-x", "-k", archive, install)
        else:
            shutil.unpack_archive(archive, install)
        binary = macos_executable(install) if system == "Darwin" else install / executable
        env = dict(os.environ, VSCODE_VERSION=version, SCHEMA_OUTPUT=str(OUT))
        args = [
            binary, workspace,
            f"--user-data-dir={work / 'user-data'}",
            f"--extensions-dir={work / 'extensions'}",
            f"--extensionDevelopmentPath={ROOT / 'extractor'}",
            f"--extensionTestsPath={ROOT / 'extractor' / 'export.cjs'}",
            "--skip-welcome", "--skip-release-notes", "--disable-updates",
            "--disable-workspace-trust", "--disable-gpu",
        ]
        if system == "Linux":
            args = ["xvfb-run", "-a", *args]
        run(*args, env=env, timeout=300)
    metadata_path = OUT / "metadata.json"
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    expected_platform = {"linux": "linux", "macos": "darwin", "windows": "win32"}[variant]
    if metadata["version"] != version or metadata["platform"] != expected_platform:
        raise RuntimeError(f"Unexpected export: {metadata}")
    files = set(metadata["files"])
    if not {f"{scope}.schema.json" for scope in SCOPES} <= files:
        raise RuntimeError("Missing settings scope")
    for filename in files:
        if Path(filename).name != filename or not filename.endswith(".schema.json"):
            raise RuntimeError(f"Invalid exported filename: {filename}")
        json.loads((OUT / filename).read_text(encoding="utf-8"))
    metadata.update(variant=variant, channel="stable", downloadTarget=target)
    metadata_path.write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    # Reuse an already archived notice for this exact upstream version. This
    # avoids repeatedly hitting the raw CDN when regenerating strict variants.
    notice = OUT / "UPSTREAM-LICENSE.txt"
    archived = ROOT / "schemas" / "versions" / version / "UPSTREAM-LICENSE.txt"
    if archived.is_file():
        shutil.copyfile(archived, notice)
    else:
        try:
            download(f"https://raw.githubusercontent.com/microsoft/vscode/{version}/LICENSE.txt", notice)
        except subprocess.CalledProcessError:
            # GitHub's contents endpoint serves the identical versioned source file.
            run("curl.exe" if os.name == "nt" else "curl", "--fail", "--silent",
                "--show-error", "--location", "--retry", "5",
                "-H", "Accept: application/vnd.github.raw+json",
                f"https://api.github.com/repos/microsoft/vscode/contents/LICENSE.txt?ref={version}",
                "-o", notice)
    if "MIT License" not in notice.read_text(encoding="utf-8"):
        raise ValueError("Unexpected upstream license text")


if __name__ == "__main__":
    main()
