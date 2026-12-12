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

module.exports = { coverage };
