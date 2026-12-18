// Sends one small trace to Langfuse and prints the link, to verify keys, host and network before
// the app relies on them. Usage: npm run langfuse:smoke
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv, requireEnv } from '../lib/env.mjs';
import { getTracingConfig, getTraceUrlBase, langfuseHeaders, createReporter } from '../lib/tracing.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadDotEnv(root);
requireEnv(['LANGFUSE_SECRET_KEY', 'LANGFUSE_PROJECT_ID']);

const config = getTracingConfig();
console.log(`\n  Langfuse 地址：${config.host}`);
console.log(`  脱敏模式：${config.redact ? '开（只上报长度和 ID）' : '关（上报完整正文）'}\n`);

// 1. REST access (used for prompts and scores)
try {
  const res = await fetch(`${config.host}/api/public/v2/prompts`, { headers: langfuseHeaders(config) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  console.log(`  ✓ 鉴权通过，项目里已有 ${(data.data || data.prompts || []).length} 个 prompt`);
} catch (err) {
  console.log(`  ✗ 鉴权或网络失败：${err.message}`);
  console.log('    - 确认 LANGFUSE_SECRET_KEY 与 LANGFUSE_PROJECT_ID 来自同一个项目（项目 ID 是 Langfuse 网址 /project/ 后面那一段）');
  console.log(`    - LANGFUSE_HOST 要和浏览器地址栏的区域一致（当前是 ${config.host}）`);
  console.log('    - 国内网络访问 Langfuse 可能不稳定，可以给终端挂代理后重试\n');
  process.exit(1);
}

// 2. Trace ingestion (OTLP)
const reporter = createReporter(config);
const trace = reporter.start({
  name: 'langfuse-smoke',
  type: 'agent',
  input: { hello: 'world' },
  tags: ['smoke'],
  metadata: { purpose: 'connectivity check' },
});
const llm = trace.startSpan('llm.step.1', { type: 'generation', input: { prompt: 'ping' } });
llm.setModel('smoke-model').setUsage({ input: 3, output: 1, total: 4 }).setOutput({ text: 'pong' }).end();
trace.setOutput({ ok: true }).end();

const ok = await trace.flush({ timeoutMs: 15_000 });
if (!ok) {
  console.log('  ✗ Trace 上报失败（鉴权通过但写入被拒或超时）');
  console.log('    - 在 Langfuse 的 Settings → API Keys 确认使用的是 Secret Key');
  process.exit(1);
}
const url = trace.traceUrl || `${getTraceUrlBase()}${trace.traceId}`;
console.log(`  ✓ Trace 上报成功：${url}`);
console.log('    打开上面的链接，几秒内应能看到 1 个 agent span 和 1 个 generation span\n');
