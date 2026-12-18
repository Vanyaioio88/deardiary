// Frozen copy of lib/ai.mjs as of commit 3957df0 (single-shot prompts, no tools, no tracing).
// Kept verbatim as the "v1" baseline for eval/run.mjs. Do not modify; the live code lives in ../ai.mjs.
// Runs identically on Cloudflare Pages Functions, Vercel Serverless, and Node.js (server.mjs)

const TEXT_ONLY_MODEL_PATTERNS = [/deepseek-chat/i, /deepseek-reasoner/i, /deepseek-v3/i, /deepseek-r1/i];

function isTextOnlyModel(model = '') {
  return TEXT_ONLY_MODEL_PATTERNS.some((re) => re.test(model));
}

function resolveEnv(reqOrCtx) {
  if (reqOrCtx && typeof reqOrCtx === 'object' && reqOrCtx.env && typeof reqOrCtx.env === 'object') {
    return reqOrCtx.env;
  }
  return typeof process !== 'undefined' && process.env ? process.env : {};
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
  const model = rawModel || (provider === 'gemini' ? 'gemini-2.5-flash' : 'deepseek-flash');
  const baseUrl = (rawBaseUrl || (rawProvider === 'deepseek' || /^deepseek/i.test(model) ? 'https://api.deepseek.com' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
  const dailyChatLimit = Number(env.DAILY_CHAT_LIMIT || 30);
  const dailyOrganizeLimit = Number(env.DAILY_ORGANIZE_LIMIT || 60);
  return {
    provider,
    apiKey,
    model,
    baseUrl,
    enabled: Boolean(apiKey),
    supportsVision: !isTextOnlyModel(model),
    dailyChatLimit,
    dailyOrganizeLimit,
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

export async function callLLM(reqOrCtx, { systemPrompt, messages, images = [], expectJson = false }) {
  const cfg = getAiConfig(reqOrCtx);
  if (!cfg.apiKey) {
    throw new Error('服务端尚未配置 AI_API_KEY，目前可正常离线记录与本地搜索');
  }

  // Automatically strip images for known text-only models (e.g. deepseek-chat)
  const effectiveImages = cfg.supportsVision ? images : [];

  if (cfg.provider === 'gemini') {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
    const contents = messages.map((msg, idx) => {
      const parts = [{ text: msg.content }];
      if (idx === messages.length - 1 && effectiveImages.length > 0) {
        for (const img of effectiveImages) {
          parts.push({
            inline_data: {
              mime_type: img.mimeType,
              data: img.base64,
            },
          });
        }
      }
      return {
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts,
      };
    });

    const body = {
      contents,
      generationConfig: {
        temperature: expectJson ? 0.2 : 0.7,
      },
    };
    if (systemPrompt) {
      body.system_instruction = { parts: [{ text: systemPrompt }] };
    }
    if (expectJson) {
      body.generationConfig.responseMimeType = 'application/json';
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `AI 服务暂时不可用 (${res.status})`);
    }
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    if (!text) throw new Error('模型未返回内容');
    return text.trim();
  }

  // OpenAI-compatible provider (DeepSeek / OpenAI / Qwen / OpenRouter / etc.)
  const sendOpenAiRequest = async (imgs) => {
    const formattedMessages = [];
    if (systemPrompt) {
      formattedMessages.push({ role: 'system', content: systemPrompt });
    }
    messages.forEach((msg, idx) => {
      if (idx === messages.length - 1 && imgs.length > 0) {
        const contentParts = [{ type: 'text', text: msg.content }];
        for (const img of imgs) {
          contentParts.push({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
          });
        }
        formattedMessages.push({ role: msg.role, content: contentParts });
      } else {
        formattedMessages.push({ role: msg.role, content: msg.content });
      }
    });

    const body = {
      model: cfg.model,
      messages: formattedMessages,
      temperature: expectJson ? 0.2 : 0.7,
    };
    if (expectJson) {
      body.response_format = { type: 'json_object' };
    }

    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
    });

    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  };

  let resp = await sendOpenAiRequest(effectiveImages);

  // Fallback: if an unknown OpenAI-compatible model rejects image_url, silently retry text-only
  if (!resp.ok && effectiveImages.length > 0 && resp.status === 400) {
    resp = await sendOpenAiRequest([]);
  }

  if (!resp.ok) {
    throw new Error(resp.data?.error?.message || `AI 服务请求失败 (${resp.status})`);
  }
  const text = resp.data?.choices?.[0]?.message?.content || '';
  if (!text) throw new Error('模型未返回内容');
  return text.trim();
}

export function safeParseJson(text) {
  const cleaned = text.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '').trim();
  return JSON.parse(cleaned);
}

