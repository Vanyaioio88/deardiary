import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { idMetrics, todoMetrics, mentionsAny, normalize, mean } from '../eval/lib/metrics.mjs';
import { searchV1, searchV2, chatV1, chatV2, organizeRequest, requestBytes } from '../eval/lib/requests.mjs';
import { dryRun } from '../eval/run.mjs';
import { judge, JUDGE_PRESETS } from '../eval/lib/judge.mjs';
import { renderDatasetReport, renderSummary, localStamp } from '../eval/lib/report.mjs';
import { aggregate, tokenPrice, captureTools, seenText } from '../eval/run.mjs';
import { appState, entries, diaries, today } from '../eval/fixtures/synthetic-diary.mjs';
import { testConfig, scriptedFetch, completion, fakeTrace } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('idMetrics: recall, precision, optional ids and undefined cases', () => {
  assert.deepEqual(idMetrics(['a', 'b', 'x'], ['a', 'b', 'c'], []), { recall: 2 / 3, precision: 2 / 3, returned: 3, hits: 2, noise: 1 });
  // Optional ids are neither required nor noise.
  assert.deepEqual(idMetrics(['a', 'o'], ['a'], ['o']), { recall: 1, precision: 1, returned: 2, hits: 1, noise: 0 });
  assert.equal(idMetrics([], ['a']).recall, 0);
  assert.equal(idMetrics(['a'], []).recall, null, 'nothing expected: recall is undefined, not 100%');
  assert.equal(idMetrics([], []).precision, null);
  assert.equal(idMetrics(['a', 'a'], ['a']).returned, 1, 'duplicates collapse');
});

test('todoMetrics: keyword groups, empty expectation, f1', () => {
  const m = todoMetrics(['给妈妈打电话', '取快递', '把纸箱留着'], [['妈妈', '电话'], ['快递']]);
  assert.deepEqual([m.recall, m.precision], [1, 2 / 3]);
  assert.ok(Math.abs(m.f1 - (2 * 1 * (2 / 3)) / (1 + 2 / 3)) < 1e-9);
  // Nothing expected: recall is undefined, and anything extracted is a false positive (precision 0).
  assert.deepEqual([todoMetrics([], []).recall, todoMetrics([], []).precision, todoMetrics(['x'], []).precision], [null, null, 0]);
  assert.equal(todoMetrics(['给妈妈打电话'], [['妈妈', '电话']]).recall, 1);
  assert.equal(mentionsAny('下周三发PPT', ['PPT 复盘']), false, 'a keyword is matched whole, not word by word');
  assert.equal(mentionsAny('下周三发 PPT 给张姐', ['ppt']), true, 'case and punctuation insensitive');
  assert.equal(normalize('Hello, 世界！'), 'hello世界');
});

test('mean ignores non-numbers and returns null when empty', () => {
  assert.equal(mean([1, 2, null, undefined, NaN]), 1.5);
  assert.equal(mean([]), null);
});

test('the v1 request builders reproduce what the app sent before (truncated text)', () => {
  const search = searchV1(appState, '拔智齿');
  assert.equal(search.entryCatalog.length, 60);
  assert.equal(search.diaryCatalog.length, 12);
  assert.ok(search.entryCatalog.every((e) => e.text.length <= 200));
  assert.ok(search.diaryCatalog.every((d) => d.text.length <= 300));
  assert.equal(typeof search.entryCatalog[0].links, 'string');
  assert.equal(search.entryCatalog[0].id, 'e60', 'newest first');

  const chat = chatV1(appState, '你好');
  assert.match(chat.diaryContext, /【长篇日记】/);
  assert.match(chat.diaryContext, /【近期树洞与随手记】/);
  assert.match(chat.diaryContext, /【未完成待办】/);
  assert.match(chat.diaryContext, /《一年快结束了》/);
  assert.doesNotMatch(chat.diaryContext, /关于加班这件事/, 'the two oldest diaries are outside the 10 the v1 chat saw');
  assert.doesNotMatch(chat.diaryContext, /和小周闹了点别扭/, 'entries older than the newest 28 are invisible to v1 chat');
});

