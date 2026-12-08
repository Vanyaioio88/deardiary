import { handleOrganize } from '../../../lib/ai.mjs';

export async function onRequestPost(context) {
  try {
    const body = await context.request.json().catch(() => ({}));
    const result = await handleOrganize(context, body);
    return Response.json(result.data, { status: result.status });
  } catch (err) {
    return Response.json({ error: err.message || '后台整理失败' }, { status: 500 });
  }
}