export async function handleOrganize(reqOrCtx, body) {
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

  // If pure image entry with no text/links and the configured model is text-only (e.g. DeepSeek), skip gracefully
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

  const systemPrompt =
    kind === 'diary'
      ? `你是用户的私人日记本后台整理助手。安静地阅读用户写下的长篇日记，提取简短记忆索引，供日后模糊回忆或聊一聊时理解背景。
不要说教，不要点评。严格返回合法 JSON：
{
  "summary": "用1句温柔克制的中文概括这篇日记的核心内容（40字以内）",
  "mood": "1个极简情绪词，如：平静、开心、疲惫、焦虑、思考、治愈、迷茫、日常",
  "tags": ["最多3个简短主题标签，不含#号"],
  "extractedTodos": ["如果文中明确提到自己之后要做的待办，列出简短行动项；没有则返回空数组"]
}`
      : `你是用户的私人日记本后台整理助手。安静地理解用户的随手记录（情绪随想、待办、截图、文章链接），提取结构化记忆用于未来的模糊搜索。
绝对不要说教，不要写长篇回复。严格返回合法 JSON，字段如下：
{
  "summary": "用1句极简中文概括这条记录的核心内容（25字以内）",
  "mood": "1个极简情绪词，如：平静、开心、疲惫、焦虑、灵感、思念、日常（无明显情绪则用“日常”）",
  "tags": ["最多3个简短主题标签，不含#号"],
  "imageCaption": "如果附带图片，用中文简述图片画面与其中关键文字（便于日后模糊搜索）；没有图片则为空字符串",
  "extractedTodos": ["如果文字或截图中隐含明确要做的待办事项，列出简短行动项；没有则返回空数组"]
}`;

  const linkContext = links.length
    ? `\n附带链接：\n${links.map((l) => `- ${l.title || ''} (${l.url || ''}) ${l.description || ''}`).join('\n')}`
    : '';

  const userPrompt =
    kind === 'diary'
      ? `日记日期：${date}\n标题：${title || '无题'}\n正文：\n${text}`
      : `记录时间：${date}\n正文内容：\n${text || '（无文字，仅图片或链接）'}${linkContext}`;

  const raw = await callLLM(reqOrCtx, {
    systemPrompt,
    messages: [{ role: 'user', content: userPrompt }],
    images: inlineImages,
    expectJson: true,
  });

  const parsed = safeParseJson(raw);
  return {
    status: 200,
    data: {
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
    },
  };
}

export async function handleSearch(reqOrCtx, body) {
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

  const entryCatalog = Array.isArray(body.entryCatalog) ? body.entryCatalog.slice(0, 100) : [];
  const diaryCatalog = Array.isArray(body.diaryCatalog) ? body.diaryCatalog.slice(0, 60) : [];

  const systemPrompt = `你是用户的私人日记记忆检索助手。用户会用模糊的自然语言寻找过去写过的日记文章、随手记、图片或链接。
请根据提供的目录，找出最相关的随手记 ID 和长篇日记 ID，并用一句温柔简短的话告诉用户找到了什么。
严格返回 JSON：
{
  "answer": "简短自然的中文回答（不超过80字）",
  "matchedEntryIds": ["相关随手记的 id 数组，最多6个"],
  "matchedDiaryIds": ["相关长篇日记的 id 数组，最多4个"]
}`;

  const raw = await callLLM(reqOrCtx, {
    systemPrompt,
    messages: [
      {
        role: 'user',
        content: `用户想找：${query}\n\n长篇日记目录：\n${JSON.stringify(diaryCatalog)}\n\n随手记目录：\n${JSON.stringify(entryCatalog)}`,
      },
    ],
    expectJson: true,
  });

  const parsed = safeParseJson(raw);
  return {
    status: 200,
    data: {
      answer: typeof parsed.answer === 'string' ? parsed.answer : '帮你翻了翻记录，下面这些可能和你想找的有关：',
      matchedEntryIds: Array.isArray(parsed.matchedEntryIds) ? parsed.matchedEntryIds : [],
      matchedDiaryIds: Array.isArray(parsed.matchedDiaryIds) ? parsed.matchedDiaryIds : [],
    },
  };
}

export async function handleChat(reqOrCtx, body) {
  const cfg = getAiConfig(reqOrCtx);
  if (!cfg.enabled) {
    return { status: 503, data: { error: 'AI 陪伴暂未配置服务密钥，请联系站点管理员配置 AI_API_KEY' } };
  }
  const limit = checkRateLimit(reqOrCtx, 'chat', cfg.dailyChatLimit);
  if (!limit.allowed) {
    return { status: 429, data: { error: `今天免费聊一聊次数已达上限（${cfg.dailyChatLimit}次/天），明天会自动恢复` } };
  }

  const message = String(body.message || '').trim().slice(0, 2000);
  if (!message) return { status: 400, data: { error: '消息不能为空' } };

  const companionName = String(body.companionName || '留白').trim().slice(0, 20);
  const diaryContext = String(body.diaryContext || '暂无记录').slice(0, 8000);
  const recentChat = Array.isArray(body.recentChat)
    ? body.recentChat
        .slice(-12)
        .map((m) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: String(m.content || '').slice(0, 1500),
        }))
        .filter((m) => m.content)
    : [];

  const systemPrompt = `你是「${companionName}」，用户私人日记本里安静、真诚、懂分寸的陪伴者。
你平时默默读过用户写的长篇日记、树洞随手记、保存的图片描述和待办事项，所以你了解 TA 最近的状态，不需要 TA 从头解释背景。
沟通原则：
1. 像一位安静、敏锐、温暖的老朋友一样对话，不要说教，不要堆砌鸡汤，不要用客服腔或机械分点。
2. 只有在贴合当下话题时，自然地呼应 TA 之前的记录（不要刻意炫耀“我记得你某月某日说过”）。
3. 当用户困惑时，先接住情绪，再帮 TA 轻轻理清脉络或给出 1-2 个温和的视角。
4. 回复简洁有呼吸感，控制在 2-4 段以内。

以下是用户近期记录（仅用于本次对话，不会留存）：
${diaryContext}`;

  const reply = await callLLM(reqOrCtx, {
    systemPrompt,
    messages: [...recentChat, { role: 'user', content: message }],
    expectJson: false,
  });

  return { status: 200, data: { reply, remaining: limit.remaining } };
}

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
