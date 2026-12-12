#!/usr/bin/env python3
"""Export Zed's actual built-in settings schemas on an isolated Linux display."""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SCOPES = {"settings": "settings.schema.json", "project_settings": "project.schema.json"}
PREFIX = "zed://schemas/settings/lsp/"
ROOT = Path(__file__).resolve().parents[1]


def run(*args, **kwargs):
    return subprocess.run([str(a) for a in args], check=True, **kwargs)


def output(*args, **kwargs):
    return run(*args, stdout=subprocess.PIPE, **kwargs).stdout


def schema_nodes(node):
    if not isinstance(node, dict):
        return
    yield node
    for key in ("properties", "patternProperties", "definitions", "$defs", "dependentSchemas", "dependencies"):
        for child in node.get(key, {}).values():
            yield from schema_nodes(child)
    for key in ("items", "prefixItems", "additionalItems", "additionalProperties",
                "unevaluatedItems", "unevaluatedProperties", "contains", "propertyNames",
                "not", "if", "then", "else", "allOf", "anyOf", "oneOf"):
        children = node.get(key)
        for child in children if isinstance(children, list) else [children]:
            yield from schema_nodes(child)


def portable(schema):
    # LSP settings are dynamic, sometimes resolved by external language servers.
    # Preserve the enclosing constraints, but omit validation of these specific
    # adapter payloads instead of leaving unusable zed:// references.
    omitted = set()
    for node in schema_nodes(schema):
        for keyword in ("$ref", "$dynamicRef", "$recursiveRef"):
            ref = node.get(keyword)
            if not isinstance(ref, str) or not ref.startswith("zed:"):
                continue
            if not ref.startswith(PREFIX):
                raise ValueError(f"Unexpected internal schema reference: {ref}")
            omitted.add(ref)
            del node[keyword]
            node["$comment"] = f"Zed runtime LSP schema not exported: {ref}"
    return sorted(omitted)


def parse_clipboard(raw, scope):
    header = f"// {scope} JSON Schema"
    text = raw.decode("utf-8-sig").strip()
    if not text.startswith(header + "\n"):
        raise ValueError("Clipboard does not contain requested schema")
    schema = json.loads(text.split("\n", 1)[1])
    if not isinstance(schema, dict) or schema.get("type") != "object":
        raise ValueError("Expected object settings schema")
    properties = schema.get("properties", {})
    if len(properties) < 10 or "tab_size" not in properties:
        raise ValueError(f"Incomplete {scope} schema")
    return schema


def capture(cli, work, scope, env):
    data = work / scope
    data.mkdir()
    log = work / f"{scope}.log"
    with log.open("wb") as stream:
        process = subprocess.Popen(
            [str(cli), "--foreground", "--user-data-dir", str(data), f"zed://schemas/{scope}"],
            env=env, stdout=stream, stderr=subprocess.STDOUT, start_new_session=True,
        )
        try:
            deadline = time.monotonic() + 120
            last = None
            previous = None
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    raise RuntimeError(f"Zed exited with {process.returncode}")
                try:
                    windows = output("xdotool", "search", "--onlyvisible", "--class", "zed",
                                     timeout=5, stderr=subprocess.DEVNULL).decode().splitlines()
                    if not windows:
                        raise ValueError("No visible Zed window")
                    # The display and profile are dedicated to this process.
                    window = windows[-1]
                    run("xdotool", "windowactivate", "--sync", window, timeout=5)
                    run("xdotool", "key", "--clearmodifiers", "Escape", "ctrl+a", "ctrl+c", timeout=5)
                    time.sleep(0.5)
                    raw = output("xclip", "-selection", "clipboard", "-o", timeout=10,
                                 stderr=subprocess.DEVNULL)
                    schema = parse_clipboard(raw, scope)
                    if raw == previous:
                        return schema
                    previous = raw
                except (ValueError, UnicodeError, subprocess.SubprocessError) as error:
                    last = error
                    previous = None
                time.sleep(2)
            raise RuntimeError(f"Timed out exporting {scope}: {last}")
        finally:
            # Stop the isolated editor and launcher (including their children).
            import signal
            try:
                os.killpg(process.pid, signal.SIGTERM)
                process.wait(timeout=10)
            except ProcessLookupError:
                pass
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
            print(log.read_text(encoding="utf-8", errors="replace")[-12000:], flush=True)


def main():
    if len(sys.argv) != 4 or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", sys.argv[1]):
        raise SystemExit("Usage: export_zed.py VERSION ARCHIVE SHA256")
    version, archive, checksum = sys.argv[1:]
    archive = Path(archive).resolve()
    if hashlib.file_digest(archive.open("rb"), "sha256").hexdigest() != checksum:
        raise ValueError("Zed release archive digest mismatch")
    out = ROOT / "dist-zed"
    out.mkdir(exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="zed-schema-") as directory:
        work = Path(directory)
        run("tar", "-xzf", archive, "-C", work)
        cli = work / "zed.app/bin/zed"
        if not cli.is_file():
            raise FileNotFoundError(cli)
        env = dict(os.environ, ZED_ALLOW_EMULATED_GPU="1", WINIT_UNIX_BACKEND="x11")
        env.pop("WAYLAND_DISPLAY", None)
        for name in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"):
            folder = work / name
            folder.mkdir()
            env[name] = str(folder)
        config = Path(env["XDG_CONFIG_HOME"]) / "zed"
        config.mkdir()
        (config / "settings.json").write_text(json.dumps({
            "telemetry": {"diagnostics": False, "metrics": False},
            "auto_update": False, "disable_ai": True,
        }))
        detected = output(cli, "--version", env=env, timeout=15).decode()
        if not re.search(r"\b" + re.escape(version) + r"(?:\b|\+)", detected):
            raise ValueError(f"Unexpected Zed version: {detected}")
        omitted = {}
        for scope, filename in SCOPES.items():
            schema = capture(cli, work, scope, env)
            omitted[filename] = portable(schema)
            (out / filename).write_text(json.dumps(schema, indent=2, ensure_ascii=False) + "\n",
                                        encoding="utf-8")
    (out / "metadata.json").write_text(json.dumps({
        "editor": "zed", "version": version, "channel": "stable",
        "platform": "linux", "arch": "x64", "source": f"https://github.com/zed-industries/zed/tree/v{version}",
        "archiveSha256": checksum, "files": sorted(SCOPES.values()),
        "omittedRuntimeLspReferences": omitted, "thirdPartyExtensions": False,
    }, indent=2) + "\n")


if __name__ == "__main__":
    main()
