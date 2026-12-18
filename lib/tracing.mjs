// Zero-dependency Langfuse tracing: exports OTLP/HTTP JSON spans to POST /api/public/otel/v1/traces.
// (The legacy /api/public/ingestion endpoint was retired on 2026-11-16.)
// Runs on Node.js and Cloudflare Workers. Nothing here may throw into the product path: a missing
// key, a timeout, or an unreachable host degrades to a no-op tracer.
//
// Span layout used by DearDiary:
//   root   (agent)      one user request
//   ├─ llm.step.N       each model call, type "generation" (model, tokens, prompt name + version)
//   └─ tool.<name>      each tool execution, type "tool" (arguments in, result out)

import { resolveEnv } from './runtime.mjs';

const DEFAULT_HOST = 'https://cloud.langfuse.com';
const INGEST_VERSION = '4';
const MAX_ATTR_CHARS = 8000;
const WARN_INTERVAL_MS = 60_000;
const NOOP_METHODS = ['setInput', 'setOutput', 'setAttributes', 'setMetadata', 'setModel', 'setUsage', 'setPrompt', 'recordError'];

const lastWarnAt = new Map();

function warn(key, message) {
  const now = Date.now();
  if (now - (lastWarnAt.get(key) || 0) < WARN_INTERVAL_MS) return;
  lastWarnAt.set(key, now);
  if (typeof console !== 'undefined') console.warn(`[langfuse] ${message}`);
}

export function getTracingConfig(reqOrCtx) {
  const env = resolveEnv(reqOrCtx);
  const str = (k) => String(env[k] || '').trim();
  const secretKey = str('LANGFUSE_SECRET_KEY');
  const publicKey = str('LANGFUSE_PUBLIC_KEY');
  const projectId = str('LANGFUSE_PROJECT_ID');
  const on = (k) => /^(1|true)$/i.test(str(k));

  // Bearer + project id is the current Cloud auth; Basic (pk:sk) is kept for self-hosted setups.
  const auth =
    secretKey && projectId
      ? { header: `Bearer ${secretKey}`, projectId }
      : secretKey && publicKey
        ? { header: `Basic ${btoa(`${publicKey}:${secretKey}`)}`, projectId: '' }
        : null;

  return {
    enabled: Boolean(auth),
    auth,
    projectId,
    host: (str('LANGFUSE_HOST') || DEFAULT_HOST).replace(/\/+$/, ''),
    redact: on('LANGFUSE_REDACT'),
    environment: str('LANGFUSE_ENVIRONMENT') || (typeof process !== 'undefined' && process.versions?.node ? 'development' : 'production'),
    timeoutMs: Number(env.LANGFUSE_TIMEOUT_MS || 5000),
  };
}

// 'off' | 'redacted' | 'full' — surfaced through /api/ai/status so the UI can stay honest.
export function getTracingMode(reqOrCtx) {
  const config = getTracingConfig(reqOrCtx);
  if (!config.enabled) return 'off';
  return config.redact ? 'redacted' : 'full';
}

export function getTraceUrlBase(reqOrCtx) {
  const config = getTracingConfig(reqOrCtx);
  return config.enabled && config.projectId ? `${config.host}/project/${config.projectId}/traces/` : null;
}

export function langfuseHeaders(config, { ingestion = false } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: config.auth.header,
  };
  if (config.auth.projectId) headers['langfuse-project-id'] = config.auth.projectId;
  if (ingestion) headers['x-langfuse-ingestion-version'] = INGEST_VERSION;
  return headers;
}

// --- primitives ---

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < bytes; i += 1) buf[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomUuid() {
  const hex = randomHex(32).split('');
  hex[12] = '4';
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

// Milliseconds -> nanoseconds as a decimal string (the value overflows Number).
function toNanoString(ms) {
  const int = Math.floor(ms);
  return (BigInt(int) * 1000000n + BigInt(Math.round((ms - int) * 1e6))).toString();
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function serialize(value) {
  if (value === undefined) return '';
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  } catch {
    text = String(value);
  }
  return text.length > MAX_ATTR_CHARS ? `${text.slice(0, MAX_ATTR_CHARS)}…[truncated ${text.length - MAX_ATTR_CHARS} chars]` : text;
}

// With LANGFUSE_REDACT=true, long strings become a length + short hash; ids, tags and mood words stay visible.
export function redactValue(value) {
  if (typeof value === 'string') return value.length > 32 ? `[redacted len=${value.length} sha=${fnv1a(value)}]` : value;
  if (Array.isArray(value)) return value.slice(0, 50).map(redactValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).slice(0, 100)) out[key] = redactValue(value[key]);
    return out;
  }
  return value;
}

