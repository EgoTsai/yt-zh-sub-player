/**
 * subtitle-io.js — YouTube URL Parsing, Subtitle Parser/Serializer (.SRT/.VTT/.ASS/.JSON),
 * and IndexedDB Local Subtitle Cache (yt_sub_vault_v1).
 */

export function parseYouTubeVideoId(rawInput) {
  const str = String(rawInput || '').trim();
  if (!str) return null;
  if (/^[a-zA-Z0-9_-]{11}$/.test(str)) return str;

  try {
    const normalized = /^https?:\/\//i.test(str) ? str : `https://${str}`;
    const u = new URL(normalized);
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();

    if (host === 'youtu.be') {
      const id = u.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
      const v = u.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;

      const segs = u.pathname.split('/').filter(Boolean);
      if (segs.length >= 2 && ['shorts', 'embed', 'live', 'v'].includes(segs[0])) {
        const id = segs[1];
        if (id && /^[a-zA-Z0-9_-]{11}$/.test(id)) return id;
      }
    }
  } catch {
    // Fallback regex
  }

  const m = str.match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

export function buildMediaKey(videoId, targetLang = 'zh-TW') {
  return `yt_${String(videoId || '').trim()}_${targetLang === 'zh-CN' ? 'zh-CN' : 'zh-TW'}`;
}

/**
 * Fast $0 heuristic to detect native Chinese YouTube videos from oEmbed title/author
 * before calling Gemini API. Distinguishes Chinese from Japanese (Kana) and Korean (Hangul),
 * and respects explicit foreign-language cues like "生肉" or "無字幕".
 */
export function isLikelyNativeChineseVideo(title = '', author = '') {
  const t = String(title || '').trim();
  const a = String(author || '').trim();
  if (!t) return false;

  // Japanese Kana or Korean Hangul -> definitely NOT native Chinese
  if (/[\u3040-\u30FF\uAC00-\uD7AF]/.test(t) || /[\u3040-\u30FF\uAC00-\uD7AF]/.test(a)) {
    return false;
  }

  // Explicit cues that the video is raw foreign audio needing translation
  if (/生肉|無字幕|無中字|求翻譯|英文字幕|純英文|\braw\b|\bno\s*sub/i.test(t)) {
    return false;
  }

  const hanMatches = t.match(/[\u4E00-\u9FFF]/g) || [];
  const hanCount = hanMatches.length;
  if (hanCount < 4) return false;

  // Ignore pure "(中文譯名)" suffix appended after a long English title
  const cleanedNoParen = t.replace(/[（(][^）)]*[）)]/g, ' ').trim();
  const coreHan = (cleanedNoParen.match(/[\u4E00-\u9FFF]/g) || []).length;
  if (coreHan < 4) return false;

  const latinWords = (cleanedNoParen.match(/[A-Za-z]{2,}/g) || []).length;
  const nonSpaceLen = cleanedNoParen.replace(/\s+/g, '').length || 1;
  const hanRatio = coreHan / nonSpaceLen;

  return coreHan >= 6 || hanRatio >= 0.25 || coreHan >= latinWords * 2;
}

export function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function formatSrtTimestamp(sec) {
  const msTotal = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const h = Math.floor(msTotal / 3600000);
  const m = Math.floor((msTotal % 3600000) / 60000);
  const s = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function parseSubtitleTimestamp(raw) {
  const str = String(raw || '').trim().replace(',', '.');
  if (!str) return NaN;
  const parts = str.split(':').map((p) => parseFloat(p));
  if (parts.some((n) => Number.isNaN(n))) return NaN;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 1) return parts[0];
  return NaN;
}