test('the v2 request builders send the full text and a superset of what v1 could see', () => {
  const search = searchV2(appState, '拔智齿');
  const drug = search.entryCatalog.find((e) => e.id === 'e41');
  assert.match(drug.text, /氨氯地平/, 'the fact beyond 200 characters is now sent');
  assert.equal(search.today, today);
  assert.match(search.diaryCatalog.find((d) => d.id === 'd05').text, /那是烟台/, 'the fact beyond 300 characters is now sent');

  const chat = chatV2(appState, '你好');
  assert.equal(chat.memory.entries.length, 60);
  assert.equal(chat.memory.diaries.length, 12);
  assert.equal(chat.memory.todos.length, 20);
  assert.match(chat.memory.entries.find((e) => e.id === 'e31').text, /闹了点别扭/, 'older entries are reachable');
  assert.equal(chat.diaryContext, undefined);
  assert.ok(requestBytes(chat) > requestBytes(chatV1(appState, '你好')), 'v2 uploads more per request; the trade-off is reported as requestBytes');
});

test('organizeRequest resolves fixture items for both kinds', () => {
  assert.match(organizeRequest(appState, { kind: 'diary', id: 'd12' }).text, /一年快结束了|还有两周多/);
  assert.equal(organizeRequest(appState, { kind: 'entry', id: 'e05' }).date, '2026-08-12');
  assert.throws(() => organizeRequest(appState, { kind: 'entry', id: 'nope' }), /unknown entry id/);
});

test('datasets reference real fixture ids and truncation probes stay past the cut', () => {
  const { problems } = dryRun({ dataset: 'all' });
  assert.deepEqual(problems, []);
  for (const file of fs.readdirSync(path.join(ROOT, 'eval', 'datasets'))) {
    const ds = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval', 'datasets', file), 'utf8'));
    assert.equal(new Set(ds.cases.map((c) => c.id)).size, ds.cases.length, `${file}: unique case ids`);
  }
});

test('fixture invariants the eval relies on', () => {
  assert.equal(entries.length, 60);
  assert.equal(diaries.length, 12);
  assert.equal(appState.todos.length, 20);
  assert.equal(new Set(entries.map((e) => e.id)).size, 60);
  assert.equal(new Set(diaries.map((d) => d.id)).size, 12);
  const byId = Object.fromEntries([...entries, ...diaries].map((x) => [x.id, x]));
  for (const [id, needle, cut] of [
    ['e08', '褪黑素', 200], ['e23', '早鸟', 200], ['e41', '氨氯地平', 200], ['e56', '三个月后', 200], ['e57', '一季度', 200],
    ['d04', '腹腔镜', 300], ['d05', '那是烟台', 300], ['d10', '每周日晚上', 300],
  ]) {
    assert.ok(byId[id].text.indexOf(needle) >= cut, `${id}: "${needle}" must sit after ${cut} characters`);
  }
  assert.match(byId.e05.text, /用户反馈/, 'short entries stay short');
  assert.ok(byId.e05.text.length < 200);
});

test('judge parses scores, clamps them to 1..5 and reports fabrication', async (t) => {
  t.mock.method(globalThis, 'fetch', scriptedFetch([completion('{"scores":{"groundedness":9,"tone":2,"helpfulness":"4"},"fabricated":true,"rationale":"提到了没写过的猫"}')]));
  const result = await judge(testConfig(), testContext(), {
    preset: 'chat',
    input: '我今天看到一只橘猫',
    reference: '',
    expectations: '',
    response: '你之前写过你家橘猫的事',
  });
  assert.deepEqual(result.scores, { groundedness: 5, tone: 2, helpfulness: 4 });
  assert.equal(result.fabricated, true);
  assert.match(result.rationale, /猫/);
  await assert.rejects(judge(testConfig(), testContext(), { preset: 'nope' }), /unknown judge preset/);
});

