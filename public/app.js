import {
  loadLocalData,
  saveLocalData,
  compressImageFile,
  downscaleDataUrlForAi,
  downloadTextFile,
  buildHtmlExport,
} from './storage.js';

const state = {
  settings: { silentOrganize: true, companionName: '留白' },
  entries: [],
  diaries: [],
  todos: [],
  chatHistory: [],
  aiServer: { enabled: false, dailyChatLimit: 30, dailyOrganizeLimit: 60 },
  activeView: 'stream',
  activeDiaryId: null,
  editingEntryId: null,
  searchQuery: '',
  aiMatchedEntryIds: null,
  aiMatchedDiaryIds: null,
  pendingImages: [],
  pendingChecklist: [],
  diaryAutosaveTimer: null,
  diaryDirty: false,
  diaryIsNew: false,
  diaryInitialSnapshot: null,
};

const $ = (id) => document.getElementById(id);

function uid() {
  if (crypto?.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function showToast(msg, duration = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), duration);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '请求失败');
  return data;
}

async function persist() {
  await saveLocalData({
    settings: state.settings,
    entries: state.entries,
    diaries: state.diaries,
    todos: state.todos,
    chatHistory: state.chatHistory,
  });
}

function escapeHtml(str = '') {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function linkifyText(str = '') {
  const escaped = escapeHtml(str);
  return escaped.replace(
    /(https?:\/\/[^\s<>"'`）)】」』]+)/gi,
    (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`
  );
}

function extractUrls(text = '') {
  const matches = text.match(/https?:\/\/[^\s<>"'`）)】」』]+/gi) || [];
  return [...new Set(matches.map((u) => u.replace(/[.,;!?，。；！？]+$/, '')))];
}

function formatDayLabel(iso) {
  const d = new Date(iso);
  const now = new Date();
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86400000);
  const datePart = `${d.getMonth() + 1}月${d.getDate()}日`;
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const wd = weekdays[d.getDay()];
  if (diffDays === 0) return `今天 · ${datePart} ${wd}`;
  if (diffDays === 1) return `昨天 · ${datePart} ${wd}`;
  if (d.getFullYear() === now.getFullYear()) return `${datePart} · ${wd}`;
  return `${d.getFullYear()}年${datePart}`;
}

function formatTime(iso) {
  return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function formatEditedTime(iso) {
  const d = new Date(iso);
  const now = new Date();
  const time = formatTime(iso);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return time;
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${time}`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${time}`;
}

function countChars(text = '') {
  return text.replace(/\s+/g, '').length;
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// --- Startup: Load from browser IndexedDB + check stateless AI proxy status ---
async function bootstrap() {
  const local = await loadLocalData();
  state.settings = local.settings;
  state.entries = local.entries;
  state.diaries = local.diaries;
  state.todos = local.todos;
  state.chatHistory = local.chatHistory;
  renderAll();

  try {
    state.aiServer = await api('/api/ai/status');
  } catch {
    state.aiServer = { enabled: false, dailyChatLimit: 30, dailyOrganizeLimit: 60 };
  }
  renderAll();
}

// --- Quiet Background AI Organization (Stateless Proxy) ---
async function silentlyOrganizeEntry(entryId) {
  const entry = state.entries.find((e) => e.id === entryId);
  if (!entry) return;

  // 1. Enrich link previews via stateless proxy
  if (entry.links?.length) {
    const enriched = await Promise.all(
      entry.links.map(async (l) => {
        try {
          const { preview } = await api('/api/link-preview', {
            method: 'POST',
            body: JSON.stringify({ url: l.url }),
          });
          return preview || l;
        } catch {
          return l;
        }
      })
    );
    entry.links = enriched;
    await persist();
    renderStream();
    renderLinks();
  }

  // 2. Quiet AI analysis if server AI is enabled & user kept silentOrganize on
  if (!state.aiServer.enabled || !state.settings.silentOrganize) {
    entry.aiStatus = 'idle';
    await persist();
    renderStream();
    return;
  }

  entry.aiStatus = 'processing';
  renderStream();

  try {
    const smallImages = [];
    for (const img of (entry.images || []).slice(0, 2)) {
      smallImages.push(await downscaleDataUrlForAi(img.url, 640));
    }

    const res = await api('/api/ai/organize', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'entry',
        date: entry.createdAt.slice(0, 10),
        text: entry.text,
        links: entry.links || [],
        images: smallImages,
      }),
    });

    if (res.skipped) {
      entry.aiStatus = 'idle';
    } else {
      entry.aiMeta = res.aiMeta;
      entry.aiStatus = 'done';
      const existing = new Set(
        state.todos.filter((t) => t.sourceEntryId === entryId).map((t) => t.text.toLowerCase())
      );
      for (const todoText of res.extractedTodos || []) {
        if (!existing.has(todoText.toLowerCase())) {
          state.todos.unshift({
            id: uid(),
            text: todoText,
            done: false,
            sourceEntryId: entryId,
            groupTitle: '',
            source: 'ai',
            createdAt: new Date().toISOString(),
          });
        }
      }
    }
    await persist();
    renderAll();
  } catch {
    entry.aiStatus = 'error';
    await persist();
    renderStream();
  }
}

async function silentlyOrganizeDiary(diaryId) {
  const diary = state.diaries.find((d) => d.id === diaryId);
  if (!diary) return;
  if (!state.aiServer.enabled || !state.settings.silentOrganize || (diary.text || '').trim().length < 8) {
    diary.aiStatus = 'idle';
    await persist();
    return;
  }

  diary.aiStatus = 'processing';
  renderDiaries();

  try {
    const res = await api('/api/ai/organize', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'diary',
        date: diary.date,
        title: diary.title,
        text: diary.text,
      }),
    });

    if (res.skipped) {
      diary.aiStatus = 'idle';
    } else {
      diary.aiMeta = res.aiMeta;
      diary.aiStatus = 'done';
      const existing = new Set(
        state.todos.filter((t) => t.sourceEntryId === diaryId).map((t) => t.text.toLowerCase())
      );
      for (const todoText of res.extractedTodos || []) {
        if (!existing.has(todoText.toLowerCase())) {
          state.todos.unshift({
            id: uid(),
            text: todoText,
            done: false,
            sourceEntryId: diaryId,
            groupTitle: diary.title ? diary.title.slice(0, 18) : '日记待办',
            source: 'ai',
            createdAt: new Date().toISOString(),
          });
        }
      }
    }
    await persist();
    renderAll();
  } catch {
    diary.aiStatus = 'error';
    await persist();
    renderDiaries();
  }
}

