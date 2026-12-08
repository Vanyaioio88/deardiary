// 100% local browser storage via IndexedDB — user data never touches any database server

const DB_NAME = 'DearDiaryLocalDB';
const DB_VERSION = 1;
const STORE_NAME = 'kv';

export const DEFAULT_LOCAL_STATE = {
  settings: {
    silentOrganize: true,
    companionName: '留白',
  },
  entries: [],
  diaries: [],
  todos: [],
  chatHistory: [],
};

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadLocalData() {
  const saved = await idbGet('diary_state');
  if (!saved || typeof saved !== 'object') {
    return structuredClone(DEFAULT_LOCAL_STATE);
  }
  return {
    settings: { ...DEFAULT_LOCAL_STATE.settings, ...(saved.settings || {}) },
    entries: Array.isArray(saved.entries) ? saved.entries : [],
    diaries: Array.isArray(saved.diaries) ? saved.diaries : [],
    todos: Array.isArray(saved.todos) ? saved.todos : [],
    chatHistory: Array.isArray(saved.chatHistory) ? saved.chatHistory : [],
  };
}

export async function saveLocalData(data) {
  await idbSet('diary_state', {
    settings: data.settings,
    entries: data.entries,
    diaries: data.diaries,
    todos: data.todos,
    chatHistory: data.chatHistory,
  });
}

// Gentle client-side image compression for smooth IndexedDB storage & Vercel AI proxy payload
export function compressImageFile(file, maxDim = 1400, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(reader.result);
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const outType = file.type === 'image/png' && scale === 1 ? 'image/png' : 'image/jpeg';
        resolve(canvas.toDataURL(outType, quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

export function downscaleDataUrlForAi(dataUrl, maxDim = 640) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onerror = () => resolve(dataUrl);
    img.onload = () => {
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL('image/jpeg', 0.72));
    };
    img.src = dataUrl;
  });
}

export function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function buildMarkdownExport(data) {
  const lines = ['# DearDiary 导出记录\n'];
  if (data.diaries?.length) {
    lines.push('## 长篇日记\n');
    for (const d of data.diaries) {
      lines.push(`### ${d.date} · ${d.title || '无题日记'}`);
      if (d.aiMeta?.mood || d.aiMeta?.tags?.length) {
        const meta = [d.aiMeta.mood, ...(d.aiMeta.tags || []).map((t) => `#${t}`)].filter(Boolean).join(' · ');
        lines.push(`> ${meta}`);
      }
      if (d.text) lines.push(d.text);
      lines.push('');
    }
  }
  if (data.entries?.length) {
    lines.push('## 树洞随手记\n');
    for (const e of data.entries) {
      const dateStr = new Date(e.createdAt).toLocaleString('zh-CN');
      lines.push(`### ${dateStr}`);
      if (e.aiMeta?.mood || e.aiMeta?.tags?.length) {
        const meta = [e.aiMeta.mood, ...(e.aiMeta.tags || []).map((t) => `#${t}`)].filter(Boolean).join(' · ');
        lines.push(`> ${meta}`);
      }
      if (e.text) lines.push(e.text);
      lines.push('');
    }
  }
  return lines.join('\n');
}
