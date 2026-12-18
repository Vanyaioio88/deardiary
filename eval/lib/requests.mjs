// Request builders for eval. The v2 builders import the same module the browser uses, so the eval
// sends exactly what the app sends. The v1 builders are frozen copies of what public/app.js sent
// before the agent work; lib/legacy/ai-v1.mjs is the matching server side.

import { appState, today } from '../fixtures/synthetic-diary.mjs';
import { buildMemorySnapshot } from '../../public/memory-snapshot.js';

/** "AI 找" as the app sent it before: entry text cut at 200 chars, diary text at 300. */
export function searchV1(state, query) {
  const entryCatalog = state.entries.slice(0, 100).map((e) => ({
    id: e.id,
    date: e.createdAt.slice(0, 10),
    text: (e.text || '').slice(0, 200),
    summary: e.aiMeta?.summary || '',
    mood: e.aiMeta?.mood || '',
    tags: e.aiMeta?.tags || [],
    imageCaption: e.aiMeta?.imageCaption || '',
    links: (e.links || []).map((l) => `${l.title} ${l.description}`).join(' | '),
  }));
  const diaryCatalog = state.diaries.slice(0, 60).map((d) => ({
    id: d.id,
    date: d.date,
    title: d.title || '无题日记',
    text: (d.text || '').slice(0, 300),
    summary: d.aiMeta?.summary || '',
    mood: d.aiMeta?.mood || '',
    tags: d.aiMeta?.tags || [],
  }));
  return { query, entryCatalog, diaryCatalog };
}

/** "AI 找" as the app sends it now: the full snapshot, plus today's date for relative-time queries. */
export function searchV2(state, query) {
  const { entries, diaries } = buildMemorySnapshot(state);
  return { query, entryCatalog: entries, diaryCatalog: diaries, today };
}

// Verbatim copy of buildDiaryContextForChat() from public/app.js as of commit 3957df0.
function buildDiaryContextForChatV1(state) {
  const recentDiaries = state.diaries.slice(0, 10).map((d) => {
    const title = d.title || '无题日记';
    const body = (d.text || '').slice(0, 420);
    const mood = d.aiMeta?.mood ? ` (情绪:${d.aiMeta.mood})` : '';
    return `[日记 ${d.date}] 《${title}》${mood}\n${body}`;
  });

  const recentEntries = state.entries.slice(0, 28).map((e) => {
    const dateStr = new Date(e.createdAt).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    const parts = [`[${dateStr}]`];
    if (e.text) parts.push(e.text.slice(0, 240));
    if (e.aiMeta?.imageCaption) parts.push(`[图片内容: ${e.aiMeta.imageCaption}]`);
    else if (e.images?.length) parts.push(`[附带 ${e.images.length} 张图片]`);
    if (e.links?.length) {
      parts.push(`[链接: ${e.links.map((l) => l.title || l.url).join(' / ')}]`);
    }
    if (e.aiMeta?.mood) parts.push(`(情绪:${e.aiMeta.mood})`);
    return parts.join(' ');
  });

  const openTodos = state.todos.filter((t) => !t.done).slice(0, 15).map((t) => `- ${t.text}`);

  return [
    recentDiaries.length ? `【长篇日记】\n${recentDiaries.join('\n\n')}` : '',
    recentEntries.length ? `【近期树洞与随手记】\n${recentEntries.join('\n')}` : '',
    openTodos.length ? `【未完成待办】\n${openTodos.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n') || '暂无记录';
}

/** "留白" as the app sent it before: one prebuilt context string in the system prompt. */
export function chatV1(state, message) {
  return { message, recentChat: [], diaryContext: buildDiaryContextForChatV1(state), companionName: '留白' };
}

/** "留白" as the app sends it now: a structured snapshot the agent searches with tools. */
export function chatV2(state, message) {
  return { message, recentChat: [], memory: buildMemorySnapshot(state), companionName: '留白', today };
}

export function organizeRequest(state, { kind, id }) {
  const item = kind === 'diary' ? state.diaries.find((d) => d.id === id) : state.entries.find((e) => e.id === id);
  if (!item) throw new Error(`unknown ${kind} id: ${id}`);
  return kind === 'diary'
    ? { kind, date: item.date, title: item.title, text: item.text }
    : { kind, date: item.createdAt.slice(0, 10), text: item.text, links: [], images: [] };
}

/** Byte size of what would go over the wire, for the request-size metric. */
export function requestBytes(body) {
  return Buffer.byteLength(JSON.stringify(body), 'utf8');
}