function buildDiaryContextForChat() {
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

// --- Rendering ---
function renderAll() {
  renderTodoBadge();
  renderStream();
  renderDiaries();
  renderTodos();
  renderGallery();
  renderLinks();
  renderChat();
  $('companionTitle').textContent = `和「${state.settings.companionName || '留白'}」聊一聊`;
}

function renderTodoBadge() {
  const openCount = state.todos.filter((t) => !t.done).length;
  const badge = $('todoBadge');
  badge.textContent = String(openCount);
  badge.classList.toggle('hidden', openCount === 0);
}

function getFilteredEntries() {
  if (Array.isArray(state.aiMatchedEntryIds)) {
    const order = new Map(state.aiMatchedEntryIds.map((id, i) => [id, i]));
    return state.entries
      .filter((e) => order.has(e.id))
      .sort((a, b) => order.get(a.id) - order.get(b.id));
  }
  const q = state.searchQuery.trim().toLowerCase();
  const list = q
    ? state.entries.filter((e) => {
        const linked = state.todos
          .filter((t) => t.sourceEntryId === e.id)
          .map((t) => t.text)
          .join(' ');
        const haystack = [
          e.text || '',
          linked,
          e.aiMeta?.summary || '',
          e.aiMeta?.mood || '',
          e.aiMeta?.imageCaption || '',
          ...(e.aiMeta?.tags || []),
          ...(e.links || []).map((l) => `${l.title} ${l.description} ${l.url}`),
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      })
    : state.entries;
  return [...list].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

function getFilteredDiaries() {
  const q = state.searchQuery.trim().toLowerCase();
  const list = q
    ? state.diaries.filter((d) => {
        const haystack = [
          d.title || '',
          d.text || '',
          d.date || '',
          d.aiMeta?.summary || '',
          d.aiMeta?.mood || '',
          ...(d.aiMeta?.tags || []),
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      })
    : state.diaries;
  return [...list].sort(
    (a, b) => new Date(b.createdAt || b.date || 0) - new Date(a.createdAt || a.date || 0)
  );
}

function renderStream() {
  const container = $('streamList');
  const entries = getFilteredEntries();

  if (entries.length === 0) {
    const isFiltering = Boolean(state.searchQuery.trim() || state.aiMatchedEntryIds);
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">${isFiltering ? '树洞里暂时没翻到相关记录' : '树洞还是安静的'}</div>
        <div>${isFiltering ? '试试换个说法，或点右上角「AI 找」用模糊记忆检索' : '随手写一句心情、点「清单 / 待办」列小清单、贴张图或链接进来吧'}</div>
      </div>
    `;
    return;
  }

  const groups = [];
  if (Array.isArray(state.aiMatchedEntryIds)) {
    groups.push({ label: '树洞里的相关记忆', items: entries });
  } else {
    const byDay = new Map();
    for (const e of entries) {
      const key = new Date(e.createdAt).toDateString();
      if (!byDay.has(key)) {
        const grp = { label: formatDayLabel(e.createdAt), items: [] };
        byDay.set(key, grp);
        groups.push(grp);
      }
      byDay.get(key).items.push(e);
    }
  }

  container.innerHTML = groups
    .map(
      (grp) => `
      <div class="day-group">
        <div class="day-header">${escapeHtml(grp.label)}</div>
        ${grp.items.map(renderEntryCard).join('')}
      </div>
    `
    )
    .join('');
}

function renderEntryCard(entry) {
  const isEditing = state.editingEntryId === entry.id;
  const textHtml = isEditing
    ? `
      <div class="entry-edit-box">
        <textarea class="entry-edit-textarea" id="entryEditInput" rows="3" placeholder="写点什么...">${escapeHtml(entry.text || '')}</textarea>
        <div class="entry-edit-actions">
          <span class="entry-edit-hint">⌘ + Enter 保存 · Esc 取消</span>
          <div class="entry-edit-btns">
            <button type="button" class="entry-action-btn" data-cancel-edit>取消</button>
            <button type="button" class="btn-primary btn-xs" data-save-edit="${entry.id}">保存</button>
          </div>
        </div>
      </div>
    `
    : entry.text
      ? `<div class="entry-text">${linkifyText(entry.text)}</div>`
      : '';

  const linkedTodos = state.todos.filter((t) => t.sourceEntryId === entry.id);
  let checklistHtml = '';
  if (linkedTodos.length > 0) {
    checklistHtml = `
      <div class="entry-checklist">
        ${linkedTodos
          .map(
            (t) => `
          <label class="entry-check-item ${t.done ? 'done' : ''}">
            <input type="checkbox" ${t.done ? 'checked' : ''} data-toggle-todo="${t.id}" />
            <span>${escapeHtml(t.text)}</span>
          </label>
        `
          )
          .join('')}
      </div>
    `;
  }

  let imagesHtml = '';
  if (entry.images && entry.images.length > 0) {
    const singleClass = entry.images.length === 1 ? ' single' : '';
    const caption = escapeHtml(entry.aiMeta?.imageCaption || entry.text || '');
    imagesHtml = `
      <div class="entry-images${singleClass}">
        ${entry.images
          .map(
            (img) => `
          <div class="entry-img-wrap" data-lightbox-src="${escapeHtml(img.url)}" data-lightbox-caption="${caption}">
            <img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name || '图片')}" loading="lazy" />
          </div>
        `
          )
          .join('')}
      </div>
    `;
  }

  let linksHtml = '';
  if (entry.links && entry.links.length > 0) {
    linksHtml = `
      <div class="entry-links">
        ${entry.links
          .map(
            (l) => `
          <a class="link-card" href="${escapeHtml(l.url)}" target="_blank" rel="noopener noreferrer">
            <div class="link-card-title">${escapeHtml(l.title || l.url)}</div>
            ${l.description ? `<div class="link-card-desc">${escapeHtml(l.description)}</div>` : ''}
            <div class="link-card-host">${escapeHtml(l.siteName || l.url)}</div>
          </a>
        `
          )
          .join('')}
      </div>
    `;
  }

  const metaParts = [`<span>${formatTime(entry.createdAt)}</span>`];
  if (entry.editedAt) {
    metaParts.push(`<span class="edited-hint">已编辑 · ${escapeHtml(formatEditedTime(entry.editedAt))}</span>`);
  }
  if (linkedTodos.length > 0) {
    const doneCount = linkedTodos.filter((t) => t.done).length;
    metaParts.push(`<span class="quiet-pill">${doneCount}/${linkedTodos.length} 已完成</span>`);
  }
  if (entry.aiStatus === 'processing') {
    metaParts.push(`<span class="quiet-dot" title="后台静默理解中">整理中</span>`);
  } else if (entry.aiMeta) {
    if (entry.aiMeta.mood && entry.aiMeta.mood !== '日常') {
      metaParts.push(`<span class="quiet-pill">${escapeHtml(entry.aiMeta.mood)}</span>`);
    }
    for (const tag of (entry.aiMeta.tags || []).slice(0, 3)) {
      metaParts.push(`<span class="quiet-pill">#${escapeHtml(tag)}</span>`);
    }
  }

  const reorgBtn =
    state.aiServer.enabled && (entry.aiStatus === 'error' || entry.aiStatus === 'idle')
      ? `<button class="entry-action-btn" data-reorg-id="${entry.id}" title="让 AI 静默整理">整理</button>`
      : '';

  return `
    <article class="entry-card${isEditing ? ' editing selected' : ''}" data-entry-id="${entry.id}">
      ${textHtml}
      ${checklistHtml}
      ${imagesHtml}
      ${linksHtml}
      <div class="entry-footer">
        <div class="entry-meta-left">${metaParts.join('')}</div>
        ${
          isEditing
            ? ''
            : `<div class="entry-actions">
          <button class="entry-action-btn" data-edit-entry="${entry.id}">编辑</button>
          <button class="entry-action-btn" data-promote-entry="${entry.id}" title="把这条图文带进日记本继续编辑">转为日记</button>
          ${reorgBtn}
          <button class="entry-action-btn" data-delete-entry="${entry.id}">删除</button>
        </div>`
        }
      </div>
    </article>
  `;
}

function startEditEntry(id) {
  state.editingEntryId = id;
  renderStream();
  const ta = $('entryEditInput');
  if (ta) {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 76), 360)}px`;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
}

function cancelEditEntry() {
  if (!state.editingEntryId) return;
  state.editingEntryId = null;
  renderStream();
}

async function saveEditEntry(id) {
  const entry = state.entries.find((e) => e.id === id);
  const ta = $('entryEditInput');
  if (!entry || !ta) return;

  const newText = ta.value.trim();
  const hasImages = (entry.images || []).length > 0;
  const hasTodos = state.todos.some((t) => t.sourceEntryId === id);
  if (!newText && !hasImages && !hasTodos) {
    showToast('内容不能为空，如需移除请点删除');
    return;
  }

  const changed = newText !== (entry.text || '');
  state.editingEntryId = null;

  if (!changed) {
    renderStream();
    return;
  }

  entry.text = newText;
  entry.editedAt = new Date().toISOString();

  const existingLinks = new Map((entry.links || []).map((l) => [l.url, l]));
  const urls = extractUrls(newText);
  entry.links = urls.map((u) => {
    if (existingLinks.has(u)) return existingLinks.get(u);
    let host = u;
    try {
      host = new URL(u).hostname.replace(/^www\./, '');
    } catch {}
    return { url: u, title: host, description: '', siteName: host };
  });

  await persist();
  renderAll();
  const card = document.querySelector(`.entry-card[data-entry-id="${id}"]`);
  if (card) card.classList.add('selected');
  showToast('已更新');
  silentlyOrganizeEntry(entry.id);
}

// --- Long-form Diaries ---
function renderDiaries() {
  const listEl = $('diaryList');
  const diaries = getFilteredDiaries();

  if (state.activeDiaryId) {
    const active = state.diaries.find((d) => d.id === state.activeDiaryId);
    if (active) renderEditorQuietMeta(active);
  }

  if (diaries.length === 0) {
    const isFiltering = Boolean(state.searchQuery.trim());
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">${isFiltering ? '没有找到匹配的日记' : '还没有写过长篇日记'}</div>
        <div>${isFiltering ? '换个关键词试试' : '点右上角「+ 写一篇日记」，像在纸上一样安静地写点完整的东西'}</div>
      </div>
    `;
    return;
  }

  listEl.innerHTML = diaries
    .map((d) => {
      const title = d.title || '无题日记';
      const excerpt = d.text ? d.text.slice(0, 140) : '（空白内容）';
      const chars = countChars(d.text || '');
      const pills = [];
      if (d.aiStatus === 'processing') {
        pills.push(`<span class="quiet-dot">整理中</span>`);
      } else if (d.aiMeta) {
        if (d.aiMeta.mood && d.aiMeta.mood !== '日常') {
          pills.push(`<span class="quiet-pill">${escapeHtml(d.aiMeta.mood)}</span>`);
        }
        for (const t of (d.aiMeta.tags || []).slice(0, 3)) {
          pills.push(`<span class="quiet-pill">#${escapeHtml(t)}</span>`);
        }
      }
      const editedHtml = d.editedAt
        ? `<span class="edited-hint">已编辑 · ${escapeHtml(formatEditedTime(d.editedAt))}</span>`
        : '';
      return `
        <article class="diary-card" data-open-diary="${d.id}">
          <div class="diary-card-top">
            <div class="diary-card-title">${escapeHtml(title)}</div>
            <div class="diary-card-date">${escapeHtml(d.date)}</div>
          </div>
          <div class="diary-card-excerpt">${escapeHtml(excerpt)}</div>
          <div class="diary-card-footer">
            <span>${chars} 字</span>
            ${editedHtml}
            ${pills.join('')}
          </div>
        </article>
      `;
    })
    .join('');
}

