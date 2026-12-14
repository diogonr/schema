// SchemaStore's authoring rules on strictness: a user upgrades a program without repinning its schema, so a key or a
// value this release does not list must not fail. https://github.com/SchemaStore/schemastore/blob/master/CONTRIBUTING.md
const { isObject, MAPS, LISTS, SINGLE } = require('./minimize.cjs');

// The mark on a branch this module adds, which the published schemas keep: `$comment` is the one free keyword
// SchemaStore's validator allows. A consumer that pins a release reads such a branch as not from upstream.
const LENIENT = 'lenient';
const fallback = type => ({ type, $comment: LENIENT });

const LABELS = ['enum', 'const', 'enumDescriptions', 'markdownEnumDescriptions', 'enumItemLabels'];

// The types of the values a schema lists that need a fallback. Booleans and null have no other values to come.
function listed(node) {
  if (!isObject(node)) return [];
  const values = 'const' in node ? [node.const] : node.enum || [];
  return [...new Set(values.map(value => typeof value).filter(type => type === 'string' || type === 'number'))];
}
// Whether a branch accepts every value of a type.
const accepts = (node, type) =>
  isObject(node) &&
  [].concat(node.type ?? []).includes(type) &&
  Object.keys(node).every(key => ['type', 'description', 'title', '$comment'].includes(key));

// `union` says that the node is a branch of an `anyOf`, which then takes the fallback itself.
function lenient(node, union = false) {
  if (!isObject(node)) return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if ((key === 'additionalProperties' || key === 'unevaluatedProperties') && value === false) continue;
    // A closed list of key names is a closed object.
    if (key === 'propertyNames' && value?.enum) continue;
    // Conditions stay exact: loosening one changes which rules apply.
    if (key === 'not' || key === 'if') out[key] = value;
    else if (MAPS.has(key) || key === 'definitions' || key === '$defs')
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, Array.isArray(child) ? child : lenient(child)]),
      );
    else if (Array.isArray(value) && (LISTS.has(key) || key === 'items'))
      out[key] = value.map(child => lenient(child, key === 'anyOf' || key === 'oneOf'));
    else if (SINGLE.has(key)) out[key] = lenient(value);
    else out[key] = value;
  }
  // Open branches overlap, and `oneOf` rejects a value two of them accept.
  if (out.oneOf) {
    if (out.anyOf) out.allOf = [...(out.allOf || []), { anyOf: out.oneOf }];
    else out.anyOf = out.oneOf;
    delete out.oneOf;
  }
  if (out.anyOf) {
    const missing = [...new Set(out.anyOf.flatMap(listed))].filter(type => !out.anyOf.some(b => accepts(b, type)));
    out.anyOf = [...out.anyOf, ...missing.map(fallback)];
  }
  const types = union ? [] : listed(out);
  if (!types.length) return out;
  const values = {};
  for (const key of LABELS)
    if (key in out) {
      values[key] = out[key];
      delete out[key];
    }
  const branches = [values, ...types.map(fallback)];
  if (out.anyOf) out.allOf = [...(out.allOf || []), { anyOf: branches }];
  else out.anyOf = branches;
  return out;
}

module.exports = { lenient, LENIENT };
