// A reader of XML documents, on fast-xml-parser. The tree keeps the order of mixed content (text between inline
// elements), which the DocBook and ADMX readers need.
const { XMLParser } = require('fast-xml-parser');

// An element: { name, attributes, children }, where a child is an element or a string of text. CDATA is text.
class Element {
  constructor(name, attributes, children) {
    Object.assign(this, { name, attributes, children });
  }

  // Elements named `name` (a string or an array of them) under this one, in document order. One that matches is not
  // searched for more: the elements read this way do not nest in themselves. Elements named `skip` are left out with
  // everything in them.
  find(name, skip) {
    const names = [name].flat();
    const found = [];
    const walk = element => {
      for (const child of element.children) {
        if (typeof child === 'string' || child.name === skip) continue;
        if (names.includes(child.name)) found.push(child);
        else walk(child);
      }
    };
    walk(this);
    return found;
  }

  // The first such element, or undefined.
  first(name) {
    return this.find(name)[0];
  }

  // The text of this element and everything in it, markup left out.
  get text() {
    return this.children.map(child => (typeof child === 'string' ? child : child.text)).join('');
  }

  // The text on one line, trimmed.
  get line() {
    return this.text.replace(/\s+/g, ' ').trim();
  }
}

function build(nodes) {
  const children = [];
  for (const node of nodes) {
    if ('#text' in node) {
      if (node['#text'] !== '') children.push(String(node['#text']));
      continue;
    }
    const name = Object.keys(node).find(key => key !== ':@');
    // `?xml` declarations are not content.
    if (name.startsWith('?')) continue;
    children.push(new Element(name, { ...node[':@'] }, build(node[name])));
  }
  return children;
}

// `<!DOCTYPE …>`, with or without an internal subset. Its entities cannot be known here (they are declared in a file
// the document names), and the parser rejects the declaration that loads it.
const DOCTYPE = /<!DOCTYPE[^[>]*(?:\[[^\]]*\])?\s*>/;

// Elements that HTML writes without a closing tag.
const UNPAIRED = ['meta', 'link', 'br', 'hr', 'img', 'input'];

// Entities that are not XML's own and that one document type of the corpus uses, as the text they stand for.
const ENTITIES = { nbsp: ' ', mdash: '-', ndash: '-', hellip: '...' };

// The root element of `text`. Numeric and the five XML entities are decoded, as are `entities`; other names stay as
// written (`&MOUNT_PATH;`).
function parse(text, { entities = ENTITIES, html = false } = {}) {
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '',
    trimValues: false,
    parseTagValue: false,
    parseAttributeValue: false,
    htmlEntities: entities,
    ...(html && { unpairedTags: UNPAIRED }),
  });
  const root = build(parser.parse(text.replace(DOCTYPE, ''))).find(child => typeof child !== 'string');
  if (!root) throw new Error('No XML element');
  return root;
}

module.exports = { parse, Element };
