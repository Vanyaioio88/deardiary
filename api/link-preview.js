import { fetchLinkPreview } from '../lib/ai.mjs';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
  try {
    const url = String(req.body?.url || '').trim();
    if (!url) return res.status(400).json({ error: '缺少链接地址' });
    const preview = await fetchLinkPreview(url);
    res.status(200).json({ preview });
  } catch (err) {
    res.status(500).json({ error: err.message || '链接解析失败' });
  }
}