function otlpAttr(key, value) {
  if (typeof value === 'number' && Number.isInteger(value)) return { key, value: { intValue: value.toString() } };
  if (typeof value === 'number') return { key, value: { doubleValue: value } };
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  if (Array.isArray(value)) return { key, value: { arrayValue: { values: value.map((v) => ({ stringValue: String(v) })) } } };
  return { key, value: { stringValue: value == null ? '' : String(value) } };
}

class Span {
  constructor(state, parent, { name, type = 'span', input, attributes, metadata } = {}) {
    this.state = state;
    this.traceId = state.traceId;
    this.spanId = state.randomHex(8);
    this.parentSpanId = parent ? parent.spanId : null;
    this.isRoot = !parent;
    this.name = name || 'span';
    this.type = type;
    this.input = input;
    this.output = undefined;
    this.attributes = { ...(attributes || {}) };
    this.metadata = { ...(metadata || {}) };
    this.model = null;
    this.usage = null;
    this.prompt = null;
    this.level = 'DEFAULT';
    this.statusMessage = null;
    this.startTime = state.now();
    this.endTime = null;
    this.events = [];
    state.spans.push(this);
  }

  setName(name) {
    this.name = name || this.name;
    return this;
  }

  setInput(value) {
    this.input = value;
    return this;
  }

  setOutput(value) {
    this.output = value;
    return this;
  }

  setAttributes(attrs) {
    Object.assign(this.attributes, attrs || {});
    return this;
  }

  setMetadata(meta) {
    Object.assign(this.metadata, meta || {});
    return this;
  }

  setModel(model) {
    this.model = model;
    return this;
  }

  // Extra usage keys (e.g. `reasoning`) are passed through for providers that report them.
  setUsage(usage = {}) {
    const { input = 0, output = 0, total = 0, ...rest } = usage || {};
    this.usage = { input: input || 0, output: output || 0, total: total || (input || 0) + (output || 0), ...rest };
    return this;
  }

  setPrompt(name, version) {
    this.prompt = { name, version };
    return this;
  }

  recordError(err) {
    this.level = 'ERROR';
    this.statusMessage = String(err?.message || err || 'error').slice(0, 500);
    this.events.push({ name: 'exception', timeUnixNano: toNanoString(this.state.now()), attributes: [otlpAttr('exception.message', this.statusMessage)] });
    return this;
  }

  startSpan(name, opts = {}) {
    return new Span(this.state, this, { name, ...opts });
  }

  end({ output } = {}) {
    if (output !== undefined) this.output = output;
    if (this.endTime === null) this.endTime = this.state.now();
    return this;
  }

  get traceUrl() {
    const { config, traceId } = this.state;
    return config.enabled && config.projectId ? `${config.host}/project/${config.projectId}/traces/${traceId}` : null;
  }

  toOtlp() {
    const state = this.state;
    const scrub = state.redact ? redactValue : (v) => v;
    const attrs = new Map(Object.entries(state.sharedAttrs));
    if (this.isRoot) {
      for (const [k, v] of Object.entries(state.rootAttrs)) attrs.set(k, v);
      attrs.set('langfuse.trace.name', this.name);
      attrs.set('langfuse.experiment.item.root_observation_id', this.spanId);
    }
    attrs.set('langfuse.observation.type', this.type);
    if (this.input !== undefined) attrs.set('langfuse.observation.input', serialize(scrub(this.input)));
    if (this.output !== undefined) attrs.set('langfuse.observation.output', serialize(scrub(this.output)));
    // langfuse.observation.metadata.* is specified as string attributes.
    for (const [k, v] of Object.entries(this.metadata)) attrs.set(`langfuse.observation.metadata.${k}`, v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v));
    for (const [k, v] of Object.entries(this.attributes)) attrs.set(k, v);
    if (this.model) attrs.set('langfuse.observation.model.name', this.model);
    if (this.usage) attrs.set('langfuse.observation.usage_details', JSON.stringify(this.usage));
    if (this.prompt?.name) {
      attrs.set('langfuse.observation.prompt.name', this.prompt.name);
      const numericVersion = Number(this.prompt.version);
      if (Number.isInteger(numericVersion)) attrs.set('langfuse.observation.prompt.version', numericVersion);
    }
    attrs.set('langfuse.observation.level', this.level);

