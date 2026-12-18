// Uploads prompts/*.md to Langfuse as new versions and regenerates the embedded fallback.
//
//   npm run prompts:push            new version, labelled latest + production
//   npm run prompts:push -- --draft new version, labelled latest only (production keeps the old one)
//   npm run prompts:push -- --name chat-system   only one prompt
//
// prompts/*.md stays the source of truth; Langfuse holds the version history and lets you edit
// and roll back from its UI. Pull the edited text back into prompts/ before the next push.
import { readPrompts, writeFallback, PROJECT_ROOT } from './build-prompt-fallback.mjs';
import { loadDotEnv, requireEnv } from '../lib/env.mjs';
import { getTracingConfig, langfuseHeaders } from '../lib/tracing.mjs';

const args = process.argv.slice(2);
const draft = args.includes('--draft');
const nameIndex = args.indexOf('--name');
const only = nameIndex === -1 ? null : args[nameIndex + 1];
const names = only ? [only] : null;

loadDotEnv(PROJECT_ROOT);
requireEnv(['LANGFUSE_SECRET_KEY', 'LANGFUSE_PROJECT_ID']);
const config = getTracingConfig();

const prompts = readPrompts().filter((p) => !names || names.includes(p.name));
if (prompts.length === 0) {
  console.error(`  没有找到要推送的 prompt${names ? `：${names.join(', ')}` : ''}`);
  process.exit(1);
}

const labels = draft ? ['latest'] : ['latest', 'production'];
console.log(`\n  推送到 ${config.host}（标签：${labels.join(', ')}）\n`);
let failed = 0;
for (const prompt of prompts) {
  try {
    const res = await fetch(`${config.host}/api/public/v2/prompts`, {
      method: 'POST',
      headers: langfuseHeaders(config),
      body: JSON.stringify({
        name: prompt.name,
        prompt: prompt.text,
        labels,
        type: 'text',
        tags: ['deardiary'],
        config: { variables: prompt.variables },
        commitMessage: `sync from prompts/${prompt.name}.md`,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    console.log(`  ✓ ${prompt.name.padEnd(16)} v${data.version}  变量：${prompt.variables.join(', ') || '无'}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${prompt.name.padEnd(16)} ${err.message}`);
  }
}

writeFallback();
console.log(`\n  已同步生成 lib/prompts-fallback.mjs\n`);
process.exit(failed ? 1 : 0);
