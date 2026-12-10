// 100% local browser storage via IndexedDB — user data never touches any database server

const DB_NAME = 'DearDiaryLocalDB';
const DB_VERSION = 1;
const STORE_NAME = 'kv';

export const DEFAULT_LOCAL_STATE = {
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
    deletedIds: saved.deletedIds && typeof saved.deletedIds === 'object' ? saved.deletedIds : {},
  };
}

export async function saveLocalData(data) {
  await idbSet('diary_state', {
    settings: data.settings,
    entries: data.entries,
    diaries: data.diaries,
    todos: data.todos,
    chatHistory: data.chatHistory,
    deletedIds: data.deletedIds || {},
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

function escHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildHtmlExport(data) {
  const diaries = Array.isArray(data.diaries) ? data.diaries : [];
  const entries = Array.isArray(data.entries) ? data.entries : [];
  const todos = Array.isArray(data.todos) ? data.todos : [];
  const exportDate = new Date().toLocaleString('zh-CN');

  const diariesHtml = diaries.length
    ? `<section>
        <h2>长篇日记</h2>
        ${diaries
          .map((d) => {
            const pills = [
              d.aiMeta?.mood && d.aiMeta.mood !== '日常' ? `<span class="pill">${escHtml(d.aiMeta.mood)}</span>` : '',
              ...(d.aiMeta?.tags || []).map((t) => `<span class="pill">#${escHtml(t)}</span>`),
            ]
              .filter(Boolean)
              .join('');
            return `<article class="card diary">
              <div class="meta"><span>${escHtml(d.date || '')}</span>${pills}</div>
              <h3>${escHtml(d.title || '无题日记')}</h3>
              <div class="diary-body">${d.html || `<p>${escHtml(d.text || '').replace(/\n/g, '<br>')}</p>`}</div>
            </article>`;
          })
          .join('')}
      </section>`
    : '';

  const entriesHtml = entries.length
    ? `<section>
        <h2>树洞随手记</h2>
        ${entries
          .map((e) => {
            const timeStr = new Date(e.createdAt).toLocaleString('zh-CN');
            const linkedTodos = todos.filter((t) => t.sourceEntryId === e.id);
            const pills = [
              e.aiMeta?.mood && e.aiMeta.mood !== '日常' ? `<span class="pill">${escHtml(e.aiMeta.mood)}</span>` : '',
              ...(e.aiMeta?.tags || []).map((t) => `<span class="pill">#${escHtml(t)}</span>`),
            ]
              .filter(Boolean)
              .join('');
            const textBlock = e.text
              ? `<div class="entry-text">${escHtml(e.text).replace(/\n/g, '<br>')}</div>`
              : '';
            const todoBlock = linkedTodos.length
              ? `<ul class="checklist">${linkedTodos
                  .map(
                    (t) =>
                      `<li class="${t.done ? 'done' : ''}">${t.done ? '☑' : '☐'} ${escHtml(t.text)}</li>`
                  )
                  .join('')}</ul>`
              : '';
            const imgBlock = e.images?.length
              ? `<div class="images">${e.images
                  .map((img) => `<img src="${img.url}" alt="${escHtml(img.name || '图片')}" />`)
                  .join('')}</div>`
              : '';
            const linkBlock = e.links?.length
              ? `<div class="links">${e.links
                  .map(
                    (l) =>
                      `<a class="link-item" href="${escHtml(l.url)}" target="_blank" rel="noopener noreferrer">${escHtml(l.title || l.url)}</a>`
                  )
                  .join('')}</div>`
              : '';
            return `<article class="card">
              ${textBlock}
              ${todoBlock}
              ${imgBlock}
              ${linkBlock}
              <div class="meta"><span>${escHtml(timeStr)}</span>${pills}</div>
            </article>`;
          })
          .join('')}
      </section>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DearDiary 图文归档</title>
  <style>
    body { margin: 0; padding: 32px 18px 64px; background: #faf8f5; color: #2c2825; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif; line-height: 1.8; }
    .wrap { max-width: 720px; margin: 0 auto; }
    header { margin-bottom: 32px; padding-bottom: 16px; border-bottom: 1px solid #e6dfd5; }
    h1 { font-family: "Songti SC", Georgia, serif; font-size: 26px; margin: 0 0 6px; font-weight: 600; }
    .sub { font-size: 13px; color: #7e756d; }
    h2 { font-family: "Songti SC", Georgia, serif; font-size: 19px; color: #557468; margin: 34px 0 14px; font-weight: 600; }
    h3 { font-family: "Songti SC", Georgia, serif; font-size: 20px; margin: 6px 0 12px; }
    .card { background: #fff; border: 1px solid #ebe4db; border-radius: 14px; padding: 18px 20px; margin-bottom: 14px; break-inside: avoid; }
    .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 12px; color: #9a9087; margin-top: 10px; }
    .diary .meta { margin-top: 0; margin-bottom: 4px; }
    .pill { background: #f4f0ea; color: #6e655e; padding: 1px 8px; border-radius: 99px; font-size: 11.5px; }
    .entry-text, .diary-body { font-size: 15px; word-break: break-word; }
    .diary-body blockquote { margin: 12px 0; padding: 6px 14px; border-left: 3px solid #557468; background: #faf8f5; color: #6e655e; }
    .diary-body img, .images img { max-width: 100%; border-radius: 10px; margin-top: 10px; display: block; border: 1px solid #ebe4db; }
    .images { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; margin-top: 10px; }
    .images img { margin-top: 0; width: 100%; height: auto; }
    .checklist { list-style: none; padding: 0; margin: 10px 0 0; }
    .checklist li { font-size: 14.5px; margin: 4px 0; }
    .checklist li.done { color: #9a9087; text-decoration: line-through; }
    .links { margin-top: 10px; display: flex; flex-direction: column; gap: 6px; }
    .link-item { color: #557468; font-size: 13.5px; text-decoration: underline; }
    @media print { body { background: #fff; padding: 0; } .card { border-color: #ddd; } }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>DearDiary 图文归档</h1>
      <div class="sub">导出时间：${escHtml(exportDate)} · ${diaries.length} 篇长篇日记 · ${entries.length} 条树洞记录</div>
    </header>
    ${diariesHtml}
    ${entriesHtml}
  </div>
</body>
</html>`;
}
