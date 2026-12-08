import { handleOrganize } from '../../lib/ai.mjs';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
  try {
    const result = await handleOrganize(req, req.body || {});
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(500).json({ error: err.message || '后台整理失败' });
  }
}
