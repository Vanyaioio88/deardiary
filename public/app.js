import {
  loadLocalData,
  saveLocalData,
  compressImageFile,
  downscaleDataUrlForAi,
  downloadTextFile,
  buildHtmlExport,
} from './storage.js';
import {
  deriveSyncCredentials,
  encryptPayload,
  decryptPayload,
  mergeSyncData,
} from './sync.js';
import { buildMemorySnapshot, localToday } from './memory-snapshot.js';
import { streamNdjson } from './agent-stream.js';

const state = {
  settings: {
    silentOrganize: true,
    companionName: '留白',
    theme: 'auto',
    lastBackupAt: null,
    lockHash: null,
    syncPassphrase: '',
    lastSyncAt: null,
  },
  entries: [],
  diaries: [],
  todos: [],
  chatHistory: [],
  deletedIds: {},
  aiServer: { enabled: false, dailyChatLimit: 30, dailyOrganizeLimit: 60 },
  syncServer: { enabled: false },
  syncing: false,
  syncTimer: null,
  lastPullTs: 0,
  activeView: 'stream',
  activeDiaryId: null,
  editingEntryId: null,
  editDraft: null,
  searchQuery: '',
  aiMatchedEntryIds: null,
  aiMatchedDiaryIds: null,
  pendingImages: [],
  pendingChecklist: [],
  diaryAutosaveTimer: null,
  diaryDirty: false,
  diaryIsNew: false,
  diaryInitialSnapshot: null,
  galleryItems: [],
  lightbox: { items: [], index: 0, touchStartX: 0 },
  lockBuffer: '',
  // The assistant turn currently streaming: { content, steps, proposals }. Kept out of chatHistory
  // until it finishes, so a half-written reply is never persisted or synced.
  chatDraft: null,
  chatAbort: null,
};

const $ = (id) => document.getElementById(id);
const viewportMeta = document.querySelector('meta[name="viewport"]');
const baseViewport = viewportMeta?.getAttribute('content') || 'width=device-width, initial-scale=1.0';

// iOS Safari / the WeChat in-app browser zoom the whole page when a focused form control
// renders below 16px. Lock the viewport while the chat drawer is open, and restore the user's
// normal pinch-zoom ability when it closes.
function setChatZoomLock(locked) {
  if (!viewportMeta) return;
  viewportMeta.setAttribute(
    'content',
    locked ? `${baseViewport}, maximum-scale=1, user-scalable=no` : baseViewport
  );
}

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
  const { headers, ...rest } = options;
  const res = await fetch(path, {
    ...rest,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '请求失败');
  return data;
}

