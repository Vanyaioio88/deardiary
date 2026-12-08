import { handleSearch } from '../../../lib/ai.mjs';

export async function onRequestPost(context) {
  try {
    const body = await context.request.json().catch(() => ({}));
    const result = await handleSearch(context, body);
    return Response.json(result.data, { status: result.status });
  } catch (err) {
    return Response.json({ error: err.message || 'AI 检索失败' }, { status: 500 });
  }
}