    const span = {
      traceId: this.traceId,
      spanId: this.spanId,
      name: this.name,
      kind: 1,
      startTimeUnixNano: toNanoString(this.startTime),
      endTimeUnixNano: toNanoString(this.endTime ?? state.now()),
      attributes: [...attrs].map(([k, v]) => otlpAttr(k, v)),
      status: this.level === 'ERROR' ? { code: 2, message: this.statusMessage || '' } : { code: 0 },
    };
    if (this.parentSpanId) span.parentSpanId = this.parentSpanId;
    if (this.events.length) span.events = this.events;
    return span;
  }

  flush({ timeoutMs } = {}) {
    return flushState(this.state, timeoutMs);
  }
}

async function flushState(state, timeoutMs = state.config.timeoutMs) {
  if (state.flushPromise) return state.flushPromise;
  for (const span of state.spans) span.end();
  state.flushPromise = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await state.fetchImpl(`${state.config.host}/api/public/otel/v1/traces`, {
          method: 'POST',
          headers: langfuseHeaders(state.config, { ingestion: true }),
          body: JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [
                    otlpAttr('service.name', 'deardiary'),
                    otlpAttr('langfuse.environment', state.environment),
                  ],
                },
                scopeSpans: [{ scope: { name: 'deardiary.agent' }, spans: state.spans.map((s) => s.toOtlp()) }],
              },
            ],
          }),
          signal: controller.signal,
        });
        if (!res.ok) warn(`ingest-${res.status}`, `trace upload rejected with HTTP ${res.status}`);
        return res.ok;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      warn('unreachable', `trace upload skipped (${err?.name || 'network error'})`);
      return false;
    }
  })();
  return state.flushPromise;
}

// A tracer with no Langfuse credentials: same interface, records nothing.
function createNoopSpan() {
  const span = {
    traceId: '',
    spanId: '',
    traceUrl: null,
    end() {
      return span;
    },
    startSpan() {
      return createNoopSpan();
    },
    flush: async () => false,
  };
  for (const name of NOOP_METHODS) span[name] = () => span;
  return span;
}

export const NOOP_TRACE = createNoopSpan();

export function createReporter(
  config,
  { now = Date.now, randomHex: defaultRandomHex = randomHex, fetchImpl = (...a) => globalThis.fetch(...a) } = {},
) {
  return {
    enabled: config.enabled,
    // opts: name, input, sessionId, userId, tags, metadata, attributes (raw OTel attrs),
    //       environment, redact, experiment ({ id, name, datasetId, description, metadata, itemId, expectedOutput })
    start(opts = {}) {
      const state = {
        config,
        now,
        randomHex: defaultRandomHex,
        fetchImpl,
        traceId: opts.traceId || defaultRandomHex(16),
        spans: [],
        flushPromise: null,
        environment: opts.environment || config.environment,
        redact: opts.redact ?? config.redact,
        sharedAttrs: {},
        rootAttrs: {},
      };
      const shared = state.sharedAttrs;
      const root = state.rootAttrs;
      const exp = opts.experiment;
      if (exp) {
        // Experiment context is propagated to every span so Langfuse groups the trace into the run.
        shared['langfuse.experiment.id'] = exp.id;
        shared['langfuse.experiment.name'] = exp.name;
        if (exp.datasetId) shared['langfuse.experiment.dataset.id'] = exp.datasetId;
        for (const [k, v] of Object.entries(exp.metadata || {})) shared[`langfuse.experiment.metadata.${k}`] = String(v);
        shared['langfuse.environment'] = 'experiment';
        if (exp.itemId) root['langfuse.experiment.item.id'] = exp.itemId;
        if (exp.expectedOutput !== undefined) root['langfuse.experiment.item.expected_output'] = JSON.stringify(exp.expectedOutput);
        if (exp.description) root['langfuse.experiment.description'] = exp.description;
      }
      if (opts.sessionId) shared['langfuse.session.id'] = opts.sessionId;
      if (opts.userId) shared['langfuse.user.id'] = opts.userId;
      if (opts.tags?.length) shared['langfuse.trace.tags'] = opts.tags.map(String);
      // langfuse.*.metadata.* attributes are specified as strings.
      for (const [k, v] of Object.entries(opts.metadata || {})) shared[`langfuse.trace.metadata.${k}`] = String(v);
      for (const [k, v] of Object.entries(opts.attributes || {})) shared[k] = v;
      return new Span(state, null, { name: opts.name, type: opts.type || 'agent', input: opts.input, metadata: opts.rootMetadata });
    },
  };
}

