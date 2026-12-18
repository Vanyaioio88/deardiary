import test from 'node:test';
import assert from 'node:assert/strict';
import { createReporter, getTracingConfig, startTrace, flushTracing, postScore, redactValue, getTracingMode, NOOP_TRACE } from '../lib/tracing.mjs';

const config = {
  enabled: true,
  auth: { header: 'Bearer sk-lf-test', projectId: 'proj-1' },
  projectId: 'proj-1',
  host: 'https://langfuse.test',
  redact: false,
  environment: 'test',
  timeoutMs: 1_000,
};

function capturingReporter(overrides = {}) {
  const sent = [];
  let tick = 0;
  const reporter = createReporter(
    { ...config, ...overrides },
    {
      now: () => 1_700_000_000_000 + tick,
      randomHex: (bytes) => (++tick).toString(16).padStart(bytes * 2, '0'),
      fetchImpl: async (url, init) => {
        sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return new Response('{}', { status: 200 });
      },
    },
  );
  return { reporter, sent };
}

const spansOf = (payload) => payload.resourceSpans[0].scopeSpans[0].spans;
const attr = (span, key) => span.attributes.find((a) => a.key === key)?.value;

test('auth: Bearer + project id when both are set, Basic for key pairs, disabled otherwise', () => {
  const bearer = getTracingConfig({ env: { LANGFUSE_SECRET_KEY: 'sk', LANGFUSE_PROJECT_ID: 'p' } });
  assert.equal(bearer.enabled, true);
  assert.equal(bearer.auth.header, 'Bearer sk');

  const basic = getTracingConfig({ env: { LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' } });
  assert.equal(basic.auth.header, `Basic ${btoa('pk:sk')}`);

  assert.equal(getTracingConfig({ env: { LANGFUSE_SECRET_KEY: 'only-secret' } }).enabled, false);
  assert.equal(getTracingConfig({ env: {} }).enabled, false);
  assert.equal(getTracingMode({ env: {} }), 'off');
  assert.equal(getTracingMode({ env: { LANGFUSE_SECRET_KEY: 'sk', LANGFUSE_PROJECT_ID: 'p', LANGFUSE_REDACT: 'true' } }), 'redacted');
  assert.equal(getTracingMode({ env: { LANGFUSE_SECRET_KEY: 'sk', LANGFUSE_PROJECT_ID: 'p' } }), 'full');
});

test('spans are exported as one OTLP/HTTP JSON batch with the documented Langfuse attributes', async () => {
  const { reporter, sent } = capturingReporter();
  const root = reporter.start({
    name: 'chat',
    type: 'agent',
    input: { message: 'hi' },
    sessionId: 'session-1',
    userId: 'user-1',
    tags: ['chat'],
    metadata: { steps: 2 },
    experiment: { id: 'exp-1', name: 'chat-v2-2026-12-16', datasetId: 'deardiary-chat', itemId: 'case-01', expectedOutput: { mood: 'calm' }, description: 'run A', metadata: { impl: 'v2' } },
  });
  const llm = root.startSpan('llm.step.1', { type: 'generation', input: { systemPrompt: 's', messages: [] }, metadata: { step: 1 } });
  llm.setModel('deepseek-chat').setUsage({ input: 10, output: 5, total: 15 }).setPrompt('chat-system', 3).setOutput({ text: 'x' }).end();
  const tool = root.startSpan('tool.search_memory', { type: 'tool', input: { query: 'q' } }).setOutput({ records: [] });
  tool.end();
  root.setOutput({ reply: 'x' }).end();
  assert.equal(await root.flush(), true);
  assert.equal(sent.length, 1);

  const { url, headers, body } = sent[0];
  assert.equal(url, 'https://langfuse.test/api/public/otel/v1/traces');
  assert.equal(headers.Authorization, 'Bearer sk-lf-test');
  assert.equal(headers['langfuse-project-id'], 'proj-1');
  assert.equal(headers['x-langfuse-ingestion-version'], '4');
  assert.equal(body.resourceSpans[0].resource.attributes.find((a) => a.key === 'langfuse.environment').value.stringValue, 'test');

  const spans = spansOf(body);
  assert.equal(spans.length, 3);
  const [rootSpan, llmSpan, toolSpan] = spans;

  assert.match(rootSpan.traceId, /^[0-9a-f]{32}$/);
  assert.match(rootSpan.spanId, /^[0-9a-f]{16}$/);
  assert.equal('parentSpanId' in rootSpan, false);
  for (const s of [llmSpan, toolSpan]) {
    assert.equal(s.traceId, rootSpan.traceId);
    assert.equal(s.parentSpanId, rootSpan.spanId);
  }
  assert.match(rootSpan.startTimeUnixNano, /^\d+$/);
  assert.match(rootSpan.endTimeUnixNano, /^\d+$/);
  assert.ok(BigInt(llmSpan.endTimeUnixNano) <= BigInt(rootSpan.endTimeUnixNano));

  assert.equal(attr(rootSpan, 'langfuse.observation.type').stringValue, 'agent');
  assert.equal(attr(llmSpan, 'langfuse.observation.type').stringValue, 'generation');
  assert.equal(attr(toolSpan, 'langfuse.observation.type').stringValue, 'tool');
  assert.equal(attr(rootSpan, 'langfuse.trace.name').stringValue, 'chat');
  assert.deepEqual(JSON.parse(attr(rootSpan, 'langfuse.observation.input').stringValue), { message: 'hi' });
  assert.deepEqual(JSON.parse(attr(toolSpan, 'langfuse.observation.output').stringValue), { records: [] });
  assert.deepEqual(JSON.parse(attr(llmSpan, 'langfuse.observation.usage_details').stringValue), { input: 10, output: 5, total: 15 });
  assert.equal(attr(llmSpan, 'langfuse.observation.model.name').stringValue, 'deepseek-chat');
  assert.equal(attr(llmSpan, 'langfuse.observation.prompt.name').stringValue, 'chat-system');
  assert.equal(attr(llmSpan, 'langfuse.observation.prompt.version').intValue, '3');
  assert.equal(attr(llmSpan, 'langfuse.observation.metadata.step').stringValue, '1');
  assert.equal(attr(rootSpan, 'langfuse.trace.metadata.steps').stringValue, '2');

  // Trace-level and experiment context is propagated to every span.
  for (const s of spans) {
    assert.equal(attr(s, 'langfuse.session.id').stringValue, 'session-1');
    assert.equal(attr(s, 'langfuse.user.id').stringValue, 'user-1');
    assert.deepEqual(attr(s, 'langfuse.trace.tags').arrayValue.values, [{ stringValue: 'chat' }]);
    assert.equal(attr(s, 'langfuse.experiment.id').stringValue, 'exp-1');
    assert.equal(attr(s, 'langfuse.experiment.name').stringValue, 'chat-v2-2026-12-16');
    assert.equal(attr(s, 'langfuse.experiment.dataset.id').stringValue, 'deardiary-chat');
    assert.equal(attr(s, 'langfuse.experiment.metadata.impl').stringValue, 'v2');
    assert.equal(attr(s, 'langfuse.environment').stringValue, 'experiment');
  }
  // Item-level attributes live on the root span only and point at its own span id.
  assert.equal(attr(rootSpan, 'langfuse.experiment.item.id').stringValue, 'case-01');
  assert.equal(attr(rootSpan, 'langfuse.experiment.item.root_observation_id').stringValue, rootSpan.spanId);
  assert.deepEqual(JSON.parse(attr(rootSpan, 'langfuse.experiment.item.expected_output').stringValue), { mood: 'calm' });
  assert.equal(attr(rootSpan, 'langfuse.experiment.description').stringValue, 'run A');
  assert.equal(attr(llmSpan, 'langfuse.experiment.item.id'), undefined);
});

test('errors set level ERROR, status code 2 and an exception event', async () => {
  const { reporter, sent } = capturingReporter();
  const root = reporter.start({ name: 'chat', input: {} });
  const span = root.startSpan('llm.step.1', { type: 'generation' });
  span.recordError(new Error('model exploded')).end();
  root.end();
  await root.flush();
  const spanJson = spansOf(sent[0].body)[1];
  assert.equal(spanJson.status.code, 2);
  assert.match(spanJson.status.message, /model exploded/);
  assert.equal(spanJson.events[0].name, 'exception');
});

test('LANGFUSE_REDACT replaces long text with a length + hash and keeps ids visible', async () => {
  const { reporter, sent } = capturingReporter({ redact: true });
  const root = reporter.start({ name: 'chat', input: { message: '这是一段很长的私人日记内容'.repeat(4), sessionId: 'dev-1' }, tags: [] });
  root.setOutput({ reply: 'x'.repeat(50) }).end();
  await root.flush();
  const input = attr(spansOf(sent[0].body)[0], 'langfuse.observation.input').stringValue;
  assert.match(input, /\[redacted len=\d+ sha=[0-9a-f]{8}\]/);
  assert.doesNotMatch(input, /私人日记/);
  assert.match(input, /dev-1/);
  assert.equal(redactValue('short'), 'short');
});

test('a non-ok response or an unreachable host never throws', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const rejected = createReporter({ ...config, host: 'https://langfuse.test' }, {
    fetchImpl: async () => new Response('nope', { status: 500 }),
  }).start({ name: 'chat' });
  rejected.end();
  assert.equal(await rejected.flush(), false);

  const down = createReporter(config, { fetchImpl: async () => { throw new TypeError('fetch failed'); } }).start({ name: 'chat' });
  down.end();
  assert.equal(await down.flush(), false);
});

test('without credentials tracing is a no-op with the same interface', async () => {
  const ctx = { env: {} };
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('{}');
  };
  try {
    const trace = startTrace(ctx, { name: 'chat', input: { a: 1 } });
    assert.equal(trace.traceId, '');
    assert.equal(trace.traceUrl, null);
    trace.startSpan('llm.step.1', { type: 'generation' }).setOutput({}).end();
    trace.setOutput({ ok: true }).recordError(new Error('x')).end();
    assert.equal(await trace.flush(), false);
    assert.equal(await flushTracing(ctx, trace), false);
    assert.equal(await postScore(ctx, { traceId: 't', name: 'n', value: 1 }), false);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(NOOP_TRACE.traceId, '');
});

test('flushTracing uses waitUntil when the runtime provides it, otherwise waits briefly', async () => {
  const { reporter } = capturingReporter();
  const waited = [];
  const root = reporter.start({ name: 'chat' });
  root.end();
  const ctx = { waitUntil: (p) => waited.push(p) };
  assert.equal(await flushTracing(ctx, root), true);
  assert.equal(waited.length, 1);
  await waited[0];

  const other = reporter.start({ name: 'chat' });
  other.end();
  assert.equal(await flushTracing({}, other), true);
  assert.equal(await flushTracing({}, NOOP_TRACE), false);
});

test('startTrace joins an existing trace as a child span', () => {
  const { reporter } = capturingReporter();
  const parent = reporter.start({ name: 'eval.case', input: { query: 'q' } });
  const ctx = {
    env: { LANGFUSE_SECRET_KEY: 'sk', LANGFUSE_PROJECT_ID: 'p', LANGFUSE_HOST: 'https://langfuse.test' },
    trace: parent,
  };
  const child = startTrace(ctx, { name: 'search', type: 'agent', input: { query: 'q' } });
  assert.equal(child.traceId, parent.traceId);
  assert.equal(child.parentSpanId, parent.spanId);
  assert.equal(child.isRoot, false);
});

test('postScore sends a score bound to the trace and falls back to the batched form', async () => {
  const sent = [];
  let call = 0;
  const ctx = { env: { LANGFUSE_SECRET_KEY: 'sk', LANGFUSE_PROJECT_ID: 'p', LANGFUSE_HOST: 'https://langfuse.test' } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    call += 1;
    sent.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return new Response('{}', { status: call === 1 ? 400 : 200 });
  };
  try {
    const ok = await postScore(ctx, { traceId: 'trace-1', observationId: 'obs-1', name: 'recall', value: 0.75, comment: 'k=6' });
    assert.equal(ok, true);
    assert.equal(sent[0].url, 'https://langfuse.test/api/public/scores');
    assert.equal(sent[0].body.traceId, 'trace-1');
    assert.equal(sent[0].body.dataType, 'NUMERIC');
    assert.match(sent[0].body.id, /^[0-9a-f-]{36}$/);
    assert.equal(sent[0].headers['langfuse-project-id'], 'p');
    assert.equal(Array.isArray(sent[1].body), true);
    assert.equal(sent[1].body[0].name, 'recall');
    assert.equal(await postScore(ctx, { traceId: 't', name: 'x' }), false, 'missing value is ignored');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
