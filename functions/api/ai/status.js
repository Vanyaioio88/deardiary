import { getAiConfig } from '../../../lib/ai.mjs';

export function onRequestGet(context) {
  const cfg = getAiConfig(context);
  return Response.json({
    enabled: cfg.enabled,
    dailyChatLimit: cfg.dailyChatLimit,
    dailyOrganizeLimit: cfg.dailyOrganizeLimit,
  });
}
