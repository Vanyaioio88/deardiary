import { buildAiStatus } from '../../../lib/ai.mjs';

export function onRequestGet(context) {
  return Response.json(buildAiStatus(context));
}
