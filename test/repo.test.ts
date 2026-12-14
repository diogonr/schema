import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { git, load, ROOT } from '../lib/repo.ts';

test('repo: the root is the checkout, and git runs in it with the environment it is given', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'package.json')));
  assert.equal(git(['rev-parse', '--is-inside-work-tree']), 'true');
  assert.equal(
    git(['config', '--get', 'schemas.test'], {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'schemas.test',
      GIT_CONFIG_VALUE_0: 'x',
    }),
    'x',
  );
  assert.throws(() => git(['no-such-command']));
});

test('repo: a JSON file is read as it is', t => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-')), 'a.json');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  fs.writeFileSync(file, '{"a":[1,2]}');
  assert.deepEqual(load(file), { a: [1, 2] });
  assert.equal(load(path.join(ROOT, 'package.json')).type, 'module');
});
