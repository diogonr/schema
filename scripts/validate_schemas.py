#!/usr/bin/env python3
"""Check published schema references and optionally derive VS Code strict roots."""
import argparse
import copy
import json
from pathlib import Path
from urllib.parse import unquote, urlsplit

SCOPES = ("user", "workspace", "folder", "default", "profile", "machine")


def nodes(node):
    if not isinstance(node, dict):
        return
    yield node
    for key in ("properties", "patternProperties", "definitions", "$defs", "dependentSchemas", "dependencies"):
        for child in node.get(key, {}).values():
            yield from nodes(child)
    for key in ("items", "prefixItems", "additionalItems", "additionalProperties",
                "unevaluatedItems", "unevaluatedProperties", "contains", "propertyNames",
                "not", "if", "then", "else", "allOf", "anyOf", "oneOf"):
        value = node.get(key)
        for child in value if isinstance(value, list) else [value]:
            yield from nodes(child)


def strict_schema(schema):
    result = copy.deepcopy(schema)
    result["type"] = "object"
    result["additionalProperties"] = False
    result.setdefault("properties", {}).setdefault("$schema", {"type": "string"})
    return result


def derive(directory):
    for scope in SCOPES:
        native = directory / f"{scope}.schema.json"
        strict = directory / f"{scope}.strict.schema.json"
        if not strict.exists():
            schema = strict_schema(json.loads(native.read_text(encoding="utf-8")))
            strict.write_text(json.dumps(schema, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def pointer(schema, fragment):
    if not fragment:
        return schema
    fragment = unquote(fragment)
    if not fragment.startswith("/"):
        matches = [n for n in nodes(schema) if n.get("$anchor") == fragment or n.get("$dynamicAnchor") == fragment]
        if len(matches) != 1:
            raise ValueError(f"Missing or ambiguous anchor {fragment}")
        return matches[0]
    for part in fragment[1:].split("/"):
        key = part.replace("~1", "/").replace("~0", "~")
        schema = schema[int(key)] if isinstance(schema, list) else schema[key]
    return schema


def verify_refs(files):
    external = set()
    count = 0
    for filename, schema in files.items():
        for node in nodes(schema):
            for keyword in ("$ref", "$dynamicRef", "$recursiveRef"):
                ref = node.get(keyword)
                if not isinstance(ref, str):
                    continue
                count += 1
                url = urlsplit(ref)
                if url.scheme:
                    if url.scheme not in ("http", "https"):
                        raise ValueError(f"{filename}: nonportable reference {ref}")
                    external.add(ref)
                    continue
                target = unquote(url.path) or filename
                if url.netloc or url.query or target not in files:
                    raise ValueError(f"{filename}: missing reference target {ref}")
                try:
                    pointer(files[target], url.fragment)
                except (KeyError, IndexError, ValueError, TypeError) as error:
                    raise ValueError(f"{filename}: broken reference {ref}") from error
    return count, sorted(external)


def verify(directory, editor):
    metadata = json.loads((directory / "metadata.json").read_text(encoding="utf-8"))
    native = set(metadata["files"])
    required = ({f"{s}.schema.json" for s in SCOPES} if editor == "vscode"
                else {"settings.schema.json", "project.schema.json"})
    if not required <= native:
        raise ValueError(f"Missing root schemas: {required - native}")
    for name in native:
        if Path(name).name != name or not name.endswith(".schema.json"):
            raise ValueError(f"Invalid filename {name}")
    files = {path.name: json.loads(path.read_text(encoding="utf-8"))
             for path in directory.glob("*.schema.json")}
    if not native <= files.keys():
        raise ValueError(f"Missing declared files: {native - files.keys()}")
    refs, external = verify_refs(files)
    print(f"{directory}: {len(files)} schemas, {refs} references, {len(external)} HTTP references")
    if external:
        print("HTTP references (not fetched):", *external, sep="\n  ")
    return files


def smoke(directory, files, editor):
    # The standard validator is deliberately independent of either editor.
    from jsonschema import validators
    from referencing import Registry, Resource

    registry = Registry().with_resources(
        (directory.resolve().as_uri() + "/" + name,
         Resource.from_contents(schema))
        for name, schema in files.items() if isinstance(schema, dict) and "$schema" in schema
    )
    for name, schema in files.items():
        if isinstance(schema, dict) and "$schema" in schema:
            cls = validators.validator_for(schema)
            # Editor schemas can have upstream nonstandard constructs; report
            # metaschema issues separately from reference/smoke failures.
            try:
                cls.check_schema(schema)
            except Exception as error:
                print(f"::warning::{name}: metaschema check: {str(error).splitlines()[0]}")
    if editor == "vscode":
        cases = [
            ("folder.schema.json", {"editor.formatOnSave": True}, True),
            ("folder.schema.json", {"editor.formatOnSave": "not-a-boolean"}, False),
            ("folder.strict.schema.json", {"$schema": "https://example.org/schema.json", "editor.formatOnSave": True}, True),
            ("folder.strict.schema.json", {"unknown.setting.for.test": True}, False),
            ("folder.strict.schema.json", [], False),
        ]
    else:
        cases = [
            ("settings.schema.json", {"tab_size": 4}, True),
            ("settings.schema.json", {"tab_size": "not-a-number"}, False),
            ("project.schema.json", {"tab_size": 4}, True),
            ("project.schema.json", {"tab_size": "not-a-number"}, False),
        ]
    for name, instance, expected in cases:
        schema = copy.deepcopy(files[name])
        schema["$id"] = directory.resolve().as_uri() + "/" + name
        validator = validators.validator_for(schema)(schema, registry=registry)
        actual = validator.is_valid(instance)
        if actual != expected:
            raise ValueError(f"{name}: validation expected {expected}, got {actual}: {instance}")
    print(f"{editor}: {len(cases)} standard-validator smoke cases passed")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--editor", choices=("vscode", "zed"), required=True)
    parser.add_argument("--strict", action="store_true")
    parser.add_argument("--smoke", action="store_true")
    args = parser.parse_args()
    if args.strict:
        if args.editor != "vscode":
            parser.error("--strict only applies to VS Code")
        derive(args.directory)
    files = verify(args.directory, args.editor)
    if args.smoke:
        smoke(args.directory, files, args.editor)


if __name__ == "__main__":
    main()
