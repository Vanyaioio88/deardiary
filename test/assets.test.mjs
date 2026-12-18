// Regression guard for the outage that shipped a half-committed change: app.js imported
// ./agent-stream.js and ./memory-snapshot.js before those files were added to Git, so the
// deployed page could not boot. Every relative module import in shipped code must resolve.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_ROOTS = ['public', 'lib', 'api', 'functions', 'eval', 'scripts'];
const ROOT_FILES = ['server.mjs', 'worker.mjs'];

function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (/\.(?:m?js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('every relative module import in shipped code resolves to a file', () => {
  const files = [
    ...CODE_ROOTS.flatMap((dir) => listFiles(path.join(ROOT, dir))),
    ...ROOT_FILES.map((name) => path.join(ROOT, name)),
  ];
  const missing = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = path.resolve(path.dirname(file), match[1].split(/[?#]/)[0]);
      if (!fs.existsSync(target)) {
        missing.push(`${path.relative(ROOT, file)} -> ${match[1]}`);
      }
    }
  }
  assert.deepEqual(missing, [], `unresolved imports:\n${missing.join('\n')}`);
});

test('index.html loads the module entry and every local static asset it names', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const refs = [...html.matchAll(/(?:src|href)=["'](\/[^"'#?]+)/g)].map((m) => m[1]);
  assert.ok(refs.includes('/app.js'), 'the module entry script is present');
  const missing = refs.filter((ref) => !fs.existsSync(path.join(ROOT, 'public', ref.slice(1))));
  assert.deepEqual(missing, [], `missing asset references:\n${missing.join('\n')}`);
});

test('the streaming chat endpoint exists for every hosted runtime', () => {
  for (const rel of ['api/ai/agent/chat.js', 'functions/api/ai/agent/chat.js']) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} must exist in the deployed tree`);
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(source, /runChatStream/);
  }
});