function renderEditorQuietMeta(diary) {
  const el = $('diaryQuietMeta');
  if (!el) return;
  const parts = [];
  if (diary.editedAt) {
    parts.push(`<span class="editor-edited-hint">已编辑 · ${escapeHtml(formatEditedTime(diary.editedAt))}</span>`);
  }
  if (diary.aiStatus === 'processing') {
    parts.push(`<span class="quiet-dot">整理中</span>`);
  } else if (diary.aiMeta) {
    if (diary.aiMeta.mood && diary.aiMeta.mood !== '日常') {
      parts.push(`<span class="quiet-pill">${escapeHtml(diary.aiMeta.mood)}</span>`);
    }
    for (const t of (diary.aiMeta.tags || []).slice(0, 3)) {
      parts.push(`<span class="quiet-pill">#${escapeHtml(t)}</span>`);
    }
  }
  el.innerHTML = parts.join('');
}

async function createNewDiary() {
  const now = new Date().toISOString();
  const diary = {
    id: uid(),
    title: '',
    html: '',
    text: '',
    date: todayStr(),
    createdAt: now,
    updatedAt: now,
    editedAt: null,
    aiStatus: 'idle',
    aiMeta: null,
  };
  state.diaries.unshift(diary);
  await persist();
  openDiaryEditor(diary.id, { isNew: true });
}

