// Builds the bounded snapshot of the diary that the browser sends with AI requests. The server is
// stateless, so these functions decide exactly how much of the diary leaves the device.
// Pure functions only (no DOM): eval/run.mjs imports the same code to build realistic requests.

export const MEMORY_LIMITS = { entries: 300, diaries: 100, todos: 100, entryChars: 1200, diaryChars: 6000, todoChars: 200 };

const clip = (value, max) => String(value || '').trim().slice(0, max);

function entryToMemory(entry) {
  return {
    id: entry.id,
    date: clip(entry.createdAt, 10),
    text: clip(entry.text, MEMORY_LIMITS.entryChars),
    summary: entry.aiMeta?.summary || '',
    mood: entry.aiMeta?.mood || '',
    tags: entry.aiMeta?.tags || [],
    imageCaption: entry.aiMeta?.imageCaption || '',
    links: (entry.links || []).slice(0, 3).map((l) => ({ title: clip(l.title, 80), url: clip(l.url, 300) })),
  };
}

function diaryToMemory(diary) {
  return {
    id: diary.id,
    date: diary.date,
    title: diary.title || '',
    text: clip(diary.text, MEMORY_LIMITS.diaryChars),
    summary: diary.aiMeta?.summary || '',
    mood: diary.aiMeta?.mood || '',
    tags: diary.aiMeta?.tags || [],
  };
}

export function localToday() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** { entries, diaries, todos } from app state -> what goes over the wire. */
export function buildMemorySnapshot({ entries = [], diaries = [], todos = [] } = {}) {
  return {
    entries: entries.slice(0, MEMORY_LIMITS.entries).map(entryToMemory),
    diaries: diaries.slice(0, MEMORY_LIMITS.diaries).map(diaryToMemory),
    todos: todos.slice(0, MEMORY_LIMITS.todos).map((t) => ({ id: t.id, text: clip(t.text, MEMORY_LIMITS.todoChars), done: Boolean(t.done) })),
  };
}
