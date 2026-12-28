/**
 * yt-cloud.js — Two-Tier Cloud Subtitle Cache for YouTube
 *
 * Tier A: Built-in Static Cloud Library (`./subtitles/index.json` + `./subtitles/<id>.srt`)
 *         Zero-setup, instant playback on any phone/tablet/PC without API keys.
 * Tier B: Dedicated Google Drive Cloud Vault (`我的雲端硬碟 > AIs > YouTube雙語字幕庫`)
 *         via personal Google Apps Script (`YouTubeSubVault.gs`), completely isolated
 *         from other private folders. Automatically saves translated SRTs so no video
 *         is ever translated twice across devices.
 */

import { buildMediaKey, parseSubtitleFile, serializeCuesToSrt } from './subtitle-io.js?v=1.3.0';

function cleanEndpoint(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export function isCloudConfigured(settings) {
  const url = cleanEndpoint(settings?.cloudSyncUrl);
  const token = String(settings?.cloudSyncToken || '').trim();
  return Boolean(url && /^https:\/\/script\.google\.com\/macros\/s\//i.test(url) && token);
}

// ============================================================================
// Tier A: Built-in Static Cloud Subtitle Library (GitHub Pages CDN)
// ============================================================================

export async function fetchStaticLibraryIndex() {
  try {
    const resp = await fetch(`./subtitles/index.json?cb=${Math.floor(Date.now() / 60000)}`, {
      cache: 'no-cache',
    });
    if (!resp.ok) return [];
    const data = await resp.json();
    return Array.isArray(data?.items) ? data.items : [];
  } catch {
    return [];
  }
}

export async function fetchStaticSubtitle(videoId, targetLang = 'zh-TW') {
  if (!videoId) return { found: false };
  const index = await fetchStaticLibraryIndex();
  const entry = index.find(
    (it) => it && it.videoId === videoId && (!it.targetLang || it.targetLang === targetLang)
  );
  if (!entry) return { found: false };
  const fileName = entry.srtFile || entry.file || `${videoId}.srt`;
  const filePath = `./subtitles/${fileName}`;

  try {
    const resp = await fetch(`${filePath}?cb=${Math.floor(Date.now() / 60000)}`, {
      cache: 'no-cache',
    });
    if (!resp.ok) return { found: false };
    const srtText = await resp.text();
    const cues = parseSubtitleFile(srtText, filePath);
    if (!cues.length) return { found: false };
    return {
      found: true,
      source: 'static-cloud',
      meta: entry || {
        mediaKey: buildMediaKey(videoId, targetLang),
        videoId,
        title: videoId,
        targetLang,
        cueCount: cues.length,
        complete: true,
      },
      cues,
      srtText,
    };
  } catch {
    return { found: false };
  }
}

// ============================================================================
// Tier B: Dedicated Google Drive Cloud Vault (YouTubeSubVault.gs)
// ============================================================================

async function callCloudGet(settings, params, { timeoutMs = 12000 } = {}) {
  const endpoint = cleanEndpoint(settings?.cloudSyncUrl);
  const token = String(settings?.cloudSyncToken || '').trim();
  if (!endpoint || !token) throw new Error('尚未設定 Google Drive 雲端字幕庫端點與密鑰');

  const qs = new URLSearchParams({ ...params, token });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${endpoint}?${qs.toString()}`, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('雲端端點回應格式錯誤（請確認 Apps Script 已部署為「所有人」可存取）');
    }
    if (!resp.ok || json.ok === false) throw new Error(json.error || `HTTP ${resp.status}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function callCloudPost(settings, body, { timeoutMs = 30000 } = {}) {
  const endpoint = cleanEndpoint(settings?.cloudSyncUrl);
  const token = String(settings?.cloudSyncToken || '').trim();
  if (!endpoint || !token) throw new Error('尚未設定 Google Drive 雲端字幕庫端點與密鑰');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify({ ...body, token }),
      signal: controller.signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('雲端寫入回應格式錯誤（請確認 Apps Script 部署權限與網址）');
    }
    if (!resp.ok || json.ok === false) throw new Error(json.error || `HTTP ${resp.status}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function testCloudVaultConnection(settings) {
  try {
    const res = await callCloudGet(settings, { action: 'ping' }, { timeoutMs: 12000 });
    return {
      ok: true,
      folderName: res.folderName || 'YouTube雙語字幕庫',
      folderUrl: res.folderUrl || '',
      count: Number(res.count) || 0,
      message: `連線成功！「${res.folderName || 'YouTube雙語字幕庫'}」目前共有 ${Number(res.count) || 0} 份 YouTube 字幕`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err.name === 'AbortError' ? '雲端連線逾時，請稍後再試' : err.message || '連線失敗',
    };
  }
}

export async function matchCloudSubtitle(settings, { videoId, targetLang = 'zh-TW' }) {
  if (!isCloudConfigured(settings) || !videoId) return { found: false };
  const mediaKey = buildMediaKey(videoId, targetLang);
  const res = await callCloudGet(settings, { action: 'match', mediaKey, videoId, targetLang });
  if (!res.found) return { found: false };

  const cues = parseSubtitleFile(res.srtText || '', res.meta?.srtFileName || 'cloud.srt');
  return {
    found: cues.length > 0,
    source: 'drive-cloud',
    meta: res.meta || {},
    cues,
    srtText: res.srtText || '',
    complete: Boolean(res.meta?.complete),
    doneIndices: Array.isArray(res.meta?.doneIndices) ? res.meta.doneIndices : [],
    chunkSec: Number(res.meta?.chunkSec) || 0,
    syncOffset: Number(res.meta?.syncOffset) || 0,
    folderUrl: res.folderUrl || '',
  };
}

export async function saveCloudSubtitle(settings, payload, { retries = 2 } = {}) {
  if (!isCloudConfigured(settings)) return { ok: false, skipped: true };
  const srtText =
    typeof payload.srtText === 'string' && payload.srtText.trim()
      ? payload.srtText
      : serializeCuesToSrt(payload.cues || [], { includeOriginal: true });
  if (!srtText || !payload.videoId) return { ok: false, skipped: true };

  const body = {
    action: 'save',
    mediaKey: payload.mediaKey || buildMediaKey(payload.videoId, payload.targetLang),
    videoId: payload.videoId,
    title: payload.title || payload.videoId,
    author: payload.author || '',
    duration: Math.round(Number(payload.duration) || 0),
    targetLang: payload.targetLang || 'zh-TW',
    detectedLang: payload.detectedLang || '',
    cueCount: Array.isArray(payload.cues) ? payload.cues.length : Number(payload.cueCount) || 0,
    complete: Boolean(payload.complete),
    chunkSec: Number(payload.chunkSec) || 0,
    doneIndices: Array.isArray(payload.doneIndices) ? payload.doneIndices : [],
    syncOffset: Number(payload.syncOffset) || 0,
    source: payload.source || 'gemini-yt',
    srtText,
  };

  let lastErr = null;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      return await callCloudPost(settings, body);
    } catch (err) {
      lastErr = err;
      if (/密鑰|權限|401|403/i.test(String(err?.message || '')) || attempt > retries) throw err;
      await new Promise((r) => setTimeout(r, 1200 * attempt));
    }
  }
  throw lastErr || new Error('雲端上傳失敗');
}

export async function listCloudSubtitles(settings) {
  if (!isCloudConfigured(settings)) return { items: [], folderUrl: '' };
  const res = await callCloudGet(settings, { action: 'list' });
  return {
    items: Array.isArray(res.items) ? res.items : [],
    folderName: res.folderName || 'YouTube雙語字幕庫',
    folderUrl: res.folderUrl || '',
  };
}

export async function deleteCloudSubtitle(settings, mediaKey) {
  if (!isCloudConfigured(settings)) throw new Error('尚未設定雲端字幕庫');
  return callCloudPost(settings, { action: 'delete', mediaKey });
}

export function generateRandomCloudToken() {
  const bytes = new Uint8Array(18);
  if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return 'ytsub_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function encodeDeviceSyncHash(settings, { includeApiKey = false } = {}) {
  const payload = {
    u: cleanEndpoint(settings?.cloudSyncUrl),
    t: String(settings?.cloudSyncToken || '').trim(),
    m: String(settings?.model || 'gemini-3.5-flash-lite'),
  };
  if (includeApiKey && settings?.apiKey) payload.k = String(settings.apiKey).trim();
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeDeviceSyncHash(hashToken) {
  try {
    const pad = hashToken.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const obj = JSON.parse(new TextDecoder().decode(bytes));
    if (!obj || typeof obj !== 'object') return null;
    return {
      cloudSyncUrl: typeof obj.u === 'string' ? obj.u : '',
      cloudSyncToken: typeof obj.t === 'string' ? obj.t : '',
      model: typeof obj.m === 'string' ? obj.m : '',
      apiKey: typeof obj.k === 'string' ? obj.k : '',
    };
  } catch {
    return null;
  }
}

export function buildGasVaultScriptTemplate(tokenPlaceholder = '請改成你的專屬密鑰') {
  return `/**
 * YouTubeSubVault.gs — YouTube 雙語字幕專屬 Google Drive 雲端字幕庫 (v1.0)
 * 儲存路徑：我的雲端硬碟 > AIs > YouTube雙語字幕庫（完全獨立，不混用其他字幕庫）
 *
 * 部署步驟（設定一次、手機平板電腦永久免登入）：
 * 1. 前往 https://script.google.com/home -> 點「新專案」
 * 2. 貼上全部程式碼並按 Ctrl+S 儲存
 * 3. 右上角「部署」->「新增部署作業」-> 類型選「網頁應用程式」
 *    - 執行身分：「我」
 *    - 誰可以存取：「所有人」
 * 4. 授權完成後，將「網頁應用程式網址 (.../exec)」貼回本網站設定即可！
 */

const PARENT_AIS_FOLDER_ID = '1fB8QoQC3W7ux4lAdXpdmINdXuNIE3G7a';
const VAULT_FOLDER_NAME = 'YouTube雙語字幕庫';
const INDEX_FILE_NAME = '_yt_subtitle_index.json';
const SECRET_TOKEN = '${tokenPlaceholder}';

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function verifyToken(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('YT_VAULT_TOKEN') || SECRET_TOKEN;
  return Boolean(expected && token && String(token).trim() === String(expected).trim());
}

function getVaultFolder() {
  let parent = null;
  try { parent = DriveApp.getFolderById(PARENT_AIS_FOLDER_ID); } catch (e) { parent = DriveApp.getRootFolder(); }
  const it = parent.getFoldersByName(VAULT_FOLDER_NAME);
  if (it.hasNext()) return it.next();
  return parent.createFolder(VAULT_FOLDER_NAME);
}

function readIndex(folder) {
  const it = folder.getFilesByName(INDEX_FILE_NAME);
  if (!it.hasNext()) return { version: 1, items: {} };
  try {
    const parsed = JSON.parse(it.next().getBlob().getDataAsString('UTF-8'));
    if (parsed && typeof parsed.items === 'object') return parsed;
  } catch (e) {}
  return { version: 1, items: {} };
}

function writeIndex(folder, indexObj) {
  const content = JSON.stringify(indexObj, null, 2);
  const it = folder.getFilesByName(INDEX_FILE_NAME);
  if (it.hasNext()) it.next().setContent(content);
  else folder.createFile(INDEX_FILE_NAME, content, MimeType.PLAIN_TEXT);
}

function sanitizeName(name) {
  return String(name || 'youtube').replace(/[\\\\/:*?"<>|\\r\\n]+/g, '_').replace(/\\s+/g, ' ').trim().slice(0, 70) || 'youtube';
}

function findEntry(items, params) {
  const mediaKey = String(params.mediaKey || '').trim();
  const videoId = String(params.videoId || '').trim();
  const targetLang = String(params.targetLang || 'zh-TW').trim();
  if (mediaKey && items[mediaKey]) return items[mediaKey];
  if (videoId) {
    const direct = items['yt_' + videoId + '_' + targetLang];
    if (direct) return direct;
    const keys = Object.keys(items);
    for (var i = 0; i < keys.length; i++) {
      var entry = items[keys[i]];
      if (entry && entry.videoId === videoId && (!targetLang || entry.targetLang === targetLang)) return entry;
    }
  }
  return null;
}

function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    if (!verifyToken(p.token)) return jsonOut({ ok: false, error: '密鑰驗證失敗（token 不符）' });
    const action = String(p.action || 'ping');
    const folder = getVaultFolder();
    const index = readIndex(folder);
    const items = index.items || {};
    if (action === 'ping') {
      return jsonOut({ ok: true, folderName: folder.getName(), folderId: folder.getId(), folderUrl: folder.getUrl(), count: Object.keys(items).length });
    }
    if (action === 'list') {
      const list = Object.keys(items).map(function (k) { return items[k]; }).sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
      return jsonOut({ ok: true, folderName: folder.getName(), folderUrl: folder.getUrl(), items: list });
    }
    if (action === 'match' || action === 'get') {
      const entry = action === 'get' ? items[String(p.mediaKey || '')] : findEntry(items, p);
      if (!entry || !entry.fileId) return jsonOut({ ok: true, found: false, folderUrl: folder.getUrl() });
      try {
        const file = DriveApp.getFileById(entry.fileId);
        if (file.isTrashed()) return jsonOut({ ok: true, found: false, folderUrl: folder.getUrl() });
        return jsonOut({ ok: true, found: true, meta: entry, srtText: file.getBlob().getDataAsString('UTF-8'), folderUrl: folder.getUrl() });
      } catch (err) {
        return jsonOut({ ok: true, found: false, folderUrl: folder.getUrl() });
      }
    }
    return jsonOut({ ok: false, error: '不支援的操作：' + action });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    const data = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!verifyToken(data.token)) return jsonOut({ ok: false, error: '密鑰驗證失敗（token 不符）' });
    const action = String(data.action || 'save');
    const folder = getVaultFolder();
    const index = readIndex(folder);
    if (!index.items) index.items = {};
    if (action === 'save') {
      const videoId = String(data.videoId || '').trim();
      const targetLang = String(data.targetLang || 'zh-TW').trim();
      const mediaKey = String(data.mediaKey || ('yt_' + videoId + '_' + targetLang)).trim();
      const srtText = String(data.srtText || '');
      if (!videoId || !srtText) return jsonOut({ ok: false, error: '缺少 videoId 或字幕內容' });
      const existing = index.items[mediaKey];
      const srtFileName = sanitizeName(data.title || videoId) + '_' + videoId + '_' + sanitizeName(targetLang) + '.srt';
      let file = null;
      if (existing && existing.fileId) {
        try {
          const prev = DriveApp.getFileById(existing.fileId);
          if (!prev.isTrashed()) { prev.setContent('\\uFEFF' + srtText); if (prev.getName() !== srtFileName) prev.setName(srtFileName); file = prev; }
        } catch (err) {}
      }
      if (!file) file = folder.createFile(srtFileName, '\\uFEFF' + srtText, MimeType.PLAIN_TEXT);
      const meta = {
        mediaKey: mediaKey, videoId: videoId, title: String(data.title || videoId), author: String(data.author || ''),
        duration: Number(data.duration) || 0, targetLang: targetLang, detectedLang: String(data.detectedLang || ''),
        cueCount: Number(data.cueCount) || 0, complete: Boolean(data.complete), chunkSec: Number(data.chunkSec) || 0,
        doneIndices: Array.isArray(data.doneIndices) ? data.doneIndices : [], syncOffset: Number(data.syncOffset) || 0,
        source: String(data.source || 'gemini-yt'), srtFileName: srtFileName, fileId: file.getId(), fileUrl: file.getUrl(), updatedAt: Date.now(),
      };
      index.items[mediaKey] = meta;
      writeIndex(folder, index);
      return jsonOut({ ok: true, meta: meta, folderUrl: folder.getUrl() });
    }
    if (action === 'delete') {
      const mediaKey = String(data.mediaKey || '').trim();
      const existing = index.items[mediaKey];
      if (existing && existing.fileId) { try { DriveApp.getFileById(existing.fileId).setTrashed(true); } catch (err) {} }
      delete index.items[mediaKey];
      writeIndex(folder, index);
      return jsonOut({ ok: true, deleted: mediaKey });
    }
    return jsonOut({ ok: false, error: '不支援的 POST 操作：' + action });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}
`;
}