function openDiaryEditor(id, { isNew = false } = {}) {
  const diary = state.diaries.find((d) => d.id === id);
  if (!diary) return;
  state.activeDiaryId = id;
  state.diaryDirty = false;
  state.diaryIsNew = isNew;
  state.diaryInitialSnapshot = {
    title: diary.title || '',
    date: diary.date || todayStr(),
    html: diary.html || '',
  };
  clearTimeout(state.diaryAutosaveTimer);

  $('diaryDateInput').value = diary.date || todayStr();
  $('diaryTitleInput').value = diary.title || '';
  $('diaryContentEditor').innerHTML = diary.html || '';
  $('diaryWordCount').textContent = `${countChars(diary.text || '')} 字`;
  $('diarySaveStatus').textContent = '已保存';
  renderEditorQuietMeta(diary);

  $('diaryListView').classList.add('hidden');
  $('diaryEditorView').classList.remove('hidden');

  if (!diary.title) {
    $('diaryTitleInput').focus();
  } else {
    $('diaryContentEditor').focus();
  }
}

async function saveActiveDiary({ organize = false, silent = true } = {}) {
  if (!state.activeDiaryId) return;
  clearTimeout(state.diaryAutosaveTimer);

  const diary = state.diaries.find((d) => d.id === state.activeDiaryId);
  if (!diary) return;

  const nextTitle = $('diaryTitleInput').value.trim().slice(0, 120);
  const nextDate = $('diaryDateInput').value || todayStr();
  const nextHtml = $('diaryContentEditor').innerHTML;
  const nextText = ($('diaryContentEditor').innerText || '').trim();

  const snap = state.diaryInitialSnapshot;
  const changed =
    !snap || nextTitle !== snap.title || nextDate !== snap.date || nextHtml !== snap.html;

  diary.title = nextTitle;
  diary.date = nextDate;
  diary.html = nextHtml;
  diary.text = nextText;
  const now = new Date().toISOString();
  diary.updatedAt = now;
  if (!state.diaryIsNew && changed) {
    diary.editedAt = now;
    state.diaryInitialSnapshot = { title: nextTitle, date: nextDate, html: nextHtml };
  }

  await persist();
  state.diaryDirty = false;
  $('diarySaveStatus').textContent = '已保存';
  renderEditorQuietMeta(diary);
  if (!silent) showToast('日记已保存到本地');
  if (organize) silentlyOrganizeDiary(diary.id);
}

async function closeDiaryEditor() {
  if (state.activeDiaryId) {
    const id = state.activeDiaryId;
    const title = $('diaryTitleInput').value.trim();
    const text = ($('diaryContentEditor').innerText || '').trim();
    const hasImg = $('diaryContentEditor').querySelector('img');
    if (!title && !text && !hasImg) {
      state.diaries = state.diaries.filter((d) => d.id !== id);
      await persist();
    } else {
      await saveActiveDiary({ organize: state.diaryDirty, silent: true });
    }
  }
  state.activeDiaryId = null;
  $('diaryEditorView').classList.add('hidden');
  $('diaryListView').classList.remove('hidden');
  renderDiaries();
}

function scheduleDiaryAutosave() {
  state.diaryDirty = true;
  const text = ($('diaryContentEditor').innerText || '').trim();
  $('diaryWordCount').textContent = `${countChars(text)} 字`;
  $('diarySaveStatus').textContent = '编辑中...';
  clearTimeout(state.diaryAutosaveTimer);
  state.diaryAutosaveTimer = setTimeout(() => {
    saveActiveDiary({ organize: false, silent: true });
  }, 1000);
}

async function insertImageIntoDiaryEditor(file) {
  if (!file || !file.type.startsWith('image/')) return;
  try {
    const dataUrl = await compressImageFile(file, 1400, 0.85);
    const editor = $('diaryContentEditor');
    editor.focus();
    document.execCommand(
      'insertHTML',
      false,
      `<img src="${dataUrl}" alt="${escapeHtml(file.name || '图片')}" /><p><br></p>`
    );
    scheduleDiaryAutosave();
  } catch (err) {
    showToast(err.message);
  }
}

