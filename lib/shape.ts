// The schema shapes generators keep writing the same way. Each reproduces what the copies it replaces wrote, key order
// included; `minimize` sorts keywords later, so only the order a helper's own keys come in is kept.
import { DIALECT, type Schema } from './emit.ts';

// The head of a schema document. `rest` is its body: `properties`, `additionalProperties` and so on.
export const document = ({ title, ...rest }: { title: string } & Schema): Schema => ({
  $schema: DIALECT,
  title,
  type: 'object',
  ...rest,
});

// A value that may also be written as a list of them, as a directive that can repeat.
export const many = (schema: Schema): Schema => ({ anyOf: [schema, { type: 'array', items: schema }] });

export interface AnyCaseOptions {
  // Escapes the characters that are no letters, for a word that may have regular expression characters.
  escape?: boolean;
  // `[Oo]` in place of `[oO]`.
  upperFirst?: boolean;
}

// `on` as `[oO][nN]`; characters that are no letters stay as they are.
export const anyCase = (word: string, { escape = false, upperFirst = false }: AnyCaseOptions = {}): string =>
  [...word]
    .map(c => {
      if (!/[a-z]/i.test(c)) return escape ? escapeRegExp(c) : c;
      const pair = [c.toLowerCase(), c.toUpperCase()];
      return `[${(upperFirst ? pair.reverse() : pair).join('')}]`;
    })
    .join('');

// A text as a regular expression that matches it as written.
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface ChoiceOptions {
  // The words for on and off. If the choice lists either, the JSON view may give `true` and `false` as well.
  booleans?: readonly [string, string];
  // Words that are numbers (`0`, `1`, `2`) may be given as integers too.
  digits?: boolean;
  // For an upstream that compares the words whatever their case. The enum is there for completion, the pattern for
  // the other spellings, and booleans become a branch of their own.
  ignoreCase?: boolean;
}

// One of `words`.
export function choice(words: string[], { booleans, digits = false, ignoreCase = false }: ChoiceOptions = {}): Schema {
  const flags = booleans?.some(word => words.includes(word)) ? [true, false] : [];
  if (ignoreCase)
    return {
      anyOf: [
        { type: 'string', enum: words },
        ...(flags.length ? [{ type: 'boolean' }] : []),
        { type: 'string', pattern: `^(${words.map(word => anyCase(word)).join('|')})$` },
      ],
    };
  const counts = digits ? words.filter(word => /^\d+$/.test(word)).map(Number) : [];
  if (!flags.length && !counts.length) return { type: 'string', enum: words };
  const type = ['string', ...(flags.length ? ['boolean'] : []), ...(counts.length ? ['integer'] : [])];
  return { type, enum: [...words, ...flags, ...counts] };
}

export interface IntegerOptions {
  // The width of the C type: sets the range it holds.
  bits?: number;
  unsigned?: boolean;
  // Replace what `bits` and `unsigned` give.
  minimum?: number;
  maximum?: number;
}

// An integer of a C type, or one with limits. Without `bits` an unsigned one has a minimum only, and a signed one none.
export function integer({ bits, unsigned = false, minimum, maximum }: IntegerOptions = {}): Schema {
  const range: { low?: number; high?: number } =
    bits === undefined
      ? {}
      : unsigned
        ? { low: 0, high: 2 ** bits - 1 }
        : { low: -(2 ** (bits - 1)), high: 2 ** (bits - 1) - 1 };
  const low = minimum ?? (unsigned ? 0 : range.low);
  const high = maximum ?? range.high;
  return { type: 'integer', ...(low !== undefined && { minimum: low }), ...(high !== undefined && { maximum: high }) };
}

export interface IniOptions {
  properties: Record<string, Schema>;
  required?: string[];
  // The pattern of the keys that are free: INI readers skip `X-` ones. `false` for a format that has none.
  extension?: string | false;
  // Other keys that are matched by a pattern.
  patterns?: Record<string, Schema>;
  // What any other key holds. By default there is none.
  additionalProperties?: Schema | boolean;
}

// One group of an INI file: its keys, and the `X-` extension keys that any group may have.
export function ini({
  properties,
  required = [],
  extension = '^X-',
  patterns = {},
  additionalProperties = false,
}: IniOptions): Schema {
  const patternProperties = { ...(extension && { [extension]: {} }), ...patterns };
  return {
    type: 'object',
    additionalProperties,
    ...(required.length && { required }),
    properties,
    ...(Object.keys(patternProperties).length && { patternProperties }),
  };
}

// The record with its keys in order: by code unit, or by the locale's collation for an upstream that sorts that way.
export function sorted<T>(record: Record<string, T>, { locale = false } = {}): Record<string, T> {
  const order = locale
    ? ([a]: [string, T], [b]: [string, T]) => a.localeCompare(b)
    : ([a]: [string, T], [b]: [string, T]) => (a < b ? -1 : 1);
  return Object.fromEntries(Object.entries(record).sort(order));
}

// The schema marked deprecated, with `message` for an editor to show.
export const deprecated = (schema: Schema, message?: string): Schema => ({
  ...schema,
  deprecated: true,
  ...(message && { deprecationMessage: message }),
});
