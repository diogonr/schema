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

// The sysctl constants and arithmetic of the old text reader, kept for generate/systemd/parsers.cjs until it reads
// syntax trees too; then this file goes.
const CONSTANTS = {
  SYSCTL_ZERO: 0,
  SYSCTL_ONE: 1,
  SYSCTL_TWO: 2,
  SYSCTL_THREE: 3,
  SYSCTL_FOUR: 4,
  SYSCTL_ONE_HUNDRED: 100,
  SYSCTL_TWO_HUNDRED: 200,
  SYSCTL_ONE_THOUSAND: 1000,
  SYSCTL_THREE_THOUSAND: 3000,
  SYSCTL_INT_MAX: 2147483647,
  SYSCTL_MAXOLDUID: 65535,
  SYSCTL_NEG_ONE: -1,
  SYSCTL_LONG_ZERO: 0,
  SYSCTL_LONG_ONE: 1,
  INT_MAX: 2147483647,
  INT_MIN: -2147483648,
  UINT_MAX: 4294967295,
  U8_MAX: 255,
  U16_MAX: 65535,
  USHRT_MAX: 65535,
};

// The number a C expression stands for, or undefined. Only digits and operators are ever evaluated.
function evaluate(expression, lookup, depth = 0) {
  if (!expression || depth > 5) return;
  const value = expression.trim().replace(/^\(\s*(?:void|unsigned\s+\w+|int|long)\s*\*?\s*\)\s*/, '');
  const fixed = value.match(/^&\s*sysctl_(?:long_)?vals\[(\d+)\]$/);
  if (fixed) return Object.values(CONSTANTS)[Number(fixed[1])];
  let unknown = false;
  const numbers = value
    .replace(/^&\s*/, '')
    .replace(/\b(0x[\da-f]+|\d+)[ul]*\b/gi, (_, n) => String(Number(n)))
    .replace(/\b[A-Za-z_]\w*\b/g, word => {
      const known = Object.hasOwn(CONSTANTS, word) ? CONSTANTS[word] : evaluate(lookup(word), lookup, depth + 1);
      if (known === undefined) unknown = true;
      return `(${known})`;
    });
  if (unknown || !/^[\d\s()+\-*/<>]+$/.test(numbers)) return;
  try {
    const result = Math.trunc(new Function(`return (${numbers});`)());
    return Number.isSafeInteger(result) ? result : undefined;
  } catch {}
}

module.exports = { uncomment, closing, split, evaluate };
