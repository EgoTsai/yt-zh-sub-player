/**
 * app.js — YT 雙語影院 (YouTube Synchronized Bilingual Subtitle Player)
 *
 * Key architecture:
 * 1. Official YouTube IFrame Player API + 60fps drift-corrected hybrid clock
 *    for rock-solid audio-video-subtitle sync across mobile, tablet, and desktop.
 * 2. 4-tier zero-retranslate cache:
 *    IndexedDB -> Static GitHub CDN (`./subtitles/`) -> Dedicated Google Drive
 *    (`YouTube雙語字幕庫`) -> On-demand Gemini API direct YouTube URL translation
 *    (with automatic upload to Drive when finished).
 * 3. Per-video sync offset (`±0.2s`), click-to-seek transcript, bilingual toggle,
 *    and 1-click `#cfg=...` device sharing.
 */

import {
  buildMediaKey,
  formatClock,
  idbDeleteSubtitle,
  idbGetAllSubtitles,
  idbGetSubtitle,
  idbSaveSubtitle,
  isLikelyNativeChineseVideo,
  parseSubtitleFile,
  parseYouTubeVideoId,
  serializeCuesToSrt,
} from './subtitle-io.js?v=1.3.0';

import {
  buildGasVaultScriptTemplate,
  decodeDeviceSyncHash,
  deleteCloudSubtitle,
  encodeDeviceSyncHash,
  fetchStaticLibraryIndex,
  fetchStaticSubtitle,
  generateRandomCloudToken,
  isCloudConfigured,
  listCloudSubtitles,
  matchCloudSubtitle,
  saveCloudSubtitle,
  testCloudVaultConnection,
} from './yt-cloud.js?v=1.3.0';

import {
  testGeminiApiKey,
  translateYouTubeSegment,
  USD_TO_TWD,
} from './yt-gemini.js?v=1.3.0';

const SETTINGS_KEY = 'yt_zh_player_settings_v1';
const OFFSET_KEY_PREFIX = 'yt_zh_offset_';
const CHUNK_SEC = 90;
const CONCURRENCY = 2;

const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'gemini-3.5-flash-lite',
  targetLang: 'zh-TW',
  glossary: '',
  cloudSyncUrl: '',
  cloudSyncToken: '',
  tvBridgeUrl: 'http://localhost:8765',
  showOriginal: true,
  subScale: 1,
  transcriptOpen: true,
};

// ============================================================================
// App State
// ============================================================================

const state = {
  settings: loadSettings(),
  ytReady: false,
  player: null,
  pendingVideoId: null,

  videoId: '',
  title: '',
  author: '',
  duration: 0,
  cues: [],
  subtitleSource: '',
  detectedLang: '',
  complete: false,
  doneIndices: new Set(),

  // Precision sync clock
  syncOffset: 0,
  anchorYtTime: 0,
  anchorPerfMs: 0,
  lastRawYtTime: -1,
  playbackRate: 1,
  isPlaying: false,
  activeCueIdx: -1,
  rafId: null,
  isNativeChinese: false,

  // 4K Google TV Projection Mode
  tvMode: false,
  tvHudIdleTimer: null,
  initialStartSec: 0,
  initialAutoplay: false,

  // Transcript scroll management
  userScrolledTranscriptUntil: 0,
  searchQuery: '',

  // Active translation job
  translating: false,
  abortController: null,
  sessionCostUsd: 0,

  // Cached libraries
  staticItems: [],
  driveItems: [],
  localItems: [],
  modalLibTab: 'all',
};

// ============================================================================
// DOM References
// ============================================================================

const $ = (id) => document.getElementById(id);
const els = {
  brandHomeBtn: $('brandHomeBtn'),
  urlForm: $('urlForm'),
  ytUrlInput: $('ytUrlInput'),
  openTvCastBtn: $('openTvCastBtn'),
  toolTvCastBtn: $('toolTvCastBtn'),
  openLibraryBtn: $('openLibraryBtn'),
  cloudReadyDot: $('cloudReadyDot'),
  toggleTranscriptBtn: $('toggleTranscriptBtn'),
  openSettingsBtn: $('openSettingsBtn'),
  emptyStage: $('emptyStage'),
  embedNotice: $('embedNotice'),
  embedNoticeText: $('embedNoticeText'),
  openYtOriginalBtn: $('openYtOriginalBtn'),
  tvHud: $('tvHud'),
  tvHudTitle: $('tvHudTitle'),
  tvSyncMinusBtn: $('tvSyncMinusBtn'),
  tvSyncPlusBtn: $('tvSyncPlusBtn'),
  tvFontDownBtn: $('tvFontDownBtn'),
  tvFontUpBtn: $('tvFontUpBtn'),
  tvBilingualBtn: $('tvBilingualBtn'),
  tvFullscreenBtn: $('tvFullscreenBtn'),
  exitTvModeBtn: $('exitTvModeBtn'),
  tvCastModal: $('tvCastModal'),
  enterTvTheaterBtn: $('enterTvTheaterBtn'),
  copyTvUrlBtn: $('copyTvUrlBtn'),
  tvBridgeUrlInput: $('tvBridgeUrlInput'),
  checkTvBridgeBtn: $('checkTvBridgeBtn'),
  tvBridgeStatus: $('tvBridgeStatus'),
  pushToGoogleTvBtn: $('pushToGoogleTvBtn'),
  subZh: $('subZh'),
  subOrig: $('subOrig'),
  videoTitle: $('videoTitle'),
  subSourcePill: $('subSourcePill'),
  progressPill: $('progressPill'),
  clockPill: $('clockPill'),
  translateBtn: $('translateBtn'),
  stopTranslateBtn: $('stopTranslateBtn'),
  syncMinusBtn: $('syncMinusBtn'),
  syncResetBtn: $('syncResetBtn'),
  syncPlusBtn: $('syncPlusBtn'),
  toggleBilingualBtn: $('toggleBilingualBtn'),
  fontDownBtn: $('fontDownBtn'),
  fontUpBtn: $('fontUpBtn'),
  importSrtInput: $('importSrtInput'),
  exportSrtBtn: $('exportSrtBtn'),
  saveCloudBtn: $('saveCloudBtn'),
  progressWrap: $('progressWrap'),
  progressFill: $('progressFill'),
  progressNote: $('progressNote'),
  quickLibraryCards: $('quickLibraryCards'),
  libraryCountHint: $('libraryCountHint'),
  transcriptPanel: $('transcriptPanel'),
  closeTranscriptBtn: $('closeTranscriptBtn'),
  cueCountBadge: $('cueCountBadge'),
  transcriptSearch: $('transcriptSearch'),
  transcriptList: $('transcriptList'),
  libraryModal: $('libraryModal'),
  modalLibraryList: $('modalLibraryList'),
  refreshLibraryBtn: $('refreshLibraryBtn'),
  settingsModal: $('settingsModal'),
  apiKeyInput: $('apiKeyInput'),
  testApiKeyBtn: $('testApiKeyBtn'),
  apiKeyStatus: $('apiKeyStatus'),
  modelSelect: $('modelSelect'),
  targetLangSelect: $('targetLangSelect'),
  glossaryInput: $('glossaryInput'),
  cloudUrlInput: $('cloudUrlInput'),
  cloudTokenInput: $('cloudTokenInput'),
  genTokenBtn: $('genTokenBtn'),
  testCloudBtn: $('testCloudBtn'),
  cloudStatus: $('cloudStatus'),
  copyGasCodeBtn: $('copyGasCodeBtn'),
  copyShareLinkBtn: $('copyShareLinkBtn'),
  saveSettingsBtn: $('saveSettingsBtn'),
  toast: $('toast'),
};

// ============================================================================
// Settings & Utilities
// ============================================================================

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    const merged = { ...DEFAULT_SETTINGS, ...saved };
    // Auto-inherit Gemini API key if user already saved one in ai-video-sub-player or personal-translator-pwa on same origin
    if (!merged.apiKey) {
      for (const k of ['vs_settings_v1', 'pt_settings_v1', 'vs_settings_v2', 'gemini_api_key', 'translator_api_key']) {
        try {
          const raw = localStorage.getItem(k);
          if (!raw) continue;
          if (raw.startsWith('AIza')) { merged.apiKey = raw.trim(); break; }
          const obj = JSON.parse(raw);
          if (obj?.apiKey && String(obj.apiKey).startsWith('AIza')) {
            merged.apiKey = String(obj.apiKey).trim();
            break;
          }
        } catch {}
      }
    }
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  } catch {}
}

