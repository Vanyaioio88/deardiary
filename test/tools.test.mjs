import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryIndex } from '../lib/memory-index.mjs';
import { createToolRunner, toolSchemas, TOOL_SCHEMAS, READ_TOOL_NAMES, CHAT_TOOL_NAMES } from '../lib/tools.mjs';
import { runAgent } from '../lib/agent.mjs';
import { NOOP_TRACE } from '../lib/tracing.mjs';
import { testConfig, scriptedFetch, completion, toolCall } from './helpers.mjs';

const today = '2026-12-16';
const snapshot = () => ({
  entries: [
    { id: 'e1', date: '2026-09-02', text: '失眠后决定报瑜伽课', summary: '失眠后决定报瑜伽课', mood: '疲惫', tags: ['睡眠', '运动'] },
    { id: 'e2', date: '2026-12-14', text: '加班', summary: '加班', mood: '疲惫', tags: ['工作'] },
  ],
  diaries: [{ id: 'd1', date: '2026-10-03', title: '国庆', text: '去了青岛，吃了海鲜面', summary: '青岛之行', mood: '开心', tags: ['旅行'] }],
  todos: [
    { id: 't1', text: '预约体检', done: false },
    { id: 't2', text: '寄明信片', done: true },
  ],
});

function runner() {
  const proposals = [];
  const index = createMemoryIndex(snapshot());
  return { proposals, index, run: createToolRunner({ index, proposals, today }) };
}

test('every schema is a valid OpenAI function spec with a unique name', () => {
  const names = TOOL_SCHEMAS.map((t) => t.function.name);
  assert.equal(new Set(names).size, names.length);
  for (const { function: fn } of TOOL_SCHEMAS) {
    assert.equal(fn.parameters.type, 'object');
    for (const required of fn.parameters.required || []) assert.ok(fn.parameters.properties[required], `${fn.name}: ${required} is declared`);
  }
  assert.deepEqual(toolSchemas(READ_TOOL_NAMES).map((t) => t.function.name), READ_TOOL_NAMES);
  assert.equal(toolSchemas(['nope']).length, 0);
});

test('read tools have no side effects on the snapshot', async (t) => {
  const frozen = deepFreeze(snapshot());
  const index = createMemoryIndex(frozen);
  const run = createToolRunner({ index, today });
  for (const [name, args] of [
    ['search_memory', { query: '瑜伽' }],
    ['search_memory', { mood: '疲惫', tag: '工作' }],
    ['read_records', { entryIds: ['e1'], diaryIds: ['d1'] }],
    ['list_todos', { status: 'all' }],
  ]) {
    const out = run({ name, args });
    assert.equal(out.result.error, undefined, `${name} succeeded`);
    assert.equal(out.proposal, undefined);
  }
  assert.equal(frozen.todos.length, 2);
});

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

test('search_memory returns records plus a human-readable label', () => {
  const { run } = runner();
  const ok = run({ name: 'search_memory', args: { query: '失眠', limit: 2 } });
  assert.equal(ok.result.count, 1);
  assert.equal(ok.result.records[0].id, 'e1');
  assert.equal(ok.label, '翻看了 9 月 1 条相关记录');

  const none = run({ name: 'search_memory', args: { query: '量子物理' } });
  assert.equal(none.result.count, 0);
  assert.equal(none.label, '没翻到相关的记录');
});

test('search_memory validates its arguments', () => {
  const { run } = runner();
  assert.match(run({ name: 'search_memory', args: {} }).result.error, /query/);
  assert.match(run({ name: 'search_memory', args: { query: 'x', since: '去年九月' } }).result.error, /YYYY-MM-DD/);
  assert.match(run({ name: 'search_memory', args: { _invalidArguments: '{query:' } }).result.error, /JSON/);
});

