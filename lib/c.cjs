// Small helpers for generators that read C source by pattern matching.

// Comments blanked, string literals kept.
const uncomment = source =>
  source.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (_, literal) => literal || ' ',
  );

// The index of the brace or parenthesis that closes the one at `open`, or -1.
function closing(text, open) {
  const [a, b] = text[open] === '{' ? ['{', '}'] : ['(', ')'];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '"') for (i++; i < text.length && text[i] !== '"'; i++) text[i] === '\\' && i++;
    else if (text[i] === a) depth++;
    else if (text[i] === b && !--depth) return i;
  }
  return -1;
}

// Splits at the commas that are not inside brackets or a string.
function split(text) {
  const parts = [];
  let depth = 0,
    start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') for (i++; i < text.length && text[i] !== '"'; i++) text[i] === '\\' && i++;
    else if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth--;
    else if (c === ',' && !depth) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

module.exports = { uncomment, closing, split };