test('judge returns null when the model does not answer in JSON', async (t) => {
  t.mock.method(globalThis, 'fetch', scriptedFetch([completion('我觉得写得不错')]));
  const result = await judge(testConfig(), testContext(), { preset: 'answer', input: 'q', reference: 'r', response: 'x' });
  assert.equal(result, null);
  for (const preset of Object.keys(JUDGE_PRESETS)) assert.ok(JUDGE_PRESETS[preset].criteria.length > 50);
});

test('judge scores without thinking and at temperature 0, even when the product thinks', async (t) => {
  const fetchMock = scriptedFetch([completion('{"scores":{"faithful":5,"useful":4},"fabricated":false,"rationale":"一致"}')]);
  t.mock.method(globalThis, 'fetch', fetchMock);
  const cfg = testConfig({ AI_BASE_URL: 'https://api.deepseek.com', AI_MODEL: 'deepseek-flash', AI_THINKING: 'enabled' });
  const result = await judge(cfg, testContext(), { preset: 'answer', input: 'q', reference: 'r', response: 'x' });
  assert.deepEqual(result.scores, { faithful: 5, useful: 4 });
  const body = fetchMock.requests[0].body;
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.temperature, 0);
});

function testContext() {
  return { env: { PROMPT_LABEL: 'local' } };
}

