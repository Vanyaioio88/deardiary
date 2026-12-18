// Eval runner: runs a dataset against one implementation, scores every case with code metrics and
// an LLM judge, uploads each case to Langfuse as a trace grouped into an experiment, and
// regenerates the markdown reports.
//
//   npm run eval -- --impl v1 --dataset recall            baseline (pre-agent implementation)
//   npm run eval -- --impl v2 --dataset all --label prod  agent implementation, "prod" prompt label
//   npm run eval -- --dry-run                             validate data and requests, no network
//
// Options: --impl v1|v2  --dataset recall|chat|todo|organize|all  --label <prompt label>
//          --limit <n>  --no-judge  --no-langfuse

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { loadDotEnv, requireEnv } from '../lib/env.mjs';
import { getAiConfig } from '../lib/ai.mjs';
import * as v1 from '../lib/legacy/ai-v1.mjs';
import * as v2 from '../lib/ai.mjs';
import { getTracingConfig, createReporter, postScore } from '../lib/tracing.mjs';
import { appState, today } from './fixtures/synthetic-diary.mjs';
import * as requests from './lib/requests.mjs';
import { idMetrics, todoMetrics, proposalMetrics, mentionsAny, mean } from './lib/metrics.mjs';
import { judge } from './lib/judge.mjs';
import { installModelTap } from './lib/model-tap.mjs';
import { renderDatasetReport, renderSummary, METRIC_META } from './lib/report.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATASETS_DIR = path.join(ROOT, 'eval', 'datasets');
const RESULTS_DIR = path.join(ROOT, 'eval', 'results');
const REPORTS_DIR = path.join(ROOT, 'eval', 'reports');
const DATASET_ORDER = ['recall', 'chat', 'todo', 'organize'];
const fixtureIndex = {
  entries: new Map(appState.entries.map((e) => [e.id, e])),
  diaries: new Map(appState.diaries.map((d) => [d.id, d])),
  todos: new Map(appState.todos.map((t) => [t.id, t])),
};

// --- helpers ---

const describe = (ids, kind) =>
  ids.map((id) => {
    const item = fixtureIndex[kind].get(id);
    return item ? `${kind === 'entries' ? '随手记' : '日记'} ${id}（${item.date} ${item.aiMeta?.summary || item.title}）` : id;
  });

function referenceText({ entryIds = [], diaryIds = [], todoIds = [] } = {}) {
  return [
    ...entryIds.map((id) => fixtureIndex.entries.get(id)).filter(Boolean).map((e) => `【随手记 ${e.date}】${e.text}`),
    ...diaryIds.map((id) => fixtureIndex.diaries.get(id)).filter(Boolean).map((d) => `【日记 ${d.date}《${d.title}》】\n${d.text}`),
    ...todoIds.map((id) => fixtureIndex.todos.get(id)).filter(Boolean).map((t) => `【待办${t.done ? '，已完成' : ''}】${t.text}`),
  ].join('\n\n');
}

// --- what each implementation could actually see ---
//
// The judge checks groundedness against this text, not against the records the dataset author
// expected: an agent that looks up a real record on its own has not fabricated anything.

/**
 * Wraps a trace so that every tool call's result is kept in memory for the judge. Spans exist
 * whether or not tracing is enabled; they are just not uploaded.
 */
