"""Checks every schema with Python's jsonschema, a validator independent of the Ajv that writes them.

Each schema must pass its dialect's metaschema, resolve its local references, use patterns other engines can compile,
and state no default it rejects itself.

Usage: check_schemas.py [DIRECTORY]. Without one, the schemas of the checkout.
"""

import collections
import json
import pathlib
import re
import sys

from jsonschema.validators import validator_for
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT7

MAPS = ("properties", "patternProperties", "definitions", "$defs", "dependentSchemas", "dependencies")
LISTS = ("allOf", "anyOf", "oneOf", "prefixItems", "items")
SINGLE = (
    "items",
    "additionalItems",
    "additionalProperties",
    "contains",
    "propertyNames",
    "not",
    "if",
    "then",
    "else",
    "unevaluatedItems",
    "unevaluatedProperties",
)


def subschemas(node, path=()):
    """Every schema object of `node` with its path. Annotations such as `default` are data, not schemas."""
    yield node, path
    for key, value in node.items():
        if key in MAPS:
            children = value.items()
        elif key in LISTS and isinstance(value, list):
            children = enumerate(value)
        elif key in SINGLE:
            children = [(None, value)]
        else:
            continue
        for name, child in children:
            if isinstance(child, dict):
                yield from subschemas(child, (*path, key, str(name)))


def findings(schema):
    """Yields (kind, detail) for each problem of one schema."""
    cls = validator_for(schema, default=None)
    if cls is None:
        yield "unknown dialect", str(schema.get("$schema"))
        return
    meta = cls(cls.META_SCHEMA, format_checker=cls.FORMAT_CHECKER)
    for error in meta.iter_errors(schema):
        yield f"metaschema {error.validator}", "/".join(map(str, error.absolute_path))[-80:]
    resolver = Registry().resolver_with_root(Resource.from_contents(schema, default_specification=DRAFT7))
    for node, path in subschemas(schema):
        ref = node.get("$ref")
        if isinstance(ref, str) and ref.startswith("#"):
            try:
                resolver.lookup(ref)
            except LookupError:
                yield "broken $ref", ref
        patterns = list(node.get("patternProperties", {}))
        if isinstance(node.get("pattern"), str):
            patterns.append(node["pattern"])
        for pattern in patterns:
            try:
                re.compile(pattern)
            except re.error as error:
                yield f"pattern Python cannot compile: {str(error)[:40]}", pattern[:60]
        # A null default says the setting is unset, whatever its type.
        if node.get("default") is None or not ("type" in node or "enum" in node):
            continue
        own = {k: v for k, v in node.items() if k in ("type", "enum", "items", "minimum", "maximum", "pattern")}
        if "$ref" not in json.dumps(own) and not cls(own).is_valid(node["default"]):
            yield "default its schema rejects", f"{'/'.join(path)[-70:]} = {json.dumps(node['default'])[:50]}"


def main(root):
    found = collections.defaultdict(list)
    count = 0
    for path in sorted(root.rglob("*.schema.json")):
        if {"node_modules", "dist"} & set(path.relative_to(root).parts):
            continue
        count += 1
        for kind, detail in findings(json.loads(path.read_text())):
            found[kind].append(f"{path} {detail}")
    print(f"{count} schemas, {sum(map(len, found.values()))} findings")
    for kind, where in sorted(found.items(), key=lambda item: -len(item[1])):
        print(f"\n## {len(where)} {kind}\n  " + "\n  ".join(where[:5]))
    return 1 if found or not count else 0  # no schema at all is a wrong directory


if __name__ == "__main__":
    sys.exit(main(pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".")))