test('read_records points the model back to search when ids are unknown', () => {
  const { run } = runner();
  const bad = run({ name: 'read_records', args: { entryIds: ['ghost'] } });
  assert.match(bad.result.error, /search_memory/);
  assert.deepEqual(bad.result.missing, ['ghost']);
  const good = run({ name: 'read_records', args: { diaryIds: ['d1'] } });
  assert.match(good.result.records[0].text, /海鲜面/);
  assert.equal(good.label, '读了 1 条记录的原文');
});

test('list_todos defaults to open and rejects unknown status values', () => {
  const { run } = runner();
  assert.deepEqual(run({ name: 'list_todos', args: {} }).result.todos.map((x) => x.id), ['t1']);
  assert.equal(run({ name: 'list_todos', args: { status: 'everything' } }).result.status, 'open');
  assert.equal(run({ name: 'list_todos', args: { status: 'done' } }).result.todos[0].id, 't2');
});

test('propose_todo only records a proposal and dedupes repeats', () => {
  const { run, proposals } = runner();
  const first = run({ name: 'propose_todo', args: { text: '这周去上瑜伽课', reason: '九月想报的课' } });
  assert.equal(first.result.status, 'proposed');
  assert.equal(first.proposal.text, '这周去上瑜伽课');
  assert.equal(first.proposal.reason, '九月想报的课');
  assert.equal(first.label, '提议了一个待办');

  const again = run({ name: 'propose_todo', args: { text: '这周去上瑜伽课。' } });
  assert.equal(again.result.status, 'duplicate');
  assert.equal(again.proposal, undefined);
  assert.equal(proposals.length, 1);

  assert.match(run({ name: 'propose_todo', args: { text: '  ' } }).result.error, /不能为空/);
  // Nothing was written to the diary: todos are unchanged until the user confirms in the browser.
  assert.equal(snapshot().todos.length, 2);
});

test('proposal ids are unique across turns (the browser keys cards by id)', () => {
  const ids = [];
  for (let i = 0; i < 50; i += 1) {
    const proposals = [];
    createToolRunner({ index: createMemoryIndex({}), proposals })({ name: 'propose_todo', args: { text: '跑步' } });
    ids.push(proposals[0].id);
  }
  assert.equal(new Set(ids).size, ids.length);
  assert.match(ids[0], /^p-1-[a-z0-9]{6}$/);
});

test('unknown tools are reported to the model instead of throwing', () => {
  const { run } = runner();
  assert.match(run({ name: 'delete_everything', args: {} }).result.error, /未知工具/);
  assert.match(run({ name: undefined, args: {} }).result.error, /未知工具/);
  assert.equal(run({ name: 'list_todos', args: 'not-an-object' }).result.status, 'open');
});

test('the agent reaches a diary detail through search then read', async (t) => {
  const fetchMock = scriptedFetch([
    completion('', { toolCalls: [toolCall('search_memory', { query: '青岛' })], finish: 'tool_calls' }),
    completion('', { toolCalls: [toolCall('read_records', { diaryIds: ['d1'] })], finish: 'tool_calls' }),
    completion('你在青岛吃了海鲜面。'),
  ]);
  t.mock.method(globalThis, 'fetch', fetchMock);
  const { run } = runner();
  const result = await runAgent(testConfig(), {
    trace: NOOP_TRACE,
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: '我国庆吃了什么' }],
    tools: toolSchemas(READ_TOOL_NAMES),
    execute: run,
  });
  assert.equal(result.text, '你在青岛吃了海鲜面。');
  assert.deepEqual(
    result.toolCalls.map((c) => c.name),
    ['search_memory', 'read_records'],
  );
  // The tool result the model saw on the last step carries the full diary text.
  const last = fetchMock.requests[2].body.messages.at(-1);
  assert.equal(last.role, 'tool');
  assert.match(last.content, /海鲜面/);
});

test('CHAT_TOOL_NAMES is the read set plus propose_todo', () => {
  assert.deepEqual(CHAT_TOOL_NAMES, [...READ_TOOL_NAMES, 'propose_todo']);
});
