// NDJSON (newline-delimited JSON) response plumbing for the streaming chat endpoint.
// `createNdjsonStream` is for Web-Streams runtimes (Cloudflare Workers / Pages); the Node
// entrypoints write to `res` directly and only reuse NDJSON_HEADERS.

export const NDJSON_HEADERS = {
  'Content-Type': 'application/x-ndjson; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Accel-Buffering': 'no',
};

/**
 * @param {() => void} [onCancel] called when the client goes away
 * @returns {{ response: Response, write(event: object): void, close(): void, signal: AbortSignal }}
 */
export function createNdjsonStream(onCancel) {
  const encoder = new TextEncoder();
  const abort = new AbortController();
  let streamController = null;
  const stream = new ReadableStream({
    start(controller) {
      streamController = controller;
    },
    cancel() {
      abort.abort();
      onCancel?.();
    },
  });
  return {
    response: new Response(stream, { headers: NDJSON_HEADERS }),
    write(event) {
      try {
        streamController?.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      } catch {
        // The client disconnected after the stream was cancelled; nothing left to write to.
      }
    },
    close() {
      try {
        streamController?.close();
      } catch {
        // Already closed or errored.
      }
    },
    signal: abort.signal,
  };
}
