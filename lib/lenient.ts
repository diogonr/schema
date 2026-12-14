// SchemaStore's authoring rules on strictness: a user upgrades a program without repinning its schema, so a key or a
// value this release does not list must not fail. https://github.com/SchemaStore/schemastore/blob/master/CONTRIBUTING.md
import type { Schema } from './emit.ts';
import { isObject, LISTS, MAPS, SINGLE } from './minimize.ts';

// The mark on a branch this module adds, which the published schemas keep: `$comment` is the one free keyword
// SchemaStore's validator allows. A consumer that pins a release reads such a branch as not from upstream.
export const LENIENT = 'lenient';
const fallback = (type: string): Schema => ({ type, $comment: LENIENT });

const LABELS = ['enum', 'const', 'enumDescriptions', 'markdownEnumDescriptions', 'enumItemLabels'];

// The types of the values a schema lists that need a fallback. Booleans and null have no other values to come.
function listed(node: unknown): string[] {
  if (!isObject(node)) return [];
  const values: unknown[] = 'const' in node ? [node.const] : node.enum || [];
  const types = values.map(value => typeof value).filter(type => type === 'string' || type === 'number');
  return [...new Set(types)];
}
// Whether a branch accepts every value of a type.
const accepts = (node: unknown, type: string): boolean =>
  isObject(node) &&
  ([] as string[]).concat(node.type ?? []).includes(type) &&
  Object.keys(node).every(key => ['type', 'description', 'title', '$comment'].includes(key));

// `union` says that the node is a branch of an `anyOf`, which then takes the fallback itself.
export function lenient(node: Schema, union = false): Schema {
  if (!isObject(node)) return node;
  const out: Schema = {};
  for (const [key, value] of Object.entries(node)) {
    if ((key === 'additionalProperties' || key === 'unevaluatedProperties') && value === false) continue;
    // A closed list of key names is a closed object.
    if (key === 'propertyNames' && value?.enum) continue;
    // Conditions stay exact: loosening one changes which rules apply.
    if (key === 'not' || key === 'if') out[key] = value;
    else if (MAPS.has(key) || key === 'definitions' || key === '$defs')
      out[key] = Object.fromEntries(
        Object.entries<Schema>(value).map(([name, child]) => [name, Array.isArray(child) ? child : lenient(child)]),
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
    const missing = [...new Set<string>(out.anyOf.flatMap(listed))].filter(
      type => !out.anyOf.some((branch: Schema) => accepts(branch, type)),
    );
    out.anyOf = [...out.anyOf, ...missing.map(fallback)];
  }
  const types = union ? [] : listed(out);
  if (!types.length) return out;
  const values: Schema = {};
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