/**
 * Start (or join) a trace for one request.
 * - New request: returns the root span.
 * - `reqOrCtx.trace` already set (eval runner wraps each case): returns a child span of that trace.
 * - Tracing not configured: returns a no-op span with the same interface.
 */
export function startTrace(reqOrCtx, opts = {}) {
  const parent = reqOrCtx?.trace;
  if (parent && typeof parent.startSpan === 'function' && parent.traceId) {
    return parent.startSpan(opts.name || 'handler', {
      type: opts.type || 'chain',
      input: opts.input,
      metadata: opts.metadata,
      attributes: opts.attributes,
    });
  }
  const config = getTracingConfig(reqOrCtx);
  if (!config.enabled) return createNoopSpan();
  const reporter = createReporter(config);
  return reporter.start({ ...opts, environment: config.environment, redact: config.redact });
}

/**
 * Ship the trace. Runtimes with waitUntil (Workers / Pages) upload in the background; others
 * wait briefly before responding so a serverless function is not frozen mid-upload.
 */
export async function flushTracing(reqOrCtx, trace, { timeoutMs = 1500 } = {}) {
  if (!trace || typeof trace.flush !== 'function' || !trace.traceId) return false;
  const waitUntil = reqOrCtx?.waitUntil;
  if (typeof waitUntil === 'function') {
    waitUntil(trace.flush({ timeoutMs: 5000 }).catch(() => false));
    return true;
  }
  return trace.flush({ timeoutMs }).catch(() => false);
}

/** Attach an evaluation score to a trace. Accepts a number or a categorical string. */
export async function postScore(reqOrCtx, { traceId, observationId, name, value, dataType, comment } = {}) {
  const config = getTracingConfig(reqOrCtx);
  if (!config.enabled || !traceId || !name || value === undefined) return false;
  const type = dataType || (typeof value === 'number' ? 'NUMERIC' : typeof value === 'boolean' ? 'BOOLEAN' : 'CATEGORICAL');
  const score = {
    id: randomUuid(),
    traceId,
    name,
    // Langfuse expects 0 / 1 for BOOLEAN scores rather than true / false.
    value: type === 'BOOLEAN' ? (value ? 1 : 0) : value,
    dataType: type,
    ...(observationId ? { observationId } : {}),
    ...(comment ? { comment: String(comment).slice(0, 1000) } : {}),
  };
  const send = (body) =>
    globalThis.fetch(`${config.host}/api/public/scores`, {
      method: 'POST',
      headers: langfuseHeaders(config),
      body: JSON.stringify(body),
    });
  try {
    let res = await send(score);
    if (res.status === 400 || res.status === 422) {
      res = await send([score]); // some gateways only accept the batched form
    }
    if (!res.ok) warn(`score-${res.status}`, `score "${name}" rejected with HTTP ${res.status}`);
    return res.ok;
  } catch (err) {
    warn('score-unreachable', `score "${name}" skipped (${err?.name || 'network error'})`);
    return false;
  }
}
