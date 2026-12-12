import { test } from "node:test";
import assert from "node:assert/strict";
import { editorSchemaURL, bundleEditorSchema, foldAlternatives, fromJSONSchema, withValidation, loadStandardJSONSchema, loadStandardSchema } from "../standard/index.mjs";
const draft = "http://json-schema.org/draft-07/schema#";
const source = { $schema: draft, type: "object", properties: { x: { $ref: "dep.schema.json#/$defs/thing" } } };
const dependency = { $schema: draft, $defs: { thing: { type: "object", properties: { next: { $ref: "#/$defs/thing" }, root: { $ref: "root.schema.json#" } } } } };
const url = "https://example.test/root.schema.json";
const read = u => structuredClone(u.pathname.endsWith("/root.schema.json") ? source : dependency);

test("bundles sibling resources and cycles without relocating examples", async () => {
  const bundle = await bundleEditorSchema(url, { read });
  const embedded = bundle.definitions["__editor_schema__dep.schema.json"];
  assert.equal(bundle.properties.x.$ref, "#/definitions/__editor_schema__dep.schema.json/$defs/thing");
  assert.equal(embedded.$defs.thing.properties.next.$ref, "#/definitions/__editor_schema__dep.schema.json/$defs/thing");
  assert.equal(embedded.$defs.thing.properties.root.$ref, "#");
  assert.equal(embedded.$schema, undefined);
  assert.equal(source.properties.x.$ref, "dep.schema.json#/$defs/thing");
});

test("rejects mixed dialects and dangling fragments", async () => {
  await assert.rejects(bundleEditorSchema(url, { read: u => u.href === url ? source : { ...dependency, $schema: "https://json-schema.org/draft/2020-12/schema" } }), /Mixed/);
  await assert.rejects(bundleEditorSchema(url, { read: u => u.href === url ? source : { $schema: draft } }), /Broken/);
});

test("Standard JSON Schema conversion is synchronous, isolated and honest about drafts", () => {
  const adapter = fromJSONSchema(source)["~standard"];
  assert.equal(adapter.version, 1);
  const a = adapter.jsonSchema.input({ target: "draft-07" });
  delete a.properties;
  assert.deepEqual(adapter.jsonSchema.output({ target: "draft-07" }), source);
  assert.throws(() => adapter.jsonSchema.input({ target: "draft-2020-12" }), /Unsupported target/);
});

test("conservative folding leaves overlapping oneOf, annotation data and referenced alternatives unchanged", () => {
  assert.deepEqual(foldAlternatives({ anyOf: [{ const: "a" }, { enum: ["b", "a"] }] }), { anyOf: [{ enum: ["a", "b"] }] });
  const overlap = { oneOf: [{ const: "a" }, { enum: ["a", "b"] }] };
  assert.deepEqual(foldAlternatives(overlap), overlap);
  const referenced = { anyOf: [{ const: "a" }, { const: "b" }], $defs: { first: { $ref: "#/anyOf/0" } } };
  assert.deepEqual(foldAlternatives(referenced), referenced);
  const example = { default: { anyOf: [{ const: "a" }, { const: "b" }] } };
  assert.deepEqual(foldAlternatives(example), example);
});

test("runtime validator returns Standard Schema issues without transforming data", async () => {
  const fn = value => typeof value.x === "boolean";
  fn.errors = [{ instancePath: "/x", message: "must be boolean" }];
  const adapter = (await withValidation(source, { compile: () => fn }))["~standard"];
  const valid = { x: true };
  assert.equal(adapter.validate(valid).value, valid);
  assert.deepEqual(adapter.validate({ x: "true" }), { issues: [{ message: "must be boolean", path: ["x"] }] });
});

test("URL selectors reject invalid scope, platform and version", () => {
  assert.match(editorSchemaURL({ editor: "zed", scope: "project", version: "1.32.0" }).href, /zed\/versions\/1\.32\.0\/project\.schema\.json$/);
  assert.match(editorSchemaURL({ platform: "macos", strict: true }).href, /latest\/macos\/folder\.strict\.schema\.json$/);
  assert.throws(() => editorSchemaURL({ version: "../latest" }));
  assert.throws(() => editorSchemaURL({ editor: "zed", platform: "windows" }));
});

test("published snapshots load with native dialects", async () => {
  const baseURL = new URL("../schemas/", import.meta.url);
  const vscode = await loadStandardJSONSchema({ version: "1.150.0", platform: "linux", scope: "folder" }, { baseURL });
  const json = vscode["~standard"].jsonSchema.input({ target: "draft-07" });
  assert.equal(json.properties["editor.formatOnSave"].type, "boolean");
  const zed = await loadStandardJSONSchema({ editor: "zed", version: "1.32.0" }, { baseURL });
  assert.ok(zed["~standard"].jsonSchema.output({ target: "draft-2019-09" }).properties.tab_size);
});

test("Ajv compiles the published VS Code folder snapshot", async () => {
  const baseURL = new URL("../schemas/", import.meta.url);
  const vscode = (await loadStandardSchema({ version: "1.150.0", platform: "linux", scope: "folder" }, { baseURL }))["~standard"];
  assert.equal(vscode.validate({ "editor.formatOnSave": true }).issues, undefined);
  assert.ok(vscode.validate({ "editor.formatOnSave": "yes" }).issues.length);
});

test("Ajv compiles the published Zed user snapshot", async () => {
  const baseURL = new URL("../schemas/", import.meta.url);
  const zed = (await loadStandardSchema({ editor: "zed", version: "1.32.0" }, { baseURL }))["~standard"];
  assert.equal(zed.validate({ tab_size: 4 }).issues, undefined);
  assert.ok(zed.validate({ tab_size: "four" }).issues.length);
});

test("empty dynamic enums are impossible choices but conversion preserves native JSON", async () => {
  const adapter = (await withValidation({ $schema: draft, type: "object", properties: { x: { enum: [] } } }))["~standard"];
  assert.equal(adapter.validate({}).issues, undefined);
  assert.ok(adapter.validate({ x: "anything" }).issues.length);
  assert.deepEqual(adapter.jsonSchema.input({ target: "draft-07" }).properties.x.enum, []);
});
