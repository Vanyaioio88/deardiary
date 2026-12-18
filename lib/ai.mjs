// Stateless AI layer shared by every runtime (Node, Workers, Pages, Vercel): model config, per-IP
// rate limiting, and the three product features on top of the agent loop in lib/agent.mjs.
//
//   organize  one structured extraction call (no tools)
//   search    "AI 找": read-only tools, JSON answer, same response contract as before
//   chat      "留白": read tools + propose_todo (needs user confirmation), streamed as NDJSON
//
// The browser sends a bounded snapshot of the diary with each request; nothing is stored here.

import { resolveEnv } from './runtime.mjs';
import { callLLM, isTextOnlyModel } from './llm.mjs';
import { startTrace, flushTracing, getTracingMode, getTraceUrlBase } from './tracing.mjs';
import { getPrompt } from './prompts.mjs';
import { runAgent, tryParseJson } from './agent.mjs';
import { createMemoryIndex, formatOverview, formatStats } from './memory-index.mjs';
import { toolSchemas, createToolRunner, READ_TOOL_NAMES, CHAT_TOOL_NAMES } from './tools.mjs';
import { handleChat as handleChatV1 } from './legacy/ai-v1.mjs';

// An error that should reach the client with its own HTTP status instead of a 500.
export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function getAiConfig(reqOrCtx) {
  const env = resolveEnv(reqOrCtx);
  const rawProvider = String(env.AI_PROVIDER || '').trim().toLowerCase();
  const rawBaseUrl = String(env.AI_BASE_URL || '').trim();
  const rawModel = String(env.AI_MODEL || '').trim();
  const apiKey = String(env.AI_API_KEY || '').trim().replace(/^["']|["']$/g, '');

  // Auto-route to OpenAI-compatible protocol whenever provider is openai/deepseek,
  // or a custom AI_BASE_URL / deepseek model is configured (prevents accidental fallback to Gemini)
  const useOpenAi =
    rawProvider === 'openai' ||
    rawProvider === 'deepseek' ||
    Boolean(rawBaseUrl) ||
    /^deepseek/i.test(rawModel);

  const provider = useOpenAi ? 'openai' : 'gemini';
  const model = rawModel || (provider === 'gemini' ? 'gemini-2.5-flash' : 'deepseek-chat');
  const baseUrl = (rawBaseUrl || (rawProvider === 'deepseek' || /^deepseek/i.test(model) ? 'https://api.deepseek.com' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
  const dailyChatLimit = Number(env.DAILY_CHAT_LIMIT || 30);
  const dailyOrganizeLimit = Number(env.DAILY_ORGANIZE_LIMIT || 60);
  // '' leaves the choice to the provider. deepseek-flash thinks by default: slower and costlier,
  // possibly better with tools; thinking also makes temperature a no-op.
  const rawThinking = String(env.AI_THINKING || '').trim().toLowerCase();
  return {
    provider,
    apiKey,
    model,
    baseUrl,
    enabled: Boolean(apiKey),
    supportsVision: !isTextOnlyModel(model),
    dailyChatLimit,
    dailyOrganizeLimit,
    thinking: rawThinking === 'enabled' || rawThinking === 'disabled' ? rawThinking : '',
    // Optional separate model for the tool-calling agent (falls back to the main model).
    agentModel: String(env.AI_AGENT_MODEL || '').trim() || model,
    // Deadline for one model call, including a streamed body.
    timeoutMs: Number(env.AI_TIMEOUT_MS || 90_000),
  };
}

/** Payload of GET /api/ai/status, shared by all runtimes. */
export function buildAiStatus(reqOrCtx) {
  const cfg = getAiConfig(reqOrCtx);
  return {
    enabled: cfg.enabled,
    dailyChatLimit: cfg.dailyChatLimit,
    dailyOrganizeLimit: cfg.dailyOrganizeLimit,
    agent: { tools: CHAT_TOOL_NAMES, streaming: true },
    tracing: getTracingMode(reqOrCtx),
    traceUrlBase: getTraceUrlBase(reqOrCtx),
  };
}

// Lightweight per-IP daily rate limiter (protects developer's API quota)
const rateBuckets = new Map();

export function getClientIp(reqOrCtx) {
  // Cloudflare Pages Function context
  if (reqOrCtx?.request?.headers?.get) {
    return (
      reqOrCtx.request.headers.get('cf-connecting-ip') ||
      reqOrCtx.request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      'cf-user'
    );
  }
  // Node.js / Vercel IncomingMessage
  const forwarded = reqOrCtx?.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return reqOrCtx?.socket?.remoteAddress || 'local';
}

export function checkRateLimit(reqOrCtx, bucketName, maxPerDay) {
  const ip = getClientIp(reqOrCtx);
  const dayKey = new Date().toISOString().slice(0, 10);
  const key = `${bucketName}:${ip}:${dayKey}`;
  const current = rateBuckets.get(key) || 0;
  if (current >= maxPerDay) {
    return { allowed: false, remaining: 0 };
  }
  rateBuckets.set(key, current + 1);
  if (rateBuckets.size > 5000) {
    for (const k of rateBuckets.keys()) {
      if (!k.endsWith(dayKey)) rateBuckets.delete(k);
    }
  }
  return { allowed: true, remaining: maxPerDay - current - 1 };
}

export function safeParseJson(text) {
  const cleaned = text.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '').trim();
  return JSON.parse(cleaned);
}

function agentConfig(cfg) {
  if (!cfg.agentModel || cfg.agentModel === cfg.model) return cfg;
  return { ...cfg, model: cfg.agentModel, supportsVision: !isTextOnlyModel(cfg.agentModel) };
}

function todayOrDefault(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : new Date().toISOString().slice(0, 10);
}

async function runWithApiErrors(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError) return { status: err.status, data: { error: err.message } };
    throw err;
  }
}

// --- Organize: silent background structuring of a new entry / diary ---

export async function handleOrganize(reqOrCtx, body = {}) {
  const cfg = getAiConfig(reqOrCtx);
  if (!cfg.enabled) {
    return { status: 200, data: { skipped: true, aiMeta: null, extractedTodos: [] } };
  }

  const kind = body.kind === 'diary' ? 'diary' : 'entry';
  const text = String(body.text || '').trim().slice(0, 6000);
  const title = String(body.title || '').trim().slice(0, 120);
  const date = String(body.date || new Date().toISOString().slice(0, 10));
  const links = Array.isArray(body.links) ? body.links.slice(0, 5) : [];
  const rawImages = Array.isArray(body.images) ? body.images.slice(0, 2) : [];

  // If pure image entry with no text/links and the configured model is text-only, skip gracefully
  if (!cfg.supportsVision && !text && links.length === 0) {
    return { status: 200, data: { skipped: true, aiMeta: null, extractedTodos: [] } };
  }

  const limit = checkRateLimit(reqOrCtx, 'organize', cfg.dailyOrganizeLimit);
  if (!limit.allowed) {
    return { status: 429, data: { error: '今日免费整理次数已达上限，明天会自动恢复' } };
  }

  const inlineImages = [];
  if (cfg.supportsVision) {
    for (const dataUrl of rawImages) {
      const match = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (match && match[2].length < 2_500_000) {
        inlineImages.push({ mimeType: match[1], base64: match[2] });
      }
    }
  }

  const trace = startTrace(reqOrCtx, {
    name: `organize.${kind}`,
    type: 'chain',
    input: { kind, date, title, text, links: links.length, images: inlineImages.length },
    tags: ['organize', kind],
  });

  try {
    const promptName = kind === 'diary' ? 'organize-diary' : 'organize-entry';
    const prompt = await getPrompt(reqOrCtx, promptName);

    const linkContext = links.length
      ? `\n附带链接：\n${links.map((l) => `- ${l.title || ''} (${l.url || ''}) ${l.description || ''}`).join('\n')}`
      : '';
    const userPrompt =
      kind === 'diary'
        ? `日记日期：${date}\n标题：${title || '无题'}\n正文：\n${text}`
        : `记录时间：${date}\n正文内容：\n${text || '（无文字，仅图片或链接）'}${linkContext}`;

    const { text: raw, usage } = await callLLM(cfg, {
      systemPrompt: prompt.prompt,
      messages: [{ role: 'user', content: userPrompt }],
      images: inlineImages,
      expectJson: true,
      trace,
      spanName: 'llm.organize',
      prompt: { name: promptName, version: prompt.version },
    });

    const parsed = safeParseJson(raw);
    const data = {
      aiMeta: {
        summary: typeof parsed.summary === 'string' ? parsed.summary.slice(0, 100) : '',
        mood: typeof parsed.mood === 'string' ? parsed.mood.slice(0, 12) : '',
        tags: Array.isArray(parsed.tags) ? parsed.tags.map(String).filter(Boolean).slice(0, 4) : [],
        imageCaption: typeof parsed.imageCaption === 'string' ? parsed.imageCaption.slice(0, 300) : '',
        updatedAt: new Date().toISOString(),
      },
      extractedTodos: Array.isArray(parsed.extractedTodos)
        ? parsed.extractedTodos.map((t) => String(t).trim()).filter(Boolean).slice(0, 5)
        : [],
    };
    trace
      .setOutput(data)
      .setMetadata({ tokens: usage.total, promptVersion: String(prompt.version), promptSource: prompt.source, model: cfg.model });
    return { status: 200, data };
  } catch (err) {
    trace.recordError(err);
    throw err;
  } finally {
    trace.end();
    await flushTracing(reqOrCtx, trace);
  }
}

// --- Search ("AI 找"): read-only tools, same response contract as the v1 implementation ---

export async function handleSearch(reqOrCtx, body = {}) {
  const cfg = getAiConfig(reqOrCtx);
  if (!cfg.enabled) {
    return { status: 503, data: { error: 'AI 模糊回忆暂未开启，目前可直接使用关键词搜索' } };
  }
  const limit = checkRateLimit(reqOrCtx, 'chat', cfg.dailyChatLimit);
  if (!limit.allowed) {
    return { status: 429, data: { error: '今天的免费 AI 次数已用完，明天会自动恢复' } };
  }

  const query = String(body.query || '').trim().slice(0, 200);
  if (!query) return { status: 400, data: { error: '请输入想找的内容' } };

  const index = createMemoryIndex({
    entries: Array.isArray(body.entryCatalog) ? body.entryCatalog : [],
    diaries: Array.isArray(body.diaryCatalog) ? body.diaryCatalog : [],
  });
  const today = todayOrDefault(body.today);
  const { entries, diaries } = index.snapshot;

  const trace = startTrace(reqOrCtx, {
    name: 'search',
    type: 'agent',
    input: { query, entries: entries.length, diaries: diaries.length },
    sessionId: String(body.sessionId || '').slice(0, 64) || null,
    tags: ['search'],
  });

  try {
    const prompt = await getPrompt(reqOrCtx, 'search-system', { today, stats: formatStats(index.stats()) });
    const result = await runAgent(agentConfig(cfg), {
      trace,
      systemPrompt: prompt.prompt,
      messages: [{ role: 'user', content: `用户想找：${query}` }],
      tools: toolSchemas(READ_TOOL_NAMES),
      execute: createToolRunner({ index, today }),
      expectJson: true,
      maxSteps: 5,
      prompt: { name: 'search-system', version: prompt.version },
    });

    const parsed = tryParseJson(result.text) || {};
    // Guardrail: only ids that exist in the snapshot may reach the client.
    const entryIds = new Set(entries.map((e) => e.id));
    const diaryIds = new Set(diaries.map((d) => d.id));
    const matchedEntryIds = (Array.isArray(parsed.matchedEntryIds) ? parsed.matchedEntryIds : [])
      .map(String)
      .filter((id) => entryIds.has(id))
      .slice(0, 6);
    const matchedDiaryIds = (Array.isArray(parsed.matchedDiaryIds) ? parsed.matchedDiaryIds : [])
      .map(String)
      .filter((id) => diaryIds.has(id))
      .slice(0, 4);

    const hitCount = matchedEntryIds.length + matchedDiaryIds.length;
    const answer =
      typeof parsed.answer === 'string' && parsed.answer.trim()
        ? parsed.answer.trim().slice(0, 200)
        : hitCount > 0
          ? '帮你翻了翻记录，下面这些可能和你想找的有关：'
          : '没翻到和这个有关的记录，换个说法试试？';

    trace
      .setOutput({ answer, matchedEntryIds, matchedDiaryIds })
      .setMetadata({
        steps: result.steps,
        toolCalls: result.toolCalls.map((c) => c.name),
        tokens: result.usage.total,
        finishReason: result.finishReason,
        degraded: result.degraded,
        jsonParsed: Boolean(tryParseJson(result.text)),
        promptVersion: String(prompt.version),
        promptSource: prompt.source,
        model: agentConfig(cfg).model,
      });
    return { status: 200, data: { answer, matchedEntryIds, matchedDiaryIds } };
  } catch (err) {
    trace.recordError(err);
    throw err;
  } finally {
    trace.end();
    await flushTracing(reqOrCtx, trace);
  }
}

// --- Chat ("留白"): read tools + propose_todo, streamed over NDJSON ---

function prepareChat(reqOrCtx, body = {}) {
  const cfg = getAiConfig(reqOrCtx);
  if (!cfg.enabled) {
    throw new ApiError(503, 'AI 陪伴暂未配置服务密钥，请联系站点管理员配置 AI_API_KEY');
  }
  const limit = checkRateLimit(reqOrCtx, 'chat', cfg.dailyChatLimit);
  if (!limit.allowed) {
    throw new ApiError(429, `今天免费聊一聊次数已达上限（${cfg.dailyChatLimit}次/天），明天会自动恢复`);
  }

  const message = String(body.message || '').trim().slice(0, 2000);
  if (!message) throw new ApiError(400, '消息不能为空');

  const recentChat = (Array.isArray(body.recentChat) ? body.recentChat : [])
    .slice(-12)
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content || '').slice(0, 1500),
    }))
    .filter((m) => m.content);

  return {
    cfg,
    limit,
    message,
    recentChat,
    snapshot: createMemoryIndex({ entries: body.memory?.entries, diaries: body.memory?.diaries, todos: body.memory?.todos }).snapshot,
    companionName: String(body.companionName || '留白').trim().slice(0, 20) || '留白',
    sessionId: String(body.sessionId || '').slice(0, 64) || null,
    today: todayOrDefault(body.today),
  };
}