// --- Todos / Gallery / Links / Chat ---
function renderTodos() {
  const list = $('todoList');
  if (state.todos.length === 0) {
    list.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">目前没有待办事项</div>
        <div>你可以直接在这里添加，或在树洞里点「清单 / 待办」逐条记下</div>
      </div>
    `;
    return;
  }

  const sorted = [...state.todos].sort((a, b) => Number(a.done) - Number(b.done));
  list.innerHTML = sorted
    .map(
      (t) => `
      <div class="todo-item ${t.done ? 'done' : ''}">
        <input type="checkbox" ${t.done ? 'checked' : ''} data-toggle-todo="${t.id}" />
        <div class="todo-text">${escapeHtml(t.text)}</div>
        ${t.groupTitle ? `<span class="todo-group-tag">${escapeHtml(t.groupTitle)}</span>` : ''}
        ${t.source === 'ai' ? `<span class="todo-source-tag">默默整理</span>` : ''}
        <button class="entry-action-btn" data-delete-todo="${t.id}">删除</button>
      </div>
    `
    )
    .join('');
}

function renderGallery() {
  const grid = $('galleryGrid');
  const items = [];
  for (const e of state.entries) {
    for (const img of e.images || []) {
      items.push({
        url: img.url,
        name: img.name,
        date: formatDayLabel(e.createdAt),
        caption: e.aiMeta?.imageCaption || e.text || '',
      });
    }
  }

  if (items.length === 0) {
    grid.innerHTML = `
      <div class="empty-state" style="column-span: all;">
        <div class="empty-state-title">灵感墙还空着</div>
        <div>在树洞里直接 Cmd+V 粘贴截图，或拖入喜欢的图片，它们会安静地收集在这里</div>
      </div>
    `;
    return;
  }

  grid.innerHTML = items
    .map(
      (item) => `
      <div class="gallery-card" data-lightbox-src="${escapeHtml(item.url)}" data-lightbox-caption="${escapeHtml(item.caption || item.date)}">
        <img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.name || '图片')}" loading="lazy" />
        <div class="gallery-meta">${escapeHtml(item.caption ? item.caption.slice(0, 48) : item.date)}</div>
      </div>
    `
    )
    .join('');
}

function renderLinks() {
  const list = $('linksList');
  const items = [];
  for (const e of state.entries) {
    for (const link of e.links || []) {
      items.push({ ...link, date: formatDayLabel(e.createdAt), note: e.text });
    }
  }

  if (items.length === 0) {
    list.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">还没有收藏的网页链接</div>
        <div>看到好玩的文章，直接把链接贴进树洞里就行</div>
      </div>
    `;
    return;
  }

  list.innerHTML = items
    .map(
      (l) => `
      <a class="link-card" href="${escapeHtml(l.url)}" target="_blank" rel="noopener noreferrer">
        <div class="link-card-title">${escapeHtml(l.title || l.url)}</div>
        ${l.description ? `<div class="link-card-desc">${escapeHtml(l.description)}</div>` : ''}
        <div class="link-card-host">${escapeHtml(l.siteName || l.url)} · ${escapeHtml(l.date)}</div>
      </a>
    `
    )
    .join('');
}

function renderChat() {
  const box = $('chatMessages');
  if (state.chatHistory.length === 0) {
    box.innerHTML = `
      <div class="chat-welcome">
        <p>平时我不会打扰你。有什么想理一理的，或者只是想找人聊聊，随时开口就好。</p>
        <div class="starter-chips">
          <button class="starter-chip" data-starter="帮我看看最近记下的东西，我这段时间状态怎么样？">帮我看看最近记下的东西，我这段时间状态怎么样？</button>
          <button class="starter-chip" data-starter="我现在有点乱，想把心里的事理一理">我现在有点乱，想把心里的事理一理</button>
          <button class="starter-chip" data-starter="帮我挑出最近最值得先做的 2 件小事">帮我挑出最近最值得先做的 2 件小事</button>
        </div>
      </div>
    `;
    return;
  }

  box.innerHTML = state.chatHistory
    .map((m) => `<div class="chat-bubble ${m.role}">${escapeHtml(m.content)}</div>`)
    .join('');
  box.scrollTop = box.scrollHeight;
}

// --- Composer & Checklist & Images ---
async function addPendingImageFile(file) {
  if (!file || !file.type.startsWith('image/')) return;
  try {
    const dataUrl = await compressImageFile(file, 1400, 0.85);
    state.pendingImages.push({
      id: uid(),
      name: file.name || 'screenshot.png',
      url: dataUrl,
    });
    renderComposerPreviews();
  } catch (err) {
    showToast(err.message);
  }
}

function renderComposerPreviews() {
  const wrap = $('composerPreviews');
  if (state.pendingImages.length === 0) {
    wrap.classList.add('hidden');
    wrap.innerHTML = '';
    return;
  }
  wrap.classList.remove('hidden');
  wrap.innerHTML = state.pendingImages
    .map(
      (img) => `
      <div class="preview-item">
        <img src="${img.url}" alt="${escapeHtml(img.name)}" />
        <button class="preview-remove" data-remove-preview="${img.id}" type="button">×</button>
      </div>
    `
    )
    .join('');
}

function addComposerCheckItem(initialText = '') {
  const id = uid();
  state.pendingChecklist.push({ id, text: initialText });
  renderComposerChecklist(id);
}

function renderComposerChecklist(focusId = null) {
  const wrap = $('composerChecklist');
  if (state.pendingChecklist.length === 0) {
    wrap.classList.add('hidden');
    wrap.innerHTML = '';
    return;
  }
  wrap.classList.remove('hidden');
  wrap.innerHTML = `
    ${state.pendingChecklist
      .map(
        (item, idx) => `
      <div class="composer-check-row">
        <span class="composer-check-box"></span>
        <input
          type="text"
          class="composer-check-input"
          data-check-id="${item.id}"
          value="${escapeHtml(item.text)}"
          placeholder="${idx === 0 ? '输入待办或清单项，按回车继续添加下一条...' : '继续添加...'}"
        />
        <button type="button" class="composer-check-remove" data-remove-check="${item.id}" title="移除">×</button>
      </div>
    `
      )
      .join('')}
    <button type="button" class="composer-check-add" id="addMoreCheckBtn">+ 再加一项</button>
  `;
  if (focusId) {
    const el = wrap.querySelector(`[data-check-id="${focusId}"]`);
    if (el) el.focus();
  }
}

