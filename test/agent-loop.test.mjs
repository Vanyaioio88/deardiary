import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from '../lib/agent.mjs';
import { runChatStream, handleChat, handleSearch } from '../lib/ai.mjs';
import { createMemoryIndex } from '../lib/memory-index.mjs';
import { createToolRunner, toolSchemas, CHAT_TOOL_NAMES, READ_TOOL_NAMES } from '../lib/tools.mjs';
import { NOOP_TRACE } from '../lib/tracing.mjs';
import { testContext, testConfig, scriptedFetch, stalledFetch, completion, toolCall, sseResponse, textDelta, jsonResponse, fakeTrace } from './helpers.mjs';
import { tryParseJson } from '../lib/agent.mjs';

const messages = [{ role: 'user', content: '我最近怎么样' }];
const base = testContext();

test('agent loop runs a tool call, feeds the result back, and returns the final answer', async (t) => {
  const fetchMock = scriptedFetch([
    completion('', { toolCalls: [toolCall('search_memory', { query: '跑步', limit: 3 })], finish: 'tool_calls' }),
    completion('你最近开始跑步了，挺好的。'),
  ]);
  t.mock.method(globalThis, 'fetch', fetchMock);

  const index = createMemoryIndex({ entries: [{ id: 'e1', date: '2026-12-10', text: '今天跑了五公里', summary: '跑步五公里' }] });
  const seen = [];
  const events = [];
  const result = await runAgent(testConfig(), {
    trace: NOOP_TRACE,
    systemPrompt: 'sys',
    messages,
    tools: toolSchemas(READ_TOOL_NAMES),
    execute: (call) => {
      seen.push(call);
      return createToolRunner({ index, today: '2026-12-16' })(call);
    },
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.text, '你最近开始跑步了，挺好的。');
  assert.equal(result.steps, 2);
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.finishReason, 'stop');
  assert.equal(seen[0].args.query, '跑步');
  assert.equal(result.usage.total, 30);

  // system, user, the assistant's tool call, then the tool result — all sent back on step 2.
  const second = fetchMock.requests[1].body;
  assert.equal(second.messages[1].role, 'user');
  const assistant = second.messages[2];
  assert.equal(assistant.tool_calls[0].function.name, 'search_memory');
  assert.equal(second.messages[3].role, 'tool');
  assert.equal(second.messages[3].tool_call_id, 'call_search_memory');
  assert.match(second.messages[3].content, /跑步五公里/);

  assert.deepEqual(events.map((e) => e.type), ['step']);
  assert.match(events[0].label, /1 条相关记录/);
});

test('the loop stops at maxSteps and forces an answer on the last step', async (t) => {
  const fetchMock = scriptedFetch([completion('', { toolCalls: [toolCall('list_todos', {})], finish: 'tool_calls' })]);
  t.mock.method(globalThis, 'fetch', fetchMock);
  fetchMock.requests.length = 0;

  let exec = 0;
  const result = await runAgent(testConfig(), {
    trace: NOOP_TRACE,
    systemPrompt: 'sys',
    messages,
    tools: toolSchemas(['list_todos']),
    execute: () => {
      exec += 1;
      return { result: { todos: [] }, label: '看了一眼待办' };
    },
    maxSteps: 3,
  });

  // 3 model calls; the third has no tools so the tool_calls response counts as the final text.
  assert.equal(fetchMock.requests.length, 3);
  assert.equal(exec, 2);
  assert.equal(result.steps, 3);
});

test('at most maxToolCallsPerStep tools run per model call', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    scriptedFetch([
      completion('', {
        toolCalls: [toolCall('list_todos', {}, 'a'), toolCall('list_todos', {}, 'b'), toolCall('list_todos', {}, 'c'), toolCall('list_todos', {}, 'd')],
        finish: 'tool_calls',
      }),
      completion('done'),
    ]),
  );
  let exec = 0;
  const result = await runAgent(testConfig(), {
    trace: NOOP_TRACE,
    systemPrompt: 'sys',
    messages,
    tools: toolSchemas(['list_todos']),
    execute: () => {
      exec += 1;
      return { result: { ok: true }, label: '' };
    },
    maxToolCallsPerStep: 3,
  });
  assert.equal(exec, 3);
  assert.equal(result.toolCalls.length, 3);
  assert.equal(result.text, 'done');
});