function loadVideoOffset(videoId) {
  if (!videoId) return 0;
  const val = parseFloat(localStorage.getItem(OFFSET_KEY_PREFIX + videoId) || '0');
  return Number.isFinite(val) ? val : 0;
}

function saveVideoOffset(videoId, offset) {
  if (!videoId) return;
  try {
    localStorage.setItem(OFFSET_KEY_PREFIX + videoId, String(Number(offset.toFixed(2))));
  } catch {}
}

let toastTimer = null;
function showToast(msg, ms = 2800) {
  els.toast.textContent = msg;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), ms);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function applyUiPrefs() {
  document.documentElement.style.setProperty('--sub-scale', String(state.settings.subScale || 1));
  document.body.classList.toggle('hide-original', !state.settings.showOriginal);
  els.toggleBilingualBtn.classList.toggle('active', Boolean(state.settings.showOriginal));
  els.toggleBilingualBtn.textContent = state.settings.showOriginal ? '雙語' : '僅中字';

  const open = Boolean(state.settings.transcriptOpen);
  document.body.classList.toggle('transcript-closed', !open);
  els.toggleTranscriptBtn.classList.toggle('active', open);

  const cloudOk = isCloudConfigured(state.settings);
  els.cloudReadyDot.classList.toggle('hidden', !cloudOk);
  els.saveCloudBtn.classList.toggle('hidden', !cloudOk || state.cues.length === 0);
}

function setSourcePill(text, tone = 'muted') {
  els.subSourcePill.textContent = text;
  els.subSourcePill.className = `pill pill-${tone}`;
}

function updateOffsetDisplay() {
  const v = state.syncOffset;
  els.syncResetBtn.textContent = `${v > 0 ? '+' : ''}${v.toFixed(1)}s`;
}

// ============================================================================
// YouTube IFrame Player API + Precision 60fps Hybrid Sync Engine
// ============================================================================

function loadYouTubeApiScript() {
  if (window.YT && window.YT.Player) {
    state.ytReady = true;
    if (state.pendingVideoId) mountOrLoadPlayer(state.pendingVideoId);
    return;
  }
  window.onYouTubeIframeAPIReady = () => {
    state.ytReady = true;
    if (state.pendingVideoId) {
      const vid = state.pendingVideoId;
      state.pendingVideoId = null;
      mountOrLoadPlayer(vid);
    }
  };
  const tag = document.createElement('script');
  tag.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(tag);
}

function mountOrLoadPlayer(videoId) {
  if (!state.ytReady || !window.YT?.Player) {
    state.pendingVideoId = videoId;
    return;
  }
  els.emptyStage.classList.add('hidden');
  const startSeconds = Math.max(0, Number(state.initialStartSec) || 0);
  const wantAutoplay = Boolean(state.initialAutoplay);
  state.initialStartSec = 0;
  state.initialAutoplay = false;

  if (state.player && typeof state.player.cueVideoById === 'function') {
    if (wantAutoplay && typeof state.player.loadVideoById === 'function') {
      state.player.loadVideoById({ videoId, startSeconds });
    } else {
      state.player.cueVideoById({ videoId, startSeconds });
    }
    resetSyncClock(startSeconds);
    return;
  }

  state.player = new window.YT.Player('ytPlayerMount', {
    videoId,
    playerVars: {
      playsinline: 1,
      rel: 0,
      modestbranding: 1,
      cc_load_policy: 0, // Avoid double YouTube captions over our clean stage
      hl: 'zh-TW',
      start: Math.floor(startSeconds),
      autoplay: wantAutoplay ? 1 : 0,
    },
    events: {
      onReady: (ev) => {
        try {
          const d = Number(ev.target.getDuration?.() || 0);
          if (d > 0) state.duration = d;
          const vdata = ev.target.getVideoData?.();
          if (vdata?.title && (!state.title || state.title === state.videoId)) {
            state.title = vdata.title;
            els.videoTitle.textContent = state.title;
            els.tvHudTitle.textContent = state.title;
          }
          if (vdata?.author && !state.author) state.author = vdata.author;
        } catch {}
        startSyncLoop();
      },
      onStateChange: (ev) => {
        const YTState = window.YT?.PlayerState || {};
        const t = Number(ev.target.getCurrentTime?.() || 0);
        const rate = Number(ev.target.getPlaybackRate?.() || 1) || 1;
        state.playbackRate = rate;
        state.isPlaying = ev.data === YTState.PLAYING;
        resetSyncClock(t);

        const d = Number(ev.target.getDuration?.() || 0);
        if (d > 0) state.duration = d;
        const vdata = ev.target.getVideoData?.();
        if (vdata?.title && (!state.title || state.title === state.videoId)) {
          state.title = vdata.title;
          els.videoTitle.textContent = state.title;
        }
        renderSubtitleForTime(t + state.syncOffset, true);
      },
      onPlaybackRateChange: (ev) => {
        state.playbackRate = Number(ev.data) || 1;
        const t = Number(ev.target.getCurrentTime?.() || 0);
        resetSyncClock(t);
      },
      onError: (ev) => {
        // 101 / 150 / 152 / 153 = embed blocked or age-restricted by YouTube server
        if ([101, 150, 152, 153].includes(Number(ev.data))) {
          showEmbedRestrictedNotice(state.videoId);
        }
      },
    },
  });
}

function showEmbedRestrictedNotice(videoId) {
  if (!videoId) return;
  els.openYtOriginalBtn.href = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  els.embedNotice.classList.remove('hidden');
}

function hideEmbedRestrictedNotice() {
  els.embedNotice.classList.add('hidden');
}

// ============================================================================
// Google TV One-Click Projection Mode & Local Bridge Push
// ============================================================================

function buildTvProjectionUrl({ includeCloudCfg = true } = {}) {
  const base = `${window.location.origin}${window.location.pathname}`;
  const u = new URL(base);
  if (state.videoId) u.searchParams.set('v', state.videoId);
  u.searchParams.set('tv', '1');
  const curSec = Math.floor(getPreciseCurrentTime());
  if (curSec > 2) u.searchParams.set('t', String(curSec));
  u.searchParams.set('autoplay', '1');

  let finalUrl = u.toString();
  if (includeCloudCfg && isCloudConfigured(state.settings)) {
    const cfg = encodeDeviceSyncHash(state.settings, { includeApiKey: false });
    finalUrl += `#cfg=${cfg}`;
  }
  return finalUrl;
}

function wakeTvHud() {
  if (!state.tvMode) return;
  document.body.classList.remove('tv-hud-idle');
  clearTimeout(state.tvHudIdleTimer);
  state.tvHudIdleTimer = setTimeout(() => {
    if (state.tvMode) document.body.classList.add('tv-hud-idle');
  }, 3500);
}

function enterTvMode({ requestFullscreen = false } = {}) {
  if (!state.videoId) {
    showToast('請先載入一部 YouTube 影片再投影到電視');
    return;
  }
  state.tvMode = true;
  document.body.classList.add('tv-mode');
  els.tvHud.classList.remove('hidden');
  els.tvHudTitle.textContent = state.title || state.videoId;
  els.tvBilingualBtn.textContent = state.settings.showOriginal ? '雙語' : '僅中字';
  wakeTvHud();

  if (requestFullscreen && document.documentElement.requestFullscreen && !document.fullscreenElement) {
    document.documentElement.requestFullscreen().catch(() => {});
  }
  showToast('📺 已進入 4K 電視投影劇院模式（點瀏覽器 ⋮ → 投放 即可含中字投影至 Google TV）', 4200);
}

function exitTvMode() {
  state.tvMode = false;
  document.body.classList.remove('tv-mode', 'tv-hud-idle');
  els.tvHud.classList.add('hidden');
  clearTimeout(state.tvHudIdleTimer);
  if (document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch(() => {});
  }
}

function cleanBridgeBase(url) {
  return String(url || '').trim().replace(/\/+$/, '') || 'http://localhost:8765';
}

