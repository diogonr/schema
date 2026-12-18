// The inputs of the Quadlet dry-run probes, shared with the oracle so recordings and examples use the same text.
export type Pair = [string, string];
export const BASE: Record<string, Record<string, string>> = {
  Container: { Image: 'localhost/base' },
  Build: { File: '/tmp/Containerfile', ImageTag: 'localhost/base' },
  Kube: { Yaml: '/tmp/base.yml' },
  Image: { Image: 'localhost/base' },
};
export const REPLACEMENT = 'A=updated';

export function probeText(section: string, key: string, values: string[], base = BASE[section] ?? {}): string {
  const lines = [
    ...Object.entries(base).map(([name, value]) => `${name}=${value}`),
    ...values.map(value => `${key}=${value}`),
  ];
  return `[${section}]\n${lines.join('\n')}\n`;
}

export interface ProbeSample {
  pair: Pair;
  base: Record<string, string>;
  replacement?: string;
}

export interface Evidence {
  version: string;
  observed: Record<string, string>;
  // Older recordings contain only the rule. A sample is recorded when the probe succeeds.
  samples?: Record<string, ProbeSample>;
}
