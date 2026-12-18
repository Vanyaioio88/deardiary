// In-request memory index for the agent tools. The browser sends a bounded snapshot of the diary
// with each request, so the server stays stateless. Retrieval is lexical — character bigrams
// weighted by rarity, plus mood / tag / date filters — which needs no embeddings and behaves the
// same on Node and Cloudflare Workers.

export const SNAPSHOT_LIMITS = { entries: 300, diaries: 100, todos: 100, entryChars: 1200, diaryChars: 6000, todoChars: 200 };

const FIELD_WEIGHTS = { summary: 3, tags: 5, mood: 5, title: 3, text: 1, links: 2, imageCaption: 2 };
const READ_LIMITS = { entries: 6, diaries: 3 };
const DAY_MS = 86_400_000;

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const clip = (v, n) => str(v).trim().slice(0, n);
const listOf = (v, n) => (Array.isArray(v) ? v.map((x) => clip(x, 40)).filter(Boolean) : []).slice(0, n);
const dateOf = (v) => (/^\d{4}-\d{2}-\d{2}/.test(str(v)) ? str(v).slice(0, 10) : '');

export function normalizeSnapshot(raw = {}) {
  const entries = (Array.isArray(raw.entries) ? raw.entries : [])
    .slice(0, SNAPSHOT_LIMITS.entries)
    .map((e, i) => {
      if (!e || typeof e !== 'object') return null;
      const text = clip(e.text, SNAPSHOT_LIMITS.entryChars);
      const summary = clip(e.summary, 100);
      if (!text && !summary) return null;
      return {
        id: clip(e.id, 64) || `e-${i}`,
        date: dateOf(e.date || e.createdAt),
        text,
        summary,
        mood: clip(e.mood, 12),
        tags: listOf(e.tags, 6),
        imageCaption: clip(e.imageCaption, 300),
        links: listOf((Array.isArray(e.links) ? e.links : []).map((l) => (typeof l === 'string' ? l : l?.title || l?.url)), 3),
      };
    })
    .filter(Boolean);

  const diaries = (Array.isArray(raw.diaries) ? raw.diaries : [])
    .slice(0, SNAPSHOT_LIMITS.diaries)
    .map((d, i) => {
      if (!d || typeof d !== 'object') return null;
      const text = clip(d.text, SNAPSHOT_LIMITS.diaryChars);
      const title = clip(d.title, 120);
      if (!text && !title) return null;
      return { id: clip(d.id, 64) || `d-${i}`, date: dateOf(d.date || d.createdAt), title, text, summary: clip(d.summary, 100), mood: clip(d.mood, 12), tags: listOf(d.tags, 6) };
    })
    .filter(Boolean);

  const todos = (Array.isArray(raw.todos) ? raw.todos : [])
    .slice(0, SNAPSHOT_LIMITS.todos)
    .map((t, i) => {
      const text = clip(t?.text, SNAPSHOT_LIMITS.todoChars);
      return text ? { id: clip(t.id, 64) || `t-${i}`, text, done: Boolean(t.done) } : null;
    })
    .filter(Boolean);

  return { entries, diaries, todos };
}

// Han runs become character bigrams; other scripts keep whole words. "失眠那晚" -> 失眠, 眠那, 那晚
export function tokenize(text) {
  const tokens = [];
  for (const match of String(text ?? '').toLowerCase().matchAll(/\p{Script=Han}+|[\p{L}\p{N}]+/gu)) {
    const run = match[0];
    if (/^\p{Script=Han}+$/u.test(run)) {
      if (run.length === 1) tokens.push(run);
      for (let i = 0; i + 1 < run.length; i += 1) tokens.push(run.slice(i, i + 2));
    } else {
      tokens.push(run);
    }
  }
  return tokens;
}

function addDays(dateStr, delta) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function buildDoc(item, kind) {
  const doc = { ...item, kind, map: new Map() };
  for (const [field, weight] of Object.entries(FIELD_WEIGHTS)) {
    const raw = field === 'tags' ? (item.tags || []).join(' ') : field === 'links' ? (item.links || []).join(' ') : item[field];
    for (const tok of tokenize(raw)) doc.map.set(tok, Math.max(doc.map.get(tok) || 0, weight));
  }
  doc.haystack = [item.title, item.summary, item.text, ...(item.tags || [])].filter(Boolean).join('\n').toLowerCase();
  return doc;
}

