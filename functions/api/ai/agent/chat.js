import { runChatStream } from '../../../../lib/ai.mjs';
import { createNdjsonStream } from '../../../../lib/ndjson.mjs';

// POST /api/ai/agent/chat — streaming chat (NDJSON events), Cloudflare Pages Functions.
export async function onRequestPost(context) {
  const body = await context.request.json().catch(() => ({}));
  const out = createNdjsonStream();
  context.waitUntil(runChatStream(context, body, out.write, { signal: out.signal }).then(out.close, out.close));
  return out.response;
}
