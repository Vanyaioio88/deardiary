import test from 'node:test';
import assert from 'node:assert/strict';
import { chatCompletion } from '../lib/llm.mjs';
import { runAgent } from '../lib/agent.mjs';
import { getAiConfig } from '../lib/ai.mjs';
import { createMemoryIndex } from '../lib/memory-index.mjs';
import { createToolRunner, toolSchemas, READ_TOOL_NAMES } from '../lib/tools.mjs';
import { NOOP_TRACE } from '../lib/tracing.mjs';
import { testContext, testConfig, scriptedFetch, completion, toolCall, sseResponse, textDelta, jsonResponse, fakeTrace } from './helpers.mjs';

const messages = [{ role: 'user', content: '我最近怎么样' }];
const deepseek = (env = {}) => testConfig({ AI_BASE_URL: 'https://api.deepseek.com', AI_MODEL: 'deepseek-flash', ...env });
const withReasoning = (text, extra = {}) =>
  jsonResponse({ choices: [{ message: { role: 'assistant', content: text, reasoning_content: '先想一想再回答', ...extra }, finish_reason: extra.tool_calls ? 'tool_calls' : 'stop' }] });

test('reasoning comes back from the model and is sent again with the tool call on the next step', async (t) => {
  const fetchMock = scriptedFetch([withReasoning('', { tool_calls: [toolCall('search_memory', { query: '跑步' })] }), completion('你最近开始跑步了。')]);
  t.mock.method(globalThis, 'fetch', fetchMock);

  const index = createMemoryIndex({ entries: [{ id: 'e1', date: '2026-12-10', text: '今天跑了五公里' }] });
  const result = await runAgent(deepseek({ AI_THINKING: 'enabled' }), {
    trace: NOOP_TRACE,
    systemPrompt: 'sys',
    messages,
    tools: toolSchemas(READ_TOOL_NAMES),
    execute: (call) => createToolRunner({ index, today: '2026-12-16' })(call),
  });

  assert.equal(result.text, '你最近开始跑步了。');
  // DeepSeek answers 400 when a request with tools omits the reasoning of the previous step.
  assert.equal(fetchMock.requests[1].body.messages[2].reasoning_content, '先想一想再回答');
  assert.equal(fetchMock.requests[1].body.messages[2].tool_calls[0].function.name, 'search_memory');
  // The final answer carries no tool call, so nothing about reasoning is attached to it.
  assert.equal('reasoning_content' in (fetchMock.requests[1].body.messages[1] || {}), false);
  assert.equal(result.text.includes('先想一想'), false);
});

test('streamed reasoning deltas are kept apart from the text shown to the user', async (t) => {
  const chunks = [
    { choices: [{ delta: { reasoning_content: '用户在问' } }] },
    { choices: [{ delta: { reasoning_content: '最近的状态' } }] },
    textDelta('你'),
    textDelta('好', 'stop'),
    { choices: [], usage: { prompt_tokens: 9, completion_tokens: 7, total_tokens: 16, completion_tokens_details: { reasoning_tokens: 5 } } },
  ];
  t.mock.method(globalThis, 'fetch', scriptedFetch([sseResponse(chunks)]));

  const shown = [];
  const result = await chatCompletion(deepseek({ AI_THINKING: 'enabled' }), {
    systemPrompt: 'sys',
    messages,
    stream: true,
    onDelta: (text) => shown.push(text),
  });
  assert.deepEqual(shown, ['你', '好']);
  assert.equal(result.text, '你好');
  assert.equal(result.reasoning, '用户在问最近的状态');
  assert.deepEqual(result.usage, { input: 9, output: 7, total: 16, reasoning: 5 });
});

test('a reply that only contains reasoning counts as no answer', async (t) => {
  t.mock.method(globalThis, 'fetch', scriptedFetch([withReasoning('')]));
  await assert.rejects(chatCompletion(deepseek({ AI_THINKING: 'enabled' }), { systemPrompt: 'sys', messages }), /模型未返回内容/);
});

test('the thinking switch is sent to DeepSeek only, and a call can override the config', async (t) => {
  const fetchMock = scriptedFetch([completion('ok')]);
  t.mock.method(globalThis, 'fetch', fetchMock);

  await chatCompletion(deepseek({ AI_THINKING: 'disabled' }), { systemPrompt: 'sys', messages });
  await chatCompletion(deepseek(), { systemPrompt: 'sys', messages, thinking: 'enabled' });
  await chatCompletion(deepseek({ AI_THINKING: 'disabled' }), { systemPrompt: 'sys', messages, thinking: '' });
  // Another OpenAI-compatible endpoint would reject a field it does not know.
  await chatCompletion(testConfig({ AI_THINKING: 'disabled' }), { systemPrompt: 'sys', messages });

  const bodies = fetchMock.requests.map((r) => r.body);
  assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
  assert.deepEqual(bodies[1].thinking, { type: 'enabled' });
  assert.equal('thinking' in bodies[2], false);
  assert.equal('thinking' in bodies[3], false);
});

test('AI_THINKING accepts only "enabled" and "disabled"; anything else is left to the provider', () => {
  const thinking = (value) => getAiConfig(testContext({ AI_THINKING: value })).thinking;
  assert.equal(thinking(' ENABLED '), 'enabled');
  assert.equal(thinking('disabled'), 'disabled');
  assert.equal(thinking('maybe'), '');
  assert.equal(thinking(undefined), '');
});

test('reasoning tokens are reported apart in usage and on the Langfuse span, without the reasoning text', async (t) => {
  const usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, completion_tokens_details: { reasoning_tokens: 40 } };
  t.mock.method(globalThis, 'fetch', scriptedFetch([jsonResponse({ choices: [{ message: { role: 'assistant', content: '答', reasoning_content: '很长的思考' }, finish_reason: 'stop' }], usage })]));
  const trace = fakeTrace();

  const result = await chatCompletion(deepseek({ AI_THINKING: 'enabled' }), { systemPrompt: 'sys', messages, trace });
  assert.deepEqual(result.usage, { input: 100, output: 50, total: 150, reasoning: 40 });
  const span = trace.allSpans[0];
  assert.deepEqual(span.usage, { input: 100, output: 50, total: 150, reasoning: 40 });
  // fakeTrace keeps attributes and metadata in one bag.
  assert.equal(span.metadata.reasoningChars, 5);
  // Diary-related reasoning is not uploaded; only its size is.
  assert.equal(JSON.stringify(span).includes('很长的思考'), false);
});
