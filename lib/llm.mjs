// Model gateway: OpenAI-compatible (DeepSeek / OpenAI / Qwen / OpenRouter) and Gemini, over plain fetch.
// Adds what the agent loop needs on top of a plain chat call: tool calling, token streaming,
// token usage, and an optional Langfuse generation span per call.
//
//   chatCompletion(cfg, opts) -> { text, toolCalls, usage, finishReason, reasoning }
//   callLLM(cfg, opts)        -> text   (single-shot convenience, used by organize and legacy code)
//
// Thinking models (DeepSeek V4) reason before they answer. Their reasoning is returned as
// `reasoning`, must be passed back between tool-call steps (see buildOpenAiMessages), and can be
// switched with cfg.thinking / opts.thinking: 'enabled' | 'disabled' | '' (provider default).

const TEXT_ONLY_MODEL_PATTERNS = [/deepseek-chat/i, /deepseek-reasoner/i, /deepseek-v3/i, /deepseek-r1/i];

export function isTextOnlyModel(model = '') {
  return TEXT_ONLY_MODEL_PATTERNS.some((re) => re.test(model));
}

// Errors raised here carry `.status` (HTTP) and `.partial` (true when streamed text was already emitted).
function llmError(message, { status = 0, partial = false } = {}) {
  const err = new Error(message);
  err.status = status;
  err.partial = partial;
  return err;
}

function normalizeUsage(rawUsage) {
  // Streams that carry no usage frame report zeros rather than crashing on null.
  const u = rawUsage || {};
  const input = u.prompt_tokens ?? u.promptTokenCount ?? u.input_tokens ?? 0;
  const output = u.completion_tokens ?? u.candidatesTokenCount ?? u.output_tokens ?? 0;
  const total = u.total_tokens ?? u.totalTokenCount ?? input + output;
  const usage = { input, output, total };
  // Reasoning tokens are part of the output and billed as such; kept apart for cost analysis.
  const reasoning = u.completion_tokens_details?.reasoning_tokens;
  if (reasoning > 0) usage.reasoning = reasoning;
  return usage;
}

function emptyUsage() {
  return { input: 0, output: 0, total: 0 };
}

function messagePreview(messages) {
  return Array.isArray(messages) ? messages.map((m) => ({ role: m.role, content: m.content })) : [];
}

