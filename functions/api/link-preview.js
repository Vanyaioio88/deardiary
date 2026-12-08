import { fetchLinkPreview } from '../../lib/ai.mjs';

export async function onRequestPost(context) {
  try {
    const body = await context.request.json().catch(() => ({}));
    const url = String(body.url || '').trim();
    if (!url) return Response.json({ error: '缺少链接地址' }, { status: 400 });
    const preview = await fetchLinkPreview(url);
    return Response.json({ preview }, { status: 200 });
  } catch (err) {
    return Response.json({ error: err.message || '链接解析失败' }, { status: 500 });
  }
}