async function persist({ skipSync = false } = {}) {
  await saveLocalData({
    settings: state.settings,
    entries: state.entries,
    diaries: state.diaries,
    todos: state.todos,
    chatHistory: state.chatHistory,
    deletedIds: state.deletedIds,
  });
  if (!skipSync && state.settings.syncPassphrase && state.syncServer.enabled) {
    scheduleCloudSync();
  }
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

// --- Theme (Dark / Light / Auto) ---
function isEffectiveDark(theme = state.settings.theme) {
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

function applyTheme(theme = state.settings.theme || 'auto') {
  const root = document.documentElement;
  if (theme === 'dark' || theme === 'light') {
    root.setAttribute('data-theme', theme);
    try { localStorage.setItem('deardiary_theme', theme); } catch {}
  } else {
    root.removeAttribute('data-theme');
    try { localStorage.removeItem('deardiary_theme'); } catch {}
  }
  const dark = isEffectiveDark(theme);
  const meta = $('themeColorMeta');
  if (meta) meta.setAttribute('content', dark ? '#12141a' : '#f5f6f9');
  const btn = $('themeToggleBtn');
  if (btn) {
    btn.querySelector('.theme-icon-moon')?.classList.toggle('hidden', dark);
    btn.querySelector('.theme-icon-sun')?.classList.toggle('hidden', !dark);
    btn.title = dark ? '切换为浅色模式' : '切换为深色模式';
  }
}

async function toggleTheme() {
  const next = isEffectiveDark() ? 'light' : 'dark';
  state.settings.theme = next;
  applyTheme(next);
  await persist();
  showToast(next === 'dark' ? '已切换为深色模式' : '已切换为浅色模式', 1800);
}

// --- Backup Reminder ---
function renderBackupReminder() {
  const el = $('backupReminder');
  if (!el) return;
  if (state.settings.syncPassphrase) {
    el.classList.add('hidden');
    return;
  }
  const total = state.entries.length + state.diaries.length;
  if (total < 3) {
    el.classList.add('hidden');
    return;
  }
  const now = Date.now();
  if (state.settings.lastBackupAt) {
    const daysSince = Math.floor((now - new Date(state.settings.lastBackupAt).getTime()) / 86400000);
    if (daysSince >= 14) {
      el.textContent = `距离上次备份已过去 ${daysSince} 天，点此备份一次`;
      el.classList.remove('hidden');
      return;
    }
    el.classList.add('hidden');
    return;
  }
  const timestamps = [
    ...state.entries.map((e) => new Date(e.createdAt).getTime()),
    ...state.diaries.map((d) => new Date(d.createdAt || d.date || now).getTime()),
  ].filter((t) => Number.isFinite(t));
  const oldestDays = timestamps.length ? Math.floor((now - Math.min(...timestamps)) / 86400000) : 0;
  if (oldestDays >= 3 || total >= 10) {
    el.textContent = `已有 ${total} 条本地记录尚未备份，建议点此备份数据`;
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

// --- Local 4-Digit Privacy Lock ---
async function hashPin(pin) {
  const raw = `deardiary-local-pin-v1:${pin}`;
  if (crypto?.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  let h = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `fnv-${(h >>> 0).toString(16)}`;
}

function updatePrivacyLockButton() {
  const btn = $('privacyLockBtn');
  if (!btn) return;
  btn.textContent = state.settings.lockHash ? '隐私锁 · 已开' : '隐私锁';
}

function renderLockDots() {
  const dots = $('lockPinDots')?.querySelectorAll('span') || [];
  dots.forEach((dot, i) => dot.classList.toggle('filled', i < state.lockBuffer.length));
}

function showLockScreen() {
  state.lockBuffer = '';
  renderLockDots();
  $('lockError').textContent = '';
  $('lockScreen').classList.remove('hidden');
  document.querySelector('.app-shell')?.classList.add('locked');
}

function hideLockScreen() {
  state.lockBuffer = '';
  renderLockDots();
  $('lockError').textContent = '';
  $('lockScreen').classList.add('hidden');
  document.querySelector('.app-shell')?.classList.remove('locked');
}

async function handleLockPinKey(key) {
  if ($('lockScreen').classList.contains('hidden')) return;
  $('lockError').textContent = '';
  if (key === 'clear') {
    state.lockBuffer = '';
    renderLockDots();
    return;
  }
  if (key === 'back') {
    state.lockBuffer = state.lockBuffer.slice(0, -1);
    renderLockDots();
    return;
  }
  if (!/^[0-9]$/.test(key) || state.lockBuffer.length >= 4) return;
  state.lockBuffer += key;
  renderLockDots();
  if (state.lockBuffer.length === 4) {
    const entered = state.lockBuffer;
    const hashed = await hashPin(entered);
    if (hashed === state.settings.lockHash) {
      hideLockScreen();
    } else {
      $('lockError').textContent = '密码不对，再试一次';
      setTimeout(() => {
        state.lockBuffer = '';
        renderLockDots();
      }, 320);
    }
  }
}

function openLockModal() {
  const isEnabled = Boolean(state.settings.lockHash);
  $('lockPinInput1').value = '';
  $('lockPinInput2').value = '';
  $('lockModalError').textContent = '';
  if (isEnabled) {
    $('lockModalTitle').textContent = '管理本地隐私锁';
    $('lockModalDesc').textContent = '隐私锁已开启。你可以立即锁定页面，或输入当前 4 位密码关闭隐私锁。';
    $('lockPin1Label').textContent = '输入当前 4 位密码以关闭';
    $('lockPin2Row').classList.add('hidden');
    $('lockNowBtn').classList.remove('hidden');
    $('disableLockBtn').classList.remove('hidden');
    $('saveLockBtn').classList.add('hidden');
  } else {
    $('lockModalTitle').textContent = '设置本地隐私锁';
    $('lockModalDesc').textContent = '开启后，每次打开页面需输入 4 位数字密码。密码仅以哈希形式保存在当前浏览器本地，忘记无法找回。';
    $('lockPin1Label').textContent = '输入 4 位数字密码';
    $('lockPin2Row').classList.remove('hidden');
    $('lockNowBtn').classList.add('hidden');
    $('disableLockBtn').classList.add('hidden');
    $('saveLockBtn').classList.remove('hidden');
  }
  $('lockModal').classList.remove('hidden');
  setTimeout(() => $('lockPinInput1').focus(), 60);
}

function closeLockModal() {
  $('lockModal').classList.add('hidden');
}

// --- Lightbox (Multi-image + Swipe + Keyboard) ---
function openLightbox(items, startIndex = 0) {
  if (!items || items.length === 0) return;
  state.lightbox.items = items;
  state.lightbox.index = Math.max(0, Math.min(startIndex, items.length - 1));
  renderLightbox();
  $('lightbox').classList.remove('hidden');
}

function renderLightbox() {
  const { items, index } = state.lightbox;
  const item = items[index];
  if (!item) return;
  $('lightboxImg').src = item.url;
  const capEl = $('lightboxCaption');
  const cap = (item.caption || '').trim();
  capEl.textContent = cap;
  capEl.classList.toggle('hidden', !cap);
  const multi = items.length > 1;
  $('lightboxPrev').classList.toggle('hidden', !multi);
  $('lightboxNext').classList.toggle('hidden', !multi);
  const counter = $('lightboxCounter');
  counter.textContent = `${index + 1} / ${items.length}`;
  counter.classList.toggle('hidden', !multi);
}

function stepLightbox(delta) {
  const len = state.lightbox.items.length;
  if (len <= 1) return;
  state.lightbox.index = (state.lightbox.index + delta + len) % len;
  renderLightbox();
}

function closeLightbox() {
  $('lightbox').classList.add('hidden');
  state.lightbox.items = [];
}

// --- Encrypted Cloud Sync (Cloudflare R2) ---
function updateCloudSyncButton() {
  const btn = $('cloudSyncBtn');
  if (!btn) return;
  if (state.syncing) {
    btn.textContent = '云同步 · 同步中';
  } else if (state.settings.syncPassphrase) {
    btn.textContent = '云同步 · 已连';
  } else {
    btn.textContent = '云同步';
  }
}

function renderSyncModalState() {
  const connected = Boolean(state.settings.syncPassphrase);
  $('syncModalError').textContent = '';
  if (!state.syncServer.enabled) {
    $('syncModalError').textContent = '服务端尚未绑定 R2 存储桶（deardiary-sync），请先在 Cloudflare 创建并部署。';
  }
  $('syncConnectedInfo').classList.toggle('hidden', !connected);
  $('syncSetupFields').classList.toggle('hidden', connected);
  $('syncNowBtn').classList.toggle('hidden', !connected);
  $('disconnectSyncBtn').classList.toggle('hidden', !connected);
  $('enableSyncBtn').classList.toggle('hidden', connected);
  if (connected) {
    $('syncStatusText').textContent = state.syncing ? '正在加密同步...' : '已开启加密云同步';
    $('syncLastTime').textContent = state.settings.lastSyncAt
      ? `上次同步：${formatEditedTime(state.settings.lastSyncAt)}`
      : '尚未完成首次同步';
  }
}

function openSyncModal() {
  $('syncPassphraseInput').value = '';
  $('syncPassphraseInput').type = 'password';
  $('toggleSyncPassBtn').textContent = '显示';
  renderSyncModalState();
  $('syncModal').classList.remove('hidden');
  if (!state.settings.syncPassphrase) {
    setTimeout(() => $('syncPassphraseInput').focus(), 60);
  }
}

function closeSyncModal() {
  $('syncModal').classList.add('hidden');
}

function scheduleCloudSync() {
  clearTimeout(state.syncTimer);
  state.syncTimer = setTimeout(() => {
    syncWithCloud({ silent: true });
  }, 2400);
}

async function syncWithCloud({ silent = true, passphraseOverride = null } = {}) {
  const passphrase = (passphraseOverride ?? state.settings.syncPassphrase ?? '').trim();
  if (!passphrase || state.syncing) return false;
  if (!state.syncServer.enabled) {
    if (!silent) showToast('服务端尚未绑定 R2 存储桶');
    return false;
  }

  state.syncing = true;
  updateCloudSyncButton();
  renderSyncModalState();

  try {
    const { vaultId, authToken, aesKey } = await deriveSyncCredentials(passphrase);
    let remoteData = null;

    const getRes = await fetch(`/api/sync/${vaultId}`, {
      method: 'GET',
      headers: { 'X-Sync-Auth': authToken },
    });
    if (getRes.ok) {
      const envelope = await getRes.json();
      remoteData = await decryptPayload(envelope, aesKey);
    } else if (getRes.status !== 404) {
      const errBody = await getRes.json().catch(() => ({}));
      throw new Error(errBody.error || '拉取云端数据失败');
    }

    const merged = mergeSyncData(
      {
        entries: state.entries,
        diaries: state.diaries,
        todos: state.todos,
        chatHistory: state.chatHistory,
        deletedIds: state.deletedIds,
        settings: state.settings,
      },
      remoteData
    );

    state.entries = merged.entries;
    state.diaries = merged.diaries;
    state.todos = merged.todos;
    state.chatHistory = merged.chatHistory;
    state.deletedIds = merged.deletedIds;
    state.settings = {
      ...merged.settings,
      syncPassphrase: passphrase,
    };

    const uploadSnapshot = {
      version: 1,
      entries: state.entries,
      diaries: state.diaries,
      todos: state.todos,
      chatHistory: state.chatHistory,
      deletedIds: state.deletedIds,
      settings: {
        silentOrganize: state.settings.silentOrganize,
        companionName: state.settings.companionName,
      },
    };

    const encrypted = await encryptPayload(uploadSnapshot, aesKey);
    const putRes = await fetch(`/api/sync/${vaultId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Sync-Auth': authToken,
      },
      body: JSON.stringify(encrypted),
    });
    if (!putRes.ok) {
      const errBody = await putRes.json().catch(() => ({}));
      throw new Error(errBody.error || '上传云端数据失败');
    }

    state.settings.lastSyncAt = new Date().toISOString();
    state.lastPullTs = Date.now();
    await persist({ skipSync: true });
    renderAll();
    if (!silent) showToast('云同步已完成');
    return true;
  } catch (err) {
    if (!silent) {
      $('syncModalError').textContent = err.message || '同步失败';
      showToast(err.message || '同步失败', 3200);
    }
    return false;
  } finally {
    state.syncing = false;
    updateCloudSyncButton();
    renderSyncModalState();
  }
}

// Keep the footer honest about where AI conversations go: the model provider, and — when full
// tracing is on — the Langfuse project used to debug and evaluate the agent.
function updatePrivacyNote(tracing) {
  const note = $('footerPrivacyNote');
  if (!note) return;
  note.textContent =
    '日记与图片保存在当前浏览器本机，换设备或清缓存会丢失；使用 AI 功能时，所选内容会加密传输给大模型服务商（如 DeepSeek）用于生成回复' +
    (tracing === 'full' ? '，并传输给观测平台 Langfuse，用于排查问题和改进 AI 质量' : '');
}

// --- Startup: Load from browser IndexedDB + check stateless AI & Sync status ---
async function bootstrap() {
  const local = await loadLocalData();
  state.settings = local.settings;
  state.entries = local.entries;
  state.diaries = local.diaries;
  state.todos = local.todos;
  state.chatHistory = local.chatHistory;
  state.deletedIds = local.deletedIds || {};
  applyTheme(state.settings.theme || 'auto');
  updatePrivacyLockButton();
  updateCloudSyncButton();
  if (state.settings.lockHash) {
    showLockScreen();
  }
  renderAll();

  const [aiStatus, syncStatus] = await Promise.all([
    api('/api/ai/status').catch(() => ({ enabled: false, dailyChatLimit: 30, dailyOrganizeLimit: 60 })),
    api('/api/sync/status').catch(() => ({ enabled: false })),
  ]);
  state.aiServer = aiStatus;
  state.syncServer = syncStatus;
  updatePrivacyNote(aiStatus.tracing);
  renderAll();

  if (state.settings.syncPassphrase && state.syncServer.enabled) {
    syncWithCloud({ silent: true });
  }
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

// Anonymous random id kept on this device; groups its AI requests into one Langfuse session.
function getTraceSessionId() {
  const key = 'deardiary_trace_session';
  try {
    let id = localStorage.getItem(key);
    if (!id) {
      id = uid();
      localStorage.setItem(key, id);
    }
    return id;
  } catch (e) {
    return null;
  }
}

// Trace links are a developer aid, so they only appear when the page runs on this machine.
function isLocalPreview() {
  return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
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
  renderBackupReminder();
  updatePrivacyLockButton();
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
  const isEditing = state.editingEntryId === entry.id && state.editDraft?.entryId === entry.id;
  const draft = isEditing ? state.editDraft : null;

  let textHtml = '';
  if (isEditing) {
    const editTodosHtml = draft.todos.length
      ? `
        <div class="entry-edit-checklist">
          ${draft.todos
            .map(
              (t, idx) => `
            <div class="composer-check-row">
              <span class="composer-check-box"></span>
              <input
                type="text"
                class="composer-check-input"
                data-edit-todo-id="${t.id}"
                value="${escapeHtml(t.text)}"
                placeholder="${idx === 0 ? '输入待办或清单项...' : '继续添加...'}"
              />
              <button type="button" class="composer-check-remove" data-edit-remove-todo="${t.id}" title="移除">×</button>
            </div>
          `
            )
            .join('')}
          <button type="button" class="composer-check-add" data-edit-add-todo>+ 再加一项</button>
        </div>
      `
      : '';

    const editImagesHtml = draft.images.length
      ? `
        <div class="entry-edit-images">
          ${draft.images
            .map(
              (img) => `
            <div class="preview-item">
              <img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name || '图片')}" />
              <button type="button" class="preview-remove" data-edit-remove-img="${img.id}" title="移除图片">×</button>
            </div>
          `
            )
            .join('')}
        </div>
      `
      : '';

    textHtml = `
      <div class="entry-edit-box">
        <textarea class="entry-edit-textarea" id="entryEditInput" rows="3" placeholder="写点什么...">${escapeHtml(draft.text || '')}</textarea>
        ${editTodosHtml}
        ${editImagesHtml}
        <div class="entry-edit-actions">
          <div class="entry-edit-tools">
            <label class="tool-btn" title="添加图片">
              <input type="file" id="editImageFileInput" accept="image/*" multiple hidden />
              <span>+ 图片</span>
            </label>
            <button type="button" class="tool-btn" data-edit-add-todo>+ 清单</button>
          </div>
          <div class="entry-edit-btns">
            <button type="button" class="entry-action-btn" data-cancel-edit>取消</button>
            <button type="button" class="btn-primary btn-xs" data-save-edit="${entry.id}">保存</button>
          </div>
        </div>
      </div>
    `;
  } else if (entry.text) {
    textHtml = `<div class="entry-text">${linkifyText(entry.text)}</div>`;
  }

  const linkedTodos = state.todos.filter((t) => t.sourceEntryId === entry.id);
  let checklistHtml = '';
  if (!isEditing && linkedTodos.length > 0) {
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
  if (!isEditing && entry.images && entry.images.length > 0) {
    const singleClass = entry.images.length === 1 ? ' single' : '';
    imagesHtml = `
      <div class="entry-images${singleClass}">
        ${entry.images
          .map(
            (img, idx) => `
          <div class="entry-img-wrap" data-lightbox-entry="${entry.id}" data-lightbox-idx="${idx}">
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
  const entry = state.entries.find((e) => e.id === id);
  if (!entry) return;
  state.editingEntryId = id;
  state.editDraft = {
    entryId: id,
    text: entry.text || '',
    images: (entry.images || []).map((img) => ({ ...img })),
    todos: state.todos
      .filter((t) => t.sourceEntryId === id)
      .map((t) => ({ id: t.id, text: t.text, done: t.done, source: t.source, createdAt: t.createdAt })),
  };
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
  state.editDraft = null;
  renderStream();
}

function addEditTodoItem() {
  if (!state.editDraft) return;
  const newId = uid();
  state.editDraft.todos.push({
    id: newId,
    text: '',
    done: false,
    source: 'manual',
    createdAt: new Date().toISOString(),
  });
  renderStream();
  const inp = document.querySelector(`[data-edit-todo-id="${newId}"]`);
  if (inp) inp.focus();
}

async function addEditImageFile(file) {
  if (!state.editDraft || !file || !file.type.startsWith('image/')) return;
  try {
    const dataUrl = await compressImageFile(file, 1400, 0.85);
    state.editDraft.images.push({
      id: uid(),
      name: file.name || 'image.png',
      url: dataUrl,
    });
    renderStream();
  } catch (err) {
    showToast(err.message);
  }
}

async function saveEditEntry(id) {
  const entry = state.entries.find((e) => e.id === id);
  const draft = state.editDraft;
  if (!entry || !draft || draft.entryId !== id) return;

  const ta = $('entryEditInput');
  const newText = (ta ? ta.value : draft.text || '').trim();
  const cleanedTodos = draft.todos
    .map((t) => ({ ...t, text: (t.text || '').trim() }))
    .filter((t) => t.text);
  const nextImages = draft.images.map(({ id: imgId, name, url }) => ({ id: imgId, name, url }));

  if (!newText && nextImages.length === 0 && cleanedTodos.length === 0) {
    showToast('内容不能为空，如需移除请点删除');
    return;
  }

  const prevTodos = state.todos.filter((t) => t.sourceEntryId === id);
  const textChanged = newText !== (entry.text || '');
  const imagesChanged =
    nextImages.length !== (entry.images || []).length ||
    nextImages.some((img, i) => img.id !== entry.images[i]?.id || img.url !== entry.images[i]?.url);
  const todosChanged =
    cleanedTodos.length !== prevTodos.length ||
    cleanedTodos.some((t, i) => t.id !== prevTodos[i]?.id || t.text !== prevTodos[i]?.text);

  state.editingEntryId = null;
  state.editDraft = null;

  if (!textChanged && !imagesChanged && !todosChanged) {
    renderStream();
    return;
  }

  const now = new Date().toISOString();
  entry.text = newText;
  entry.images = nextImages;
  entry.editedAt = now;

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

  const firstLine = newText.split(/\r?\n/)[0]?.trim().replace(/[:：]+$/, '') || '';
  const groupTitle = firstLine && firstLine.length <= 24 ? firstLine : '';
  const prevMap = new Map(prevTodos.map((t) => [t.id, t]));
  const otherTodos = state.todos.filter((t) => t.sourceEntryId !== id);
  const syncedTodos = cleanedTodos.map((t) => {
    const prev = prevMap.get(t.id);
    return prev
      ? { ...prev, text: t.text, groupTitle }
      : {
          id: t.id,
          text: t.text,
          done: false,
          sourceEntryId: id,
          groupTitle,
          source: 'manual',
          createdAt: now,
        };
  });
  state.todos = [...syncedTodos, ...otherTodos];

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
        caption: e.text || '',
      });
    }
  }
  state.galleryItems = items;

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
      (item, idx) => `
      <div class="gallery-card" data-lightbox-gallery="${idx}">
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

function chatStepsHtml(steps) {
  return (steps || []).map((label) => `<div class="chat-step">${escapeHtml(label)}</div>`).join('');
}

// A suggested todo stays a card until the user decides; nothing is written on the agent's word.
function chatProposalsHtml(message) {
  return (message.proposals || [])
    .map((p) => {
      const settled = p.status !== 'pending';
      const actions = settled
        ? `<span class="chat-proposal-note">${p.status === 'accepted' ? '已加入待办' : '先放着'}</span>`
        : `<button type="button" class="chat-proposal-accept" data-proposal-accept="${escapeHtml(p.id)}">加入待办</button><button type="button" class="chat-proposal-dismiss" data-proposal-dismiss="${escapeHtml(p.id)}">先不用</button>`;
      return `<div class="chat-proposal${settled ? ' settled' : ''}"><div class="chat-proposal-text">${escapeHtml(p.text)}</div>${p.reason ? `<div class="chat-proposal-reason">${escapeHtml(p.reason)}</div>` : ''}<div class="chat-proposal-actions">${actions}</div></div>`;
    })
    .join('');
}

// No whitespace between the children: .chat-bubble is pre-wrap, so indentation would render as
// blank lines inside the bubble.
function chatBubbleHtml(m) {
  const traceUrl = m.traceId && isLocalPreview() && state.aiServer?.traceUrlBase ? `${state.aiServer.traceUrlBase}${m.traceId}` : '';
  const isAssistant = m.role === 'assistant';
  const steps = isAssistant ? `<div class="chat-steps"${m.pending ? ' id="chatDraftSteps"' : ''}>${chatStepsHtml(m.steps)}</div>` : '';
  const traceLink = traceUrl ? `<a class="chat-trace" href="${escapeHtml(traceUrl)}" target="_blank" rel="noopener">Trace ↗</a>` : '';
  return `<div class="chat-bubble ${m.role}${m.pending ? ' pending' : ''}"${m.id ? ` data-mid="${escapeHtml(m.id)}"` : ''}>${steps}<div class="chat-text"${m.pending ? ' id="chatDraftText"' : ''}>${escapeHtml(m.content)}</div>${isAssistant ? chatProposalsHtml(m) : ''}${traceLink}</div>`;
}

function scrollChat() {
  const box = $('chatMessages');
  box.scrollTop = box.scrollHeight;
}

function renderChat() {
  const box = $('chatMessages');
  if (state.chatHistory.length === 0 && !state.chatDraft) {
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

  const messages = [...state.chatHistory, ...(state.chatDraft ? [{ ...state.chatDraft, pending: true }] : [])];
  box.innerHTML = messages.map(chatBubbleHtml).join('');
  scrollChat();
}

// Streamed turns update just the pending bubble instead of re-rendering the whole conversation.
function updateChatDraft() {
  const draft = state.chatDraft;
  const textEl = $('chatDraftText');
  if (!draft || !textEl) {
    renderChat();
    return;
  }
  $('chatDraftSteps').innerHTML = chatStepsHtml(draft.steps);
  textEl.textContent = draft.content;
  scrollChat();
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

  // The search agent reads full records through tools, so nothing is truncated here any more.
  const { entries: entryCatalog, diaries: diaryCatalog } = buildMemorySnapshot({
    entries: state.entries,
    diaries: state.diaries,
    todos: [],
  });

  try {
    const data = await api('/api/ai/search', {
      method: 'POST',
      body: JSON.stringify({ query: q, entryCatalog, diaryCatalog, today: localToday(), sessionId: getTraceSessionId() }),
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
  if (!open) state.chatAbort?.abort();
  setChatZoomLock(open);
  $('chatDrawer').classList.toggle('open', open);
  $('chatDrawer').setAttribute('aria-hidden', String(!open));
  $('chatBackdrop').classList.toggle('hidden', !open);
  if (open) {
    setTimeout(() => $('chatInput').focus(), 200);
  }
}

async function sendChatMessage(text) {
  // While a turn is streaming the send button acts as "stop".
  if (state.chatAbort) {
    state.chatAbort.abort();
    return;
  }

  const msg = text.trim();
  if (!msg) return;

  const sendBtn = $('chatSendBtn');
  const input = $('chatInput');
  sendBtn.textContent = '停止';
  input.value = '';

  const recentChat = state.chatHistory.slice(-12).map(({ role, content }) => ({ role, content }));
  const userMsg = { id: uid(), role: 'user', content: msg, createdAt: new Date().toISOString() };
  state.chatHistory.push(userMsg);
  state.chatDraft = { role: 'assistant', content: '', steps: [], proposals: [] };
  renderChat();
  await persist();

  // The agent reads the diary through tools on the server, so the whole (bounded) snapshot travels
  // with the request instead of a prebuilt context string.
  const payload = {
    message: msg,
    recentChat,
    memory: buildMemorySnapshot({ entries: state.entries, diaries: state.diaries, todos: state.todos }),
    companionName: state.settings.companionName || '留白',
    today: localToday(),
    sessionId: getTraceSessionId(),
  };

  const controller = new AbortController();
  state.chatAbort = controller;
  const onEvent = (event) => applyChatEvent(event);

  try {
    let ended;
    try {
      ended = await streamNdjson('/api/ai/agent/chat', { body: payload, signal: controller.signal, onEvent });
    } catch (err) {
      if (controller.signal.aborted) throw err;
      // No stream arrived (an older deployment or a buffering proxy): same payload, plain JSON.
      ended = await fallbackChat(payload, onEvent);
    }
    finishChatTurn(ended, userMsg, controller.signal.aborted);
  } catch (err) {
    if (controller.signal.aborted) finishChatTurn(null, userMsg, true);
    else failChatTurn(err.message, userMsg);
  } finally {
    if (state.chatAbort === controller) state.chatAbort = null;
    sendBtn.textContent = '发送';
    sendBtn.disabled = false;
  }
}

function applyChatEvent(event) {
  const draft = state.chatDraft;
  if (!draft) return;
  if (event.type === 'step') draft.steps.push(event.label);
  else if (event.type === 'proposal') {
    draft.proposals.push({ id: event.id, text: event.text, reason: event.reason || '', status: 'pending' });
  } else if (event.type === 'token') draft.content += event.text;
  else if (event.type === 'reset') draft.content = '';
  else return;
  updateChatDraft();
}

async function fallbackChat(payload, onEvent) {
  const data = await api('/api/ai/chat', { method: 'POST', body: JSON.stringify(payload) });
  onEvent({ type: 'token', text: data.reply });
  return { type: 'done', traceId: data.traceId };
}

function finishChatTurn(ended, userMsg, aborted) {
  const draft = state.chatDraft;
  state.chatDraft = null;
  if (!aborted && ended?.type === 'error') {
    failChatTurn(ended.message || '留白这次没有回应', userMsg);
    return;
  }
  // Stopped before anything came back: hand the message back to the composer.
  if (!draft || !draft.content.trim()) {
    failChatTurn('', userMsg, true);
    return;
  }
  state.chatHistory.push({
    id: uid(),
    role: 'assistant',
    content: draft.content.trim(),
    createdAt: new Date().toISOString(),
    steps: draft.steps,
    proposals: draft.proposals,
    traceId: ended?.traceId,
  });
  if (state.chatHistory.length > 80) state.chatHistory = state.chatHistory.slice(-80);
  persist();
  renderChat();
}

function failChatTurn(message, userMsg, silent = false) {
  state.chatDraft = null;
  state.chatHistory = state.chatHistory.filter((m) => m.id !== userMsg.id);
  $('chatInput').value = userMsg.content; // so it can be retried without retyping
  persist();
  renderChat();
  if (message && !silent) showToast(message, 3200);
}

function settleProposal(proposalId, accept) {
  const proposal = [...state.chatHistory, state.chatDraft]
    .flatMap((m) => m?.proposals || [])
    .find((p) => p.id === proposalId && p.status === 'pending');
  if (!proposal) return;
  if (accept) {
    const duplicate = state.todos.some((t) => !t.done && t.text.trim().toLowerCase() === proposal.text.trim().toLowerCase());
    if (!duplicate) {
      state.todos.unshift({
        id: uid(),
        text: proposal.text,
        done: false,
        sourceEntryId: null,
        groupTitle: '',
        source: 'ai',
        createdAt: new Date().toISOString(),
      });
    }
    proposal.status = 'accepted';
    showToast(duplicate ? '待办里已经有这一条了' : '已加入待办');
  } else {
    proposal.status = 'dismissed';
  }
  persist();
  renderAll();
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
    state.deletedIds[id] = new Date().toISOString();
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

    if (e.target.closest('[data-edit-add-todo]')) {
      addEditTodoItem();
      return;
    }

    const rmEditTodo = e.target.closest('[data-edit-remove-todo]');
    if (rmEditTodo && state.editDraft) {
      state.editDraft.todos = state.editDraft.todos.filter((t) => t.id !== rmEditTodo.dataset.editRemoveTodo);
      renderStream();
      return;
    }

    const rmEditImg = e.target.closest('[data-edit-remove-img]');
    if (rmEditImg && state.editDraft) {
      state.editDraft.images = state.editDraft.images.filter((i) => i.id !== rmEditImg.dataset.editRemoveImg);
      renderStream();
      return;
    }

    const delEntry = e.target.closest('[data-delete-entry]');
    if (delEntry) {
      const id = delEntry.dataset.deleteEntry;
      const now = new Date().toISOString();
      if (state.editingEntryId === id) {
        state.editingEntryId = null;
        state.editDraft = null;
      }
      state.deletedIds[id] = now;
      for (const t of state.todos) {
        if (t.sourceEntryId === id) state.deletedIds[t.id] = now;
      }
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
      state.deletedIds[id] = new Date().toISOString();
      state.todos = state.todos.filter((t) => t.id !== id);
      await persist();
      renderStream();
      renderTodos();
      renderTodoBadge();
      return;
    }

    const lbEntry = e.target.closest('[data-lightbox-entry]');
    if (lbEntry) {
      const entry = state.entries.find((x) => x.id === lbEntry.dataset.lightboxEntry);
      if (entry && entry.images?.length) {
        const items = entry.images.map((img) => ({ url: img.url, caption: entry.text || '' }));
        openLightbox(items, Number(lbEntry.dataset.lightboxIdx) || 0);
      }
      return;
    }

    const lbGallery = e.target.closest('[data-lightbox-gallery]');
    if (lbGallery) {
      const items = state.galleryItems.map((it) => ({
        url: it.url,
        caption: it.caption || it.date || '',
      }));
      openLightbox(items, Number(lbGallery.dataset.lightboxGallery) || 0);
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

  // Inline entry editor input, paste, keyboard & file upload
  document.addEventListener('input', (e) => {
    if (e.target?.id === 'entryEditInput') {
      if (state.editDraft) state.editDraft.text = e.target.value;
      e.target.style.height = 'auto';
      e.target.style.height = `${Math.min(Math.max(e.target.scrollHeight, 76), 360)}px`;
      return;
    }
    const editTodo = e.target.closest?.('[data-edit-todo-id]');
    if (editTodo && state.editDraft) {
      const item = state.editDraft.todos.find((t) => t.id === editTodo.dataset.editTodoId);
      if (item) item.text = editTodo.value;
    }
  });

  document.addEventListener('paste', (e) => {
    if (e.target?.id !== 'entryEditInput' || !state.editDraft) return;
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        addEditImageFile(item.getAsFile());
      }
    }
  });

  document.addEventListener('keydown', (e) => {
    if (!$('lockScreen').classList.contains('hidden')) {
      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        handleLockPinKey(e.key);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        handleLockPinKey('back');
      }
      return;
    }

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
      return;
    }

    const editTodo = e.target?.closest?.('[data-edit-todo-id]');
    if (editTodo && state.editDraft) {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelEditEntry();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (state.editingEntryId) saveEditEntry(state.editingEntryId);
        return;
      }
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        addEditTodoItem();
        return;
      }
      if (e.key === 'Backspace' && editTodo.value === '') {
        e.preventDefault();
        const id = editTodo.dataset.editTodoId;
        const idx = state.editDraft.todos.findIndex((t) => t.id === id);
        state.editDraft.todos = state.editDraft.todos.filter((t) => t.id !== id);
        const prev = state.editDraft.todos[idx - 1] || state.editDraft.todos[0];
        renderStream();
        if (prev) {
          document.querySelector(`[data-edit-todo-id="${prev.id}"]`)?.focus();
        } else {
          $('entryEditInput')?.focus();
        }
      }
    }
  });

  // Todo toggle & inline edit image picker
  document.addEventListener('change', async (e) => {
    if (e.target?.id === 'editImageFileInput') {
      for (const file of e.target.files || []) {
        await addEditImageFile(file);
      }
      e.target.value = '';
      return;
    }
    const cb = e.target.closest('[data-toggle-todo]');
    if (!cb) return;
    const target = state.todos.find((t) => t.id === cb.dataset.toggleTodo);
    if (!target) return;
    target.done = cb.checked;
    target.updatedAt = new Date().toISOString();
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

  // Theme toggle & system color scheme listener
  $('themeToggleBtn').addEventListener('click', toggleTheme);
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (!state.settings.theme || state.settings.theme === 'auto') {
      applyTheme('auto');
    }
  });

  // Chat Drawer
  $('openChatBtn').addEventListener('click', () => toggleChat(true));
  $('closeChatBtn').addEventListener('click', () => toggleChat(false));
  $('chatBackdrop').addEventListener('click', () => toggleChat(false));
  $('clearChatBtn').addEventListener('click', async () => {
    state.chatAbort?.abort();
    state.chatHistory = [];
    state.chatDraft = null;
    await persist();
    renderChat();
  });
  $('chatMessages').addEventListener('click', (e) => {
    const accept = e.target.closest('[data-proposal-accept]');
    const dismiss = e.target.closest('[data-proposal-dismiss]');
    if (accept) settleProposal(accept.dataset.proposalAccept, true);
    else if (dismiss) settleProposal(dismiss.dataset.proposalDismiss, false);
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

  // Quiet Footer: Backup / Restore / Export Illustrated HTML / Privacy Lock
  $('backupReminder').addEventListener('click', () => $('exportJsonBtn').click());

  $('exportHtmlBtn').addEventListener('click', async () => {
    const html = buildHtmlExport(state);
    downloadTextFile(`DearDiary-${todayStr()}.html`, html, 'text/html; charset=utf-8');
    state.settings.lastBackupAt = new Date().toISOString();
    await persist();
    renderBackupReminder();
    showToast('已导出图文 HTML，双击即可离线阅读或打印 PDF');
  });

  $('exportJsonBtn').addEventListener('click', async () => {
    const now = new Date().toISOString();
    state.settings.lastBackupAt = now;
    const backup = JSON.stringify(
      {
        version: 1,
        exportedAt: now,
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
    await persist();
    renderBackupReminder();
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
      applyTheme(state.settings.theme || 'auto');
      renderAll();
      showToast('本地备份已恢复');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Privacy Lock Modal & Keypad
  $('privacyLockBtn').addEventListener('click', openLockModal);
  $('closeLockModalBtn').addEventListener('click', closeLockModal);
  $('lockModal').addEventListener('click', (e) => {
    if (e.target === $('lockModal')) closeLockModal();
  });
  $('lockKeypad').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pin]');
    if (!btn) return;
    handleLockPinKey(btn.dataset.pin);
  });
  $('saveLockBtn').addEventListener('click', async () => {
    const p1 = $('lockPinInput1').value.trim();
    const p2 = $('lockPinInput2').value.trim();
    if (!/^\d{4}$/.test(p1)) {
      $('lockModalError').textContent = '请输入 4 位数字密码';
      return;
    }
    if (p1 !== p2) {
      $('lockModalError').textContent = '两次输入的密码不一致';
      return;
    }
    state.settings.lockHash = await hashPin(p1);
    await persist();
    updatePrivacyLockButton();
    closeLockModal();
    showToast('已开启本地隐私锁');
  });
  $('disableLockBtn').addEventListener('click', async () => {
    const p1 = $('lockPinInput1').value.trim();
    if (!/^\d{4}$/.test(p1)) {
      $('lockModalError').textContent = '请输入当前 4 位数字密码';
      return;
    }
    const hashed = await hashPin(p1);
    if (hashed !== state.settings.lockHash) {
      $('lockModalError').textContent = '当前密码不对';
      return;
    }
    state.settings.lockHash = null;
    await persist();
    updatePrivacyLockButton();
    closeLockModal();
    showToast('已关闭本地隐私锁');
  });
  $('lockNowBtn').addEventListener('click', () => {
    closeLockModal();
    showLockScreen();
  });

  // Encrypted Cloud Sync Modal & Visibility Auto-Sync
  $('cloudSyncBtn').addEventListener('click', openSyncModal);
  $('closeSyncModalBtn').addEventListener('click', closeSyncModal);
  $('syncModal').addEventListener('click', (e) => {
    if (e.target === $('syncModal')) closeSyncModal();
  });
  $('toggleSyncPassBtn').addEventListener('click', () => {
    const inp = $('syncPassphraseInput');
    const isPwd = inp.type === 'password';
    inp.type = isPwd ? 'text' : 'password';
    $('toggleSyncPassBtn').textContent = isPwd ? '隐藏' : '显示';
  });
  $('enableSyncBtn').addEventListener('click', async () => {
    const pass = $('syncPassphraseInput').value.trim();
    if (pass.length < 6) {
      $('syncModalError').textContent = '同步口令至少需要 6 个字符';
      return;
    }
    $('syncModalError').textContent = '';
    const ok = await syncWithCloud({ silent: false, passphraseOverride: pass });
    if (ok) closeSyncModal();
  });
  $('syncNowBtn').addEventListener('click', async () => {
    await syncWithCloud({ silent: false });
  });
  $('disconnectSyncBtn').addEventListener('click', async () => {
    state.settings.syncPassphrase = '';
    state.settings.lastSyncAt = null;
    await persist({ skipSync: true });
    updateCloudSyncButton();
    closeSyncModal();
    showToast('已退出云同步（本地与云端记录均已保留）');
  });
  document.addEventListener('visibilitychange', () => {
    if (
      document.visibilityState === 'visible' &&
      state.settings.syncPassphrase &&
      state.syncServer.enabled &&
      Date.now() - state.lastPullTs > 15000
    ) {
      syncWithCloud({ silent: true });
    }
  });

  // Lightbox
  $('lightboxClose').addEventListener('click', closeLightbox);
  $('lightboxPrev').addEventListener('click', (e) => {
    e.stopPropagation();
    stepLightbox(-1);
  });
  $('lightboxNext').addEventListener('click', (e) => {
    e.stopPropagation();
    stepLightbox(1);
  });
  $('lightbox').addEventListener('click', (e) => {
    if (e.target === $('lightbox')) closeLightbox();
  });
  $('lightbox').addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) state.lightbox.touchStartX = e.touches[0].clientX;
  }, { passive: true });
  $('lightbox').addEventListener('touchend', (e) => {
    if (e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - state.lightbox.touchStartX;
    if (Math.abs(dx) > 40) {
      stepLightbox(dx < 0 ? 1 : -1);
    }
  }, { passive: true });

  document.addEventListener('keydown', (e) => {
    if (!$('lightbox').classList.contains('hidden')) {
      if (e.key === 'Escape') closeLightbox();
      else if (e.key === 'ArrowLeft') stepLightbox(-1);
      else if (e.key === 'ArrowRight') stepLightbox(1);
      return;
    }
    if (e.key === 'Escape') {
      closeLockModal();
      closeSyncModal();
      toggleChat(false);
    }
  });
}

bindEvents();
bootstrap();
