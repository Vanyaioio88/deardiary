// Reads the newline-delimited JSON (NDJSON) event stream of POST /api/ai/agent/chat.
//
// Events: step (the agent used a tool), proposal (suggested todo, needs the user's confirmation),
// token (a piece of the reply), reset (clear the partial reply), done, error.
//
// If the server does not answer with a stream this throws before any event is delivered, so the
// caller can fall back to the plain request/response endpoint.

export async function streamNdjson(url, { body, signal, onEvent }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
    body: JSON.stringify(body),
    signal,
  });

  const isStream = String(res.headers.get('content-type') || '').includes('ndjson') && res.body;
  if (!res.ok || !isStream) {
    const data = await res.json().catch(() => ({}));
    const err = new Error(data.error || (res.ok ? '流式响应不可用' : `AI 服务没有响应 (${res.status})`));
    err.status = res.status;
    throw err;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let last = { type: 'eof' };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // a torn frame is skipped; the next line is a complete event
      }
      last = event;
      onEvent(event);
      if (event.type === 'done' || event.type === 'error') return event;
    }
  }
  return last;
}