test('a throwing tool becomes an error result for the model instead of failing the turn', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    scriptedFetch([completion('', { toolCalls: [toolCall('read_records', { entryIds: ['x'] })], finish: 'tool_calls' }), completion('没找到，不过没关系。')]),
  );
  const trace = fakeTrace();
  const result = await runAgent(testConfig(), {
    trace,
    systemPrompt: 'sys',
    messages,
    tools: toolSchemas(['read_records']),
    execute: () => {
      throw new Error('boom');
    },
  });
  assert.equal(result.text, '没找到，不过没关系。');
  const toolSpan = trace.allSpans.find((s) => s.type === 'tool');
  assert.match(toolSpan.output.error, /boom/);
  assert.ok(toolSpan.error);
});

test('a model that rejects the tools parameter degrades to a single no-tools call', async (t) => {
  const fetchMock = scriptedFetch([
    jsonResponse({ error: { message: 'tools is not supported for this model' } }, 400),
    completion('直接回答'),
  ]);
  t.mock.method(globalThis, 'fetch', fetchMock);

  const events = [];
  const result = await runAgent(testConfig(), {
    trace: NOOP_TRACE,
    systemPrompt: 'sys',
    messages,
    tools: toolSchemas(READ_TOOL_NAMES),
    execute: () => assert.fail('no tool should run'),
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.degraded, true);
  assert.equal(result.text, '直接回答');
  assert.equal(fetchMock.requests.length, 2);
  assert.ok(Array.isArray(fetchMock.requests[0].body.tools));
  assert.equal(fetchMock.requests[1].body.tools, undefined);
});

test('a non-tools 400 error is not mistaken for a tools rejection', async (t) => {
  t.mock.method(globalThis, 'fetch', scriptedFetch([jsonResponse({ error: { message: 'Invalid Authentication' } }, 401)]));
  await assert.rejects(
    runAgent(testConfig(), { trace: NOOP_TRACE, systemPrompt: 'sys', messages, tools: toolSchemas(READ_TOOL_NAMES), execute: () => ({}) }),
    (err) => err.status === 401,
  );
});

test('invalid JSON arguments are reported to the model instead of crashing', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    scriptedFetch([
      completion('', { toolCalls: [{ id: 'c1', type: 'function', function: { name: 'search_memory', arguments: '{query:' } }], finish: 'tool_calls' }),
      completion('好的'),
    ]),
  );
  const seen = [];
  const result = await runAgent(testConfig(), {
    trace: NOOP_TRACE,
    systemPrompt: 'sys',
    messages,
    tools: toolSchemas(READ_TOOL_NAMES),
    execute: (call) => {
      seen.push(call);
      return createToolRunner({ index: createMemoryIndex({}) })(call);
    },
  });
  assert.equal(result.text, '好的');
  assert.match(seen[0].args._invalidArguments, /query/);
});

test('expectJson gets one repair turn when the answer is not valid JSON', async (t) => {
  const fetchMock = scriptedFetch([completion('当然，结果是：{"a": 1'), completion('{"a": 1, "matchedEntryIds": []}')]);
  t.mock.method(globalThis, 'fetch', fetchMock);

  const result = await runAgent(testConfig(), { trace: NOOP_TRACE, systemPrompt: 'sys', messages, expectJson: true, maxSteps: 4 });
  assert.equal(JSON.parse(result.text).a, 1);
  assert.equal(fetchMock.requests.length, 2);
  const repair = fetchMock.requests[1].body.messages.at(-1);
  assert.equal(repair.role, 'user');
  assert.match(repair.content, /JSON/);
  // Only the final (tool-less) step asks the API for JSON mode.
  assert.equal(fetchMock.requests[1].body.response_format.type, 'json_object');
});