async function submitEntry() {
  const input = $('composerInput');
  const text = input.value.trim();
  const checklist = state.pendingChecklist
    .map((item) => ({ text: item.text.trim(), done: false }))
    .filter((item) => item.text);

  if (!text && state.pendingImages.length === 0 && checklist.length === 0) return;

  const now = new Date().toISOString();
  const urls = extractUrls(text);
  const links = urls.map((u) => {
    let host = u;
    try { host = new URL(u).hostname.replace(/^www\./, ''); } catch {}
    return { url: u, title: host, description: '', siteName: host };
  });

  const entry = {
    id: uid(),
    text,
    images: state.pendingImages.map(({ id, name, url }) => ({ id, name, url })),
    links,
    createdAt: now,
    aiStatus: 'idle',
    aiMeta: null,
  };

  const firstLine = text.split(/\r?\n/)[0]?.trim().replace(/[:：]+$/, '') || '';
  const groupTitle = firstLine && firstLine.length <= 24 ? firstLine : '';

  const createdTodos = checklist.map((t) => ({
    id: uid(),
    text: t.text,
    done: false,
    sourceEntryId: entry.id,
    groupTitle,
    source: 'manual',
    createdAt: now,
  }));

  state.entries.unshift(entry);
  if (createdTodos.length > 0) {
    state.todos.unshift(...createdTodos);
  }

  input.value = '';
  input.style.height = 'auto';
  state.pendingImages = [];
  state.pendingChecklist = [];
  renderComposerPreviews();
  renderComposerChecklist();
  clearAiRecall(false);

  await persist();
  renderAll();
  input.focus();

  // Fire-and-forget quiet background link fetch & AI organization
  silentlyOrganizeEntry(entry.id);
}

