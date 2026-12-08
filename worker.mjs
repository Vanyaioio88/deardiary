import {
  getAiConfig,
  handleOrganize,
  handleSearch,
  handleChat,
  fetchLinkPreview,
} from './lib/ai.mjs';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const ctx = { request, env };

    if (pathname.startsWith('/api/')) {
      try {
        if (request.method === 'GET' && pathname === '/api/ai/status') {
          const cfg = getAiConfig(ctx);
          return Response.json({
            enabled: cfg.enabled,
            dailyChatLimit: cfg.dailyChatLimit,
            dailyOrganizeLimit: cfg.dailyOrganizeLimit,
          });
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
