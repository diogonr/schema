import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from export_zed import parse_clipboard, portable
from validate_schemas import strict_schema, verify_refs


class SchemaTests(unittest.TestCase):
    def test_strict_root_preserves_nested_maps(self):
        original = {"properties": {"map": {"type": "object", "additionalProperties": True}},
                    "additionalProperties": True, "patternProperties": {"^x": {}}}
        result = strict_schema(original)
        self.assertEqual(result["type"], "object")
        self.assertFalse(result["additionalProperties"])
        self.assertTrue(result["properties"]["map"]["additionalProperties"])
        self.assertTrue(original["additionalProperties"])
        self.assertNotIn("$schema", original["properties"])
        self.assertIn("$schema", result["properties"])
        self.assertEqual(result["patternProperties"], original["patternProperties"])

    def test_local_and_cross_file_pointers(self):
        files = {"a.schema.json": {"properties": {"x": {"$ref": "b.schema.json#/$defs/a~1b"}}},
                 "b.schema.json": {"$defs": {"a/b": {"type": "string"}}}}
        self.assertEqual(verify_refs(files), (1, []))
        files["b.schema.json"]["$defs"].clear()
        with self.assertRaisesRegex(ValueError, "broken reference"):
            verify_refs(files)

    def test_missing_file_and_nonportable_reference(self):
        for ref in ("absent.json", "vscode://schemas/settings"):
            with self.assertRaises(ValueError):
                verify_refs({"a.schema.json": {"$ref": ref}})

    def test_zed_clipboard_requires_correct_scope(self):
        schema = {"type": "object", "properties": {"tab_size": {}, **{str(i): {} for i in range(10)}}}
        raw = ("// settings JSON Schema\n" + json.dumps(schema)).encode()
        self.assertEqual(parse_clipboard(raw, "settings"), schema)
        with self.assertRaises(ValueError):
            parse_clipboard(raw, "project_settings")

    def test_zed_lsp_refs_are_explicitly_omitted(self):
        ref = "zed://schemas/settings/lsp/rust-analyzer/settings"
        schema = {"properties": {"lsp": {"$ref": ref}, "example": {"default": {"$ref": ref}}}}
        self.assertEqual(portable(schema), [ref])
        self.assertNotIn("$ref", schema["properties"]["lsp"])
        self.assertEqual(schema["properties"]["example"]["default"]["$ref"], ref)
        with self.assertRaises(ValueError):
            portable({"$ref": "zed://schemas/unknown"})


if __name__ == "__main__":
    unittest.main()
