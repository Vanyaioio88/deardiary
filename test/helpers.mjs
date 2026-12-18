// Shared helpers for tests: scripted model responses and an isolated runtime context.
import { getAiConfig } from '../lib/ai.mjs';

export function testContext(env = {}, { ip = '203.0.113.7' } = {}) {
  return {
    env: {
      AI_PROVIDER: 'openai',
      AI_BASE_URL: 'https://model.test/v1',
      AI_MODEL: 'test-model',
      AI_API_KEY: 'test-key',
      PROMPT_LABEL: 'local',
      ...env,
    },
    headers: { 'x-forwarded-for': ip },
  };
}

export function testConfig(env = {}) {
  return getAiConfig(testContext(env));
}

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A server-sent-events body made of OpenAI-style stream chunks. */
export function sseResponse(chunks) {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

export function textDelta(content, finish = null) {
  return { choices: [{ delta: { content }, finish_reason: finish }] };
}

export function completion(text, { usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, finish = 'stop', toolCalls } = {}) {
  return jsonResponse({
    choices: [{ message: { role: 'assistant', content: text, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }],
    usage,
  });
}

export function toolCall(name, args, id = `call_${name}`) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

/**
 * Replace global fetch with a fixed sequence of handlers. Each handler is a Response or a
 * function (requestBody, index) -> Response. The last handler repeats if calls run past the end
 * (Responses are cloned, since a body can only be read once). Requests are recorded on
 * fetchMock.requests.
 */
export function scriptedFetch(handlers) {
  let count = 0;
  const requests = [];
  const mock = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url: String(url), body, headers: init.headers });
    const handler = handlers[Math.min(count, handlers.length - 1)];
    count += 1;
    return typeof handler === 'function' ? handler(body, count - 1) : handler.clone();
  };
  mock.requests = requests;
  return mock;
}

/** A fetch that never answers until its AbortSignal fires (simulates a stalled model). */
export function stalledFetch() {
  return (_url, init = {}) =>
    new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
}

/** Minimal stand-in for a Langfuse trace that records every span. */
export function fakeTrace() {
  const spans = [];
  const make = (name, type, input) => {
    const span = {
      name,
      type,
      input,
      output: undefined,
      metadata: {},
      ended: false,
      traceId: 'trace',
      spanId: `span-${spans.length}`,
      setInput(v) {
        this.input = v;
        return this;
      },
      setOutput(v) {
        this.output = v;
        return this;
      },
      setAttributes(a) {
        Object.assign(this.metadata, a);
        return this;
      },
      setMetadata(a) {
        Object.assign(this.metadata, a);
        return this;
      },
      setModel(m) {
        this.model = m;
        return this;
      },
      setUsage(u) {
        this.usage = u;
        return this;
      },
      setPrompt(n, v) {
        this.prompt = { name: n, version: v };
        return this;
      },
      recordError(e) {
        this.error = e;
        return this;
      },
      end() {
        this.ended = true;
        return this;
      },
      startSpan(childName, opts = {}) {
        const child = make(childName, opts.type, opts.input);
        spans.push(child);
        return child;
      },
    };
    return span;
  };
  const root = make('root', 'agent', undefined);
  return Object.assign(root, { allSpans: spans });
}