test('a fenced JSON answer is accepted without a repair turn', async (t) => {
  const fetchMock = scriptedFetch([completion('```json\n{"ok": true}\n```')]);
  t.mock.method(globalThis, 'fetch', fetchMock);
  const result = await runAgent(testConfig(), { trace: NOOP_TRACE, systemPrompt: 'sys', messages, expectJson: true, maxSteps: 3 });
  assert.equal(tryParseJson(result.text).ok, true);
  assert.equal(fetchMock.requests.length, 1);
  assert.equal(fetchMock.requests[0].body.response_format.type, 'json_object');
});

test('streaming forwards token events and still records the full answer and usage', async (t) => {
  const fetchMock = scriptedFetch([
    sseResponse([
      textDelta('最近'),
      textDelta('还好吗'),
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } },
    ]),
  ]);
  t.mock.method(globalThis, 'fetch', fetchMock);

  const events = [];
  const result = await runAgent(testConfig(), {
    trace: NOOP_TRACE,
    systemPrompt: 'sys',
    messages,
    stream: true,
    onEvent: (e) => events.push(e),
  });
  assert.equal(result.text, '最近还好吗');
  assert.deepEqual(
    events.filter((e) => e.type === 'token').map((e) => e.text),
    ['最近', '还好吗'],
  );
  assert.equal(result.usage.total, 24);
  assert.equal(fetchMock.requests[0].body.stream, true);
  assert.deepEqual(fetchMock.requests[0].body.stream_options, { include_usage: true });
});

test('a stream without a usage frame still completes and reports zero tokens', async (t) => {
  t.mock.method(globalThis, 'fetch', scriptedFetch([sseResponse([textDelta('好'), textDelta('的', 'stop')])]));
  const result = await runAgent(testConfig(), { trace: NOOP_TRACE, systemPrompt: 'sys', messages, stream: true });
  assert.equal(result.text, '好的');
  assert.deepEqual(result.usage, { input: 0, output: 0, total: 0 });
});

test('a JSON answer to a stream request (gateway ignored stream) is parsed normally', async (t) => {
  t.mock.method(globalThis, 'fetch', scriptedFetch([completion('非流式内容')]));
  const events = [];
  const result = await runAgent(testConfig(), { trace: NOOP_TRACE, systemPrompt: 'sys', messages, stream: true, onEvent: (e) => events.push(e) });
  assert.equal(result.text, '非流式内容');
  assert.deepEqual(events, []);
});

