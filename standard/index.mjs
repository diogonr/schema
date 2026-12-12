// Public, dependency-free Standard JSON Schema adapter. Ajv is optional for validation.
const BASE = "https://raw.githubusercontent.com/diogonr/schema/main/";
const VENDOR = "editor-settings-schemas";
const DIALECTS = new Map([
  ["http://json-schema.org/draft-07/schema", "draft-07"],
  ["https://json-schema.org/draft-07/schema", "draft-07"],
  ["https://json-schema.org/draft/2019-09/schema", "draft-2019-09"],
  ["https://json-schema.org/draft/2020-12/schema", "draft-2020-12"],
]);
const MAPS = ["properties", "patternProperties", "definitions", "$defs", "dependentSchemas", "dependencies"];
const CHILDREN = ["items", "prefixItems", "additionalItems", "additionalProperties", "contains", "propertyNames", "not", "if", "then", "else", "allOf", "anyOf", "oneOf", "unevaluatedItems", "unevaluatedProperties", "contentSchema"];
const REFS = ["$ref", "$dynamicRef", "$recursiveRef"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const clone = value => structuredClone(value);
const escapePointer = value => value.replace(/~/g, "~0").replace(/\//g, "~1");
const unescapePointer = value => value.replace(/~1/g, "/").replace(/~0/g, "~");

function* nodes(schema) {
  if (!object(schema)) return;
  yield schema;
  for (const key of MAPS) {
    if (object(schema[key])) for (const value of Object.values(schema[key])) yield* nodes(value);
  }
  for (const key of CHILDREN) {
    const value = schema[key];
    if (Array.isArray(value)) for (const child of value) yield* nodes(child);
    else yield* nodes(value);
  }
}

function dialect(schema) {
  const target = DIALECTS.get(schema.$schema?.replace(/#$/, ""));
  if (!target) throw new Error("Unsupported or unspecified JSON Schema dialect: " + schema.$schema);
  return target;
}

function checkObject(schema) {
  if (!object(schema)) throw new TypeError("Expected a JSON Schema object");
  return schema;
}

// The schema an app has by default, when `scope` is left out.
const SCOPES = { vscode: "user", zed: "settings", chromium: "policies", brave: "policies", ghostty: "config",
  topgrade: "topgrade", containers: "containers", goland: "registry", idea: "registry", systemd: "service",
  litellm: "config", clickhouse: "server", grafana: "grafana", nats: "server", jetstream: "stream", postgres: "postgresql", temporal: "dynamicconfig", valkey: "valkey", freedesktop: "desktop", macos: "defaults", kitty: "config", rabbitmq: "rabbitmq", neovim: "options", firefox: "policies", apple: "mobileconfig", quadlet: "container", sysctl: "sysctl", openssh: "sshd_config", tmux: "options", git: "config", readline: "inputrc",
  sanoid: "sanoid", kde: "kwinrc", mimir: "mimir" };

// Apps that share a vendor's folder. Their tags keep the app's name.
const FOLDERS = { idea: "jetbrains/idea", goland: "jetbrains/goland", grafana: "grafana/grafana", mimir: "grafana/mimir",
  containers: "podman/containers", quadlet: "podman/quadlet", apple: "apple/profiles", macos: "apple/macos",
  nats: "nats/server", jetstream: "nats/jetstream" };

export function editorSchemaURL(selection = {}, baseURL = BASE) {
  const { editor = "vscode", version = "latest", lean = false } = selection;
  if (!own(SCOPES, editor)) throw new TypeError("Unknown editor: " + editor);
  const scope = selection.scope ?? SCOPES[editor];
  if (!/^[a-z_-]+$/.test(scope)) throw new TypeError("Invalid scope: " + scope);
  if (!/^[0-9A-Za-z][0-9A-Za-z.-]*$/.test(version)) throw new TypeError("Expected latest or a tagged version");
  const base = new URL(baseURL);
  if (!base.pathname.endsWith("/") || base.search || base.hash)
    throw new TypeError("baseURL must be a directory URL ending in /");
  const file = scope + (lean ? ".lean" : "") + ".schema.json";
  // Versions are tags beside the main branch, each holding only its own schema files.
  return new URL(version === "latest" ? (FOLDERS[editor] ?? editor) + "/schemas/" + file : "../refs/tags/" + editor + "/" + version + "/" + file, base);
}

async function readJSON(url) {
  if (url.protocol === "file:") {
    const { readFile } = await import("node:fs/promises");
    return JSON.parse(await readFile(url, "utf8"));
  }
  if (url.protocol !== "https:" || url.username || url.password)
    throw new TypeError("Schema URLs must use HTTPS or local file URLs");
  const response = await fetch(url);
  if (!response.ok) throw new Error("Cannot fetch " + url + ": HTTP " + response.status);
  return response.json();
}

function splitRef(ref) {
  const index = ref.indexOf("#");
  return index < 0 ? [ref, ""] : [ref.slice(0, index), ref.slice(index + 1)];
}

function pointer(schema, fragment) {
  if (!fragment) return schema;
  const decoded = decodeURIComponent(fragment);
  if (!decoded.startsWith("/")) throw new Error("Anchor references cannot be relocated: #" + fragment);
  let value = schema;
  for (const part of decoded.slice(1).split("/")) {
    const key = unescapePointer(part);
    if (value === null || typeof value !== "object" || !own(value, key))
      throw new Error("Broken JSON pointer: #" + fragment);
    value = value[key];
  }
  return value;
}

function sibling(name) {
  return /^[a-zA-Z0-9_.-]+\.schema\.json$/.test(name) && !name.startsWith(".");
}

// Restrict relocation to the sibling-file graphs emitted by this repository.
// Reject unsupported resource identities rather than silently changing their meaning.
export async function bundleEditorSchema(url, { read = readJSON } = {}) {
  const rootURL = new URL(url);
  if (rootURL.hash || rootURL.search || !["https:", "file:"].includes(rootURL.protocol))
    throw new TypeError("Expected a local or HTTPS schema document URL");
  const rootName = rootURL.pathname.split("/").at(-1);
  if (!sibling(rootName)) throw new TypeError("Expected a .schema.json filename");
  const files = new Map();
  const queue = [rootName];
  let target;
  for (const name of queue) {
    if (files.has(name)) continue;
    if (files.size >= 32) throw new Error("Too many schema dependencies");
    const schema = clone(checkObject(await read(new URL(name, rootURL))));
    const current = dialect(schema);
    target ??= current;
    if (current !== target) throw new Error("Mixed schema dialects");
    files.set(name, schema);
    for (const node of nodes(schema)) {
      for (const key of REFS) {
        const ref = node[key];
        if (typeof ref !== "string") continue;
        const [file] = splitRef(ref);
        if (!file || /^https?:\/\//.test(file)) continue;
        if (!sibling(file)) throw new Error("Unsupported schema reference: " + ref);
        if (!queue.includes(file)) queue.push(file);
      }
    }
  }
  const root = files.get(rootName);
  if (files.size === 1) {
    // A standalone schema needs no relocation; preserve its native identities.
    return root;
  }
  const container = target === "draft-07" ? "definitions" : "$defs";
  const prefix = name => "/" + container + "/" + escapePointer("__editor_schema__" + name);
  for (const [name, schema] of files) {
    for (const node of nodes(schema)) {
      if (node.$id || node.id || node.$anchor || node.$dynamicAnchor || node.$recursiveAnchor)
        throw new Error("Cannot safely relocate a schema resource identity: " + name);
      if (node !== schema && node.$schema && dialect(node) !== target)
        throw new Error("Mixed nested schema dialects");
      for (const key of REFS) {
        const ref = node[key];
        if (typeof ref !== "string") continue;
        if (key !== "$ref") throw new Error("Cannot safely relocate " + key);
        const [file, fragment] = splitRef(ref);
        if (/^https?:\/\//.test(file)) continue; // e.g. the official draft-07 metaschema
        const destination = file || name;
        const other = files.get(destination);
        if (!other) throw new Error("Missing schema dependency: " + destination);
        pointer(other, fragment);
        if (!file && name === rootName) continue;
        const base = destination === rootName ? "" : prefix(destination);
        node[key] = "#" + base + fragment;
      }
    }
  }
  if (root[container] !== undefined && !object(root[container]))
    throw new Error("Invalid root definitions");
  root[container] ??= {};
  for (const [name, schema] of files) {
    if (name === rootName) continue;
    const key = "__editor_schema__" + name;
    if (own(root[container], key)) throw new Error("Definition name collision: " + key);
    delete schema.$schema;
    root[container][key] = schema;
  }
  return root;
}

function primitive(value) {
  return value === null || ["string", "boolean", "number"].includes(typeof value);
}

function enumValues(branch) {
  if (!object(branch) || Object.keys(branch).length !== 1) return null;
  if (own(branch, "const") && primitive(branch.const)) return [branch.const];
  if (Array.isArray(branch.enum) && branch.enum.length && branch.enum.every(primitive)) return branch.enum;
  return null;
}

// Optional conservative folding: only pure primitive value alternatives.
// Never move alternatives that a reference may address. Do not change
// discriminated objects, annotations, resource identities or nested schemas.
export function foldAlternatives(schema) {
  const result = clone(checkObject(schema));
  const all = [...nodes(result)];
  if (all.some(node => node.$id || node.$anchor || node.$dynamicAnchor || node.$recursiveAnchor ||
      REFS.some(key => typeof node[key] === "string" &&
        (node[key].includes("%") || /\/(?:oneOf|anyOf)(?:\/|$)/.test(node[key]))))) return result;
  for (const node of all.reverse()) {
    for (const keyword of ["anyOf", "oneOf"]) {
      const branches = node[keyword];
      if (!Array.isArray(branches) || branches.length < 2) continue;
      const candidates = branches.map(enumValues);
      const values = candidates.flatMap(value => value ?? []);
      if (candidates.filter(Boolean).length < 2) continue;
      // oneOf must count overlapping matches separately.
      if (keyword === "oneOf" && new Set(values).size !== values.length) continue;
      const merged = { enum: [...new Set(values)] };
      let inserted = false;
      node[keyword] = branches.flatMap((branch, index) => {
        if (!candidates[index]) return [branch];
        if (inserted) return [];
        inserted = true;
        return [merged];
      });
    }
  }
  return result;
}

export function fromJSONSchema(schema, { fold = false } = {}) {
  const source = fold ? foldAlternatives(schema) : clone(checkObject(schema));
  const target = dialect(source);
  const convert = options => {
    if (options?.target !== target)
      throw new Error("Unsupported target " + options?.target + "; native dialect is " + target);
    return clone(source);
  };
  return { "~standard": { version: 1, vendor: VENDOR, jsonSchema: { input: convert, output: convert } } };
}

export async function loadStandardJSONSchema(selection = {}, options = {}) {
  const schema = await bundleEditorSchema(editorSchemaURL(selection, options.baseURL), options);
  return fromJSONSchema(schema, options);
}

// Consumers can install ajv locally, or supply their own compiler.
async function loadAjv(target) {
  const module = target === "draft-2019-09" ? await import("ajv/dist/2019.js") :
    target === "draft-2020-12" ? await import("ajv/dist/2020.js") : await import("ajv");
  return module.default;
}

function compileWith(Ajv, schema, target) {
  // Dynamic editor registries occasionally emit enum: []. It represents an
  // impossible choice; express that as a false constraint for Ajv, which
  // otherwise rejects the empty array at compile time. Only the validation
  // copy changes; the converter retains the original JSON Schema bytes.
  for (const node of [...nodes(schema)]) {
    if (Array.isArray(node.enum) && node.enum.length === 0) {
      delete node.enum;
      node.allOf = [...(node.allOf ?? []), false];
    }
  }
  // Upstream editor schemas contain nonstandard annotations and, in some
  // releases, duplicate required names. Do not mutate input data or fetch
  // arbitrary external references. Compiler errors still propagate.
  // VS Code emits legacy ECMAScript regexes (for example literal unescaped
  // braces); its JSON language service accepts them without Unicode mode.
  return new Ajv({ strict: false, validateSchema: false, allErrors: true,
    validateFormats: false, unicodeRegExp: target !== "draft-07" }).compile(schema);
}

async function defaultCompile(schema, target) {
  return compileWith(await loadAjv(target), schema, target);
}

// Keywords under which an object with only some of `properties` declared is validated exactly as with all of them,
// as long as the ones it has stay declared. Anything else (allOf, dependencies, propertyNames, …) is compiled whole.
const PRUNABLE = new Set(["$schema", "$id", "$comment", "title", "description", "markdownDescription", "default", "examples",
  "definitions", "$defs", "type", "required", "properties", "patternProperties", "additionalProperties",
  "allowComments", "allowTrailingCommas"]);

function prunable(schema) {
  if (!object(schema.properties) || !Object.keys(schema).every(key => PRUNABLE.has(key) || key.startsWith("x-"))) return false;
  // A reference into the property map would break once that property is left out.
  return ![...nodes(schema)].some(node => REFS.some(key => typeof node[key] === "string" &&
    (node[key] === "#" || /^#\/(properties|patternProperties)\//.test(node[key]))));
}

// Compiling a large settings schema takes seconds, and the largest overflow the stack. Only the keys a value holds
// need their rules, so compile those, once per set of keys.
async function lazyCompile(schema, target) {
  const Ajv = await loadAjv(target);
  const cache = new Map();
  const validate = value => {
    const present = object(value) ? Object.keys(value).filter(key => own(schema.properties, key)).sort() : [];
    const signature = JSON.stringify(present);
    let compiled = cache.get(signature);
    if (!compiled) {
      const reduced = { ...schema, properties: Object.fromEntries(present.map(key => [key, schema.properties[key]])) };
      compiled = compileWith(Ajv, clone(reduced), target);
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      cache.set(signature, compiled);
    }
    const valid = compiled(value);
    validate.errors = compiled.errors;
    return valid;
  };
  return validate;
}

function issue(error) {
  const path = (error.instancePath ?? "").split("/").slice(1).map(unescapePointer);
  if (error.keyword === "required" && typeof error.params?.missingProperty === "string")
    path.push(error.params.missingProperty);
  if (error.keyword === "additionalProperties" && typeof error.params?.additionalProperty === "string")
    path.push(error.params.additionalProperty);
  return { message: error.message ?? "Invalid value", ...(path.length ? { path } : {}) };
}

export async function withValidation(schema, { compile, fold = false } = {}) {
  const standard = fromJSONSchema(schema, { fold });
  const target = dialect(schema);
  const source = standard["~standard"].jsonSchema.input({ target });
  // A compiler the caller supplies gets the whole schema.
  compile ??= prunable(source) ? lazyCompile : defaultCompile;
  const validate = await compile(source, target);
  if (typeof validate !== "function") throw new TypeError("Compiler must return a validation function");
  standard["~standard"].validate = value => {
    const valid = validate(value);
    if (typeof valid !== "boolean") throw new TypeError("Expected a synchronous, boolean validator");
    return valid ? { value } : { issues: (validate.errors?.length ? validate.errors.map(issue) : [{ message: "Invalid value" }]) };
  };
  return standard;
}

export async function loadStandardSchema(selection = {}, options = {}) {
  const schema = await bundleEditorSchema(editorSchemaURL(selection, options.baseURL), options);
  return withValidation(schema, options);
}