function makeSnippet(doc, queryTokens) {
  const source = doc.text || doc.summary || '';
  if (!source) return '';
  const lower = source.toLowerCase();
  let pos = -1;
  for (const tok of queryTokens) {
    const p = lower.indexOf(tok);
    if (p !== -1 && (pos === -1 || p < pos)) pos = p;
  }
  if (pos < 0) return source.slice(0, 140);
  const start = Math.max(0, pos - 40);
  return `${start > 0 ? '…' : ''}${source.slice(start, start + 160)}`;
}

export function createMemoryIndex(rawSnapshot) {
  const snapshot = normalizeSnapshot(rawSnapshot);
  const docs = [...snapshot.entries.map((e) => buildDoc(e, 'entry')), ...snapshot.diaries.map((d) => buildDoc(d, 'diary'))];
  const df = new Map();
  for (const doc of docs) {
    for (const tok of doc.map.keys()) df.set(tok, (df.get(tok) || 0) + 1);
  }
  const n = docs.length || 1;
  const idf = (tok) => Math.log(1 + n / (1 + (df.get(tok) || 0))) + 0.3;
  const byDateDesc = (a, b) => (b.date || '').localeCompare(a.date || '');
  const docById = new Map(docs.map((d) => [`${d.kind}:${d.id}`, d]));

  function search({ query = '', mood = '', tag = '', since = '', until = '', limit = 5, today } = {}) {
    const max = Math.min(Math.max(Number(limit) || 5, 1), 8);
    const cleanTag = clip(tag, 20).replace(/^#/, '').toLowerCase();
    const cleanMood = clip(mood, 12);
    const queryTokens = [...new Set(tokenize(query))];
    const phrase = str(query).trim().toLowerCase();
    const anchor = dateOf(today) || new Date().toISOString().slice(0, 10);

    const scored = [];
    for (const doc of docs) {
      if (cleanMood && doc.mood !== cleanMood) continue;
      if (cleanTag && !(doc.tags || []).some((t) => t.toLowerCase() === cleanTag)) continue;
      if (since && doc.date && doc.date < since) continue;
      if (until && doc.date && doc.date > until) continue;

      if (queryTokens.length === 0) {
        scored.push({ doc, score: 1 });
        continue;
      }
      let score = 0;
      let matched = 0;
      let total = 0;
      for (const tok of queryTokens) {
        const w = idf(tok);
        total += w;
        const fieldWeight = doc.map.get(tok);
        if (fieldWeight) {
          score += w * fieldWeight;
          matched += w;
        }
      }
      if (matched === 0) continue;
      score *= 0.4 + 0.6 * (matched / total); // reward covering more of the query
      if (phrase.length >= 2 && doc.haystack.includes(phrase)) score += 2;
      // Mild recency preference: breaks ties toward newer records without burying older ones.
      const ageDays = doc.date ? Math.max(0, (Date.parse(anchor) - Date.parse(doc.date)) / DAY_MS) : 365;
      score *= 1 + 0.5 / (1 + ageDays / 120);
      scored.push({ doc, score });
    }

    scored.sort((a, b) => b.score - a.score || byDateDesc(a.doc, b.doc));
    const records = scored.slice(0, max).map(({ doc }) => ({
      id: doc.id,
      kind: doc.kind,
      date: doc.date,
      title: doc.kind === 'diary' ? doc.title : '',
      summary: doc.summary,
      snippet: doc.kind === 'entry' ? makeSnippet(doc, queryTokens) : '',
      mood: doc.mood,
      tags: doc.tags,
    }));
    return { records, total: scored.length };
  }

  function readRecords({ entryIds = [], diaryIds = [] } = {}) {
    const pick = (ids, kind, max) =>
      (Array.isArray(ids) ? ids : [])
        .slice(0, max)
        .map((id) => docById.get(`${kind}:${str(id)}`))
        .filter((d) => d && d.kind === kind);
    const found = [...pick(entryIds, 'entry', READ_LIMITS.entries), ...pick(diaryIds, 'diary', READ_LIMITS.diaries)];
    const missing = [...(Array.isArray(entryIds) ? entryIds : []), ...(Array.isArray(diaryIds) ? diaryIds : [])]
      .filter((id) => !found.some((d) => d.id === str(id)));
    return {
      records: found.map((d) => ({
        id: d.id,
        kind: d.kind,
        date: d.date,
        ...(d.title ? { title: d.title } : {}),
        text: d.text,
        mood: d.mood,
        tags: d.tags,
        ...(d.summary ? { summary: d.summary } : {}),
        ...(d.links?.length ? { links: d.links } : {}),
        ...(d.imageCaption ? { imageCaption: d.imageCaption } : {}),
      })),
      missing,
    };
  }

  function listTodos({ status = 'open' } = {}) {
    const open = snapshot.todos.filter((t) => !t.done);
    const done = snapshot.todos.filter((t) => t.done);
    const pool = status === 'all' ? snapshot.todos : status === 'done' ? done : open;
    return { status, openCount: open.length, doneCount: done.length, shown: Math.min(pool.length, 15), todos: pool.slice(0, 15) };
  }

  function overview({ days = 7, today } = {}) {
    const anchor = dateOf(today) || new Date().toISOString().slice(0, 10);
    const since = addDays(anchor, -(Math.max(1, days) - 1));
    const inWindow = docs.filter((d) => d.date && d.date >= since && d.date <= anchor).sort(byDateDesc);
    const moodCounts = {};
    for (const d of inWindow) if (d.mood) moodCounts[d.mood] = (moodCounts[d.mood] || 0) + 1;
    const latest = [...docs].sort(byDateDesc)[0] || null;
    const openTodos = snapshot.todos.filter((t) => !t.done).slice(0, 8);
    return {
      anchor,
      since,
      recent: inWindow.slice(0, 14).map((d) => ({ date: d.date, kind: d.kind, mood: d.mood, summary: d.summary || (d.text || '').slice(0, 40), title: d.title || '' })),
      recentCount: inWindow.length,
      moodCounts,
      latest: latest ? { date: latest.date, summary: latest.summary || (latest.text || '').slice(0, 40) } : null,
      openTodos: openTodos.map((t) => t.text),
    };
  }

  function stats() {
    const dates = docs.map((d) => d.date).filter(Boolean).sort();
    return {
      entries: snapshot.entries.length,
      diaries: snapshot.diaries.length,
      firstDate: dates[0] || '',
      lastDate: dates[dates.length - 1] || '',
      openTodos: snapshot.todos.filter((t) => !t.done).length,
    };
  }

  return { snapshot, docs, search, readRecords, listTodos, overview, stats };
}

function cnList(counts) {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return entries.map(([k, v]) => `${k} ${v}`).join('、');
}

/** Render the short "what happened lately" block that goes into the system prompt. */
export function formatOverview(ov) {
  const lines = [`【近 ${Math.max(1, Math.round((Date.parse(ov.anchor) - Date.parse(ov.since)) / DAY_MS) + 1)} 天概览】（截至 ${ov.anchor}）`];
  if (ov.recent.length === 0) {
    lines.push(ov.latest ? `这段时间没有新记录。最近的一条是 ${ov.latest.date}：${ov.latest.summary}` : '还没有任何记录。');
  } else {
    for (const r of ov.recent) lines.push(`- ${r.date.slice(5)}${r.mood ? ` [${r.mood}]` : ''} ${r.title ? `《${r.title}》` : ''}${r.summary}`);
    const moods = cnList(ov.moodCounts);
    if (moods) lines.push(`情绪分布：${moods}`);
  }
  if (ov.openTodos.length) lines.push(`【未完成待办】\n${ov.openTodos.map((t) => `- ${t}`).join('\n')}`);
  return lines.join('\n');
}

/** One line telling the model how far back the diary reaches, so it can narrow searches by date. */
export function formatStats(stats) {
  if (!stats.entries && !stats.diaries) return '【记录范围】还没有任何记录。';
  const range = stats.firstDate && stats.firstDate !== stats.lastDate ? `${stats.firstDate} 至 ${stats.lastDate}` : stats.lastDate;
  return `【记录范围】${range}，共 ${stats.entries} 条随手记、${stats.diaries} 篇日记、${stats.openTodos} 件未完成待办。`;
}
