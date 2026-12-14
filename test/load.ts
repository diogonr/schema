// Tests reach a generator by its app (or its path under generate/) through this, so a generator that moves from
// generate/APP.cjs to generate/APP.ts needs no change in them.
import fs from 'node:fs';
import path from 'node:path';
import { folder } from '../lib/catalog.ts';
import { ROOT } from '../lib/repo.ts';

// The module of `generate/<folder>.ts`, else the `module.exports` of `generate/<folder>.cjs`. Its exports are the
// generator's own, which tests call as they are, so they are not typed here.
// biome-ignore lint/suspicious/noExplicitAny: each generator exports what suits it
export async function generator(app: string): Promise<any> {
  const base = path.join(ROOT, 'generate', folder(app));
  if (fs.existsSync(`${base}.ts`)) return import(`${base}.ts`);
  return (await import(`${base}.cjs`)).default;
}
