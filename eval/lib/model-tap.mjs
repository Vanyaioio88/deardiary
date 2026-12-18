// Observes model calls at the HTTP boundary, so token usage, call counts and per-call latency are
// measured the same way for v1 and v2 regardless of how each implementation traces internally.

// A streamed reply is server-sent events and usage usually arrives only in the last frame, so the
// whole clone is read before the call is recorded. Returns the fields of a plain JSON body that
// the tap reads (usage / usageMetadata / model), whichever shape the response came in.
async function readUsage(res) {
  const clone = res.clone();
  if (!/text\/event-stream/i.test(res.headers.get('content-type') || '')) return clone.json().catch(() => null);
  const text = await clone.text().catch(() => '');
  const data = {};
  for (const frame of text.split(/\r?\n\r?\n/)) {
    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let chunk;
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue;
      }
      // Later frames win: totals accumulate over a stream.
      if (chunk.usage) data.usage = chunk.usage;
      if (chunk.usageMetadata) data.usageMetadata = chunk.usageMetadata;
      if (chunk.model) data.model = chunk.model;
    }
  }
  return data;
}

export function installModelTap() {
  const original = globalThis.fetch;
  const calls = [];
  let phase = 'impl';
  let scope = null;

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const isModelCall = /\/chat\/completions|generativelanguage\.googleapis\.com/.test(target);
    const started = performance.now();
    const res = await original(url, init);
    if (!isModelCall) return res;

    // Read the clone fully so usage is recorded before the caller continues.
    const data = await readUsage(res);
    calls.push({
      phase,
      scope,
      latencyMs: Math.round(performance.now() - started),
      inputTokens: data?.usage?.prompt_tokens ?? data?.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: data?.usage?.completion_tokens ?? data?.usageMetadata?.candidatesTokenCount ?? 0,
      tokens: data?.usage?.total_tokens ?? data?.usageMetadata?.totalTokenCount ?? 0,
      model: data?.model || '',
      ok: res.ok,
    });
    return res;
  };

  return {
    calls,
    setPhase: (p) => {
      phase = p;
    },
    setScope: (id) => {
      scope = id;
    },
    /** Model calls made while a given scope and phase were active. */
    forScope(scopeId, phaseName = 'impl') {
      return calls.filter((c) => c.scope === scopeId && c.phase === phaseName);
    },
    restore() {
      globalThis.fetch = original;
    },
  };
}
