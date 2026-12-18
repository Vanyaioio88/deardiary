// A tiny OpenAI-compatible stub for developing without a model key or network access.
//
//   npm run fake:model                                               (port 3799)
//   AI_BASE_URL=http://127.0.0.1:3799/v1 AI_API_KEY=fake npm start
//
// Deterministic: with tools available it searches (and proposes a todo for reminder-like
// messages), then streams a short reply; organize and judge prompts get canned JSON. That is enough
// to exercise the agent loop, the NDJSON events, the chat UI and the eval runner end to end.
// It knows nothing about language.
import http from 'node:http';

const PORT = Number(process.env.FAKE_MODEL_PORT || 3799);
const REPLY = '我翻了你刚写下的那几条。这是一条来自本地假模型的回复，用来在没有密钥的时候把界面和整条链路跑通。';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function decide(body) {
  const messages = body.messages || [];
  const system = String(messages.find((m) => m.role === 'system')?.content || '');
  const toolMessages = messages.filter((m) => m.role === 'tool');
  // The newest user message, not the first one in the conversation history.
  const userText = String([...messages].reverse().find((m) => m.role === 'user')?.content || '').replace(/^用户想找：/, '');

  if (system.includes('整理助手')) {
    const text = userText.split('正文内容：').pop().split('正文：').pop().trim().slice(0, 20);
    return { kind: 'json', text: JSON.stringify({ summary: text, mood: '平静', tags: ['日常'], imageCaption: '', extractedTodos: [] }) };
  }
  // The eval judge (prompts/judge.md): a fixed score for every dimension the criteria name.
  if (system.includes('AI 产品评测员')) {
    const scores = Object.fromEntries([...new Set([...system.matchAll(/^([a-z_]+)（/gm)].map((m) => m[1]))].map((name) => [name, 4]));
    return { kind: 'json', text: JSON.stringify({ scores, fabricated: false, rationale: '本地假模型的固定评分，只用来走通评审链路' }) };
  }
  // The search agent answers with JSON as soon as it has a tool result, tools offered or not.
  if (system.includes('记忆检索助手') && toolMessages.length > 0) {
    const ids = [
      ...new Set(
        toolMessages.flatMap((m) => {
          try {
            return (JSON.parse(m.content).records || []).map((r) => r.id);
          } catch {
            return [];
          }
        })
      ),
    ];
    const json = {
      answer: ids.length ? `找到了 ${ids.length} 条相关的记录。` : '没翻到相关的记录。',
      matchedEntryIds: ids.filter((id) => !id.startsWith('d-')).slice(0, 6),
      matchedDiaryIds: ids.filter((id) => id.startsWith('d-')).slice(0, 4),
    };
    return { kind: 'json', text: JSON.stringify(json) };
  }
  if (!body.tools) return { kind: 'text', text: REPLY };
  if (toolMessages.length > 0) return { kind: 'text', text: REPLY };

  const calls = [{ id: 'call_search', type: 'function', function: { name: 'search_memory', arguments: JSON.stringify({ query: userText.slice(0, 8), limit: 3 }) } }];
  if (/记得|打算|下周|帮我记|要去做/.test(userText)) {
    calls.push({ id: 'call_todo', type: 'function', function: { name: 'propose_todo', arguments: JSON.stringify({ text: userText.slice(0, 24), reason: '你刚提到的事' }) } });
  }
  return { kind: 'tools', calls };
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
    res.writeHead(404).end();
    return;
  }
  const body = await readJson(req);
  const decision = decide(body);
  const usage = { prompt_tokens: 120, completion_tokens: 48, total_tokens: 168 };

  if (!body.stream) {
    const message =
      decision.kind === 'tools'
        ? { role: 'assistant', content: null, tool_calls: decision.calls }
        : { role: 'assistant', content: decision.text };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'fake', object: 'chat.completion', model: 'fake-model', choices: [{ index: 0, message, finish_reason: decision.kind === 'tools' ? 'tool_calls' : 'stop' }], usage }));
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  const send = (delta, finish = null) => {
    const payload = { id: 'fake', object: 'chat.completion.chunk', model: 'fake-model', choices: [{ index: 0, delta, finish_reason: finish }] };
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  if (decision.kind === 'tools') {
    for (const [index, call] of decision.calls.entries()) {
      send({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.function.name, arguments: '' } }] });
      send({ tool_calls: [{ index, function: { arguments: call.function.arguments } }] });
    }
    send({}, 'tool_calls');
  } else {
    for (let i = 0; i < decision.text.length; i += 4) {
      await sleep(30);
      send({ content: decision.text.slice(i, i + 4) });
    }
    send({}, 'stop');
  }
  res.write(`data: ${JSON.stringify({ id: 'fake', object: 'chat.completion.chunk', model: 'fake-model', choices: [], usage })}\n\n`);
  res.end('data: [DONE]\n\n');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  假模型已启动 → http://127.0.0.1:${PORT}/v1（OpenAI 兼容，支持工具调用与流式）\n`);
});