async function runChatTurn(reqOrCtx, ctx, { stream = false, onEvent: onEventSink = () => {}, signal = null } = {}) {
  const cfg = agentConfig(ctx.cfg);
  const index = createMemoryIndex(ctx.snapshot);
  const trace = startTrace(reqOrCtx, {
    name: 'chat',
    type: 'agent',
    input: {
      message: ctx.message,
      history: ctx.recentChat.length,
      memory: { entries: ctx.snapshot.entries.length, diaries: ctx.snapshot.diaries.length, todos: ctx.snapshot.todos.length },
    },
    sessionId: ctx.sessionId,
    tags: ['chat'],
  });

  try {
    const prompt = await getPrompt(reqOrCtx, 'chat-system', {
      companionName: ctx.companionName,
      today: ctx.today,
      overview: formatOverview(index.overview({ days: 7, today: ctx.today })),
      stats: formatStats(index.stats()),
    });

    // Streamed turns arrive as token events; an unstreamed answer is delivered as one token event
    // so the browser can treat both the same way.
    let streamedChars = 0;
    const onEvent = (event) => {
      if (event.type === 'token') streamedChars += event.text.length;
      onEventSink(event);
    };

    const result = await runAgent(cfg, {
      trace,
      systemPrompt: prompt.prompt,
      messages: [...ctx.recentChat, { role: 'user', content: ctx.message }],
      tools: toolSchemas(CHAT_TOOL_NAMES),
      execute: createToolRunner({ index, today: ctx.today }),
      expectJson: false,
      maxSteps: 6,
      stream,
      onEvent,
      signal,
      prompt: { name: 'chat-system', version: prompt.version },
    });

    const reply =
      result.text.trim() ||
      (result.preamble.trim() || (result.finishReason === 'aborted' ? '' : '我这边暂时没想好怎么回答，稍后再试试？'));
    if (reply && streamedChars === 0) onEvent({ type: 'token', text: reply });

    trace
      .setOutput({ reply })
      .setMetadata({
        steps: result.steps,
        toolCalls: result.toolCalls.map((c) => c.name),
        proposals: result.proposals.length,
        tokens: result.usage.total,
        finishReason: result.finishReason,
        degraded: result.degraded,
        promptVersion: String(prompt.version),
        promptSource: prompt.source,
        model: cfg.model,
      });

    const data = {
      reply,
      remaining: ctx.limit.remaining,
      ...(trace.traceId ? { traceId: trace.traceId } : {}),
    };
    onEvent({ type: 'done', remaining: data.remaining, traceId: trace.traceId || null, steps: result.steps });
    return { status: 200, data };
  } catch (err) {
    trace.recordError(err);
    throw err;
  } finally {
    trace.end();
    await flushTracing(reqOrCtx, trace);
  }
}