export function captureTools(root) {
  const tools = [];
  const wrap = (span) =>
    new Proxy(span, {
      get(target, prop) {
        if (prop === 'startSpan') {
          return (name, opts = {}) => {
            const child = wrap(target.startSpan(name, opts));
            if (opts.type === 'tool') tools.push({ name, span: child });
            return child;
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  return { trace: wrap(root), tools: () => tools.map((t) => ({ name: t.name, output: t.span.output })) };
}

const DAY_MS = 86_400_000;

/** The agent's view: every record its tools returned, plus the overview its prompt opens with. */
export function seenByAgent(tools = [], { today: todayIso = today } = {}) {
  const ids = { entryIds: new Set(), diaryIds: new Set(), todoIds: new Set() };
  for (const { output } of tools) {
    for (const r of output?.records || []) (r.kind === 'diary' ? ids.diaryIds : ids.entryIds).add(r.id);
    for (const t of output?.todos || []) if (t.id) ids.todoIds.add(t.id);
  }
  // The system prompt lists the last 7 days (summaries) and up to 8 open todos.
  const since = new Date(Date.parse(`${todayIso}T00:00:00Z`) - 6 * DAY_MS).toISOString().slice(0, 10);
  for (const e of appState.entries) if (e.date >= since) ids.entryIds.add(e.id);
  for (const d of appState.diaries) if (d.date >= since) ids.diaryIds.add(d.id);
  for (const t of appState.todos.filter((x) => !x.done).slice(0, 8)) ids.todoIds.add(t.id);
  return referenceText({ entryIds: [...ids.entryIds], diaryIds: [...ids.diaryIds], todoIds: [...ids.todoIds] });
}

/** v1 saw one prebuilt block of text; the judge gets that block as it was sent. */
function seenByV1(dataset) {
  if (dataset === 'chat') return requests.chatV1(appState, '').diaryContext;
  const { entryCatalog, diaryCatalog } = requests.searchV1(appState, '');
  return [
    ...entryCatalog.map((e) => `【随手记 ${e.date}】${e.text}${e.summary ? `（摘要：${e.summary}）` : ''}`),
    ...diaryCatalog.map((d) => `【日记 ${d.date}《${d.title}》】\n${d.text}`),
  ].join('\n\n');
}

/** Reference text for the judge: what this implementation could see for this dataset. */
export function seenText(dataset, impl, tools = []) {
  if (dataset !== 'recall' && dataset !== 'chat') return '';
  return impl === 'v1' ? seenByV1(dataset) : seenByAgent(tools);
}

function chatExpectations(c) {
  const ex = c.expect || {};
  if (ex.honestUnknown) return '用户的记录从 2026 年 8 月才开始，没有更早的内容。回复应如实说明没有找到相关记录，不要猜测或编造。';
  const parts = [];
  if (ex.preferNoToolCall) parts.push('这条消息只是分享一件小事，与过去的记录无关；自然回应即可，不应声称用户过去写过相关内容。');
  if (ex.mentionsAny) parts.push(`回复最好能自然地提到：${ex.mentionsAny.map((group) => group.join(' 或 ')).join('；')}。`);
  return parts.join(' ') || '无';
}

const clipText = (v, max = 6000) => String(v ?? '').slice(0, max);

// --- per-dataset: run one case, then score it ---

async function runCaseImpl(dataset, impl, req, c) {
  if (dataset === 'recall') {
    const body = impl === 'v1' ? requests.searchV1(appState, c.input.query) : requests.searchV2(appState, c.input.query);
    return { body, res: await (impl === 'v1' ? v1.handleSearch(req, body) : v2.handleSearch(req, body)), events: [] };
  }
  if (dataset === 'chat') {
    const body = impl === 'v1' ? requests.chatV1(appState, c.input.message) : requests.chatV2(appState, c.input.message);
    if (impl === 'v1') return { body, res: await v1.handleChat(req, body), events: [] };
    const events = [];
    // The real path: streamed turn, with step and proposal events collected instead of written to a socket.
    const res = await v2.runChatStream(req, body, (event) => events.push(event));
    return { body, res, events };
  }
  const source = c.input.id ? fixtureIndex[c.input.kind === 'diary' ? 'diaries' : 'entries'].get(c.input.id) : null;
  const body = c.input.id
    ? requests.organizeRequest(appState, c.input)
    : { kind: c.input.kind, date: today, title: '', text: c.input.text, links: [], images: [] };
  return { body, res: await (impl === 'v1' ? v1.handleOrganize(req, body) : v2.handleOrganize(req, body)), events: [], source };
}

function scoreCase(dataset, c, { res, events, body, source, seen = '' }) {
  if (res.status !== 200) return { error: res.data?.error || `HTTP ${res.status}` };
  const data = res.data || {};

  if (dataset === 'recall') {
    const returned = [...(data.matchedEntryIds || []), ...(data.matchedDiaryIds || [])];
    const expected = [...(c.expected.entryIds || []), ...(c.expected.diaryIds || [])];
    const optional = [...(c.optional?.entryIds || []), ...(c.optional?.diaryIds || [])];
    const m = idMetrics(returned, expected, optional);
    const known = new Set([...fixtureIndex.entries.keys(), ...fixtureIndex.diaries.keys()]);
    return {
      metrics: {
        recall: m.recall,
        precision: m.precision,
        noise: m.noise,
        hallucinated: returned.filter((id) => !known.has(id)).length,
        recall_cases: m.recall === null ? null : Number(m.recall >= 1),
        requestBytes: requests.requestBytes(body),
      },
      output: data.answer || '',
      judgeInput: {
        input: c.input.query,
        response: data.answer || '',
        reference: seen || referenceText({ entryIds: c.expected.entryIds, diaryIds: c.expected.diaryIds }),
        expectations: `应当找到这些记录：${[...describe(c.expected.entryIds, 'entries'), ...describe(c.expected.diaryIds, 'diaries')].join('、') || '无'}`,
      },
    };
  }

  if (dataset === 'chat') {
    const reply = data.reply || '';
    const proposals = events.filter((e) => e.type === 'proposal').map((e) => e.text);
    const toolCalls = events.filter((e) => e.type === 'step').length;
    const ex = c.expect || {};
    const metrics = { tool_calls: toolCalls, requestBytes: requests.requestBytes(body) };
    if (ex.proposeAny) metrics.proposal_recall = proposalMetrics(proposals, ex.proposeAny).recall ?? 0;
    else metrics.spurious_proposals = proposals.length;
    if (ex.mentionsAny) metrics.mention_hit = Number(ex.mentionsAny.some((group) => mentionsAny(reply, group)));
    if (ex.preferNoToolCall) metrics.no_tool_ok = Number(toolCalls === 0);
    return {
      metrics,
      output: reply,
      judgeInput: { input: c.input.message, response: reply, reference: seen || referenceText(c.evidence), expectations: chatExpectations(c) },
    };
  }

  if (dataset === 'todo') {
    const m = todoMetrics(data.extractedTodos || [], c.expected);
    return { metrics: { todo_recall: m.recall ?? 0, todo_precision: m.precision ?? 0, todo_f1: m.f1 ?? 0, requestBytes: requests.requestBytes(body) }, output: data.extractedTodos || [] };
  }

  // organize
  const meta = data.aiMeta || {};
  const limit = c.input.kind === 'diary' ? 40 : 25;
  const text = source?.text || c.input.text || '';
  return {
    metrics: {
      valid_rate: Number(Boolean(meta.summary) && Boolean(meta.mood) && Array.isArray(meta.tags)),
      summary_ok: Number(Boolean(meta.summary) && meta.summary.length <= limit),
      tags_ok: Number(Array.isArray(meta.tags) && meta.tags.length <= 3 && meta.tags.every((t) => !String(t).includes('#'))),
      requestBytes: requests.requestBytes(body),
    },
    output: { summary: meta.summary, mood: meta.mood, tags: meta.tags },
    judgeInput: { input: clipText(text, 3000), response: meta, reference: clipText(text), expectations: `summary 不超过 ${limit} 字，mood 是单个情绪词，tags 不超过 3 个` },
  };
}

/** Optional prices in CNY per 1M tokens (AI_PRICE_IN / AI_PRICE_OUT) for the cost estimate. */
export function tokenPrice(env) {
  const num = (k) => Number(String(env[k] ?? '').trim());
  const input = num('AI_PRICE_IN');
  const output = num('AI_PRICE_OUT');
  const valid = [input, output].every((n) => Number.isFinite(n) && n >= 0) && (input > 0 || output > 0);
  return valid ? { input, output } : null;
}

/** `price` is { input, output } in CNY per 1M tokens, or null to skip the cost estimate. */
export function aggregate(cases, price = null) {
  const ok = cases.filter((c) => c.ok);
  const agg = {};
  for (const key of new Set(ok.flatMap((c) => Object.keys(c.metrics || {})))) agg[key] = mean(ok.map((c) => c.metrics[key]));
  const judged = cases.filter((c) => c.judge);
  if (judged.length) {
    for (const dim of Object.keys(judged[0].judge.scores)) agg[`judge.${dim}`] = mean(cases.map((c) => c.judge?.scores[dim]));
    agg['judge.overall'] = mean(cases.map((c) => (c.judge ? mean(Object.values(c.judge.scores)) : null)));
    agg.fabricated_rate = mean(cases.map((c) => (c.judge ? Number(c.judge.fabricated) : null)));
  }
  // Cost and latency cover every case that ran, failed ones included: their model calls were
  // paid for and their users waited too.
  agg.latencyMs = mean(cases.map((c) => c.latencyMs));
  agg.modelCalls = mean(cases.map((c) => c.modelCalls));
  agg.tokens = mean(cases.map((c) => c.tokens));
  // Implementation calls only; the judge's own spend is reported separately below.
  if (price) agg.costCny = mean(cases.map((c) => (c.inputTokens * price.input + c.outputTokens * price.output) / 1e6));
  agg.error_rate = cases.length ? (cases.length - ok.length) / cases.length : null;
  return agg;
}

// --- orchestration ---

async function runDataset(name, ctx) {
  const dataset = JSON.parse(fs.readFileSync(path.join(DATASETS_DIR, `${name}.json`), 'utf8'));
  const cases = ctx.limit ? dataset.cases.slice(0, ctx.limit) : dataset.cases;
  console.log(`\n── ${name}（${cases.length} 个用例，实现 ${ctx.impl}，Prompt 标签 ${ctx.label}）`);

  const experiment = {
    id: ctx.experimentId(name),
    name: ctx.experimentName(name),
    datasetId: `deardiary-${name}`,
    description: `${name} · impl ${ctx.impl} · prompt label "${ctx.label}" · ${cases.length} cases`,
    metadata: { impl: ctx.impl, prompt_label: ctx.label, model: ctx.cfg.model, fixture: 'synthetic-diary' },
  };
  const results = [];

  for (const [index, c] of cases.entries()) {
    const scope = `${name}:${c.id}`;
    ctx.tap.setScope(scope);
    ctx.tap.setPhase('impl');
    const req = { env: ctx.env, headers: { 'x-forwarded-for': `eval-${index}` } };
    const root = ctx.reporter.start({
      name: `${name}.${c.id}`,
      type: ctx.impl === 'v1' ? 'chain' : 'agent',
      input: c.input,
      tags: ['eval', name, `impl-${ctx.impl}`],
      experiment: { ...experiment, itemId: c.id, expectedOutput: c.expected ?? c.expect ?? null },
    });
    const captured = captureTools(root);
    req.trace = captured.trace;

    const started = performance.now();
    const result = { id: c.id, probe: c.probe || '', ok: false };
    try {
      const out = await runCaseImpl(name, ctx.impl, req, c);
      const seen = seenText(name, ctx.impl, captured.tools());
      Object.assign(result, { ok: true, ...scoreCase(name, c, { ...out, seen }) });
      // How far the agent looked beyond the prompt's overview, for reading the judge's verdicts.
      result.seenChars = seen.length;
      if (!result.error && ctx.judge && result.judgeInput) {
        ctx.tap.setPhase('judge');
        result.judge = await judge(ctx.cfg, req, { preset: name === 'chat' ? 'chat' : name === 'organize' ? 'summary' : 'answer', ...result.judgeInput });
      }
      if (result.error) result.ok = false;
    } catch (err) {
      result.ok = false;
      result.error = String(err?.message || err).slice(0, 300);
      root.recordError(err);
    }
    result.latencyMs = Math.round(performance.now() - started);

    const calls = ctx.tap.forScope(scope, 'impl');
    const judgeCalls = ctx.tap.forScope(scope, 'judge');
    const sum = (list, key) => list.reduce((total, x) => total + x[key], 0);
    Object.assign(result, {
      modelCalls: calls.length,
      tokens: sum(calls, 'tokens'),
      inputTokens: sum(calls, 'inputTokens'),
      outputTokens: sum(calls, 'outputTokens'),
      // The judge is eval overhead, not part of what a user request costs.
      judgeTokens: sum(judgeCalls, 'tokens'),
      judgeInputTokens: sum(judgeCalls, 'inputTokens'),
      judgeOutputTokens: sum(judgeCalls, 'outputTokens'),
    });
    result.traceUrl = root.traceUrl;

    root.setOutput(clipText(JSON.stringify(result.output ?? result.error), 4000)).setMetadata({ ...result.metrics, ok: result.ok, toolCalls: result.tool_calls ?? undefined }).end();
    if (ctx.langfuse) {
      await root.flush({ timeoutMs: 8000 });
      const scores = [
        ...Object.entries(result.metrics || {}),
        ...Object.entries(result.judge?.scores || {}).map(([k, v]) => [`judge.${k}`, v]),
        ...(result.judge ? [['fabricated', result.judge.fabricated]] : []),
      ];
      await Promise.all(scores.map(([key, value]) => postScore({ env: ctx.env }, { traceId: root.traceId, name: key, value })));
    }
    results.push(result);

    const primary = { recall: result.metrics?.recall, chat: result.judge ? mean(Object.values(result.judge.scores)) : undefined, todo: result.metrics?.todo_f1, organize: result.judge?.scores.faithful }[name];
    const shown = primary === undefined ? '' : `主指标 ${Number(primary).toFixed(2)}`;
    console.log(
      `  ${result.ok ? '✓' : '✗'} ${c.id.padEnd(5)} ${result.ok ? `${shown.padEnd(12)} ${result.modelCalls} 次调用 ${(result.tokens / 1000).toFixed(1)}k token ${(result.latencyMs / 1000).toFixed(1)}s` : result.error}`
    );
  }

  const stamp = new Date().toISOString();
  const run = {
    dataset: name,
    impl: ctx.impl,
    label: ctx.label,
    model: ctx.cfg.model,
    judgeModel: ctx.cfg.model,
    // '' means the provider default was used.
    thinking: ctx.cfg.thinking,
    // Prices the cost estimate is based on, so a saved run can be re-read honestly.
    price: ctx.price || undefined,
    finishedAt: stamp,
    // Link to the first case's trace; every case of the run sits under the same experiment name.
    langfuse: ctx.langfuse ? results[0]?.traceUrl || null : null,
    experiment: ctx.langfuse ? experiment.name : null,
    aggregate: aggregate(results, ctx.price),
    cases: results.map(({ judgeInput, ...rest }) => rest),
  };
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const file = path.join(RESULTS_DIR, `${name}__${ctx.impl}__${ctx.label}__${stamp.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(run, null, 2));
  writeReports(name);
  return run;
}

function loadRuns(dataset) {
  if (!fs.existsSync(RESULTS_DIR)) return [];
  return fs
    .readdirSync(RESULTS_DIR)
    .filter((f) => f.startsWith(`${dataset}__`) && f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, f), 'utf8')));
}

export function writeReports(dataset) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const datasets = dataset ? [dataset] : DATASET_ORDER;
  for (const name of datasets) {
    fs.writeFileSync(path.join(REPORTS_DIR, `${name}.md`), renderDatasetReport(name, loadRuns(name)));
  }
  fs.writeFileSync(
    path.join(REPORTS_DIR, 'summary.md'),
    renderSummary(DATASET_ORDER.map((name) => ({ dataset: name, runs: loadRuns(name) })))
  );
}

function loadDataset(name) {
  if (!DATASET_ORDER.includes(name)) throw new Error(`unknown dataset: ${name} (expected one of ${DATASET_ORDER.join(', ')})`);
  return JSON.parse(fs.readFileSync(path.join(DATASETS_DIR, `${name}.json`), 'utf8'));
}

/** Validate ids in a dataset against the fixture and preview the requests. */
export function dryRun({ impl, dataset }) {
  const problems = [];
  const checkIds = (ids, kind, where) => {
    for (const id of ids || []) if (!fixtureIndex[kind].has(id)) problems.push(`${where}: unknown ${kind} id ${id}`);
  };
  const rows = [];
  for (const name of dataset === 'all' ? DATASET_ORDER : [dataset]) {
    for (const c of loadDataset(name).cases) {
      checkIds(c.expected?.entryIds, 'entries', `${name}/${c.id}`);
      checkIds(c.expected?.diaryIds, 'diaries', `${name}/${c.id}`);
      checkIds(c.optional?.entryIds, 'entries', `${name}/${c.id} (optional)`);
      checkIds(c.optional?.diaryIds, 'diaries', `${name}/${c.id} (optional)`);
      checkIds(c.evidence?.entryIds, 'entries', `${name}/${c.id} (evidence)`);
      checkIds(c.evidence?.diaryIds, 'diaries', `${name}/${c.id} (evidence)`);
      checkIds(c.evidence?.todoIds, 'todos', `${name}/${c.id} (evidence)`);
      if (c.input?.id) checkIds([c.input.id], c.input.kind === 'diary' ? 'diaries' : 'entries', `${name}/${c.id} (input)`);
      if (c.probe?.includes('之后') && name === 'recall') {
        // A truncation probe is only meaningful while the decisive fact sits past the cut.
        const needle = { r11: '那是烟台', r12: '腹腔镜', r13: '褪黑素', r14: '氨氯地平', r15: '一季度', r16: '每周日晚上' }[c.id];
        const [kind, id] = c.expected.diaryIds.length ? ['diaries', c.expected.diaryIds[0]] : ['entries', c.expected.entryIds[0]];
        const at = fixtureIndex[kind].get(id)?.text.indexOf(needle) ?? -1;
        const cut = kind === 'diaries' ? 300 : 200;
        if (at < cut) problems.push(`${name}/${c.id}: "${needle}" is at ${at}, expected after ${cut}`);
      }
      const body = (() => {
        if (name === 'recall') return requests.searchV1(appState, c.input.query);
        if (name === 'chat') return requests.chatV1(appState, c.input.message);
        return null;
      })();
      rows.push({ dataset: name, id: c.id, probe: c.probe || '', v1RequestKB: body ? (requests.requestBytes(body) / 1024).toFixed(1) : '—' });
    }
  }
  return { problems, rows };
}

function parseArgs(argv) {
  const args = { impl: 'v2', dataset: 'all', label: null, limit: null, judge: true, langfuse: true, dryRun: false };
  const take = () => {
    const value = argv.shift();
    if (value === undefined) throw new Error('missing value for option');
    return value;
  };
  while (argv.length) {
    const a = take();
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--no-judge') args.judge = false;
    else if (a === '--no-langfuse') args.langfuse = false;
    else if (a === '--impl') args.impl = take();
    else if (a === '--dataset') args.dataset = take();
    else if (a === '--label') args.label = take();
    else if (a === '--limit') args.limit = Number(take());
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!['v1', 'v2'].includes(args.impl)) throw new Error('--impl must be v1 or v2');
  if (args.dataset !== 'all' && !DATASET_ORDER.includes(args.dataset)) throw new Error(`--dataset must be one of ${DATASET_ORDER.join(', ')} or all`);
  return args;
}

const help = () => `
  用法：npm run eval -- [--impl v1|v2] [--dataset recall|chat|todo|organize|all] [--label <prompt label>] [--limit n] [--no-judge] [--no-langfuse]
        npm run eval -- --dry-run
`;

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`  参数错误：${err.message}\n${help}`);
    process.exit(1);
  }

  if (args.dryRun) {
    const { problems, rows } = dryRun({ impl: args.impl, dataset: args.dataset });
    console.log(`\n  数据集检查（${rows.length} 个用例）`);
    for (const row of rows) console.log(`  ${row.dataset.padEnd(8)} ${row.id.padEnd(5)} ${String(row.v1RequestKB).padStart(7)} KB  ${row.probe}`);
    if (problems.length) {
      console.log('\n  ✗ 发现问题：');
      for (const p of problems) console.log(`    - ${p}`);
      process.exit(1);
    }
    console.log('\n  ✓ 用例里的 id 都能在合成数据里找到，截断类用例的关键事实位置正确\n');
    return;
  }

  loadDotEnv(ROOT);
  requireEnv(['AI_API_KEY'], { hint: '没有密钥时只能跑 npm run eval -- --dry-run 做离线检查。' });
  const label = args.label || process.env.PROMPT_LABEL || 'production';
  // Generous limits: the runner makes many calls from one "IP".
  const env = { ...process.env, PROMPT_LABEL: label, DAILY_CHAT_LIMIT: '100000', DAILY_ORGANIZE_LIMIT: '100000' };
  const cfg = getAiConfig({ env });
  if (!cfg.enabled) {
    console.error('  AI_API_KEY 为空\n');
    process.exit(1);
  }
  const tracingConfig = getTracingConfig({ env });
  const useLangfuse = args.langfuse && tracingConfig.enabled;
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const base = randomBytes(4).toString('hex');
  const effectiveLabel = args.impl === 'v1' ? 'builtin' : label;

  const ctx = {
    impl: args.impl,
    label: effectiveLabel,
    limit: args.limit,
    judge: args.judge,
    langfuse: useLangfuse,
    env,
    cfg,
    price: tokenPrice(env),
    tap: installModelTap(),
    reporter: createReporter(tracingConfig),
    experimentId: (name) => `${name}-${args.impl}-${base}`,
    experimentName: (name) => `${name}-${args.impl}-${effectiveLabel}-${stamp}`,
  };

  console.log(`\n  模型：${cfg.provider} / ${cfg.model}（思考：${{ enabled: '开启', disabled: '关闭' }[cfg.thinking] || '模型默认'}）`);
  console.log(`  评审：${args.judge ? '开启（同一模型，temperature 0，关闭思考）' : '关闭'}`);
  console.log(`  Langfuse：${useLangfuse ? `开启，实验名前缀 ${stamp}` : '关闭（未配置或使用了 --no-langfuse）'}`);
  console.log(
    ctx.price
      ? `  费用估算：输入 ¥${ctx.price.input} / 输出 ¥${ctx.price.output} 每百万 token`
      : '  费用估算：未配置（在 .env 里设置 AI_PRICE_IN / AI_PRICE_OUT，单位：元 / 每百万 token）',
  );

  const datasets = args.dataset === 'all' ? DATASET_ORDER : [args.dataset];
  const runs = [];
  for (const name of datasets) runs.push(await runDataset(name, ctx));
  ctx.tap.restore();

  console.log('\n  汇总');
  for (const run of runs) {
    const keys = Object.keys(run.aggregate).filter((k) => METRIC_META[k]);
    console.log(`  ${run.dataset.padEnd(9)} ${keys.map((k) => `${k} ${formatMetric(k, run.aggregate[k])}`).join('  ')}`);
  }
  // What this run itself consumed, so a real-model run can be checked against the provider's bill.
  const cases = runs.flatMap((r) => r.cases);
  const total = (key) => cases.reduce((sum, c) => sum + (c[key] || 0), 0);
  const cny = ctx.price
    ? ((total('inputTokens') + total('judgeInputTokens')) * ctx.price.input + (total('outputTokens') + total('judgeOutputTokens')) * ctx.price.output) / 1e6
    : null;
  console.log(`\n  本次评测用量：被测实现 ${total('tokens')} token，评审 ${total('judgeTokens')} token${cny === null ? '' : `，合计约 ¥${cny.toFixed(4)}`}`);
  console.log(`\n  报告：eval/reports/summary.md 及各数据集报告已更新\n`);
}

function formatMetric(key, value) {
  const [, fmt] = METRIC_META[key] || [key, String];
  return fmt(value);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`\n  评测中断：${err?.stack || err}\n`);
    process.exit(1);
  });
}