test('reports render one column per run and one row per case', () => {
  const run = (impl, label, finishedAt, value) => ({
    dataset: 'recall',
    impl,
    label,
    model: 'test-model',
    finishedAt,
    langfuse: 'https://langfuse.test/traces/abc',
    aggregate: { recall: value, precision: value, error_rate: 0, tokens: 1000, latencyMs: 1200 },
    cases: [
      { id: 'r01', probe: '关键词', ok: true, metrics: { recall: 1, precision: 1 }, judge: { scores: { faithful: 4 }, fabricated: false, rationale: '准确' } },
      { id: 'r02', probe: '截断', ok: true, metrics: { recall: 0, precision: null }, judge: null },
    ],
  });
  const md = renderDatasetReport('recall', [run('v1', 'builtin', '2026-12-16T10:00:00Z', 0.5), run('v2', 'production', '2026-12-16T11:00:00Z', 0.9)]);
  assert.match(md, /# 评测报告 · recall/);
  assert.ok(md.includes(`v1 / builtin / ${localStamp('2026-12-16T10:00:00Z')}`));
  assert.match(md, /\| Recall@k：期望记录被找回的比例 \| 50% \| 90% \|/);
  assert.match(md, /\| r01 \| 关键词 \| 100% \| 100% \|/);
  assert.match(md, /\| r02 \| 截断 \| 0% \| 0% \|/);
  assert.match(md, /评审摘录/);
  assert.match(renderDatasetReport('chat', []), /还没有运行记录/);

  const summary = renderSummary([{ dataset: 'recall', runs: [run('v2', 'production', '2026-12-16T11:00:00Z', 0.9)] }]);
  assert.match(summary, /# 评测总览/);
  assert.ok(summary.includes(`| recall | v2 | production | 默认 | ${localStamp('2026-12-16T11:00:00Z')} | 90% | 1000 | — | 1200 | [查看]`));
});

test('reports tell thinking runs apart from default ones', () => {
  const run = (thinking) => ({
    dataset: 'chat',
    impl: 'v2',
    label: 'production',
    model: 'deepseek-flash',
    thinking,
    finishedAt: '2026-12-16T10:00:00Z',
    aggregate: { 'judge.overall': 4 },
    cases: [{ id: 'c01', probe: '', ok: true, metrics: {} }],
  });
  const md = renderDatasetReport('chat', [run('disabled'), run('enabled')]);
  assert.match(md, /思考：关/);
  assert.match(md, /思考：开/);
  assert.match(md, /\| 指标 \| v2 \/ production \/ 思考关 \/ [^|]+ \| v2 \/ production \/ 思考开 \/ [^|]+ \|/);
  const summary = renderSummary([{ dataset: 'chat', runs: [run('enabled'), run('')] }]);
  assert.match(summary, /\| 数据集 \| 实现 \| Prompt 标签 \| 思考 \| 时间 \|/);
  assert.match(summary, /\| chat \| v2 \| production \| 开 \| [^|]+ \|/);
  assert.match(summary, /\| chat \| v2 \| production \| 默认 \| [^|]+ \|/);
});

test('the judge is given what each implementation could actually see', () => {
  // v1 chat saw one prebuilt block: the 10 newest diaries and 28 newest entries, nothing older.
  const v1Chat = seenText('chat', 'v1');
  assert.ok(v1Chat.includes(appState.diaries[0].text.slice(0, 300)));
  assert.ok(v1Chat.includes(appState.entries[0].text.slice(0, 240)));
  const recent = new Set(appState.entries.slice(0, 28).map((e) => e.id));
  const older = appState.entries.find((e) => !recent.has(e.id));
  assert.equal(v1Chat.includes(older.text.slice(0, 240)), false);
  // v1 search saw a catalog with entry text cut at 200 chars.
  const longEntry = appState.entries.find((e) => e.text.length > 240);
  assert.ok(seenText('recall', 'v1').includes(`【随手记 ${longEntry.date}】${longEntry.text.slice(0, 200)}`));

  // v2 saw what its tools returned plus the 7-day overview its prompt opens with.
  const root = fakeTrace();
  const captured = captureTools(root);
  const chat = captured.trace.startSpan('chat', { type: 'agent' });
  chat
    .startSpan('tool.search_memory', { type: 'tool', input: { query: 'q' } })
    .setOutput({ records: [{ id: older.id, kind: 'entry' }, { id: appState.diaries.at(-1).id, kind: 'diary' }] })
    .end();
  chat.startSpan('llm.step.1', { type: 'generation' }).setOutput({ text: 'not a tool' }).end();
  assert.deepEqual(captured.tools().map((t) => t.name), ['tool.search_memory']);
  assert.equal(captured.trace.traceId, root.traceId);

  const v2Chat = seenText('chat', 'v2', captured.tools());
  assert.ok(v2Chat.includes(older.text));
  assert.ok(v2Chat.includes(appState.diaries.at(-1).text));
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
  for (const e of appState.entries.filter((x) => x.date >= since)) assert.ok(v2Chat.includes(e.text), `overview entry ${e.id}`);
  const untouched = appState.entries.find((e) => e.date < since && e.id !== older.id);
  assert.equal(v2Chat.includes(untouched.text), false);
  // With no tool calls the agent still saw the overview and the open todos.
  const noTools = seenText('recall', 'v2', []);
  assert.ok(noTools.includes(appState.entries.find((e) => e.date >= since).text));
  assert.ok(noTools.includes(appState.todos.find((t) => !t.done).text));
  // The other datasets hand the judge their own source text.
  assert.equal(seenText('todo', 'v2'), '');
  assert.equal(seenText('organize', 'v1'), '');
});

test('judge sends the whole reference to the model instead of cutting it', async (t) => {
  const fetchMock = scriptedFetch([completion('{"scores":{"faithful":5,"useful":5},"fabricated":false}')]);
  t.mock.method(globalThis, 'fetch', fetchMock);
  const reference = `【随手记 2026-12-01】${'这一天的记录写得很长。'.repeat(3000)}`;
  assert.ok(reference.length > 20_000);
  await judge(testConfig(), testContext(), { preset: 'answer', input: 'q', reference, response: 'x' });
  assert.ok(fetchMock.requests[0].body.messages[0].content.includes(reference.slice(-200)));
});

test('reports link the experiment cleanly, show request size in KB and times on the local clock', () => {
  const run = {
    dataset: 'recall',
    impl: 'v2',
    label: 'production',
    model: 'test-model',
    finishedAt: '2026-12-16T10:00:00Z',
    langfuse: 'https://langfuse.test/traces/abc',
    aggregate: { recall: 0.5, requestBytes: 35642, costCny: 0.0104 / 3, error_rate: 0 },
    cases: [{ id: 'r01', probe: '', ok: true, metrics: { recall: 0.5 } }],
  };
  const md = renderDatasetReport('recall', [run]);
  // The link must end at the closing parenthesis; a stray brace used to make it unclickable.
  assert.match(md, /\[Langfuse 实验\]\(https:\/\/langfuse\.test\/traces\/abc\)$/m);
  assert.doesNotMatch(md, /abc\}/);
  assert.match(md, /\| 平均请求体大小（KB） \| 34\.8 \|/);
  assert.match(md, /\| 平均费用估算（元 \/ 次请求，按 AI_PRICE_IN \/ AI_PRICE_OUT） \| ¥0\.0035 \|/);

  const d = new Date('2026-12-16T10:00:00Z');
  const pad = (n) => String(n).padStart(2, '0');
  assert.equal(localStamp('2026-12-16T10:00:00Z'), `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`);
  // Stored in UTC, shown on the reader's clock: anywhere but UTC the two differ.
  if (d.getTimezoneOffset() !== 0) assert.notEqual(localStamp('2026-12-16T10:00:00Z'), '12-16 10:00');
});

test('aggregate keeps quality metrics to successful cases but cost and latency to every case', () => {
  const agg = aggregate([
    { id: 'a', ok: true, metrics: { recall: 1 }, latencyMs: 100, modelCalls: 2, tokens: 300 },
    { id: 'b', ok: true, metrics: { recall: 0 }, latencyMs: 300, modelCalls: 2, tokens: 300 },
    { id: 'c', ok: false, error: 'not JSON', latencyMs: 600, modelCalls: 3, tokens: 600 },
  ]);
  assert.equal(agg.recall, 0.5);
  assert.equal(agg.tokens, 400);
  assert.equal(agg.modelCalls, 7 / 3);
  assert.ok(Math.abs(agg.latencyMs - 1000 / 3) < 1e-9);
  assert.ok(Math.abs(agg.error_rate - 1 / 3) < 1e-9);
});

test('aggregate estimates cost per request from token prices, and skips it without prices', () => {
  const cases = [
    { id: 'a', ok: true, inputTokens: 200, outputTokens: 100 },
    { id: 'b', ok: true, inputTokens: 400, outputTokens: 300 },
    { id: 'c', ok: false, inputTokens: 1000, outputTokens: 500 },
  ];
  // ¥2 per 1M input tokens, ¥8 per 1M output tokens: 0.0012, 0.0032 and 0.006 per case.
  const agg = aggregate(cases, { input: 2, output: 8 });
  assert.ok(Math.abs(agg.costCny - 0.0104 / 3) < 1e-12);
  assert.equal(aggregate(cases).costCny, undefined);
  assert.equal(aggregate(cases, null).costCny, undefined);
});

test('token prices are read from AI_PRICE_IN / AI_PRICE_OUT and rejected when unusable', () => {
  assert.deepEqual(tokenPrice({ AI_PRICE_IN: '2', AI_PRICE_OUT: '8' }), { input: 2, output: 8 });
  assert.deepEqual(tokenPrice({ AI_PRICE_IN: ' 2.5 ' }), { input: 2.5, output: 0 });
  assert.equal(tokenPrice({}), null);
  assert.equal(tokenPrice({ AI_PRICE_IN: '', AI_PRICE_OUT: '' }), null);
  assert.equal(tokenPrice({ AI_PRICE_IN: 'abc', AI_PRICE_OUT: '8' }), null);
  assert.equal(tokenPrice({ AI_PRICE_IN: '-1', AI_PRICE_OUT: '8' }), null);
});