/** Non-streaming chat. Old clients that still send `diaryContext` are answered by the v1 code. */
export async function handleChat(reqOrCtx, body = {}) {
  if (!body?.memory && body?.diaryContext !== undefined) return handleChatV1(reqOrCtx, body);
  return runWithApiErrors(() => runChatTurn(reqOrCtx, prepareChat(reqOrCtx, body)));
}

/**
 * Streaming chat for POST /api/ai/agent/chat. `write(event)` receives NDJSON events:
 *   step | proposal | token | reset | done | error
 * Never throws: failures become an `error` event plus a `{ status, data }` result.
 * If nothing was streamed yet when the agent fails, the turn is retried once unstreamed.
 */
export async function runChatStream(reqOrCtx, body, write, { signal = null } = {}) {
  const emit = (event) => {
    if (!signal?.aborted) write(event);
  };
  const fail = (status, message) => {
    emit({ type: 'error', message, status });
    return { status, data: { error: message } };
  };

  let ctx;
  try {
    ctx = prepareChat(reqOrCtx, body);
  } catch (err) {
    if (err instanceof ApiError) return fail(err.status, err.message);
    throw err;
  }

  let sawOutput = false;
  const onEvent = (event) => {
    if (event.type !== 'done') sawOutput = true;
    emit(event);
  };

  try {
    return await runChatTurn(reqOrCtx, ctx, { stream: true, onEvent, signal });
  } catch (err) {
    if (signal?.aborted) return { status: 499, data: { error: '请求已取消' } };
    if (sawOutput || [401, 403, 429].includes(err.status)) return fail(502, err.message || 'AI 服务暂时不可用');
  }

  // Nothing reached the client yet (for example the provider refused to stream): retry unstreamed.
  try {
    return await runChatTurn(reqOrCtx, ctx, { stream: false, onEvent, signal });
  } catch (err) {
    if (signal?.aborted) return { status: 499, data: { error: '请求已取消' } };
    return fail(502, err.message || 'AI 服务暂时不可用');
  }
}