async function checkTvBridgeStatus() {
  const base = cleanBridgeBase(els.tvBridgeUrlInput.value || state.settings.tvBridgeUrl);
  state.settings.tvBridgeUrl = base;
  saveSettings();
  els.tvBridgeStatus.className = 'field-status';
  els.tvBridgeStatus.textContent = `偵測中（${base}）…`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const resp = await fetch(`${base}/api/state`, {
      signal: ctrl.signal,
      targetAddressSpace: 'loopback',
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (data.connected) {
      els.tvBridgeStatus.className = 'field-status ok';
      els.tvBridgeStatus.textContent = `🟢 已連線至客廳電視：${data.name || data.host}（可直接一鍵推送）`;
      return { ok: true, connected: true, data };
    }
    els.tvBridgeStatus.className = 'field-status';
    els.tvBridgeStatus.textContent = `🟡 已連上遙控伺服器，但電視尚未連線（請確認電視開機或於 ${base} 點連線）`;
    return { ok: true, connected: false, data };
  } catch {
    els.tvBridgeStatus.className = 'field-status';
    els.tvBridgeStatus.textContent = `💡 瀏覽器因本機網路權限無法背景預檢，直接點下方「一鍵推送」仍會透過 ${base}/cast 喚醒客廳電視（或直接用上方「方式一」Chrome 投放）`;
    return { ok: false, connected: false };
  } finally {
    clearTimeout(timer);
  }
}

async function pushCurrentVideoToGoogleTv() {
  if (!state.videoId) {
    showToast('請先載入一部 YouTube 影片');
    return;
  }
  const base = cleanBridgeBase(els.tvBridgeUrlInput.value || state.settings.tvBridgeUrl);
  state.settings.tvBridgeUrl = base;
  saveSettings();

  const tvUrl = buildTvProjectionUrl({ includeCloudCfg: true });
  els.tvBridgeStatus.className = 'field-status';
  els.tvBridgeStatus.textContent = '📡 正在推送至客廳 Google TV…';

  try {
    const resp = await fetch(`${base}/api/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app: tvUrl }),
      targetAddressSpace: 'loopback',
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    els.tvBridgeStatus.className = 'field-status ok';
    els.tvBridgeStatus.textContent = '✅ 已成功推送至客廳 Google TV！';
    showToast('📺 已將本片（含繁中大字字幕模式）推送至客廳 Google TV！', 4000);
    closeModal('tvCastModal');
  } catch {
    // Seamless CORS/PNA-free fallback via direct bridge navigation endpoint
    const castTriggerUrl = `${base}/cast?url=${encodeURIComponent(tvUrl)}`;
    window.open(castTriggerUrl, '_blank', 'noopener,width=420,height=260');
    els.tvBridgeStatus.className = 'field-status ok';
    els.tvBridgeStatus.textContent = `📡 已透過本機橋接（${base}/cast）送出投影指令！`;
    showToast('📺 已透過 Google TV 橋接送出投影指令！', 3500);
    closeModal('tvCastModal');
  }
}

function openTvCastModal() {
  if (!state.videoId) {
    showToast('請先貼上 YouTube 網址或選取一部影片，再點投影電視');
    return;
  }
  els.tvBridgeUrlInput.value = state.settings.tvBridgeUrl || 'http://localhost:8765';
  els.tvBridgeStatus.className = 'field-status';
  els.tvBridgeStatus.textContent = '可點「偵測電視」檢查連線，或直接點下方按鈕一鍵推送。';
  openModal('tvCastModal');
}

function resetSyncClock(sec) {
  state.anchorYtTime = Math.max(0, Number(sec) || 0);
  state.anchorPerfMs = performance.now();
  state.lastRawYtTime = state.anchorYtTime;
}

function getPreciseCurrentTime() {
  if (!state.player || typeof state.player.getCurrentTime !== 'function') return 0;
  const raw = Number(state.player.getCurrentTime() || 0);
  const now = performance.now();

  if (!state.isPlaying) {
    state.anchorYtTime = raw;
    state.anchorPerfMs = now;
    state.lastRawYtTime = raw;
    return raw;
  }

  // Whenever YouTube's internal clock ticks or user seeks, re-anchor immediately
  if (Math.abs(raw - state.lastRawYtTime) > 0.002) {
    state.anchorYtTime = raw;
    state.anchorPerfMs = now;
    state.lastRawYtTime = raw;
    return raw;
  }

  // Smooth interpolation between YouTube's ~250ms coarse clock ticks
  const elapsed = Math.min(0.35, Math.max(0, (now - state.anchorPerfMs) / 1000));
  return state.anchorYtTime + elapsed * (state.playbackRate || 1);
}

/**
 * Binary search active cue at `t` with gentle 0.14s gap-bridging to eliminate flicker.
 */
function findCueIndexAt(cues, t) {
  const n = cues.length;
  if (n === 0) return -1;
  let lo = 0;
  let hi = n - 1;
  let candidate = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= t) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (candidate !== -1) {
    const cue = cues[candidate];
    if (t <= cue.end) return candidate;
    // Bridge tiny <= 0.14s gaps before the very next cue
    const next = cues[candidate + 1];
    if (next && next.start - cue.end <= 0.14 && t < next.start) {
      return candidate;
    }
  }
  return -1;
}

function renderSubtitleForTime(effectiveTime, force = false) {
  const idx = findCueIndexAt(state.cues, effectiveTime);
  if (!force && idx === state.activeCueIdx) return;
  state.activeCueIdx = idx;

  if (idx === -1) {
    if (state.cues.length === 0) {
      els.subZh.textContent = state.translating
        ? '⚡ 正在自動翻譯中文字幕，完成首段即立即同步顯示…'
        : state.isNativeChinese
          ? '🇹🇼 原生中文影片，直接播放即可（免翻譯）'
          : state.videoId
            ? state.settings.apiKey
              ? '準備翻譯中，或點「✨ AI 翻譯中字」開始'
              : '請點右上角「⚙️ 設定」填入 Gemini API Key，之後貼網址即自動翻譯'
            : '貼上 YouTube 網址按「載入」，自動判斷語言並同步繁中字幕';
      els.subZh.classList.add('placeholder');
      els.subOrig.textContent = '';
    } else {
      els.subZh.textContent =
        !state.isPlaying && getPreciseCurrentTime() < 0.5 && state.cues[0]?.start > 2
          ? `▶ 字幕已就緒（共 ${state.cues.length} 句，第 1 句於 ${formatClock(state.cues[0].start)} 出現）`
          : '';
      els.subZh.classList.toggle('placeholder', Boolean(els.subZh.textContent));
      els.subOrig.textContent = '';
    }
  } else {
    const cue = state.cues[idx];
    els.subZh.textContent = cue.translation || cue.original || '';
    els.subZh.classList.remove('placeholder');
    els.subOrig.textContent = cue.original && cue.original !== cue.translation ? cue.original : '';
  }

  highlightTranscriptRow(idx);
}

let lastClockSec = -1;
let lastClockDur = -1;
function startSyncLoop() {
  if (state.rafId) cancelAnimationFrame(state.rafId);
  const tick = () => {
    const cur = getPreciseCurrentTime();
    const curInt = Math.floor(cur);
    const durInt = Math.floor(state.duration || 0);
    if (curInt !== lastClockSec || durInt !== lastClockDur) {
      lastClockSec = curInt;
      lastClockDur = durInt;
      els.clockPill.textContent = `${formatClock(cur)} / ${formatClock(state.duration)}`;
    }
    renderSubtitleForTime(cur + state.syncOffset, false);
    state.rafId = requestAnimationFrame(tick);
  };
  state.rafId = requestAnimationFrame(tick);
}

// ============================================================================
// Transcript Drawer Rendering & Click-to-Seek
// ============================================================================

function renderTranscriptList() {
  els.cueCountBadge.textContent = `${state.cues.length} 句`;
  els.exportSrtBtn.disabled = state.cues.length === 0;
  els.saveCloudBtn.classList.toggle('hidden', !isCloudConfigured(state.settings) || state.cues.length === 0);

  if (state.cues.length === 0) {
    els.transcriptList.innerHTML = `<div class="transcript-empty">尚未載入字幕。點「✨ AI 翻譯中字」或從片庫挑選已翻譯影片，即可獲得完整可點擊跳轉的雙語時間軸。</div>`;
    return;
  }

  const q = state.searchQuery.trim().toLowerCase();
  const frag = document.createDocumentFragment();
  let shown = 0;

  state.cues.forEach((cue, idx) => {
    if (q) {
      const hay = `${cue.translation} ${cue.original}`.toLowerCase();
      if (!hay.includes(q)) return;
    }
    shown++;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `cue-row${idx === state.activeCueIdx ? ' active' : ''}`;
    btn.dataset.idx = String(idx);
    btn.innerHTML = `
      <span class="cue-time">${formatClock(cue.start)}</span>
      <div class="cue-texts">
        <div class="cue-zh">${escapeHtml(cue.translation || cue.original)}</div>
        ${cue.original && cue.original !== cue.translation ? `<div class="cue-en">${escapeHtml(cue.original)}</div>` : ''}
      </div>
    `;
    btn.addEventListener('click', () => {
      const seekSec = Math.max(0, cue.start - state.syncOffset);
      if (state.player?.seekTo) {
        state.player.seekTo(seekSec, true);
        state.player.playVideo?.();
        resetSyncClock(seekSec);
        renderSubtitleForTime(cue.start + 0.05, true);
      }
    });
    frag.appendChild(btn);
  });

  els.transcriptList.innerHTML = '';
  if (shown === 0) {
    els.transcriptList.innerHTML = `<div class="transcript-empty">找不到符合「${escapeHtml(state.searchQuery)}」的台詞</div>`;
  } else {
    els.transcriptList.appendChild(frag);
  }
}

function highlightTranscriptRow(idx) {
  const prev = els.transcriptList.querySelector('.cue-row.active');
  if (prev) prev.classList.remove('active');
  if (idx < 0) return;

  const row = els.transcriptList.querySelector(`.cue-row[data-idx="${idx}"]`);
  if (!row) return;
  row.classList.add('active');

  if (Date.now() > state.userScrolledTranscriptUntil && !state.searchQuery) {
    const list = els.transcriptList;
    const targetTop = row.offsetTop - list.clientHeight * 0.36;
    list.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
  }
}

// ============================================================================
// Video Loading & 4-Tier Zero-Retranslate Cache Lookup
// ============================================================================

async function fetchYouTubeOEmbed(videoId) {
  try {
    const resp = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`
    );
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

async function openVideo(videoId, { autoTranslateIfMissing = true } = {}) {
  if (!videoId) {
    showToast('請輸入正確的 YouTube 網址或 11 碼影片 ID');
    return;
  }
  stopActiveTranslation();

  state.videoId = videoId;
  state.title = '';
  state.author = '';
  state.duration = 0;
  state.cues = [];
  state.activeCueIdx = -1;
  state.complete = false;
  state.doneIndices = new Set();
  state.subtitleSource = '';
  state.isNativeChinese = false;
  state.syncOffset = loadVideoOffset(videoId);
  updateOffsetDisplay();
  hideEmbedRestrictedNotice();

  const knownStatic = state.staticItems.find((it) => it.videoId === videoId);
  if (knownStatic?.embedRestricted) {
    showEmbedRestrictedNotice(videoId);
  }

  // Sync URL query param without reloading page
  try {
    const u = new URL(window.location.href);
    u.searchParams.set('v', videoId);
    window.history.replaceState({}, '', u.toString());
  } catch {}

  els.ytUrlInput.value = `https://www.youtube.com/watch?v=${videoId}`;
  els.videoTitle.textContent = '載入影片資訊中…';
  setSourcePill('🔍 搜尋雲端字幕庫…', 'info');
  els.translateBtn.classList.add('hidden');
  renderTranscriptList();
  renderSubtitleForTime(0, true);

  mountOrLoadPlayer(videoId);

  // Fetch title/author via public oEmbed (works cross-origin!)
  const oe = await fetchYouTubeOEmbed(videoId);
  if (state.videoId !== videoId) return;
  if (oe?.title) {
    state.title = oe.title;
    state.author = oe.author_name || '';
    els.videoTitle.textContent = state.title;
  } else if (!state.title) {
    state.title = videoId;
    els.videoTitle.textContent = videoId;
  }

  const targetLang = state.settings.targetLang || 'zh-TW';
  const mediaKey = buildMediaKey(videoId, targetLang);

  // Tier 1: Local IndexedDB
  const localRec = await idbGetSubtitle(mediaKey);
  if (state.videoId !== videoId) return;
  if (localRec?.cues?.length > 0 && localRec.complete) {
    applyLoadedSubtitles({
      cues: localRec.cues,
      source: localRec.source || 'local',
      pillText: localRec.cloudSynced ? '☁️ 雲端快取秒開（$0 免重譯）' : '💾 本機快取秒開（$0 免重譯）',
      pillTone: 'ok',
      complete: true,
      duration: localRec.duration || state.duration,
      title: localRec.title || state.title,
      author: localRec.author || state.author,
    });
    renderQuickLibrary();
    return;
  }

  // Tier 2: Built-in Static Cloud Library (`./subtitles/`)
  const staticHit = await fetchStaticSubtitle(videoId, targetLang);
  if (state.videoId !== videoId) return;
  if (staticHit.found) {
    applyLoadedSubtitles({
      cues: staticHit.cues,
      source: 'static-cloud',
      pillText: '☁️ 內建雲端字幕已同步（$0 免重譯）',
      pillTone: 'ok',
      complete: true,
      duration: staticHit.meta?.duration || state.duration,
      title: staticHit.meta?.title || state.title,
      author: staticHit.meta?.author || state.author,
    });
    await idbSaveSubtitle({
      mediaKey,
      videoId,
      title: state.title,
      author: state.author,
      duration: state.duration,
      targetLang,
      cues: staticHit.cues,
      complete: true,
      cloudSynced: true,
      source: 'static-cloud',
    });
    renderQuickLibrary();
    return;
  }

  // Tier 3: Dedicated Google Drive Cloud Vault (`YouTube雙語字幕庫`)
  if (isCloudConfigured(state.settings)) {
    try {
      const driveHit = await matchCloudSubtitle(state.settings, { videoId, targetLang });
      if (state.videoId !== videoId) return;
      if (driveHit.found) {
        if (Number.isFinite(driveHit.syncOffset) && driveHit.syncOffset !== 0 && loadVideoOffset(videoId) === 0) {
          state.syncOffset = driveHit.syncOffset;
          updateOffsetDisplay();
        }
        applyLoadedSubtitles({
          cues: driveHit.cues,
          source: 'drive-cloud',
          pillText: '☁️ 已從 Google Drive 雲端庫載入（$0 免重譯）',
          pillTone: 'ok',
          complete: Boolean(driveHit.complete),
          duration: driveHit.meta?.duration || state.duration,
          title: driveHit.meta?.title || state.title,
          author: driveHit.meta?.author || state.author,
        });
        await idbSaveSubtitle({
          mediaKey,
          videoId,
          title: state.title,
          author: state.author,
          duration: state.duration,
          targetLang,
          cues: driveHit.cues,
          complete: Boolean(driveHit.complete),
          cloudSynced: true,
          source: 'drive-cloud',
        });
        renderQuickLibrary();
        return;
      }
    } catch (err) {
      showToast(`雲端字幕庫查詢失敗：${err.message}`);
    }
  }

  // Partial local cache fallback if interrupted previously
  if (localRec?.cues?.length > 0) {
    state.doneIndices = new Set(localRec.doneIndices || []);
    applyLoadedSubtitles({
      cues: localRec.cues,
      source: 'partial',
      pillText: `⏳ 已有部分字幕（${localRec.cues.length} 句），自動接續補齊中…`,
      pillTone: 'info',
      complete: false,
      duration: localRec.duration || state.duration,
      title: localRec.title || state.title,
      author: localRec.author || state.author,
    });
    els.translateBtn.textContent = '✨ 繼續補齊翻譯';
    els.translateBtn.classList.remove('hidden');
  } else if (isLikelyNativeChineseVideo(state.title, state.author)) {
    // Stage 1 ($0): Native Chinese video detected from title/channel -> skip translation automatically!
    state.isNativeChinese = true;
    setSourcePill('🇹🇼 原生中文影片（免翻譯）', 'ok');
    els.translateBtn.textContent = '🌐 仍要翻譯';
    els.translateBtn.classList.remove('hidden');
    renderSubtitleForTime(0, true);
    renderQuickLibrary();
    return;
  } else {
    setSourcePill(
      state.settings.apiKey ? '⚡ 偵測為外語影片，準備自動翻譯…' : '🔑 請點右上角 ⚙️ 填 API Key 以自動翻譯',
      state.settings.apiKey ? 'info' : 'muted'
    );
    els.translateBtn.textContent = '✨ AI 翻譯中字';
    els.translateBtn.classList.remove('hidden');
    renderSubtitleForTime(0, true);
  }

  renderQuickLibrary();
  if (autoTranslateIfMissing && state.settings.apiKey) {
    startAiTranslation();
  }
}

function applyLoadedSubtitles({ cues, source, pillText, pillTone, complete, duration, title, author }) {
  state.cues = cues.slice().sort((a, b) => a.start - b.start);
  state.subtitleSource = source;
  state.complete = Boolean(complete);
  if (duration > 0) state.duration = duration;
  if (title) {
    state.title = title;
    els.videoTitle.textContent = title;
  }
  if (author) state.author = author;

  setSourcePill(pillText, pillTone);
  els.clockPill.textContent = `${formatClock(getPreciseCurrentTime())} / ${formatClock(state.duration)}`;
  els.translateBtn.textContent = '🔄 重新 AI 翻譯';
  els.translateBtn.classList.remove('hidden');
  renderTranscriptList();
  renderSubtitleForTime(getPreciseCurrentTime() + state.syncOffset, true);
}

// ============================================================================
// On-Demand Gemini API Direct YouTube Translation + Auto Cloud Upload
// ============================================================================

function stopActiveTranslation() {
  if (state.abortController) {
    try { state.abortController.abort(); } catch {}
    state.abortController = null;
  }
  state.translating = false;
  els.stopTranslateBtn.classList.add('hidden');
  els.progressPill.classList.add('hidden');
  els.progressWrap.classList.add('hidden');
}

function mergeCuesRange(existingCues, newCues, rangeStart, rangeEnd) {
  const kept = existingCues.filter((c) => c.start < rangeStart - 0.05 || c.start >= rangeEnd - 0.05);
  const merged = kept.concat(newCues).sort((a, b) => a.start - b.start);
  for (let i = 0; i < merged.length - 1; i++) {
    if (merged[i].end > merged[i + 1].start + 0.06) {
      merged[i].end = Math.max(merged[i].start + 0.45, merged[i + 1].start);
    }
  }
  return merged;
}

async function waitForVideoDuration(maxWaitMs = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxWaitMs) {
    const d = Number(state.player?.getDuration?.() || state.duration || 0);
    if (d > 2) {
      state.duration = d;
      return d;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return state.duration || 0;
}

async function startAiTranslation({ forceRestart = false, skipChineseCheck = false } = {}) {
  if (!state.videoId) return;
  if (!state.settings.apiKey?.trim()) {
    showToast('請先在右上角 ⚙️ 設定 Gemini API Key');
    openSettingsModal();
    return;
  }

  let dur = await waitForVideoDuration(4500);
  if (!dur || dur <= 0) {
    // Silent muted probe to let YouTube populate duration metadata
    try {
      const wasMuted = Boolean(state.player?.isMuted?.());
      if (!wasMuted) state.player?.mute?.();
      state.player?.playVideo?.();
      dur = await waitForVideoDuration(3500);
      state.player?.pauseVideo?.();
      if (!wasMuted) state.player?.unMute?.();
    } catch {}
  }
  if (!dur || dur <= 0) {
    setSourcePill('請按播放鍵載入片長後自動開始翻譯', 'muted');
    els.translateBtn.textContent = '✨ AI 翻譯中字';
    els.translateBtn.classList.remove('hidden');
    showToast('請先點一下影片播放鍵讀取片長，再按「✨ AI 翻譯中字」');
    return;
  }

  if (forceRestart) {
    state.cues = [];
    state.doneIndices = new Set();
    state.complete = false;
    state.isNativeChinese = false;
  }

  const totalChunks = Math.max(1, Math.ceil(dur / CHUNK_SEC));
  const curIdx = Math.min(totalChunks - 1, Math.floor(getPreciseCurrentTime() / CHUNK_SEC));

  // Build priority queue starting at current playhead so user can watch immediately!
  const queue = [];
  for (let i = curIdx; i < totalChunks; i++) if (!state.doneIndices.has(i)) queue.push(i);
  for (let i = 0; i < curIdx; i++) if (!state.doneIndices.has(i)) queue.push(i);

  if (queue.length === 0) {
    showToast('這支影片已完成翻譯！');
    return;
  }

  state.translating = true;
  state.sessionCostUsd = 0;
  state.abortController = new AbortController();
  const signal = state.abortController.signal;
  const videoId = state.videoId;
  const targetLang = state.settings.targetLang || 'zh-TW';
  const mediaKey = buildMediaKey(videoId, targetLang);

  els.translateBtn.classList.add('hidden');
  els.stopTranslateBtn.classList.remove('hidden');
  els.progressPill.classList.remove('hidden');
  els.progressWrap.classList.remove('hidden');
  setSourcePill('⚡ Gemini 自動翻譯中…', 'accent');
  renderSubtitleForTime(getPreciseCurrentTime() + state.syncOffset, true);

  let completed = state.doneIndices.size;
  let failed = 0;
  let abortedAsNativeChinese = false;
  const updateProgressUi = (detail = '') => {
    const pct = Math.round((completed / totalChunks) * 100);
    const twd = (state.sessionCostUsd * USD_TO_TWD).toFixed(2);
    els.progressFill.style.width = `${pct}%`;
    els.progressPill.textContent = `翻譯 ${completed}/${totalChunks} 段（${pct}%）`;
    els.progressNote.textContent = detail || `已完成 ${completed}/${totalChunks} 段（目前 ${state.cues.length} 句・預估 NT$${twd}）`;
  };
  updateProgressUi('偵測語音語言並翻譯第一段，完成即可直接邊看邊同步…');

  const processChunk = async (chunkIdx) => {
    const s = chunkIdx * CHUNK_SEC;
    const e = Math.min(dur, (chunkIdx + 1) * CHUNK_SEC);
    const prevCue = state.cues.filter((c) => c.end <= s + 1).slice(-1)[0];
    const prevCtx = prevCue ? `${prevCue.original} / ${prevCue.translation}` : '';

    try {
      const res = await translateYouTubeSegment({
        apiKey: state.settings.apiKey,
        model: state.settings.model,
        videoId,
        startSec: s,
        endSec: e,
        targetLang,
        glossary: state.settings.glossary,
        previousContext: prevCtx,
        videoTitle: state.title,
        signal,
        onUsage: ({ costUsd }) => {
          state.sessionCostUsd += costUsd || 0;
        },
      });

      if (signal.aborted || state.videoId !== videoId) return;

      // Stage 2 Native Chinese audio verification on first probe chunk
      if (!skipChineseCheck && state.cues.length === 0 && res.isNativeChinese) {
        abortedAsNativeChinese = true;
        state.isNativeChinese = true;
        stopActiveTranslation();
        setSourcePill('🇹🇼 語音為原生中文（已自動跳過翻譯）', 'ok');
        els.translateBtn.textContent = '🌐 仍要翻譯';
        els.translateBtn.classList.remove('hidden');
        renderSubtitleForTime(getPreciseCurrentTime(), true);
        showToast('🇹🇼 偵測到這部影片語音為原生中文，已自動跳過翻譯！', 3500);
        return;
      }

      if (res.detectedLanguage) state.detectedLang = res.detectedLanguage;
      state.cues = mergeCuesRange(state.cues, res.cues, s, e);
      state.doneIndices.add(chunkIdx);
      completed = state.doneIndices.size;

      renderTranscriptList();
      renderSubtitleForTime(getPreciseCurrentTime() + state.syncOffset, true);
      updateProgressUi();

      await idbSaveSubtitle({
        mediaKey,
        videoId,
        title: state.title,
        author: state.author,
        duration: dur,
        targetLang,
        detectedLang: state.detectedLang,
        cues: state.cues,
        complete: completed >= totalChunks,
        chunkSec: CHUNK_SEC,
        doneIndices: Array.from(state.doneIndices),
        cloudSynced: false,
        source: 'gemini-yt',
      });
    } catch (err) {
      if (signal.aborted) return;
      failed++;
      updateProgressUi(`⚠️ 第 ${chunkIdx + 1} 段翻譯失敗：${err.message}`);
      if (err.status === 401 || err.status === 403) {
        showToast(`API Key 驗證失敗：${err.message}`, 4500);
        stopActiveTranslation();
      }
    }
  };

  let cursor = 0;
  // Probe the very first chunk solo so English-titled Mandarin videos stop immediately without wasting parallel calls
  if (!skipChineseCheck && state.cues.length === 0 && queue.length > 0) {
    await processChunk(queue[cursor++]);
    if (abortedAsNativeChinese || signal.aborted || state.videoId !== videoId) return;
  }

  const runWorker = async () => {
    while (cursor < queue.length && !signal.aborted && state.videoId === videoId) {
      const chunkIdx = queue[cursor++];
      await processChunk(chunkIdx);
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(0, queue.length - cursor)) }, () => runWorker()));
  if (abortedAsNativeChinese || signal.aborted || state.videoId !== videoId) return;

  const isAllDone = state.doneIndices.size >= totalChunks;
  state.complete = isAllDone;
  stopActiveTranslation();
  els.translateBtn.textContent = isAllDone ? '🔄 重新 AI 翻譯' : '✨ 繼續補齊翻譯';
  els.translateBtn.classList.remove('hidden');

  if (state.cues.length > 0) {
    let cloudSaved = false;
    if (isCloudConfigured(state.settings)) {
      setSourcePill('☁️ 正在自動上傳雲端字幕庫…', 'info');
      try {
        await saveCloudSubtitle(state.settings, {
          mediaKey,
          videoId,
          title: state.title,
          author: state.author,
          duration: dur,
          targetLang,
          detectedLang: state.detectedLang,
          cues: state.cues,
          complete: isAllDone,
          chunkSec: CHUNK_SEC,
          doneIndices: Array.from(state.doneIndices),
          syncOffset: state.syncOffset,
          source: 'gemini-yt',
        });
        cloudSaved = true;
        await idbSaveSubtitle({
          mediaKey,
          videoId,
          title: state.title,
          author: state.author,
          duration: dur,
          targetLang,
          detectedLang: state.detectedLang,
          cues: state.cues,
          complete: isAllDone,
          chunkSec: CHUNK_SEC,
          doneIndices: Array.from(state.doneIndices),
          cloudSynced: true,
          source: 'gemini-yt',
        });
      } catch (err) {
        showToast(`字幕已存本機，但雲端上傳失敗：${err.message}`, 4000);
      }
    }

    if (cloudSaved) {
      setSourcePill('☁️ 翻譯完成並已存入雲端庫（下次免重譯）', 'ok');
      showToast('✅ 字幕已完成並自動存進 Google Drive 雲端庫！');
    } else if (isAllDone) {
      setSourcePill('✅ 翻譯完成（已存本機・可設雲端庫跨裝置共用）', 'ok');
      showToast('✅ 字幕翻譯完成！');
    } else {
      setSourcePill(`⚠️ 部分完成（${state.doneIndices.size}/${totalChunks} 段・${failed} 段失敗）`, 'info');
    }
    await refreshAllLibraries();
  }
}

// ============================================================================
// Library Aggregation (Static + Google Drive + Local)
// ============================================================================

async function refreshAllLibraries() {
  const [staticItems, localItems] = await Promise.all([
    fetchStaticLibraryIndex(),
    idbGetAllSubtitles(),
  ]);
  state.staticItems = staticItems;
  state.localItems = localItems;

  if (isCloudConfigured(state.settings)) {
    try {
      const driveRes = await listCloudSubtitles(state.settings);
      state.driveItems = driveRes.items || [];
    } catch {
      state.driveItems = [];
    }
  } else {
    state.driveItems = [];
  }

  renderQuickLibrary();
  renderModalLibrary();
}

function getMergedLibraryItems() {
  const map = new Map();
  const add = (item, origin) => {
    if (!item?.videoId) return;
    const prev = map.get(item.videoId);
    const origins = prev ? new Set([...prev.origins, origin]) : new Set([origin]);
    map.set(item.videoId, {
      videoId: item.videoId,
      mediaKey: item.mediaKey || buildMediaKey(item.videoId, item.targetLang || 'zh-TW'),
      title: item.title || prev?.title || item.videoId,
      author: item.author || prev?.author || '',
      duration: Number(item.duration || prev?.duration || 0),
      cueCount: Number(item.cueCount || item.cues?.length || prev?.cueCount || 0),
      updatedAt: Math.max(Number(item.updatedAt || 0), Number(prev?.updatedAt || 0)),
      origins: Array.from(origins),
    });
  };

  state.staticItems.forEach((it) => add(it, 'static'));
  state.driveItems.forEach((it) => add(it, 'drive'));
  state.localItems.forEach((it) => add(it, 'local'));

  return Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function originTagText(origins) {
  if (origins.includes('static')) return '☁️ 雲端即看';
  if (origins.includes('drive')) return '☁️ Drive 雲端';
  return '💾 本機快取';
}

function renderQuickLibrary() {
  const items = getMergedLibraryItems();
  els.libraryCountHint.textContent = `共 ${items.length} 支已備妥中字`;
  if (items.length === 0) {
    els.quickLibraryCards.innerHTML = `<div class="transcript-empty">目前還沒有翻譯過的影片，貼上任一 YouTube 網址即可開始！</div>`;
    return;
  }

  els.quickLibraryCards.innerHTML = '';
  for (const item of items.slice(0, 8)) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `video-card${item.videoId === state.videoId ? ' active' : ''}`;
    const thumb = `https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/mqdefault.jpg`;
    card.innerHTML = `
      <div class="card-thumb-wrap">
        <img class="card-thumb" src="${thumb}" alt="" loading="lazy" />
        <span class="card-badge">${originTagText(item.origins)}</span>
      </div>
      <div class="card-body">
        <div class="card-title">${escapeHtml(item.title)}</div>
        <div class="card-sub">${escapeHtml(item.author || 'YouTube')}${item.duration ? ` · ${formatClock(item.duration)}` : ''}${item.cueCount ? ` · ${item.cueCount} 句` : ''}</div>
      </div>
    `;
    card.addEventListener('click', () => openVideo(item.videoId));
    els.quickLibraryCards.appendChild(card);
  }
}

function renderModalLibrary() {
  const all = getMergedLibraryItems();
  const tab = state.modalLibTab;
  const filtered = tab === 'all' ? all : all.filter((it) => it.origins.includes(tab));

  if (filtered.length === 0) {
    els.modalLibraryList.innerHTML = `<div class="transcript-empty">${
      tab === 'drive' && !isCloudConfigured(state.settings)
        ? '尚未設定 Google Drive 雲端字幕庫，請點右上角「⚙️ 設定」貼上專屬 Apps Script 網址。'
        : '此分類目前沒有字幕紀錄。'
    }</div>`;
    return;
  }

  els.modalLibraryList.innerHTML = '';
  for (const item of filtered) {
    const row = document.createElement('div');
    row.className = 'lib-row';
    const thumb = `https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/mqdefault.jpg`;
    const canDelete = item.origins.includes('local') || item.origins.includes('drive');
    row.innerHTML = `
      <img class="lib-thumb" src="${thumb}" alt="" loading="lazy" />
      <div class="lib-info">
        <div class="lib-title">${escapeHtml(item.title)}</div>
        <div class="lib-meta">${originTagText(item.origins)} · ${item.cueCount || '?'} 句${item.duration ? ` · ${formatClock(item.duration)}` : ''}</div>
      </div>
      <div class="lib-actions">
        <button type="button" class="mini-btn active" data-play="${escapeHtml(item.videoId)}">▶ 觀看</button>
        ${canDelete ? `<button type="button" class="mini-btn" data-del="${escapeHtml(item.mediaKey)}" data-vid="${escapeHtml(item.videoId)}">刪除</button>` : ''}
      </div>
    `;
    row.querySelector('[data-play]')?.addEventListener('click', () => {
      closeModal('libraryModal');
      openVideo(item.videoId);
    });
    row.querySelector('[data-del]')?.addEventListener('click', async () => {
      await idbDeleteSubtitle(item.mediaKey);
      if (item.origins.includes('drive') && isCloudConfigured(state.settings)) {
        try { await deleteCloudSubtitle(state.settings, item.mediaKey); } catch {}
      }
      showToast('已刪除快取字幕');
      await refreshAllLibraries();
    });
    els.modalLibraryList.appendChild(row);
  }
}

// ============================================================================
// Modals & Device Sync Hash (`#cfg=...`)
// ============================================================================

function openModal(id) {
  $(id)?.classList.remove('hidden');
}

function closeModal(id) {
  $(id)?.classList.add('hidden');
}

function openSettingsModal() {
  els.apiKeyInput.value = state.settings.apiKey || '';
  els.modelSelect.value = state.settings.model || 'gemini-3.5-flash-lite';
  els.targetLangSelect.value = state.settings.targetLang || 'zh-TW';
  els.glossaryInput.value = state.settings.glossary || '';
  els.cloudUrlInput.value = state.settings.cloudSyncUrl || '';
  els.cloudTokenInput.value = state.settings.cloudSyncToken || '';
  els.apiKeyStatus.textContent = '';
  els.cloudStatus.textContent = '';
  openModal('settingsModal');
}

function checkIncomingConfigHash() {
  const hash = window.location.hash || '';
  const m = hash.match(/cfg=([A-Za-z0-9_-]+)/);
  if (!m) return;
  const decoded = decodeDeviceSyncHash(m[1]);
  if (!decoded) return;

  let changed = false;
  if (decoded.cloudSyncUrl) { state.settings.cloudSyncUrl = decoded.cloudSyncUrl; changed = true; }
  if (decoded.cloudSyncToken) { state.settings.cloudSyncToken = decoded.cloudSyncToken; changed = true; }
  if (decoded.model) { state.settings.model = decoded.model; changed = true; }
  if (decoded.apiKey) { state.settings.apiKey = decoded.apiKey; changed = true; }
  if (changed) {
    saveSettings();
    showToast('☁️ 已自動套用跨裝置雲端字幕庫設定！', 3500);
    // Strip sensitive hash from URL bar cleanly
    try {
      window.history.replaceState({}, '', window.location.pathname + window.location.search);
    } catch {}
  }
}

// ============================================================================
// Event Wiring
// ============================================================================

function bindEvents() {
  els.urlForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const vid = parseYouTubeVideoId(els.ytUrlInput.value);
    openVideo(vid, { autoTranslateIfMissing: true });
  });

  els.brandHomeBtn.addEventListener('click', () => {
    els.quickLibraryCards.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  els.openLibraryBtn.addEventListener('click', () => {
    openModal('libraryModal');
    refreshAllLibraries();
  });

  els.openSettingsBtn.addEventListener('click', openSettingsModal);

  els.toggleTranscriptBtn.addEventListener('click', () => {
    state.settings.transcriptOpen = !state.settings.transcriptOpen;
    saveSettings();
    applyUiPrefs();
  });

  els.closeTranscriptBtn.addEventListener('click', () => {
    state.settings.transcriptOpen = false;
    saveSettings();
    applyUiPrefs();
  });

  els.translateBtn.addEventListener('click', () => {
    const force = state.complete || state.isNativeChinese;
    startAiTranslation({ forceRestart: force, skipChineseCheck: true });
  });

  els.stopTranslateBtn.addEventListener('click', () => {
    stopActiveTranslation();
    els.translateBtn.textContent = '✨ 繼續補齊翻譯';
    els.translateBtn.classList.remove('hidden');
    setSourcePill('已暫停翻譯（已翻段皆已存本機）', 'muted');
  });

  // Sync Offset controls
  const shiftOffset = (delta) => {
    state.syncOffset = Number((state.syncOffset + delta).toFixed(2));
    updateOffsetDisplay();
    saveVideoOffset(state.videoId, state.syncOffset);
    renderSubtitleForTime(getPreciseCurrentTime() + state.syncOffset, true);
  };
  els.syncMinusBtn.addEventListener('click', () => shiftOffset(-0.2));
  els.syncPlusBtn.addEventListener('click', () => shiftOffset(0.2));
  els.syncResetBtn.addEventListener('click', () => {
    state.syncOffset = 0;
    updateOffsetDisplay();
    saveVideoOffset(state.videoId, 0);
    renderSubtitleForTime(getPreciseCurrentTime(), true);
  });

  // Bilingual & Font size
  els.toggleBilingualBtn.addEventListener('click', () => {
    state.settings.showOriginal = !state.settings.showOriginal;
    saveSettings();
    applyUiPrefs();
  });

  els.fontDownBtn.addEventListener('click', () => {
    state.settings.subScale = Math.max(0.75, Number((state.settings.subScale - 0.1).toFixed(2)));
    saveSettings();
    applyUiPrefs();
  });

  els.fontUpBtn.addEventListener('click', () => {
    state.settings.subScale = Math.min(1.65, Number((state.settings.subScale + 0.1).toFixed(2)));
    saveSettings();
    applyUiPrefs();
  });

  // Import SRT/VTT & Auto Save to Local + Cloud
  els.importSrtInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const raw = await file.text();
    const cues = parseSubtitleFile(raw, file.name);
    if (!cues.length) {
      showToast('找不到有效字幕條目，請確認檔案格式（.srt / .vtt / .ass）');
      return;
    }
    applyLoadedSubtitles({
      cues,
      source: 'imported',
      pillText: `📄 已匯入字幕（${cues.length} 句）`,
      pillTone: 'ok',
      complete: true,
    });
    if (state.videoId) {
      const targetLang = state.settings.targetLang || 'zh-TW';
      const mediaKey = buildMediaKey(state.videoId, targetLang);
      await idbSaveSubtitle({
        mediaKey,
        videoId: state.videoId,
        title: state.title || state.videoId,
        author: state.author,
        duration: state.duration,
        targetLang,
        cues,
        complete: true,
        cloudSynced: false,
        source: 'imported',
      });
      if (isCloudConfigured(state.settings)) {
        try {
          await saveCloudSubtitle(state.settings, {
            mediaKey,
            videoId: state.videoId,
            title: state.title || state.videoId,
            author: state.author,
            duration: state.duration,
            targetLang,
            cues,
            complete: true,
            syncOffset: state.syncOffset,
            source: 'imported',
          });
          setSourcePill(`☁️ 已匯入並同步至雲端（${cues.length} 句）`, 'ok');
        } catch {}
      }
      refreshAllLibraries();
    }
    showToast(`已載入 ${cues.length} 句字幕！`);
  });

  // Export SRT
  els.exportSrtBtn.addEventListener('click', () => {
    if (!state.cues.length) return;
    const srt = '\uFEFF' + serializeCuesToSrt(state.cues, { includeOriginal: true });
    const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(state.title || state.videoId || 'youtube').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60)}_zh-TW.srt`;
    a.click();
    URL.revokeObjectURL(url);
  });

  // Manual Save to Cloud Vault
  els.saveCloudBtn.addEventListener('click', async () => {
    if (!state.videoId || !state.cues.length || !isCloudConfigured(state.settings)) return;
    setSourcePill('☁️ 上傳中…', 'info');
    try {
      const targetLang = state.settings.targetLang || 'zh-TW';
      await saveCloudSubtitle(state.settings, {
        mediaKey: buildMediaKey(state.videoId, targetLang),
        videoId: state.videoId,
        title: state.title || state.videoId,
        author: state.author,
        duration: state.duration,
        targetLang,
        cues: state.cues,
        complete: true,
        syncOffset: state.syncOffset,
        source: state.subtitleSource || 'manual-upload',
      });
      setSourcePill('☁️ 已儲存至 Google Drive 雲端庫', 'ok');
      showToast('✅ 已同步至 YouTube雙語字幕庫！');
      refreshAllLibraries();
    } catch (err) {
      setSourcePill('⚠️ 雲端儲存失敗', 'accent');
      showToast(`上傳失敗：${err.message}`, 3600);
    }
  });

  // Transcript manual scroll & search
  els.transcriptList.addEventListener('wheel', () => { state.userScrolledTranscriptUntil = Date.now() + 4500; }, { passive: true });
  els.transcriptList.addEventListener('touchstart', () => { state.userScrolledTranscriptUntil = Date.now() + 4500; }, { passive: true });
  els.transcriptSearch.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderTranscriptList();
  });

  // Modal close buttons & backdrop click
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  [els.libraryModal, els.settingsModal, els.tvCastModal].forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  // Google TV One-Click Projection Controls
  els.openTvCastBtn.addEventListener('click', openTvCastModal);
  els.toolTvCastBtn.addEventListener('click', openTvCastModal);
  els.enterTvTheaterBtn.addEventListener('click', () => {
    closeModal('tvCastModal');
    enterTvMode({ requestFullscreen: true });
  });
  els.copyTvUrlBtn.addEventListener('click', async () => {
    const url = buildTvProjectionUrl({ includeCloudCfg: true });
    await navigator.clipboard.writeText(url);
    showToast('✅ 已複製 Google TV 電視大字投影連結！', 3200);
  });
  els.checkTvBridgeBtn.addEventListener('click', checkTvBridgeStatus);
  els.pushToGoogleTvBtn.addEventListener('click', pushCurrentVideoToGoogleTv);

  els.tvSyncMinusBtn.addEventListener('click', () => { els.syncMinusBtn.click(); wakeTvHud(); });
  els.tvSyncPlusBtn.addEventListener('click', () => { els.syncPlusBtn.click(); wakeTvHud(); });
  els.tvFontDownBtn.addEventListener('click', () => { els.fontDownBtn.click(); wakeTvHud(); });
  els.tvFontUpBtn.addEventListener('click', () => { els.fontUpBtn.click(); wakeTvHud(); });
  els.tvBilingualBtn.addEventListener('click', () => {
    els.toggleBilingualBtn.click();
    els.tvBilingualBtn.textContent = state.settings.showOriginal ? '雙語' : '僅中字';
    wakeTvHud();
  });
  els.tvFullscreenBtn.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => {});
    wakeTvHud();
  });
  els.exitTvModeBtn.addEventListener('click', exitTvMode);
  window.addEventListener('mousemove', wakeTvHud, { passive: true });
  window.addEventListener('touchstart', wakeTvHud, { passive: true });

  // Library Tabs
  document.querySelectorAll('[data-lib-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-lib-tab]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.modalLibTab = btn.dataset.libTab;
      renderModalLibrary();
    });
  });
  els.refreshLibraryBtn.addEventListener('click', async () => {
    await refreshAllLibraries();
    showToast('已更新雲端字幕庫');
  });

  // Settings Actions
  els.testApiKeyBtn.addEventListener('click', async () => {
    els.apiKeyStatus.className = 'field-status';
    els.apiKeyStatus.textContent = '測試連線中…';
    const res = await testGeminiApiKey(els.apiKeyInput.value, els.modelSelect.value);
    els.apiKeyStatus.className = `field-status ${res.ok ? 'ok' : 'err'}`;
    els.apiKeyStatus.textContent = res.message;
  });

  els.genTokenBtn.addEventListener('click', () => {
    els.cloudTokenInput.value = generateRandomCloudToken();
    showToast('已產生新專屬密鑰，請記得同步貼到 YouTubeSubVault.gs');
  });

  els.testCloudBtn.addEventListener('click', async () => {
    els.cloudStatus.className = 'field-status';
    els.cloudStatus.textContent = '連線測試中…';
    const res = await testCloudVaultConnection({
      cloudSyncUrl: els.cloudUrlInput.value,
      cloudSyncToken: els.cloudTokenInput.value,
    });
    els.cloudStatus.className = `field-status ${res.ok ? 'ok' : 'err'}`;
    els.cloudStatus.textContent = res.message;
  });

  els.copyGasCodeBtn.addEventListener('click', async () => {
    const token = els.cloudTokenInput.value.trim() || generateRandomCloudToken();
    els.cloudTokenInput.value = token;
    const code = buildGasVaultScriptTemplate(token);
    await navigator.clipboard.writeText(code);
    showToast('✅ 已複製 YouTubeSubVault.gs 程式碼（含專屬密鑰）！', 3200);
  });

  els.copyShareLinkBtn.addEventListener('click', async () => {
    const tmp = {
      cloudSyncUrl: els.cloudUrlInput.value.trim(),
      cloudSyncToken: els.cloudTokenInput.value.trim(),
      model: els.modelSelect.value,
    };
    if (!tmp.cloudSyncUrl || !tmp.cloudSyncToken) {
      showToast('請先填妥雲端端點與密鑰再產生同步連結');
      return;
    }
    const token = encodeDeviceSyncHash(tmp, { includeApiKey: false });
    const shareUrl = `${window.location.origin}${window.location.pathname}${state.videoId ? `?v=${state.videoId}` : ''}#cfg=${token}`;
    await navigator.clipboard.writeText(shareUrl);
    showToast('✅ 已複製跨裝置同步連結（不含 API Key），貼到手機開一次就完成同步！', 4000);
  });

  els.saveSettingsBtn.addEventListener('click', async () => {
    state.settings.apiKey = els.apiKeyInput.value.trim();
    state.settings.model = els.modelSelect.value;
    state.settings.targetLang = els.targetLangSelect.value;
    state.settings.glossary = els.glossaryInput.value.trim();
    state.settings.cloudSyncUrl = els.cloudUrlInput.value.trim();
    state.settings.cloudSyncToken = els.cloudTokenInput.value.trim();
    saveSettings();
    applyUiPrefs();
    closeModal('settingsModal');
    showToast('✅ 設定已儲存');
    await refreshAllLibraries();
  });

  // Desktop & Google TV Remote (D-Pad) keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (state.tvMode) wakeTvHud();

    if (e.key === 'Escape' && state.tvMode) {
      e.preventDefault();
      exitTvMode();
    } else if ((e.key === ' ' || e.key === 'Enter') && state.tvMode && state.player) {
      e.preventDefault();
      if (state.isPlaying) state.player.pauseVideo?.();
      else state.player.playVideo?.();
    } else if (e.key === 'ArrowUp' && state.tvMode) {
      e.preventDefault();
      els.fontUpBtn.click();
    } else if (e.key === 'ArrowDown' && state.tvMode) {
      e.preventDefault();
      els.fontDownBtn.click();
    } else if (e.key === '[') shiftOffset(-0.2);
    else if (e.key === ']') shiftOffset(0.2);
    else if (e.key === 'b' || e.key === 'B') els.toggleBilingualBtn.click();
    else if (e.key === 'ArrowLeft' && state.player?.seekTo) {
      e.preventDefault();
      const step = state.tvMode ? 10 : 5;
      const t = Math.max(0, getPreciseCurrentTime() - step);
      state.player.seekTo(t, true);
      resetSyncClock(t);
    } else if (e.key === 'ArrowRight' && state.player?.seekTo) {
      e.preventDefault();
      const step = state.tvMode ? 10 : 5;
      const t = getPreciseCurrentTime() + step;
      state.player.seekTo(t, true);
      resetSyncClock(t);
    }
  });
}

// ============================================================================
// Boot
// ============================================================================

async function boot() {
  // On mobile portrait, default transcript open below player for natural scrolling; on desktop keep open cleanly
  if (window.innerWidth <= 1080 && localStorage.getItem(SETTINGS_KEY) === null) {
    state.settings.transcriptOpen = true;
  }

  checkIncomingConfigHash();
  applyUiPrefs();
  bindEvents();
  startSyncLoop();
  loadYouTubeApiScript();
  await refreshAllLibraries();

  const params = new URLSearchParams(window.location.search);
  const urlVid = parseYouTubeVideoId(params.get('v') || params.get('url') || '');
  const wantTv = params.get('tv') === '1';
  const startParam = parseFloat(params.get('t') || '0');
  state.initialStartSec = Number.isFinite(startParam) && startParam > 0 ? startParam : 0;
  state.initialAutoplay = params.get('autoplay') === '1' || wantTv;

  if (urlVid) {
    await openVideo(urlVid, { autoTranslateIfMissing: true });
    if (wantTv) {
      enterTvMode({ requestFullscreen: false });
    }
  }
}

boot();
