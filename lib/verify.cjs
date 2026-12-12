// Checks on what minimize writes: a valid schema of its dialect, no reference that leaves the file or points nowhere,
// and a lean variant that accepts exactly what the full one does.
const { isDeepStrictEqual } = require('node:util');
const { DOCS, MAPS, LISTS, SINGLE, fold, isObject } = require('./minimize.cjs');

const DIALECTS = {
  'http://json-schema.org/draft-07/schema': 'ajv',
  'https://json-schema.org/draft/2019-09/schema': 'ajv/dist/2019',
  'https://json-schema.org/draft/2020-12/schema': 'ajv/dist/2020',
};
const validators = {};

// The schema at `#` or `#/a/b` of `root`. Anything else would leave the file.
function resolve(root, ref) {
  if (ref !== '#' && !ref.startsWith('#/')) throw new Error(`Not a local reference: ${ref}`);
  let node = root;
  for (const part of ref.split('/').slice(1)) {
    const key = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~');
    node = isObject(node) || Array.isArray(node) ? (Object.hasOwn(node, key) ? node[key] : undefined) : undefined;
  }
  if (!isObject(node) && typeof node !== 'boolean') throw new Error(`Unresolved reference: ${ref}`);
  return node;
}

function* subschemas(node) {
  for (const [key, value] of Object.entries(node)) {
    if (MAPS.has(key) || key === 'definitions' || key === '$defs')
      yield* Object.values(value).filter(child => !Array.isArray(child));
    else if (Array.isArray(value)) {
      if (LISTS.has(key) || key === 'items') yield* value;
    } else if (SINGLE.has(key)) yield value;
  }
}

function validate(schema) {
  const dialect = String(schema.$schema).replace(/#$/, '');
  if (!DIALECTS[dialect]) throw new Error(`Unsupported dialect: ${schema.$schema}`);
  const Ajv = require(DIALECTS[dialect]);
  const ajv = (validators[dialect] ||= new (Ajv.default || Ajv)({
    strict: false,
    unicodeRegExp: false,
    validateFormats: false,
    logger: false,
  }));
  if (!ajv.validateSchema(schema)) throw new Error(`Invalid schema: ${ajv.errorsText(ajv.errors.slice(0, 5))}`);
  const queue = [schema];
  for (const node of queue) {
    if (!isObject(node)) continue;
    if (node.$dynamicRef !== undefined || node.$recursiveRef !== undefined)
      throw new Error('Dynamic references are not supported');
    if (node.$ref !== undefined) resolve(schema, node.$ref);
    for (const child of subschemas(node)) queue.push(child);
  }
}

// What a validator reads of `node`: references followed, documentation left out, unions of values folded.
function meaning(root, node) {
  for (const seen = new Set(); ; ) {
    if (!isObject(node)) return node;
    if (seen.has(node)) return {};
    seen.add(node);
    const out = Object.fromEntries(
      Object.entries(node).filter(
        ([key]) => !DOCS.has(key) && !['deprecated', 'definitions', '$schema', '$id'].includes(key),
      ),
    );
    const keys = Object.keys(out);
    if (keys.length === 1 && keys[0] === '$ref') node = resolve(root, out.$ref);
    else if (keys.length === 1 && keys[0] === 'allOf' && out.allOf.length === 1) node = out.allOf[0];
    else {
      for (const key of ['anyOf', 'oneOf']) {
        if (out[key])
          out[key] = fold(
            out[key].map(branch => meaning(root, branch)),
            key === 'oneOf',
          );
      }
      return out;
    }
  }
}

// Walks both graphs side by side and throws where they differ.
function equivalent(a, b) {
  const seen = new Map();
  const queue = [[a, b, '#']];
  for (const [x, y, at] of queue) {
    if (seen.get(x)?.has(y)) continue;
    if (!seen.has(x)) seen.set(x, new Set());
    seen.get(x).add(y);
    const left = meaning(a, x);
    const right = meaning(b, y);
    const differ = () => {
      throw new Error(`Variants accept different values at ${at}`);
    };
    if (!isObject(left) || !isObject(right)) {
      if (!isDeepStrictEqual(left, right)) differ();
      continue;
    }
    if (!isDeepStrictEqual(Object.keys(left).sort(), Object.keys(right).sort())) differ();
    for (const [key, value] of Object.entries(left)) {
      const other = right[key];
      if (MAPS.has(key)) {
        if (!isDeepStrictEqual(Object.keys(value).sort(), Object.keys(other).sort())) differ();
        for (const [name, child] of Object.entries(value)) {
          if (Array.isArray(child)) {
            if (!isDeepStrictEqual(child, other[name])) differ();
          } else queue.push([child, other[name], `${at}/${key}/${name}`]);
        }
      } else if (Array.isArray(value) && (LISTS.has(key) || key === 'items')) {
        if (value.length !== other.length) differ();
        value.forEach((child, index) => queue.push([child, other[index], `${at}/${key}/${index}`]));
      } else if (SINGLE.has(key)) queue.push([value, other, `${at}/${key}`]);
      else if (!isDeepStrictEqual(value, other)) differ();
    }
  }
}

module.exports = { validate, equivalent, resolve };
