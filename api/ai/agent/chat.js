import { runChatStream } from '../../../lib/ai.mjs';

// POST /api/ai/agent/chat — streaming chat (NDJSON events), Vercel Node functions.
// Streaming needs a function duration long enough for a multi-step agent turn
// (set maxDuration in vercel.json; the Hobby default of a few seconds is too short).
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  try {
    await runChatStream(
      req,
      req.body || {},
      (event) => res.write(`${JSON.stringify(event)}\n`),
      { signal: controller.signal }
    );
  } catch (err) {
    res.write(`${JSON.stringify({ type: 'error', message: err.message || 'AI 对话失败' })}\n`);
  }
  res.end();
}
