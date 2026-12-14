// A reader of XML documents, on fast-xml-parser. The tree keeps the order of mixed content (text between inline
// elements), which the DocBook and ADMX readers need.
import { XMLParser } from 'fast-xml-parser';

// An element: { name, attributes, children }, where a child is an element or a string of text. CDATA is text.
export class Element {
  name: string;
  attributes: Record<string, string>;
  children: (Element | string)[];

  constructor(name: string, attributes: Record<string, string>, children: (Element | string)[]) {
    this.name = name;
    this.attributes = attributes;
    this.children = children;
  }

  // Elements named `name` (a string or an array of them) under this one, in document order. One that matches is not
  // searched for more: the elements read this way do not nest in themselves. Elements named `skip` are left out with
  // everything in them.
  find(name: string | string[], skip?: string): Element[] {
    const names = [name].flat();
    const found: Element[] = [];
    const walk = (element: Element) => {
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
  first(name: string | string[]): Element | undefined {
    return this.find(name)[0];
  }

  // The text of this element and everything in it, markup left out.
  get text(): string {
    return this.children.map(child => (typeof child === 'string' ? child : child.text)).join('');
  }

  // The text on one line, trimmed.
  get line(): string {
    return this.text.replace(/\s+/g, ' ').trim();
  }
}

type Parsed = Record<string, unknown>;

function build(nodes: Parsed[]): (Element | string)[] {
  const children: (Element | string)[] = [];
  for (const node of nodes) {
    if ('#text' in node) {
      if (node['#text'] !== '') children.push(String(node['#text']));
      continue;
    }
    const name = Object.keys(node).find(key => key !== ':@') as string;
    // `?xml` declarations are not content.
    if (name.startsWith('?')) continue;
    children.push(new Element(name, { ...(node[':@'] as Record<string, string>) }, build(node[name] as Parsed[])));
  }
  return children;
}

// `<!DOCTYPE …>`, with or without an internal subset. Its entities cannot be known here (they are declared in a file
// the document names), and the parser rejects the declaration that loads it.
const DOCTYPE = /<!DOCTYPE[^[>]*(?:\[[^\]]*\])?\s*>/;

// Elements that HTML writes without a closing tag.
const UNPAIRED = ['meta', 'link', 'br', 'hr', 'img', 'input'];

// Entities that are not XML's own and that one document type of the corpus uses, as the text they stand for.
const ENTITIES: Record<string, string> = { nbsp: ' ', mdash: '-', ndash: '-', hellip: '...' };

// The root element of `text`. Numeric and the five XML entities are decoded, as are `entities`; other names stay as
// written (`&MOUNT_PATH;`).
function parse(text: string, { entities = ENTITIES, html = false } = {}): Element {
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '',
    trimValues: false,
    parseTagValue: false,
    parseAttributeValue: false,
    // The parser takes a flag here, and what it gets is the map: any map turns its HTML entity table on.
    htmlEntities: entities as unknown as boolean,
    ...(html && { unpairedTags: UNPAIRED }),
  });
  const root = build(parser.parse(text.replace(DOCTYPE, ''))).find(child => typeof child !== 'string');
  if (!root) throw new Error('No XML element');
  return root as Element;
}

export { parse };
