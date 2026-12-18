// Prompt management.
//
// prompts/*.md is the single source of truth. scripts/push-prompts.mjs uploads them to Langfuse
// (versioned, labelled) and scripts/build-prompt-fallback.mjs embeds the same text into
// lib/prompts-fallback.mjs. At request time the server tries to pull the labelled version from
// Langfuse and falls back to the embedded copy, so the product never depends on Langfuse being up.

import { resolveEnv } from './runtime.mjs';
import { getTracingConfig, langfuseHeaders } from './tracing.mjs';
import { FALLBACK_PROMPTS } from './prompts-fallback.mjs';
import { compilePrompt } from './prompt-text.mjs';

export { listPromptVariables, compilePrompt } from './prompt-text.mjs';

const CACHE_TTL_MS = 60_000;
const STALE_RETRY_MS = 10_000;
const FETCH_TIMEOUT_MS = 3000;
const cache = new Map(); // `${name}|${label}` -> { prompt, version, source, fetchedAt }

async function fetchPrompt(config, name, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(
      `${config.host}/api/public/v2/prompts/${encodeURIComponent(name)}?label=${encodeURIComponent(label)}`,
      { headers: langfuseHeaders(config), signal: controller.signal },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data?.prompt) throw new Error('empty prompt');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve a prompt: Langfuse (label from PROMPT_LABEL, default "production") with the embedded
 * copy as fallback. Returns { name, prompt, version, source }.
 */
export async function getPrompt(reqOrCtx, name, vars = {}) {
  const compile = (entry) => ({
    name,
    prompt: compilePrompt(entry.prompt, vars),
    version: entry.version,
    source: entry.source,
  });
  const local = compile({ prompt: FALLBACK_PROMPTS[name] || '', version: 'local', source: 'fallback' });

  const env = resolveEnv(reqOrCtx);
  const label = String(env.PROMPT_LABEL || 'production').trim() || 'production';
  const config = getTracingConfig(reqOrCtx);
  if (label === 'local' || !config.enabled) return local;

  const key = `${name}|${label}`;
  const cached = cache.get(key);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) return compile(cached);

  try {
    const data = await fetchPrompt(config, name, label);
    const entry = { prompt: data.prompt, version: data.version ?? 'unknown', source: 'langfuse', fetchedAt: now };
    cache.set(key, entry);
    return compile(entry);
  } catch {
    if (cached) {
      // Keep serving the last good copy; retry sooner than the normal TTL.
      cached.fetchedAt = now - CACHE_TTL_MS + STALE_RETRY_MS;
      return compile(cached);
    }
    return local;
  }
}
