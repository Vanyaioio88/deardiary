import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadDotEnv } from '../lib/env.mjs';

// loadDotEnv loads a root only once, so every case gets its own temporary project dir.
// `preset` stands in for a variable that the shell already exported before the file is read.
function loadOnce(contents, preset = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deardiary-env-'));
  fs.writeFileSync(path.join(root, '.env'), contents);
  const keys = [...contents.matchAll(/^([A-Z_]+)=/gm)].map((m) => m[1]);
  keys.forEach((k) => delete process.env[k]);
  Object.assign(process.env, preset);
  loadDotEnv(root);
  const values = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  keys.forEach((k) => delete process.env[k]);
  fs.rmSync(root, { recursive: true, force: true });
  return values;
}

test('env: first value wins for duplicates', () => {
  const env = loadOnce('DD_ENV_DUP=one\nDD_ENV_DUP=two\n');
  assert.equal(env.DD_ENV_DUP, 'one');
});

test('env: a later line fills in a value that an earlier line left blank', () => {
  const env = loadOnce('# template\nDD_ENV_BLANK=\nDD_ENV_BLANK=sk-lf-filled\nDD_ENV_STILL_BLANK=\n');
  assert.equal(env.DD_ENV_BLANK, 'sk-lf-filled');
  assert.equal(env.DD_ENV_STILL_BLANK, '');
});

test('env: a value already in the environment is never overridden, even by a duplicate line', () => {
  const env = loadOnce('DD_ENV_REAL=\nDD_ENV_REAL=from-file\n', { DD_ENV_REAL: '' });
  assert.equal(env.DD_ENV_REAL, '');

  const exported = loadOnce('DD_ENV_REAL=from-file\n', { DD_ENV_REAL: 'from-shell' });
  assert.equal(exported.DD_ENV_REAL, 'from-shell');
});

test('env: comments, blank lines and quoted values', () => {
  const env = loadOnce('\n# DD_ENV_COMMENTED=nope\nDD_ENV_QUOTED="a b"\nDD_ENV_SINGLE=\'c d\'\nno_equals_here\n');
  assert.equal(env.DD_ENV_COMMENTED, undefined);
  assert.equal(env.DD_ENV_QUOTED, 'a b');
  assert.equal(env.DD_ENV_SINGLE, 'c d');
});