// --- Views & Search ---
async function switchView(view) {
  if (state.activeView === 'diaries' && view !== 'diaries' && state.activeDiaryId) {
    await closeDiaryEditor();
  }
  state.activeView = view;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${view}`);
  });
}

function clearAiRecall(rerender = true) {
  state.aiMatchedEntryIds = null;
  state.aiMatchedDiaryIds = null;
  $('aiRecallBanner').classList.add('hidden');
  $('aiRecallDiaries').classList.add('hidden');
  $('aiRecallDiaries').innerHTML = '';
  if (rerender) renderStream();
}

async function runAiSearch() {
  const q = $('searchInput').value.trim();
  if (!q) return;
  const btn = $('aiSearchBtn');
  btn.textContent = '寻找中...';
  btn.disabled = true;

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

  try {
    const data = await api('/api/ai/search', {
      method: 'POST',
      body: JSON.stringify({ query: q, entryCatalog, diaryCatalog }),
    });
    await switchView('stream');
    state.aiMatchedEntryIds = data.matchedEntryIds || [];
    state.aiMatchedDiaryIds = data.matchedDiaryIds || [];
    $('aiRecallText').textContent = data.answer;

    const matchedDiaries = state.diaries.filter((d) => state.aiMatchedDiaryIds.includes(d.id));
    const chipsWrap = $('aiRecallDiaries');
    if (matchedDiaries.length > 0) {
      chipsWrap.innerHTML = matchedDiaries
        .map(
          (d) =>
            `<button class="recall-diary-chip" data-jump-diary="${d.id}">日记：${escapeHtml(
              d.title || '无题日记'
            )} (${escapeHtml(d.date)})</button>`
        )
        .join('');
      chipsWrap.classList.remove('hidden');
    } else {
      chipsWrap.classList.add('hidden');
      chipsWrap.innerHTML = '';
    }

    $('aiRecallBanner').classList.remove('hidden');
    renderStream();
  } catch (err) {
    showToast(err.message, 3200);
  } finally {
    btn.textContent = 'AI 找';
    btn.disabled = false;
  }
}

// --- Companion Chat ---
function toggleChat(open) {
  $('chatDrawer').classList.toggle('open', open);
  $('chatDrawer').setAttribute('aria-hidden', String(!open));
  $('chatBackdrop').classList.toggle('hidden', !open);
  if (open) {
    setTimeout(() => $('chatInput').focus(), 200);
  }
}

async function sendChatMessage(text) {
  const msg = text.trim();
  if (!msg) return;

  const sendBtn = $('chatSendBtn');
  const input = $('chatInput');
  sendBtn.disabled = true;
  input.value = '';

  const recentChat = state.chatHistory.slice(-12).map(({ role, content }) => ({ role, content }));
  const userMsg = { id: uid(), role: 'user', content: msg, createdAt: new Date().toISOString() };
  state.chatHistory.push(userMsg);
  state.chatHistory.push({ id: 'tmp-a', role: 'assistant', content: '正在安静思考...' });
  renderChat();

  try {
    const { reply } = await api('/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify({
        message: msg,
        recentChat,
        diaryContext: buildDiaryContextForChat(),
        companionName: state.settings.companionName || '留白',
      }),
    });
    state.chatHistory = state.chatHistory.filter((m) => m.id !== 'tmp-a');
    state.chatHistory.push({
      id: uid(),
      role: 'assistant',
      content: reply,
      createdAt: new Date().toISOString(),
    });
    if (state.chatHistory.length > 80) state.chatHistory = state.chatHistory.slice(-80);
    await persist();
    renderChat();
  } catch (err) {
    state.chatHistory = state.chatHistory.filter((m) => m.id !== 'tmp-a' && m.id !== userMsg.id);
    renderChat();
    showToast(err.message, 3200);
  } finally {
    sendBtn.disabled = false;
  }
}



// --- Event Listeners ---
function bindEvents() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  $('brandHome').addEventListener('click', () => {
    switchView('stream');
    clearAiRecall();
  });

  // Stream Composer
  const composer = $('composerInput');
  composer.addEventListener('input', () => {
    composer.style.height = 'auto';
    composer.style.height = `${Math.min(composer.scrollHeight, 320)}px`;
  });
  const insertNewlineAtCursor = (el) => {
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    el.value = el.value.slice(0, start) + '\n' + el.value.slice(end);
    el.selectionStart = el.selectionEnd = start + 1;
    el.dispatchEvent(new Event('input'));
  };

  composer.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey) {
      e.preventDefault();
      insertNewlineAtCursor(composer);
    } else {
      e.preventDefault();
      submitEntry();
    }
  });
  composer.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        addPendingImageFile(item.getAsFile());
      }
    }
  });

  const dropzone = $('composerDropzone');
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-over'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
    for (const file of e.dataTransfer?.files || []) addPendingImageFile(file);
  });

  $('imageFileInput').addEventListener('change', (e) => {
    for (const file of e.target.files || []) addPendingImageFile(file);
    e.target.value = '';
  });

  $('composerPreviews').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-preview]');
    if (!btn) return;
    state.pendingImages = state.pendingImages.filter((i) => i.id !== btn.dataset.removePreview);
    renderComposerPreviews();
  });

  $('insertTodoBtn').addEventListener('click', () => addComposerCheckItem(''));

  const checklistWrap = $('composerChecklist');
  checklistWrap.addEventListener('input', (e) => {
    const inp = e.target.closest('[data-check-id]');
    if (!inp) return;
    const item = state.pendingChecklist.find((x) => x.id === inp.dataset.checkId);
    if (item) item.text = inp.value;
  });
  checklistWrap.addEventListener('keydown', (e) => {
    const inp = e.target.closest('[data-check-id]');
    if (!inp) return;
    const id = inp.dataset.checkId;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      submitEntry();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      addComposerCheckItem('');
      return;
    }
    if (e.key === 'Backspace' && inp.value === '') {
      e.preventDefault();
      const idx = state.pendingChecklist.findIndex((x) => x.id === id);
      state.pendingChecklist = state.pendingChecklist.filter((x) => x.id !== id);
      const prev = state.pendingChecklist[idx - 1] || state.pendingChecklist[0];
      renderComposerChecklist(prev ? prev.id : null);
      if (!prev) composer.focus();
    }
  });
  checklistWrap.addEventListener('click', (e) => {
    if (e.target.closest('#addMoreCheckBtn')) {
      addComposerCheckItem('');
      return;
    }
    const rm = e.target.closest('[data-remove-check]');
    if (rm) {
      state.pendingChecklist = state.pendingChecklist.filter((x) => x.id !== rm.dataset.removeCheck);
      renderComposerChecklist();
    }
  });

  $('submitEntryBtn').addEventListener('click', submitEntry);

  // Diary Editor
  $('newDiaryBtn').addEventListener('click', createNewDiary);
  $('backToDiariesBtn').addEventListener('click', closeDiaryEditor);
  $('finishDiaryBtn').addEventListener('click', () =>
    saveActiveDiary({ organize: true, silent: false })
  );
  $('deleteDiaryBtn').addEventListener('click', async () => {
    if (!state.activeDiaryId) return;
    const id = state.activeDiaryId;
    state.diaries = state.diaries.filter((d) => d.id !== id);
    state.activeDiaryId = null;
    await persist();
    $('diaryEditorView').classList.add('hidden');
    $('diaryListView').classList.remove('hidden');
    renderDiaries();
    showToast('已删除这篇日记');
  });

  $('diaryTitleInput').addEventListener('input', scheduleDiaryAutosave);
  $('diaryDateInput').addEventListener('change', scheduleDiaryAutosave);
  const diaryCanvas = $('diaryContentEditor');
  diaryCanvas.addEventListener('input', scheduleDiaryAutosave);
  diaryCanvas.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        insertImageIntoDiaryEditor(item.getAsFile());
      }
    }
  });

  $('editorToolbar').addEventListener('mousedown', (e) => {
    if (e.target.closest('.fmt-btn')) e.preventDefault();
  });
  $('editorToolbar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cmd]');
    if (!btn) return;
    diaryCanvas.focus();
    document.execCommand(btn.dataset.cmd, false, btn.dataset.val || null);
    scheduleDiaryAutosave();
  });

  $('diaryImageInput').addEventListener('change', (e) => {
    for (const file of e.target.files || []) insertImageIntoDiaryEditor(file);
    e.target.value = '';
  });

  // Search
  const searchInput = $('searchInput');
  searchInput.addEventListener('input', () => {
    state.searchQuery = searchInput.value;
    const hasText = Boolean(state.searchQuery.trim());
    $('searchClear').classList.toggle('hidden', !hasText);
    $('aiSearchBtn').classList.toggle('hidden', !hasText);
    if (!hasText) clearAiRecall(false);
    renderStream();
    renderDiaries();
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && searchInput.value.trim() && state.aiServer.enabled) {
      runAiSearch();
    }
  });
  $('searchClear').addEventListener('click', () => {
    searchInput.value = '';
    state.searchQuery = '';
    $('searchClear').classList.add('hidden');
    $('aiSearchBtn').classList.add('hidden');
    clearAiRecall();
    renderDiaries();
  });
  $('aiSearchBtn').addEventListener('click', runAiSearch);
  $('clearAiRecallBtn').addEventListener('click', () => clearAiRecall());

  // Global delegated clicks
  document.addEventListener('click', async (e) => {
    const openDiary = e.target.closest('[data-open-diary]');
    if (openDiary) {
      openDiaryEditor(openDiary.dataset.openDiary);
      return;
    }

    const jumpDiary = e.target.closest('[data-jump-diary]');
    if (jumpDiary) {
      const id = jumpDiary.dataset.jumpDiary;
      await switchView('diaries');
      openDiaryEditor(id);
      return;
    }

    const editEntry = e.target.closest('[data-edit-entry]');
    if (editEntry) {
      startEditEntry(editEntry.dataset.editEntry);
      return;
    }

    const saveEdit = e.target.closest('[data-save-edit]');
    if (saveEdit) {
      await saveEditEntry(saveEdit.dataset.saveEdit);
      return;
    }

    if (e.target.closest('[data-cancel-edit]')) {
      cancelEditEntry();
      return;
    }

    const promoteEntry = e.target.closest('[data-promote-entry]');
    if (promoteEntry) {
      const entry = state.entries.find((x) => x.id === promoteEntry.dataset.promoteEntry);
      if (!entry) return;
      const htmlParts = [];
      if (entry.text) {
        const paragraphs = entry.text.split(/\r?\n/).map((line) =>
          line.trim() ? `<p>${linkifyText(line)}</p>` : '<p><br></p>'
        );
        htmlParts.push(...paragraphs);
      }
      for (const img of entry.images || []) {
        htmlParts.push(`<p><img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name || '图片')}" /></p>`);
      }
      const now = new Date().toISOString();
      const diary = {
        id: uid(),
        title: '',
        date: entry.createdAt ? entry.createdAt.slice(0, 10) : todayStr(),
        html: htmlParts.join(''),
        text: entry.text || '',
        createdAt: now,
        updatedAt: now,
        editedAt: null,
        aiStatus: 'idle',
        aiMeta: null,
      };
      state.diaries.unshift(diary);
      await persist();
      await switchView('diaries');
      openDiaryEditor(diary.id, { isNew: true });
      showToast('已转为日记，可以继续编辑');
      return;
    }

    const delEntry = e.target.closest('[data-delete-entry]');
    if (delEntry) {
      const id = delEntry.dataset.deleteEntry;
      if (state.editingEntryId === id) state.editingEntryId = null;
      state.entries = state.entries.filter((x) => x.id !== id);
      state.todos = state.todos.filter((t) => t.sourceEntryId !== id);
      await persist();
      renderAll();
      return;
    }

    const reorg = e.target.closest('[data-reorg-id]');
    if (reorg) {
      silentlyOrganizeEntry(reorg.dataset.reorgId);
      return;
    }

    const delTodo = e.target.closest('[data-delete-todo]');
    if (delTodo) {
      const id = delTodo.dataset.deleteTodo;
      state.todos = state.todos.filter((t) => t.id !== id);
      await persist();
      renderStream();
      renderTodos();
      renderTodoBadge();
      return;
    }

    const lb = e.target.closest('[data-lightbox-src]');
    if (lb) {
      $('lightboxImg').src = lb.dataset.lightboxSrc;
      $('lightboxCaption').textContent = lb.dataset.lightboxCaption || '';
      $('lightbox').classList.remove('hidden');
      return;
    }

    const starter = e.target.closest('[data-starter]');
    if (starter) {
      sendChatMessage(starter.dataset.starter);
      return;
    }

    // Click/tap to select/deselect an entry card (reveals edited time, tags & actions)
    const entryCard = e.target.closest('.entry-card');
    if (entryCard && !e.target.closest('a, button, input, label, textarea')) {
      if (entryCard.classList.contains('editing')) return;
      const wasSelected = entryCard.classList.contains('selected');
      document.querySelectorAll('.entry-card.selected').forEach((el) => {
        if (!el.classList.contains('editing')) el.classList.remove('selected');
      });
      if (!wasSelected) entryCard.classList.add('selected');
    } else if (!entryCard) {
      document.querySelectorAll('.entry-card.selected').forEach((el) => {
        if (!el.classList.contains('editing')) el.classList.remove('selected');
      });
    }
  });

  // Inline entry editor keyboard & auto-resize
  document.addEventListener('input', (e) => {
    if (e.target?.id === 'entryEditInput') {
      e.target.style.height = 'auto';
      e.target.style.height = `${Math.min(Math.max(e.target.scrollHeight, 76), 360)}px`;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.target?.id === 'entryEditInput') {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelEditEntry();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (state.editingEntryId) saveEditEntry(state.editingEntryId);
      }
    }
  });

  // Todo toggle & quick add
  document.addEventListener('change', async (e) => {
    const cb = e.target.closest('[data-toggle-todo]');
    if (!cb) return;
    const target = state.todos.find((t) => t.id === cb.dataset.toggleTodo);
    if (!target) return;
    target.done = cb.checked;
    await persist();
    renderStream();
    renderTodos();
    renderTodoBadge();
  });

  $('quickTodoForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('quickTodoInput');
    const text = input.value.trim();
    if (!text) return;
    state.todos.unshift({
      id: uid(),
      text,
      done: false,
      sourceEntryId: null,
      groupTitle: '',
      source: 'manual',
      createdAt: new Date().toISOString(),
    });
    input.value = '';
    await persist();
    renderTodos();
    renderTodoBadge();
  });

  // Chat Drawer
  $('openChatBtn').addEventListener('click', () => toggleChat(true));
  $('closeChatBtn').addEventListener('click', () => toggleChat(false));
  $('chatBackdrop').addEventListener('click', () => toggleChat(false));
  $('clearChatBtn').addEventListener('click', async () => {
    state.chatHistory = [];
    await persist();
    renderChat();
  });
  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    sendChatMessage($('chatInput').value);
  });
  $('chatInput').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey) {
      e.preventDefault();
      insertNewlineAtCursor($('chatInput'));
    } else {
      e.preventDefault();
      sendChatMessage($('chatInput').value);
    }
  });

  // Quiet Footer: Backup / Restore / Export Illustrated HTML
  $('exportHtmlBtn').addEventListener('click', () => {
    const html = buildHtmlExport(state);
    downloadTextFile(`DearDiary-${todayStr()}.html`, html, 'text/html; charset=utf-8');
    showToast('已导出图文 HTML，双击即可离线阅读或打印 PDF');
  });

  $('exportJsonBtn').addEventListener('click', () => {
    const backup = JSON.stringify(
      {
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: state.settings,
        entries: state.entries,
        diaries: state.diaries,
        todos: state.todos,
        chatHistory: state.chatHistory,
      },
      null,
      2
    );
    downloadTextFile(`DearDiary-backup-${todayStr()}.json`, backup, 'application/json; charset=utf-8');
    showToast('已导出本地备份文件');
  });

  $('importJsonInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!Array.isArray(parsed.entries) && !Array.isArray(parsed.diaries)) {
        throw new Error('不是有效的 DearDiary 备份文件');
      }
      state.settings = { ...state.settings, ...(parsed.settings || {}) };
      state.entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      state.diaries = Array.isArray(parsed.diaries) ? parsed.diaries : [];
      state.todos = Array.isArray(parsed.todos) ? parsed.todos : [];
      state.chatHistory = Array.isArray(parsed.chatHistory) ? parsed.chatHistory : [];
      await persist();
      renderAll();
      showToast('本地备份已恢复');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Lightbox
  $('lightboxClose').addEventListener('click', () => $('lightbox').classList.add('hidden'));
  $('lightbox').addEventListener('click', (e) => {
    if (e.target === $('lightbox')) $('lightbox').classList.add('hidden');
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      $('lightbox').classList.add('hidden');
      toggleChat(false);
    }
  });
}

bindEvents();
bootstrap();
