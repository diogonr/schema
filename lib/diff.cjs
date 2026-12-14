// What changed between two releases of a schema, and which changes can reject a file that was valid before.
// An approximation: unions are read as the union of their branches, and patterns are not compared by meaning.
const { isDeepStrictEqual } = require('node:util');

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const escape = key => key.replace(/~/g, '~0').replace(/\//g, '~1');
const LOWER = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'];
const UPPER = ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'];

// `node` with its references and `allOf` wrappers merged into one object.
function view(root, node, seen = new Set()) {
  if (!isObject(node)) return node === false ? { not: {} } : {};
  if (seen.has(node)) return {};
  seen.add(node);
  let { $ref, allOf, ...rest } = node;
  const parts = [...(allOf || [])];
  if ($ref?.startsWith('#')) {
    parts.push(
      $ref
        .split('/')
        .slice(1)
        .reduce((at, part) => at?.[decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~')], root),
    );
  }
  for (const part of parts) rest = { ...view(root, part, seen), ...rest };
  return rest;
}

// The types and the listed values a node accepts; null means any.
function accepts(root, node, depth = 0) {
  const v = view(root, node);
  const branches = v.anyOf || v.oneOf;
  if (branches && depth < 4) {
    const all = branches.map(branch => accepts(root, branch, depth + 1));
    const union = field => (all.some(a => a[field] === null) ? null : new Set(all.flatMap(a => [...a[field]])));
    return { types: union('types'), values: union('values') };
  }
  const values = 'const' in v ? [v.const] : v.enum;
  const types =
    v.type !== undefined
      ? [v.type].flat()
      : values
        ? values.map(x => (x === null ? 'null' : Array.isArray(x) ? 'array' : typeof x))
        : null;
  return { types: types && new Set(types), values: values ? new Set(values.map(x => JSON.stringify(x))) : null };
}

// Definition names change between releases, so what is compared is what they hold, a few levels deep.
const expand = (root, node, depth = 0) =>
  Array.isArray(node)
    ? node.map(child => expand(root, child, depth))
    : !isObject(node)
      ? node
      : depth > 4
        ? null
        : Object.fromEntries(
            Object.entries(view(root, node)).map(([key, child]) => [key, expand(root, child, depth + 1)]),
          );

const deprecated = node => Boolean(node.deprecated || node.deprecationMessage);
const annotationless = node =>
  Object.fromEntries(
    Object.entries(node).filter(
      ([key]) =>
        ![
          'properties',
          'items',
          'additionalProperties',
          'patternProperties',
          'definitions',
          '$id',
          '$schema',
          '$comment',
        ].includes(key),
    ),
  );

function diff(before, after) {
  const out = { added: [], removed: [], deprecated: [], modified: [], breaking: [] };
  const seen = new Set();
  const queue = [[before, after, '']];
  for (const [a, b, at] of queue) {
    if (seen.size > 20000 || at.split('/').length > 16) continue;
    const id = `${at}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const left = view(before, a);
    const right = view(after, b);
    const breaking = reason => out.breaking.push({ path: at || '/', reason });
    if (deprecated(right) && !deprecated(left)) out.deprecated.push(at || '/');
    if (!isDeepStrictEqual(expand(before, annotationless(left)), expand(after, annotationless(right))))
      out.modified.push(at || '/');
    const old = accepts(before, a);
    const now = accepts(after, b);
    const fits = type => now.types.has(type) || (type === 'integer' && now.types.has('number'));
    if (now.types && (!old.types || ![...old.types].every(fits))) breaking('narrowed type');
    if (now.values && !old.values) breaking('now limited to listed values');
    else if (now.values && [...old.values].some(value => !now.values.has(value))) breaking('removed enum value');
    if ((right.required || []).some(key => !(left.required || []).includes(key))) breaking('new required property');
    for (const key of LOWER) if (right[key] !== undefined && !(left[key] >= right[key])) breaking(`stricter ${key}`);
    for (const key of UPPER) if (right[key] !== undefined && !(left[key] <= right[key])) breaking(`stricter ${key}`);
    for (const key of ['pattern', 'format', 'uniqueItems', 'not']) {
      if (right[key] !== undefined && !isDeepStrictEqual(expand(before, left[key]), expand(after, right[key])))
        breaking(`new or changed ${key}`);
    }
    if (right.additionalProperties === false && left.additionalProperties !== false && left.type !== undefined)
      breaking('no longer accepts unknown keys');
    const was = left.properties || {};
    const is = right.properties || {};
    for (const key of Object.keys(is)) {
      const path = `${at}/${escape(key)}`;
      if (!Object.hasOwn(was, key)) out.added.push(path);
      else queue.push([was[key], is[key], path]);
    }
    for (const key of Object.keys(was)) {
      if (Object.hasOwn(is, key)) continue;
      out.removed.push(`${at}/${escape(key)}`);
      if (right.additionalProperties === false)
        out.breaking.push({ path: `${at}/${escape(key)}`, reason: 'removed property' });
    }
    for (const key of ['items', 'additionalProperties']) {
      if (isObject(left[key]) && isObject(right[key]))
        queue.push([left[key], right[key], `${at}/*`.concat(key === 'items' ? '[]' : '')]);
    }
    for (const [pattern, child] of Object.entries(right.patternProperties || {})) {
      if (left.patternProperties?.[pattern])
        queue.push([left.patternProperties[pattern], child, `${at}/(${escape(pattern)})`]);
    }
  }
  return out;
}

module.exports = { diff };