function stripMarkup(text) {
  return String(text || '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\\N|\\n/g, '\n')
    .replace(/\u200B/g, '')
    .trim();
}

function looksChineseHeavy(str) {
  const s = String(str || '');
  if (!s) return false;
  const han = (s.match(/[\u4E00-\u9FFF]/g) || []).length;
  const kana = (s.match(/[\u3040-\u30FF]/g) || []).length;
  const hangul = (s.match(/[\uAC00-\uD7AF]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  return han > 0 && kana === 0 && hangul === 0 && han >= latin;
}

function splitBilingualLines(lines) {
  const cleaned = lines.map((l) => stripMarkup(l)).filter((l) => l.length > 0);
  if (cleaned.length === 0) return { translation: '', original: '' };
  if (cleaned.length === 1) return { translation: cleaned[0], original: '' };
  if (cleaned.length === 2) {
    const [a, b] = cleaned;
    if (looksChineseHeavy(a) && !looksChineseHeavy(b)) return { translation: a, original: b };
    if (!looksChineseHeavy(a) && looksChineseHeavy(b)) return { translation: b, original: a };
    return { translation: a, original: b };
  }
  if (looksChineseHeavy(cleaned[0]) && !looksChineseHeavy(cleaned[cleaned.length - 1])) {
    const zh = [];
    const orig = [];
    for (const l of cleaned) {
      if (orig.length === 0 && looksChineseHeavy(l)) zh.push(l);
      else orig.push(l);
    }
    return { translation: zh.join(' '), original: orig.join(' ') };
  }
  return { translation: cleaned.join('\n'), original: '' };
}

export function parseAssSubtitles(text) {
  const cues = [];
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let formatCols = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Format:/i.test(line)) {
      formatCols = line.slice(7).split(',').map((c) => c.trim().toLowerCase());
      continue;
    }
    if (!/^Dialogue:/i.test(line)) continue;
    const body = line.slice(9).trim();
    const cols = formatCols || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
    const parts = [];
    let cursor = 0;
    for (let i = 0; i < cols.length - 1; i++) {
      const comma = body.indexOf(',', cursor);
      if (comma === -1) break;
      parts.push(body.slice(cursor, comma).trim());
      cursor = comma + 1;
    }
    parts.push(body.slice(cursor));

    const start = parseSubtitleTimestamp(parts[cols.indexOf('start')]);
    const end = parseSubtitleTimestamp(parts[cols.indexOf('end')]);
    const rawText = stripMarkup(parts[cols.indexOf('text')] || '');
    if (Number.isNaN(start) || Number.isNaN(end) || !rawText) continue;

    const { translation, original } = splitBilingualLines(rawText.split('\n'));
    if (!translation && !original) continue;
    cues.push({
      start: Number(Math.max(0, start).toFixed(2)),
      end: Number(Math.max(start + 0.4, end).toFixed(2)),
      translation: translation || original,
      original,
    });
  }
  cues.sort((a, b) => a.start - b.start);
  return cues;
}

export function parseSrtOrVttSubtitles(text) {
  const normalized = String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r+\n/g, '\n')
    .replace(/\r/g, '\n');

  const blocks = normalized.split(/\n{2,}/);
  const cues = [];
  const timeRe = /^(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*-->\s*(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}/;

  for (const block of blocks) {
    const rawLines = block.split('\n').map((l) => l.trimEnd());
    const timeLineIdx = rawLines.findIndex((l) => timeRe.test(l.trim()));
    if (timeLineIdx === -1) continue;

    const arrowParts = rawLines[timeLineIdx].trim().split('-->');
    if (arrowParts.length < 2) continue;

    const start = parseSubtitleTimestamp(arrowParts[0].trim());
    const end = parseSubtitleTimestamp(arrowParts[1].trim().split(/\s+/)[0]);
    if (Number.isNaN(start) || Number.isNaN(end)) continue;

    const textLines = rawLines.slice(timeLineIdx + 1).filter((l) => l.trim().length > 0);
    if (textLines.length === 0) continue;

    const { translation, original } = splitBilingualLines(textLines);
    if (!translation && !original) continue;

    cues.push({
      start: Number(Math.max(0, start).toFixed(2)),
      end: Number(Math.max(start + 0.4, end).toFixed(2)),
      translation: translation || original,
      original,
    });
  }

  cues.sort((a, b) => a.start - b.start);
  return cues;
}

export function parseSubtitleFile(rawText, fileName = '') {
  const str = String(rawText || '').trim();
  if (!str) return [];
  const lower = String(fileName || '').toLowerCase();

  if (lower.endsWith('.json') || (str.startsWith('{') && str.endsWith('}'))) {
    try {
      const parsed = JSON.parse(str);
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.cues) ? parsed.cues : [];
      const cues = arr
        .filter((c) => c && Number.isFinite(Number(c.start)) && (c.translation || c.original))
        .map((c) => ({
          start: Number(Math.max(0, Number(c.start)).toFixed(2)),
          end: Number(Math.max(Number(c.start) + 0.4, Number(c.end) || Number(c.start) + 2.5).toFixed(2)),
          translation: String(c.translation || c.original || '').trim(),
          original: String(c.original || '').trim(),
        }));
      cues.sort((a, b) => a.start - b.start);
      return cues;
    } catch {
      // fall through
    }
  }

  if (lower.endsWith('.ass') || lower.endsWith('.ssa') || /^\[Script Info\]/im.test(str) || /^Dialogue:/im.test(str)) {
    const assCues = parseAssSubtitles(str);
    if (assCues.length > 0) return assCues;
  }
  return parseSrtOrVttSubtitles(str);
}

export function serializeCuesToSrt(cues, { includeOriginal = true } = {}) {
  if (!Array.isArray(cues) || cues.length === 0) return '';
  const sorted = cues.slice().sort((a, b) => a.start - b.start);
  const lines = [];
  sorted.forEach((c, idx) => {
    lines.push(String(idx + 1));
    lines.push(`${formatSrtTimestamp(c.start)} --> ${formatSrtTimestamp(c.end)}`);
    lines.push(String(c.translation || c.original || '').trim());
    if (includeOriginal && c.original && c.original.trim() && c.original.trim() !== String(c.translation || '').trim()) {
      lines.push(c.original.trim());
    }
    lines.push('');
  });
  return lines.join('\r\n');
}

// ============================================================================
// IndexedDB Unlimited Local Cache (Dedicated to YouTube Bilingual Player)
// ============================================================================

const IDB_NAME = 'yt_zh_sub_vault_v1';
const IDB_STORE = 'subtitles';
let dbPromise = null;

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'mediaKey' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function idbSaveSubtitle(record) {
  if (!record || !record.mediaKey) return false;
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put({ ...record, updatedAt: Date.now() });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function idbGetSubtitle(mediaKey) {
  if (!mediaKey) return null;
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(mediaKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function idbDeleteSubtitle(mediaKey) {
  if (!mediaKey) return false;
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(mediaKey);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function idbGetAllSubtitles() {
  const db = await openDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}
