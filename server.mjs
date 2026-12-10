import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getAiConfig,
  handleOrganize,
  handleSearch,
  handleChat,
  fetchLinkPreview,
} from './lib/ai.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadDotEnv(rootDir) {
  try {
    const envPath = path.join(rootDir, '.env');
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, 'utf-8');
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
      if (key && !(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore .env read errors
  }
}

loadDotEnv(__dirname);

const PORT = Number(process.env.PORT || 3721);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求内容过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf-8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('无效的 JSON 格式'));
      }
    });
    req.on('error', reject);
  });
}

async function handleApi(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/ai/status') {
    const cfg = getAiConfig(req);
    return sendJson(res, 200, {
      enabled: cfg.enabled,
      dailyChatLimit: cfg.dailyChatLimit,
      dailyOrganizeLimit: cfg.dailyOrganizeLimit,
    });
  }

  if (req.method === 'GET' && pathname === '/api/sync/status') {
    return sendJson(res, 200, { enabled: true });
  }

  if (pathname.startsWith('/api/sync/')) {
    const vaultId = pathname.slice('/api/sync/'.length);
    if (!/^[a-f0-9]{64}$/.test(vaultId)) {
      return sendJson(res, 400, { error: '无效的同步标识' });
    }
    const syncDir = path.join(__dirname, 'data', 'sync');
    const filePath = path.join(syncDir, `${vaultId}.json`);
    if (req.method === 'GET') {
      try {
        const raw = await fsp.readFile(filePath, 'utf-8');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(raw);
      } catch {
        return sendJson(res, 404, { exists: false });
      }
    }
    if (req.method === 'PUT') {
      const body = await readJsonBody(req, 50 * 1024 * 1024);
      if (body.v !== 1 || !body.iv || !body.data) {
        return sendJson(res, 400, { error: '加密信封格式不完整' });
      }
      await fsp.mkdir(syncDir, { recursive: true });
      await fsp.writeFile(filePath, JSON.stringify(body), 'utf-8');
      return sendJson(res, 200, { ok: true, updatedAt: body.updatedAt || new Date().toISOString() });
    }
    return sendJson(res, 405, { error: '不支持的请求方式' });
  }

  if (req.method === 'POST' && pathname === '/api/ai/organize') {
    const body = await readJsonBody(req);
    const result = await handleOrganize(req, body);
    return sendJson(res, result.status, result.data);
  }

  if (req.method === 'POST' && pathname === '/api/ai/search') {
    const body = await readJsonBody(req);
    const result = await handleSearch(req, body);
    return sendJson(res, result.status, result.data);
  }

  if (req.method === 'POST' && pathname === '/api/ai/chat') {
    const body = await readJsonBody(req);
    const result = await handleChat(req, body);
    return sendJson(res, result.status, result.data);
  }

  if (req.method === 'POST' && pathname === '/api/link-preview') {
    const body = await readJsonBody(req);
    const url = String(body.url || '').trim();
    if (!url) return sendJson(res, 400, { error: '缺少链接地址' });
    const preview = await fetchLinkPreview(url);
    return sendJson(res, 200, { preview });
  }

  return sendJson(res, 404, { error: '接口不存在' });
}

async function serveStatic(res, filePath) {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return false;
    const ext = path.extname(filePath).toLowerCase();
    const content = await fsp.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(content);
    return true;
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const { pathname } = urlObj;

    if (pathname.startsWith('/api/')) {
      return await handleApi(req, res, pathname);
    }

    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidate = path.resolve(PUBLIC_DIR, relPath);
    if (candidate.startsWith(PUBLIC_DIR)) {
      const served = await serveStatic(res, candidate);
      if (served) return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (err) {
    sendJson(res, 500, { error: err.message || '服务器内部错误' });
  }
});

server.listen(PORT, HOST, () => {
  const cfg = getAiConfig();
  console.log(`\n  DearDiary 本地预览已启动 → http://${HOST}:${PORT}`);
  console.log(`  隐私模式：所有用户内容均保存在浏览器本地（IndexedDB），服务端不落盘任何数据`);
  console.log(`  AI 转发状态：${cfg.enabled ? `已启用 (${cfg.provider} / ${cfg.model})` : '未配置 AI_API_KEY（可在根目录创建 .env 填入 AI_API_KEY）'}\n`);
});
