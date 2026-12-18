import {
  buildAiStatus,
  handleOrganize,
  handleSearch,
  handleChat,
  runChatStream,
  fetchLinkPreview,
} from './lib/ai.mjs';
import { createNdjsonStream } from './lib/ndjson.mjs';

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const VAULT_ID_RE = /^[a-f0-9]{64}$/;

export default {
  async fetch(request, env, executionCtx) {
    const url = new URL(request.url);
    const { pathname } = url;
    // waitUntil lets the Langfuse upload finish after the response has been sent.
    const ctx = { request, env, waitUntil: (promise) => executionCtx?.waitUntil?.(promise) };

    if (pathname.startsWith('/api/')) {
      try {
        if (request.method === 'GET' && pathname === '/api/ai/status') {
          return Response.json(buildAiStatus(ctx));
        }

        if (request.method === 'POST' && pathname === '/api/ai/agent/chat') {
          const body = await request.json().catch(() => ({}));
          const out = createNdjsonStream();
          // The turn runs in the background while events stream into the response body.
          executionCtx?.waitUntil?.(runChatStream(ctx, body, out.write, { signal: out.signal }).then(out.close, out.close));
          return out.response;
        }

        if (request.method === 'GET' && pathname === '/api/sync/status') {
          return Response.json({ enabled: Boolean(env.SYNC_BUCKET) });
        }

        if (pathname.startsWith('/api/sync/')) {
          if (!env.SYNC_BUCKET) {
            return Response.json({ error: '云同步尚未启用（未绑定 R2 存储桶）' }, { status: 503 });
          }
          const vaultId = pathname.slice('/api/sync/'.length);
          if (!VAULT_ID_RE.test(vaultId)) {
            return Response.json({ error: '无效的同步标识' }, { status: 400 });
          }
          const authToken = (request.headers.get('X-Sync-Auth') || '').trim();
          if (!VAULT_ID_RE.test(authToken)) {
            return Response.json({ error: '缺少同步凭证' }, { status: 401 });
          }
          const authHash = await sha256Hex(authToken);
          const key = `vaults/${vaultId}.json`;

          if (request.method === 'GET') {
            const obj = await env.SYNC_BUCKET.get(key);
            if (!obj) {
              return Response.json({ exists: false }, { status: 404 });
            }
            if (obj.customMetadata?.authHash && obj.customMetadata.authHash !== authHash) {
              return Response.json({ error: '同步口令校验失败' }, { status: 403 });
            }
            const text = await obj.text();
            return new Response(text, {
              status: 200,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
              },
            });
          }

          if (request.method === 'PUT') {
            const existing = await env.SYNC_BUCKET.head(key);
            if (existing?.customMetadata?.authHash && existing.customMetadata.authHash !== authHash) {
              return Response.json({ error: '同步口令校验失败' }, { status: 403 });
            }
            const bodyText = await request.text();
            if (!bodyText || bodyText.length > 50 * 1024 * 1024) {
              return Response.json({ error: '同步数据无效或超过大小限制' }, { status: 400 });
            }
            let parsed;
            try {
              parsed = JSON.parse(bodyText);
            } catch {
              return Response.json({ error: '无效的加密数据格式' }, { status: 400 });
            }
            if (parsed.v !== 1 || !parsed.iv || !parsed.data) {
              return Response.json({ error: '加密信封格式不完整' }, { status: 400 });
            }
            await env.SYNC_BUCKET.put(key, bodyText, {
              httpMetadata: { contentType: 'application/json; charset=utf-8' },
              customMetadata: {
                authHash,
                updatedAt: parsed.updatedAt || new Date().toISOString(),
              },
            });
            return Response.json({
              ok: true,
              updatedAt: parsed.updatedAt || new Date().toISOString(),
            });
          }

          return Response.json({ error: '不支持的请求方式' }, { status: 405 });
        }

        if (request.method === 'POST' && pathname === '/api/ai/organize') {
          const body = await request.json().catch(() => ({}));
          const result = await handleOrganize(ctx, body);
          return Response.json(result.data, { status: result.status });
        }

        if (request.method === 'POST' && pathname === '/api/ai/search') {
          const body = await request.json().catch(() => ({}));
          const result = await handleSearch(ctx, body);
          return Response.json(result.data, { status: result.status });
        }

        if (request.method === 'POST' && pathname === '/api/ai/chat') {
          const body = await request.json().catch(() => ({}));
          const result = await handleChat(ctx, body);
          return Response.json(result.data, { status: result.status });
        }

        if (request.method === 'POST' && pathname === '/api/link-preview') {
          const body = await request.json().catch(() => ({}));
          const targetUrl = String(body.url || '').trim();
          if (!targetUrl) return Response.json({ error: '缺少链接地址' }, { status: 400 });
          const preview = await fetchLinkPreview(targetUrl);
          return Response.json({ preview }, { status: 200 });
        }

        return Response.json({ error: '接口不存在' }, { status: 404 });
      } catch (err) {
        return Response.json({ error: err.message || '服务内部错误' }, { status: 500 });
      }
    }

    return env.ASSETS.fetch(request);
  },
};
