// Oracle probes supply native text and the corresponding strings. Keep the probes the published schema can express.
import type { Schema } from '../lib/emit.ts';
import type { FormatExample } from '../lib/format.ts';
import { isObject } from '../lib/minimize.ts';
import { schemastore } from '../lib/verify.ts';

// A number must round-trip exactly (no octal, units or rounding). When a boolean is required, the oracles'
// yes/no samples are its native spelling.
function typed(value: unknown, booleans = false): unknown {
  if (booleans && value === 'yes') return true;
  if (booleans && value === 'no') return false;
  if (typeof value === 'string' && value !== '' && Number.isFinite(Number(value)) && String(Number(value)) === value)
    return Number(value);
  if (Array.isArray(value)) return value.map(child => typed(child, booleans));
  if (isObject(value))
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, typed(child, booleans)]));
  return value;
}

export function schemaExamples(schema: Schema, probes: FormatExample[]): FormatExample[] {
  const ajv = schemastore(String(schema.$schema).replace(/#$/, ''));
  const validate = ajv.compile(schema);
  try {
    return probes.flatMap(({ input, output }) => {
      const candidates = [typed(input), input, typed(input, true)] as FormatExample['input'][];
      const accepted = candidates.find(candidate => validate(candidate));
      return accepted ? [{ input: accepted, output }] : [];
    });
  } finally {
    ajv.removeSchema(schema);
  }
}
