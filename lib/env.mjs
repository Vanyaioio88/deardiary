// Minimal .env loader for Node entrypoints (server.mjs, scripts, eval). Never overrides
// variables that are already set, so real environment variables always win.
import fs from 'node:fs';
import path from 'node:path';

const loadedRoots = new Set();

export function loadDotEnv(rootDir) {
  if (!rootDir || loadedRoots.has(rootDir)) return;
  loadedRoots.add(rootDir);
  try {
    const envPath = path.join(rootDir, '.env');
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, 'utf-8');
    const fromFile = new Set();
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!key) continue;
      if (!(key in process.env)) {
        process.env[key] = val;
        fromFile.add(key);
      } else if (fromFile.has(key) && !String(process.env[key]).trim() && val) {
        // A later duplicate line may fill in a value that an earlier line left blank
        // (e.g. keys pasted at the end of the file under a template's empty line).
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore .env read errors
  }
}

export function requireEnv(keys, { hint } = {}) {
  const missing = keys.filter((k) => !String(process.env[k] || '').trim());
  if (missing.length === 0) return;
  console.error(`\n  缺少环境变量：${missing.join(', ')}`);
  console.error(`  请在项目根目录的 .env 中填写（可参考 .env.example）${hint ? `\n  ${hint}` : ''}\n`);
  process.exit(1);
}