function buildOpenAiMessages(systemPrompt, messages, images) {
  const formatted = [];
  if (systemPrompt) formatted.push({ role: 'system', content: systemPrompt });
  messages.forEach((msg, idx) => {
    const isLast = idx === messages.length - 1;
    if (isLast && images.length > 0 && typeof msg.content === 'string') {
      const contentParts = [{ type: 'text', text: msg.content }];
      for (const img of images) {
        contentParts.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.base64}` } });
      }
      formatted.push({ role: msg.role, content: contentParts });
      return;
    }
    const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
    if (msg.toolCalls?.length) {
      formatted.push({
        role: 'assistant',
        content: content || null,
        tool_calls: msg.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
        // Thinking models (DeepSeek) reject the next request with 400 unless their reasoning is
        // passed back while tools are in play.
        ...(msg.reasoning ? { reasoning_content: msg.reasoning } : {}),
      });
    } else if (msg.role === 'tool') {
      formatted.push({ role: 'tool', tool_call_id: msg.toolCallId, content });
    } else {
      formatted.push({ role: msg.role, content });
    }
  });
  return formatted;
}

function parseToolCalls(rawCalls = []) {
  return rawCalls
    .filter((c) => c?.function?.name)
    .map((c, i) => {
      let args = {};
      try {
        args = c.function.arguments ? JSON.parse(c.function.arguments) : {};
      } catch {
        args = { _invalidArguments: String(c.function.arguments || '').slice(0, 500) };
      }
      return { id: c.id || `call_${i}`, name: c.function.name, args };
    });
}

// Read a server-sent-events stream; returns accumulated text, tool calls, usage and finish reason.
// Reasoning deltas are collected apart from the text: they are never shown to the user.
async function readOpenAiStream(res, onDelta) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const calls = [];
  let text = '';
  let reasoning = '';
  let usage = null;
  let finishReason = null;
  let buffer = '';
  const consume = (json) => {
    const choice = json.choices?.[0];
    const delta = choice?.delta;
    if (delta?.content) {
      text += delta.content;
      onDelta?.(delta.content);
    }
    if (delta?.reasoning_content) reasoning += delta.reasoning_content;
    for (const tc of delta?.tool_calls || []) {
      const i = tc.index ?? calls.length;
      calls[i] = calls[i] || { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].function.name += tc.function.name;
      if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
    }
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    if (json.usage) usage = json.usage;
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        consume(JSON.parse(payload));
      } catch {
        // ignore malformed keep-alive frames
      }
    }
  }
  return { text, toolCalls: parseToolCalls(calls.filter(Boolean)), usage: normalizeUsage(usage), finishReason, reasoning };
}

/**
 * @param {object} cfg            from getAiConfig()
 * @param {object} opts
 *   systemPrompt, messages, images, expectJson, temperature
 *   tools        OpenAI function specs; null/[] disables tool calling
 *   stream       stream text deltas through onDelta
 *   onDelta(text)
 *   signal       AbortSignal
 *   trace        Langfuse span factory (startSpan); when given, a generation span is recorded
 *   spanName, prompt ({ name, version }), metadata
 */
export async function chatCompletion(cfg, opts = {}) {
  const {
    systemPrompt,
    messages = [],
    images = [],
    expectJson = false,
    temperature,
    tools = null,
    stream = false,
    onDelta = null,
    signal = null,
    trace = null,
    spanName = 'llm.call',
    prompt = null,
    metadata = {},
  } = opts;

  const model = opts.model || cfg.model;
  const effectiveImages = cfg.supportsVision ? images : [];
  const useTools = Array.isArray(tools) && tools.length > 0 && cfg.provider !== 'gemini';
  const canStream = stream && cfg.provider !== 'gemini' && typeof onDelta === 'function';
  // 'enabled' | 'disabled' | '' (provider default). Only sent where it is understood, see below.
  const thinking = opts.thinking ?? cfg.thinking ?? '';

  // One deadline per model call (connect, headers and the whole streamed body). The caller's
  // signal is forwarded, so cancelling a chat turn also cancels the in-flight request.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(opts.timeoutMs || cfg.timeoutMs || 90_000));
  const forwardAbort = () => controller.abort();
  signal?.addEventListener?.('abort', forwardAbort);

  const span = trace?.startSpan?.(spanName, {
    type: 'generation',
    input: { systemPrompt, messages: messagePreview(messages) },
    metadata: { provider: cfg.provider, expectJson, tools: useTools ? tools.map((t) => t.function.name) : [], stream: canStream, ...metadata },
  });
  if (span?.setModel) span.setModel(model);
  if (span?.setPrompt && prompt?.name) span.setPrompt(prompt.name, prompt.version);

  try {
    let result;
    if (cfg.provider === 'gemini') {
      result = await callGemini(cfg, { systemPrompt, messages, images: effectiveImages, expectJson, temperature, model, signal: controller.signal });
      if (canStream && result.text) onDelta(result.text);
    } else {
      result = await callOpenAiCompatible(cfg, {
        systemPrompt,
        messages,
        images: effectiveImages,
        expectJson,
        temperature,
        tools: useTools ? tools : null,
        model,
        signal: controller.signal,
        externalSignal: signal,
        stream: canStream,
        onDelta,
        thinking,
      });
    }
    span?.setOutput?.({ text: result.text, toolCalls: result.toolCalls.map((c) => ({ name: c.name, args: c.args })), finishReason: result.finishReason });
    span?.setUsage?.(result.usage);
    if (result.reasoning) span?.setAttributes?.({ reasoningChars: result.reasoning.length });
    span?.end?.();
    return { ...result, model };
  } catch (err) {
    span?.recordError?.(err);
    span?.end?.();
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', forwardAbort);
  }
}

async function callOpenAiCompatible(cfg, { systemPrompt, messages, images, expectJson, temperature, tools, model, signal, externalSignal = null, stream, onDelta, thinking = '' }) {
  const buildBody = (imgs, useStream) => {
    const body = {
      model,
      messages: buildOpenAiMessages(systemPrompt, messages, imgs),
      temperature: temperature ?? (expectJson ? 0.2 : 0.7),
      stream: useStream,
    };
    if (expectJson) body.response_format = { type: 'json_object' };
    if (tools) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    // The `thinking` switch is DeepSeek's; other OpenAI-compatible endpoints reject unknown fields.
    if (thinking && (/api\.deepseek\.com/i.test(cfg.baseUrl) || /^deepseek/i.test(model))) body.thinking = { type: thinking };
    if (useStream) body.stream_options = { include_usage: true };
    return body;
  };

  const send = async (body) => {
    let res;
    try {
      res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: signal || undefined,
      });
    } catch (err) {
      if (externalSignal?.aborted) throw llmError('请求已取消');
      // The per-call deadline or a dropped connection: never let a stalled request hang the turn.
      throw llmError('AI 服务没有响应，请稍后再试');
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw llmError(data?.error?.message || `AI 服务请求失败 (${res.status})`, { status: res.status });
    }
    return res;
  };

  let res = await send(buildBody(images, stream));
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const message = data?.error?.message || `AI 服务请求失败 (${res.status})`;
    // Some OpenAI-compatible models reject image parts; retry once with plain text.
    if (res.status === 400 && images.length > 0) {
      res = await send(buildBody([], stream));
    }
    if (!res.ok) throw llmError(message, { status: res.status });
  }

  // Only read as a stream if the endpoint actually answered with events; some OpenAI-compatible
  // gateways ignore `stream: true` and return plain JSON.
  if (stream && res.body && String(res.headers.get('content-type') || '').includes('text/event-stream')) {
    let emitted = 0;
    try {
      return await readOpenAiStream(res, (t) => {
        emitted += t.length;
        onDelta(t);
      });
    } catch (err) {
      // Errors after res.ok mean the connection dropped mid-answer.
      throw llmError('AI 回复中断，请重试', { partial: emitted > 0 });
    }
  }

  const data = await res.json().catch(() => ({}));
  const choice = data?.choices?.[0] || {};
  const text = choice.message?.content || '';
  const toolCalls = parseToolCalls(choice.message?.tool_calls);
  // Reasoning alone is not an answer: a model that only thought has produced nothing usable.
  if (!text && toolCalls.length === 0) throw llmError('模型未返回内容');
  return {
    text: text.trim(),
    toolCalls,
    usage: normalizeUsage(data.usage),
    finishReason: choice.finish_reason || null,
    reasoning: choice.message?.reasoning_content || '',
  };
}

async function callGemini(cfg, { systemPrompt, messages, images, expectJson, temperature, model, signal }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
  const contents = messages.map((msg, idx) => {
    const parts = [{ text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '') }];
    if (idx === messages.length - 1) {
      for (const img of images) {
        parts.push({ inline_data: { mime_type: img.mimeType, data: img.base64 } });
      }
    }
    return { role: msg.role === 'assistant' ? 'model' : 'user', parts };
  });
  const body = {
    contents,
    generationConfig: { temperature: temperature ?? (expectJson ? 0.2 : 0.7) },
  };
  if (systemPrompt) body.system_instruction = { parts: [{ text: systemPrompt }] };
  if (expectJson) body.generationConfig.responseMimeType = 'application/json';

  let res;
  try {
    res = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: signal || undefined });
  } catch {
    throw llmError('AI 服务暂时连不上，请稍后再试');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw llmError(data?.error?.message || `AI 服务暂时不可用 (${res.status})`, { status: res.status });
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!text) throw llmError('模型未返回内容');
  return { text: text.trim(), toolCalls: [], usage: normalizeUsage(data.usageMetadata), finishReason: data?.candidates?.[0]?.finishReason || null };
}

/** Single-shot call that returns plain text (the behaviour lib/ai.mjs had before the agent work). */
export async function callLLM(cfg, { trace = null, spanName = 'llm.call', prompt = null, ...opts } = {}) {
  const { text, usage } = await chatCompletion(cfg, { ...opts, trace, spanName, prompt });
  return { text, usage };
}
