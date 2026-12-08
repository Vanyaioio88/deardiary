import { getAiConfig } from '../../lib/ai.mjs';

export default function handler(req, res) {
  const cfg = getAiConfig();
  res.status(200).json({
    enabled: cfg.enabled,
    dailyChatLimit: cfg.dailyChatLimit,
    dailyOrganizeLimit: cfg.dailyOrganizeLimit,
  });
}
