import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readPrompts, buildFallbackSource, FALLBACK_FILE, PROMPTS_DIR } from '../scripts/build-prompt-fallback.mjs';
import { FALLBACK_PROMPTS } from '../lib/prompts-fallback.mjs';
import { getPrompt, compilePrompt, listPromptVariables } from '../lib/prompts.mjs';

test('lib/prompts-fallback.mjs is in sync with prompts/*.md (run: npm run prompts:build)', () => {
  assert.equal(fs.readFileSync(FALLBACK_FILE, 'utf8'), buildFallbackSource(readPrompts()), 'fallback file is stale');
});

test('prompt helpers: variables, compilation, missing values', () => {
  assert.deepEqual(listPromptVariables('你是{{name}}，今天是{{ today }}。{{name}}'), ['name', 'today']);
  assert.equal(compilePrompt('你是{{name}}，今天是{{ today }}。', { name: '留白', today: '2026-12-16' }), '你是留白，今天是2026-12-16。');
  assert.equal(compilePrompt('a{{missing}}b'), 'ab');
  assert.equal(compilePrompt('{{ n }}', { n: 0 }), '0');
});

test('the product prompts exist and declare the variables their handlers provide', () => {
  const names = readPrompts().map((p) => p.name);
  for (const required of ['chat-system', 'search-system', 'organize-entry', 'organize-diary']) {
    assert.ok(names.includes(required), `${required}.md exists`);
  }
  const variables = Object.fromEntries(readPrompts().map((p) => [p.name, p.variables]));
  assert.deepEqual(variables['chat-system'], ['companionName', 'today', 'overview', 'stats']);
  assert.deepEqual(variables['search-system'], ['today', 'stats']);
  assert.deepEqual(variables['organize-entry'], []);
  assert.deepEqual(variables['organize-diary'], []);
});

test('without Langfuse credentials the embedded prompt is used, whatever PROMPT_LABEL says', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response('{}');
  });
  const ctx = { env: { PROMPT_LABEL: 'production' } };
  const result = await getPrompt(ctx, 'chat-system', { companionName: '留白', today: '2026-12-16', overview: 'o', stats: 's' });
  assert.equal(result.source, 'fallback');
  assert.equal(result.version, 'local');
  const vars = { companionName: '留白', today: '2026-12-16', overview: 'o', stats: 's' };
  assert.equal(result.prompt, compilePrompt(FALLBACK_PROMPTS['chat-system'], vars));
  assert.match(result.prompt, /今天是 2026-12-16/);
  assert.doesNotMatch(result.prompt, /\{\{/);
  assert.equal(calls, 0);
  assert.equal((await getPrompt({ env: { LANGFUSE_SECRET_KEY: 'sk', LANGFUSE_PROJECT_ID: 'p', PROMPT_LABEL: 'local' } }, 'search-system')).source, 'fallback');
});

test('with credentials the labelled Langfuse version wins and is cached for 60s', async (t) => {
  const ctx = { env: { LANGFUSE_SECRET_KEY: 'sk', LANGFUSE_PROJECT_ID: 'p', LANGFUSE_HOST: 'https://langfuse.test', PROMPT_LABEL: 'production' } };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization, project: init.headers['langfuse-project-id'] });
    return new Response(JSON.stringify({ name: 'chat-system', version: 7, prompt: '来自 Langfuse 的 {{companionName}}', labels: ['production'] }), { status: 200 });
  });
  const first = await getPrompt(ctx, 'chat-system', { companionName: '留白' });
  assert.equal(first.source, 'langfuse');
  assert.equal(first.version, 7);
  assert.equal(first.prompt, '来自 Langfuse 的 留白');
  const second = await getPrompt(ctx, 'chat-system', { companionName: '小满' });
  assert.equal(second.prompt, '来自 Langfuse 的 小满');
  assert.equal(calls.length, 1, 'served from cache');
  assert.equal(calls[0].url, 'https://langfuse.test/api/public/v2/prompts/chat-system?label=production');
  assert.equal(calls[0].auth, 'Bearer sk');
  assert.equal(calls[0].project, 'p');
});

test('if Langfuse fails, the embedded prompt answers instead of an error', async (t) => {
  const ctx = { env: { LANGFUSE_SECRET_KEY: 'sk', LANGFUSE_PROJECT_ID: 'p', LANGFUSE_HOST: 'https://langfuse.test', PROMPT_LABEL: 'production' } };
  t.mock.method(globalThis, 'fetch', async () => new Response('nope', { status: 500 }));
  const result = await getPrompt(ctx, 'search-system', { today: '2026-12-16', stats: 's' });
  assert.equal(result.source, 'fallback');
  assert.match(result.prompt, /记忆检索助手/);
});

test('every prompt file in prompts/ has a fallback entry and no stray files', () => {
  const files = fs.readdirSync(PROMPTS_DIR).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''));
  assert.deepEqual(Object.keys(FALLBACK_PROMPTS).sort(), files.sort());
});
