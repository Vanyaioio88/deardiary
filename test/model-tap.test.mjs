import test from 'node:test';
import assert from 'node:assert/strict';
import { installModelTap } from '../eval/lib/model-tap.mjs';

const MODEL = 'https://model.test/v1/chat/completions';

// Routes a fake model endpoint: plain JSON or server-sent events, by request body.
function withFakeModel(respond, run) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) !== MODEL) return new Response('{}', { status: 200 });
    const body = JSON.parse(init.body || '{}');
    return respond(body);
  };
  const tap = installModelTap();
  return run(tap).finally(() => {
    tap.restore();
    globalThis.fetch = original;
  });
}

const sse = (frames) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n', {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });

const usage = (prompt, completion) => ({ prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion });

test('model tap: usage from a plain JSON response', async () => {
  await withFakeModel(
    () => new Response(JSON.stringify({ model: 'm', usage: usage(120, 48) }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    async (tap) => {
      const res = await fetch(MODEL, { method: 'POST', body: '{}' });
      await res.json();
      assert.equal(tap.calls.length, 1);
      assert.deepEqual(
        (({ inputTokens, outputTokens, tokens, model, ok }) => ({ inputTokens, outputTokens, tokens, model, ok }))(tap.calls[0]),
        { inputTokens: 120, outputTokens: 48, tokens: 168, model: 'm', ok: true },
      );
    },
  );
});

test('model tap: usage from a streamed response, taken from the frames that carry it', async () => {
  await withFakeModel(
    () =>
      sse([
        { model: 'm', choices: [{ delta: { content: '你' } }] },
        { model: 'm', choices: [{ delta: { content: '好' } }] },
        { model: 'm', choices: [], usage: usage(300, 20) },
      ]),
    async (tap) => {
      const res = await fetch(MODEL, { method: 'POST', body: '{"stream":true}' });
      assert.equal(res.headers.get('content-type'), 'text/event-stream');
      const text = await res.text(); // the caller still receives the whole stream
      assert.match(text, /"你"/);
      assert.match(text, /"好"/);
      assert.match(text, /data: \[DONE\]/);
      assert.equal(tap.calls.length, 1);
      assert.equal(tap.calls[0].tokens, 320);
      assert.equal(tap.calls[0].model, 'm');
    },
  );
});

test('model tap: a stream without usage reports zeros, not a crash', async () => {
  await withFakeModel(
    () => sse([{ model: 'm', choices: [{ delta: { content: 'x' } }] }]),
    async (tap) => {
      const res = await fetch(MODEL, { method: 'POST', body: '{}' });
      await res.text();
      assert.deepEqual([tap.calls[0].inputTokens, tap.calls[0].outputTokens, tap.calls[0].tokens], [0, 0, 0]);
    },
  );
});

test('model tap: Gemini usage and failed calls are recorded too', async () => {
  await withFakeModel(
    () => new Response(JSON.stringify({ usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 } }), { status: 500 }),
    async (tap) => {
      const res = await fetch(MODEL, { method: 'POST', body: '{}' });
      await res.text();
      assert.equal(tap.calls[0].tokens, 10);
      assert.equal(tap.calls[0].ok, false);
    },
  );
});

test('model tap: only model endpoints are counted, and calls are grouped by scope and phase', async () => {
  await withFakeModel(
    () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    async (tap) => {
      await fetch('https://langfuse.test/api/public/otel/v1/traces', { method: 'POST', body: '{}' });
      tap.setScope('recall:r01');
      await fetch(MODEL, { method: 'POST', body: '{}' });
      tap.setPhase('judge');
      await fetch(MODEL, { method: 'POST', body: '{}' });
      tap.setScope('recall:r02');
      tap.setPhase('impl');
      await fetch(MODEL, { method: 'POST', body: '{}' });
      await Promise.all([fetch(MODEL, { method: 'POST', body: '{}' }), fetch(MODEL, { method: 'POST', body: '{}' })]);

      assert.equal(tap.calls.length, 5);
      assert.deepEqual(tap.forScope('recall:r01').map((c) => c.phase), ['impl']);
      assert.deepEqual(tap.forScope('recall:r01', 'judge').map((c) => c.phase), ['judge']);
      assert.equal(tap.forScope('recall:r02').length, 3);
      assert.equal(tap.forScope('recall:r99').length, 0);
    },
  );
});
