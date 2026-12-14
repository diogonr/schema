// The published schemas of a tree: every APP or VENDOR/APP folder with a metadata.json, one entry per name with its variants.
import fs from 'node:fs';
import path from 'node:path';
import { DIRS, folder } from './catalog.ts';

export const FILE = /^(.+?)(?:\.(lean|nested))?\.schema\.json$/;

// [{ app, name, variants: { full, lean, nested } }] with file paths.
export function published(root: string): { app: string; name: string; variants: Record<string, string> }[] {
  const out = [];
  const named = new Map(Object.keys(DIRS).map(app => [folder(app), app]));
  const list = (parent: string) =>
    fs
      .readdirSync(path.join(root, parent), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map(entry => path.posix.join(parent, entry.name));
  const found = list('.')
    .flatMap(top => [top, ...list(top)])
    .filter(dir => fs.existsSync(path.join(root, dir, 'metadata.json')));
  for (const [app, dir] of found.map(dir => [named.get(dir) ?? dir, dir]).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const directory = path.join(root, dir);
    const names = new Map();
    for (const file of fs.readdirSync(directory).sort()) {
      const [, name, variant = 'full'] = file.match(FILE) || [];
      if (name) names.set(name, { ...names.get(name), [variant]: path.join(directory, file) });
    }
    for (const [name, variants] of names) out.push({ app, name, variants });
  }
  return out;
}
