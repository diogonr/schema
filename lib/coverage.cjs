// How much of a full schema only approximates its upstream: properties of any type, without text, in open objects.
const { isObject, MAPS, LISTS, SINGLE } = require('./minimize.cjs');

const TYPING = ['type', 'enum', 'const', '$ref', 'allOf', 'anyOf', 'oneOf', 'not'];

function coverage(schema) {
  const out = { properties: 0, untyped: 0, undescribed: 0, open: 0 };
  const visit = node => {
    if (!isObject(node)) return;
    if (node.properties) {
      if (node.additionalProperties !== false) out.open++;
      for (const child of Object.values(node.properties)) {
        out.properties++;
        if (child === true || (isObject(child) && !TYPING.some(key => key in child))) out.untyped++;
        if (isObject(child) && !child.description && !child.$ref && !child.allOf) out.undescribed++;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (MAPS.has(key) || key === 'definitions') Object.values(value).forEach(visit);
      else if (LISTS.has(key) || (key === 'items' && Array.isArray(value))) value.forEach(visit);
      else if (SINGLE.has(key)) visit(value);
    }
  };
  visit(schema);
  return out;
}

// How much a share may rise unexplained: one percentage point.
const TOLERANCE = 0.01;

// The schemas of one app that are less typed or less described than `before` recorded, both as metadata.json's
// `coverage`. A change in the property count explains as much of a rise as it could cause by itself: every added
// property lacking a type or text, or every removed one having had it. A new schema has nothing to compare with.
function regressions(before = {}, after = {}) {
  const found = [];
  for (const [name, now] of Object.entries(after)) {
    const old = Object.hasOwn(before, name) && before[name];
    if (!old) continue;
    const added = Math.max(0, now.properties - old.properties);
    for (const key of ['untyped', 'undescribed']) {
      if (now[key] / now.properties <= (old[key] + added) / now.properties + TOLERANCE) continue;
      const share = ({ properties, [key]: count }) =>
        `${count} of ${properties} (${((100 * count) / properties).toFixed(1)}%)`;
      found.push(`${name}: ${key} rose from ${share(old)} to ${share(now)}`);
    }
  }
  return found;
}

module.exports = { coverage, regressions };