test('a stream that breaks after emitting text is retried once without streaming', async (t) => {
  let call = 0;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    requests.push(JSON.parse(init.body));
    call += 1;
    if (call === 1) {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(textDelta('写到一半'))}\n\n`));
          setTimeout(() => controller.error(new Error('connection reset')), 0);
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return completion('完整的回答');
  });

  const events = [];
  const result = await runAgent(testConfig(), {
    trace: NOOP_TRACE,
    systemPrompt: 'sys',
    messages,
    stream: true,
    onEvent: (e) => events.push(e),
  });
  assert.equal(result.text, '完整的回答');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].stream, true);
  assert.equal(requests[1].stream, false);
  assert.ok(events.some((e) => e.type === 'reset'));
});

test('a stalled model call is cut off by the per-call timeout', async (t) => {
  t.mock.method(globalThis, 'fetch', stalledFetch());
  const started = Date.now();
  await assert.rejects(
    runAgent(testConfig({ AI_TIMEOUT_MS: '50' }), { trace: NOOP_TRACE, systemPrompt: 'sys', messages }),
    (err) => /没有响应|超时/.test(err.message),
  );
  assert.ok(Date.now() - started < 3_000, 'rejected promptly');
});

test('an aborted signal stops the loop without calling the model', async (t) => {
  const fetchMock = scriptedFetch([completion('unused')]);
  t.mock.method(globalThis, 'fetch', fetchMock);
  const controller = new AbortController();
  controller.abort();
  const result = await runAgent(testConfig(), { trace: NOOP_TRACE, systemPrompt: 'sys', messages, signal: controller.signal });
  assert.equal(result.finishReason, 'aborted');
  assert.equal(fetchMock.requests.length, 0);
});

test('aborting while a tool runs stops before the next model call', async (t) => {
  const fetchMock = scriptedFetch([completion('', { toolCalls: [toolCall('list_todos', {})], finish: 'tool_calls' }), completion('unused')]);
  t.mock.method(globalThis, 'fetch', fetchMock);
  const controller = new AbortController();
  const result = await runAgent(testConfig(), {
    trace: NOOP_TRACE,
    systemPrompt: 'sys',
    messages,
    tools: toolSchemas(['list_todos']),
    execute: () => {
      controller.abort();
      return { result: { ok: 1 }, label: '' };
    },
    signal: controller.signal,
  });
  assert.equal(result.finishReason, 'aborted');
  assert.equal(fetchMock.requests.length, 1);
});

test('every model and tool call is recorded as a span with prompt name and usage', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    scriptedFetch([
      completion('', { toolCalls: [toolCall('search_memory', { query: '跑步' })], finish: 'tool_calls' }),
      completion('答'),
    ]),
  );
  const trace = fakeTrace();
  await runAgent(testConfig(), {
    trace,
    systemPrompt: 'sys',
    messages,
    tools: toolSchemas(READ_TOOL_NAMES),
    execute: () => ({ result: { records: [] }, label: '' }),
    prompt: { name: 'chat-system', version: 3 },
  });
  assert.deepEqual(
    trace.allSpans.map((s) => [s.name, s.type]),
    [
      ['llm.step.1', 'generation'],
      ['tool.search_memory', 'tool'],
      ['llm.step.2', 'generation'],
    ],
  );
  for (const s of trace.allSpans) assert.ok(s.ended, `${s.name} ended`);
  assert.deepEqual(trace.allSpans[0].prompt, { name: 'chat-system', version: 3 });
  assert.equal(trace.allSpans[0].model, 'test-model');
  assert.equal(trace.allSpans[0].usage.total, 15);
});

// --- handlers wired on top of the loop ---

const memory = {
  entries: [
    { id: 'e-old', date: '2026-09-02', text: '那天失眠到三点，第二天决定报瑜伽课', summary: '失眠后决定报瑜伽课', mood: '疲惫', tags: ['睡眠'] },
    { id: 'e-new', date: '2026-12-14', text: '加班', summary: '加班', mood: '疲惫', tags: ['工作'] },
  ],
  diaries: [{ id: 'd1', date: '2026-10-01', title: '国庆', text: '去了青岛。'.repeat(50), summary: '青岛之行', mood: '开心', tags: ['旅行'] }],
  todos: [{ id: 't1', text: '预约体检', done: false }],
};

test('handleSearch only returns ids that exist in the snapshot', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    scriptedFetch([
      completion('', { toolCalls: [toolCall('search_memory', { query: '失眠' })], finish: 'tool_calls' }),
      completion('', { toolCalls: [toolCall('read_records', { entryIds: ['e-old'] })], finish: 'tool_calls' }),
      completion('{"answer":"找到了","matchedEntryIds":["e-old","ghost-id"],"matchedDiaryIds":["d1"]}'),
    ]),
  );
  const res = await handleSearch(base, { query: '失眠之后我做了什么决定', entryCatalog: memory.entries, diaryCatalog: memory.diaries });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.matchedEntryIds, ['e-old']);
  assert.deepEqual(res.data.matchedDiaryIds, ['d1']);
  assert.equal(res.data.answer, '找到了');
});

test('handleSearch survives an unparseable answer and reports no matches', async (t) => {
  const fetchMock = scriptedFetch([completion('抱歉我不知道')]);
  t.mock.method(globalThis, 'fetch', fetchMock);
  const res = await handleSearch(base, { query: '随便', entryCatalog: memory.entries, diaryCatalog: memory.diaries });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.matchedEntryIds, []);
  assert.match(res.data.answer, /没翻到/);
  // One repair turn was attempted before giving up on the model's JSON.
  assert.equal(fetchMock.requests.length, 2);
});

test('handleChat surfaces rate-limit and disabled errors with their own status', async (t) => {
  t.mock.method(globalThis, 'fetch', scriptedFetch([completion('x')]));
  const own = (env) => testContext(env, { ip: '198.51.100.21' });
  const first = await handleChat(own({ DAILY_CHAT_LIMIT: '1' }), { message: '一', memory });
  assert.equal(first.status, 200);
  const second = await handleChat(own({ DAILY_CHAT_LIMIT: '1' }), { message: '二', memory });
  assert.equal(second.status, 429);
  const off = await handleChat(own({ AI_API_KEY: '' }), { message: '三', memory });
  assert.equal(off.status, 503);
});

test('runChatStream emits steps, proposals, tokens and done in order', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    scriptedFetch([
      completion('', { toolCalls: [toolCall('search_memory', { query: '瑜伽' }), toolCall('propose_todo', { text: '这周去上瑜伽课', reason: '之前想报的课' })], finish: 'tool_calls' }),
      sseResponse([textDelta('你九月的'), textDelta('时候想过。'), { choices: [{ delta: {}, finish_reason: 'stop' }] }]),
    ]),
  );
  const events = [];
  const res = await runChatStream(base, { message: '我想重新开始运动', memory, companionName: '留白', today: '2026-12-16' }, (e) => events.push(e));
  assert.equal(res.status, 200);
  assert.equal(res.data.reply, '你九月的时候想过。');
  assert.deepEqual(
    events.map((e) => e.type),
    ['step', 'step', 'proposal', 'token', 'token', 'done'],
  );
  assert.equal(events[2].text, '这周去上瑜伽课');
  // The proposal is not a todo: the snapshot the client sent is left untouched.
  assert.equal(memory.todos.length, 1);
});

test('runChatStream retries unstreamed when the stream fails before any output', async (t) => {
  let call = 0;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    requests.push(JSON.parse(init.body));
    call += 1;
    if (call === 1) throw new TypeError('stream fetch failed');
    return completion('非流式的回答');
  });
  const events = [];
  const res = await runChatStream(base, { message: '你好', memory }, (e) => events.push(e));
  assert.equal(res.data.reply, '非流式的回答');
  assert.equal(requests.length, 2);
  assert.deepEqual(
    events.map((e) => e.type),
    ['token', 'done'],
  );
});

test('runChatStream turns failures into an error event instead of throwing', async (t) => {
  t.mock.method(globalThis, 'fetch', scriptedFetch([jsonResponse({ error: { message: 'Authentication Fails' } }, 401)]));
  const events = [];
  const res = await runChatStream(base, { message: '你好', memory }, (e) => events.push(e));
  assert.equal(res.status, 502);
  assert.equal(events.at(-1).type, 'error');
  assert.match(events.at(-1).message, /Authentication/);
});

test('old clients that send diaryContext are answered by the v1 code', async (t) => {
  const fetchMock = scriptedFetch([completion('v1 的回答')]);
  t.mock.method(globalThis, 'fetch', fetchMock);
  const res = await handleChat(base, { message: '你好', diaryContext: '【长篇日记】…', recentChat: [] });
  assert.equal(res.data.reply, 'v1 的回答');
  assert.match(fetchMock.requests[0].body.messages[0].content, /以下是用户近期记录/);
  assert.equal(fetchMock.requests[0].body.tools, undefined);
});

test('tool schemas cover the four tools and split into read-only vs chat sets', () => {
  assert.deepEqual(
    toolSchemas(CHAT_TOOL_NAMES).map((t) => t.function.name),
    ['search_memory', 'read_records', 'list_todos', 'propose_todo'],
  );
  assert.equal(toolSchemas(READ_TOOL_NAMES).length, 3);
  for (const tool of toolSchemas(CHAT_TOOL_NAMES)) assert.equal(tool.type, 'function');
});