export { callLLM, isTextOnlyModel };

export async function fetchLinkPreview(url) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error('invalid protocol');
    }
  } catch {
    return { url, title: url, description: '', siteName: '' };
  }

  const fallback = {
    url,
    title: parsedUrl.hostname.replace(/^www\./, ''),
    description: '',
    siteName: parsedUrl.hostname.replace(/^www\./, ''),
  };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
      redirect: 'follow',
    });
    clearTimeout(timer);
    if (!res.ok) return fallback;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) return fallback;
    const html = (await res.text()).slice(0, 100000);

    const decodeEntities = (str) =>
      str
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();

    const metaContent = (attr, value) => {
      const re1 = new RegExp(`<meta[^>]+${attr}=["']${value}["'][^>]+content=["']([^"']+)["']`, 'i');
      const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+${attr}=["']${value}["']`, 'i');
      const m = html.match(re1) || html.match(re2);
      return m ? decodeEntities(m[1]) : '';
    };

    const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title =
      metaContent('property', 'og:title') ||
      metaContent('name', 'twitter:title') ||
      (titleTag ? decodeEntities(titleTag[1]) : '') ||
      fallback.title;

    const description =
      metaContent('property', 'og:description') ||
      metaContent('name', 'description') ||
      '';

    const siteName = metaContent('property', 'og:site_name') || fallback.siteName;
    return {
      url,
      title: title.slice(0, 140),
      description: description.slice(0, 260),
      siteName: siteName.slice(0, 60),
    };
  } catch {
    return fallback;
  }
}
