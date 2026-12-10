// End-to-end encrypted cloud sync (AES-256-GCM + conflict-free multi-device merge)
// Passphrase never leaves the browser; the server only stores ciphertext blobs.

const enc = new TextEncoder();
const dec = new TextDecoder();

function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(str));
  return bytesToHex(new Uint8Array(buf));
}

export async function deriveSyncCredentials(passphrase) {
  const clean = String(passphrase || '').trim();
  if (clean.length < 6) {
    throw new Error('同步口令至少需要 6 个字符');
  }
  if (!crypto?.subtle) {
    throw new Error('当前浏览器环境不支持加密同步（需要 HTTPS）');
  }

  const vaultId = await sha256Hex(`deardiary-sync-vault-v1:${clean}`);
  const authToken = await sha256Hex(`deardiary-sync-auth-v1:${clean}`);

  const baseKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(clean),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  const aesKey = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: enc.encode(`deardiary-sync-aes-v1:${vaultId}`),
      iterations: 100000,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  return { vaultId, authToken, aesKey };
}

export async function encryptPayload(payloadObj, aesKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = enc.encode(JSON.stringify(payloadObj));
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plaintext);
  return {
    v: 1,
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(cipherBuf)),
    updatedAt: new Date().toISOString(),
  };
}

export async function decryptPayload(envelope, aesKey) {
  if (!envelope || envelope.v !== 1 || !envelope.iv || !envelope.data) {
    throw new Error('云端数据格式无效');
  }
  try {
    const iv = base64ToBytes(envelope.iv);
    const cipherBytes = base64ToBytes(envelope.data);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, cipherBytes);
    return JSON.parse(dec.decode(plainBuf));
  } catch {
    throw new Error('解密失败，请确认同步口令是否一致');
  }
}

function toTs(iso) {
  const t = iso ? new Date(iso).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

function pruneDeletedIds(map = {}) {
  const cutoff = Date.now() - 90 * 86400000;
  const out = {};
  for (const [id, iso] of Object.entries(map || {})) {
    const ts = toTs(iso);
    if (ts > cutoff) out[id] = iso;
  }
  return out;
}

function mergeDeletedIds(a = {}, b = {}) {
  const merged = { ...(a || {}) };
  for (const [id, iso] of Object.entries(b || {})) {
    if (!merged[id] || toTs(iso) > toTs(merged[id])) {
      merged[id] = iso;
    }
  }
  return pruneDeletedIds(merged);
}

function mergeCollection(localList = [], remoteList = [], deletedIds = {}, getVersionTs, sortFn) {
  const map = new Map();

  for (const item of [...localList, ...remoteList]) {
    if (!item || !item.id) continue;
    const itemTs = getVersionTs(item);
    const delTs = toTs(deletedIds[item.id]);
    if (delTs && delTs >= itemTs) continue;

    const existing = map.get(item.id);
    if (!existing) {
      map.set(item.id, item);
      continue;
    }

    const existingTs = getVersionTs(existing);
    if (itemTs > existingTs) {
      map.set(item.id, item);
    } else if (itemTs === existingTs && !existing.aiMeta && item.aiMeta) {
      map.set(item.id, item);
    }
  }

  return Array.from(map.values()).sort(sortFn);
}

export function mergeSyncData(local, remote) {
  if (!remote || typeof remote !== 'object') {
    return {
      entries: local.entries || [],
      diaries: local.diaries || [],
      todos: local.todos || [],
      chatHistory: local.chatHistory || [],
      deletedIds: pruneDeletedIds(local.deletedIds || {}),
      settings: local.settings || {},
    };
  }

  const deletedIds = mergeDeletedIds(local.deletedIds, remote.deletedIds);

  const entries = mergeCollection(
    local.entries,
    remote.entries,
    deletedIds,
    (e) => Math.max(toTs(e.editedAt), toTs(e.createdAt)),
    (a, b) => toTs(b.createdAt) - toTs(a.createdAt)
  );

  const diaries = mergeCollection(
    local.diaries,
    remote.diaries,
    deletedIds,
    (d) => Math.max(toTs(d.updatedAt), toTs(d.editedAt), toTs(d.createdAt)),
    (a, b) => toTs(b.createdAt || b.date) - toTs(a.createdAt || a.date)
  );

  const todos = mergeCollection(
    local.todos,
    remote.todos,
    deletedIds,
    (t) => Math.max(toTs(t.updatedAt), toTs(t.createdAt)),
    (a, b) => toTs(b.createdAt) - toTs(a.createdAt)
  );

  const chatMap = new Map();
  for (const m of [...(local.chatHistory || []), ...(remote.chatHistory || [])]) {
    if (!m || !m.id || m.id === 'tmp-a') continue;
    if (!chatMap.has(m.id)) chatMap.set(m.id, m);
  }
  const chatHistory = Array.from(chatMap.values())
    .sort((a, b) => toTs(a.createdAt) - toTs(b.createdAt))
    .slice(-80);

  // Keep local UI preferences (theme, lastBackupAt, lockHash, syncPassphrase) local;
  // gently adopt companionName/silentOrganize if present.
  const settings = {
    ...(local.settings || {}),
    companionName: local.settings?.companionName || remote.settings?.companionName || '留白',
  };

  return {
    entries,
    diaries,
    todos,
    chatHistory,
    deletedIds,
    settings,
  };
}
