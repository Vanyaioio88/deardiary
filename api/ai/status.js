import { buildAiStatus } from '../../lib/ai.mjs';

export default function handler(req, res) {
  res.status(200).json(buildAiStatus(req));
}
