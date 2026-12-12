// The published schemas of a tree: every APP/schemas directory, one entry per name with its variants.
const fs = require('node:fs');
const path = require('node:path');

const FILE = /^(.+?)(?:\.(lean|nested))?\.schema\.json$/;

// [{ app, name, variants: { full, lean, nested } }] with file paths.
function published(root) {
  const out = [];
  for (const app of fs.readdirSync(root).sort()) {
    const directory = path.join(root, app, 'schemas');
    if (!fs.existsSync(directory)) continue;
    const names = new Map();
    for (const file of fs.readdirSync(directory).sort()) {
      const [, name, variant = 'full'] = file.match(FILE) || [];
      if (name) names.set(name, { ...names.get(name), [variant]: path.join(directory, file) });
    }
    for (const [name, variants] of names) out.push({ app, name, variants });
  }
  return out;
}

module.exports = { published, FILE };
