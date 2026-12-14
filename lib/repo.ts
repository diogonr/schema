// This checkout: where it is, git run in it, and the JSON files it holds.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.join(import.meta.dirname, '..');

export const git = (args: string[], env?: NodeJS.ProcessEnv): string =>
  execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    env: { ...process.env, ...env },
  }).trim();

// A JSON file's content: what it holds is not known here, so callers say what they read.
export const load = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
