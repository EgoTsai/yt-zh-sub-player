/**
 * yt-gemini.js — Browser-Direct Gemini API YouTube Video Subtitle Translator (v1.0)
 *
 * Works identically on Mobile, Tablet, and Desktop browsers (no extension, no download!):
 * Passes public YouTube URLs directly to Gemini Interactions API (`v1/interactions`)
 * with static time-interval clipping (`start_offset` / `end_offset`), with automatic
 * graceful fallback to low-FPS video mode and `v1beta generateContent` `videoMetadata`.
 */

const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1/interactions';
const GENERATE_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export const USD_TO_TWD = 32;

export const MODEL_OPTIONS = [
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite（最省・超快）', input: 0.30, output: 2.50 },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash（均衡・高準度）', input: 0.75, output: 3.75 },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen（旗艦口語翻譯）', input: 1.50, output: 7.50 },
];

export const TARGET_LANGUAGES = {
  'zh-TW': {
    label: '繁體中文（台灣）',
    instruction: '自然流暢、符合台灣日常語氣的繁體中文（絕不使用簡體字，也絕不直接留原文）',
  },
  'zh-CN': {
    label: '简体中文',
    instruction: '自然流畅的简体中文（绝不直接留原文）',
  },
};

export function redactSecrets(text) {
  return String(text || '').replace(/AIza[0-9A-Za-z_-]{20,}/g, '[API_KEY_REDACTED]');
}

function getModelInfo(modelId) {
  return MODEL_OPTIONS.find((m) => m.id === modelId) || { id: modelId, input: 0.75, output: 3.75 };
}

export function calculateCostUsd(modelId, usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const info = getModelInfo(modelId);
  const inputTok = Number(usage.total_input_tokens ?? usage.promptTokenCount ?? 0) || 0;
  const outTok = Number(usage.total_output_tokens ?? usage.responseTokenCount ?? usage.candidatesTokenCount ?? 0) || 0;
  const thoughtTok = Number(usage.total_thought_tokens ?? usage.thoughtsTokenCount ?? 0) || 0;
  return (inputTok / 1_000_000) * info.input + ((outTok + thoughtTok) / 1_000_000) * info.output;
}

const SUBTITLE_SCHEMA = {
  type: 'object',
  properties: {
    detected_language: {
      type: 'string',
      description: 'Primary spoken language code such as zh, en, ja, ko, es, fr',
    },
    is_native_chinese: {
      type: 'boolean',
      description: 'True ONLY if the primary spoken audio in this video is already Mandarin/Cantonese/Taiwanese Chinese and does not need Chinese translation',
    },
    cues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          start: {
            type: 'number',
            description: 'Start time in seconds relative to the start of THIS clipped segment (0.0 to clip duration)',
          },
          end: {
            type: 'number',
            description: 'End time in seconds relative to the start of THIS clipped segment',
          },
          original: {
            type: 'string',
            description: 'Spoken original language line',
          },
          translation: {
            type: 'string',
            description: 'Natural translated subtitle line in the requested Chinese variant',
          },
        },
        required: ['start', 'end', 'original', 'translation'],
      },
    },
  },
  required: ['detected_language', 'is_native_chinese', 'cues'],
};

function extractText(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.output_text === 'string' && data.output_text) return data.output_text;
  if (Array.isArray(data.steps)) {
    for (let i = data.steps.length - 1; i >= 0; i--) {
      const step = data.steps[i];
      if (step?.type === 'model_output' && Array.isArray(step.content)) {
        const text = step.content.filter((b) => b?.type === 'text' && b.text).map((b) => b.text).join('');
        if (text) return text;
      }
    }
  }
  const parts = data.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    return parts.filter((p) => p?.text && !p.thought).map((p) => p.text).join('');
  }
  return '';
}

function parseJsonSafe(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    const m = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (m) {
      try { return JSON.parse(m[1].trim()); } catch {}
    }
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a !== -1 && b > a) {
      try { return JSON.parse(s.slice(a, b + 1)); } catch {}
    }
  }
  return null;
}

function parseTimeVal(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
  const str = String(val || '').trim();
  if (!str) return NaN;
  if (/^\d+(\.\d+)?s?$/i.test(str)) return parseFloat(str);
  const parts = str.split(':').map((x) => parseFloat(x));
  if (parts.some((n) => Number.isNaN(n))) return NaN;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return NaN;
}

export function normalizeSegmentCues(rawCues, chunkStart, chunkEnd) {
  if (!Array.isArray(rawCues) || rawCues.length === 0) return [];
  const clipDur = Math.max(1, chunkEnd - chunkStart);
  const parsed = [];

  for (const item of rawCues) {
    if (!item || typeof item !== 'object') continue;
    const start = parseTimeVal(item.start);
    const end = parseTimeVal(item.end);
    const translation = String(item.translation || '').trim();
    const original = String(item.original || '').trim();
    if ((!translation && !original) || Number.isNaN(start)) continue;
    parsed.push({
      rawStart: start,
      rawEnd: Number.isNaN(end) || end <= start ? start + 2.4 : end,
      original,
      translation: translation || original,
    });
  }
  if (!parsed.length) return [];

  // Auto-detect whether Gemini returned clip-relative (0..clipDur) or absolute (chunkStart..chunkEnd) seconds
  let isAbsolute = false;
  if (chunkStart >= 45) {
    const absHits = parsed.filter((c) => c.rawStart >= chunkStart - 4 && c.rawStart <= chunkEnd + 4).length;
    const relHits = parsed.filter((c) => c.rawStart >= 0 && c.rawStart <= clipDur + 4).length;
    if (absHits > relHits) isAbsolute = true;
  }

  const out = [];
  for (const c of parsed) {
    let s = isAbsolute ? c.rawStart : chunkStart + c.rawStart;
    let e = isAbsolute ? c.rawEnd : chunkStart + c.rawEnd;
    if (s < chunkStart - 2 || s > chunkEnd + 2) continue;
    s = Math.max(chunkStart, Math.min(chunkEnd - 0.15, s));
    e = Math.max(s + 0.55, Math.min(chunkEnd + 1.2, e));
    out.push({
      start: Number(s.toFixed(2)),
      end: Number(e.toFixed(2)),
      original: c.original,
      translation: c.translation,
    });
  }

  out.sort((a, b) => a.start - b.start);
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i].end > out[i + 1].start + 0.08) {
      out[i].end = Math.max(out[i].start + 0.45, out[i + 1].start);
    }
  }
  return out;
}

function buildPrompt({ durationSec, targetLang = 'zh-TW', glossary = '', previousContext = '', videoTitle = '' }) {
  const langCfg = TARGET_LANGUAGES[targetLang === 'zh-CN' ? 'zh-CN' : 'zh-TW'];
  const durStr = Number(durationSec).toFixed(1);
  return [
    `你是專業 YouTube 影視雙語字幕翻譯師。這段影片片段長度精確為 ${durStr} 秒，請細心聆聽所有角色對白、旁白與有意義的歌詞，轉寫並翻譯成精準對嘴的雙語字幕。`,
    videoTitle ? `影片標題參考（協助人名與語境準確）：${videoTitle}` : '',
    `規則：`,
    `1. start 與 end 必須以「本片段開頭為 0.0 秒」起算（範圍 0.0 到 ${durStr} 秒），精準貼合人聲開口與停頓（誤差務必 < 0.4 秒）；單句約 1.2～4.2 秒、每行中文字幕不超過 24 字，好讀不遮擋。`,
    `2. translation 一律輸出${langCfg.instruction}；original 保留原語言口說內容。`,
    `3. 保持角色口吻自然傳神，不要硬翻或漏句；若完全沒有人聲對話，回傳空陣列 cues: []。`,
    `4. 原生中文偵測：若影片主要口說語音本來就是中文（國語／普通話／粵語／台語），請直接將 is_native_chinese 設為 true、detected_language 設為 "zh"，且 cues 回傳空陣列 []，不要翻譯！`,
    glossary ? `專有名詞對照：${glossary.slice(0, 500)}` : '',
    previousContext ? `前段尾聲台詞參考（維持人名語氣一致，勿重複）：${previousContext.slice(-140)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function postInteractions(apiKey, body, signal) {
  const resp = await fetch(INTERACTIONS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey.trim(),
    },
    body: JSON.stringify(body),
    signal,
  });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!resp.ok) {
    const err = new Error(redactSecrets(json?.error?.message || text.slice(0, 260) || `HTTP ${resp.status}`));
    err.status = resp.status;
    throw err;
  }
  return json;
}

async function postGenerateContent(apiKey, model, parts, signal) {
  const url = `${GENERATE_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
        responseSchema: SUBTITLE_SCHEMA,
      },
    }),
    signal,
  });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!resp.ok) {
    const err = new Error(redactSecrets(json?.error?.message || text.slice(0, 260) || `HTTP ${resp.status}`));
    err.status = resp.status;
    throw err;
  }
  return json;
}

export async function translateYouTubeSegment({
  apiKey,
  model = 'gemini-3.5-flash-lite',
  videoId,
  startSec = 0,
  endSec = 90,
  targetLang = 'zh-TW',
  glossary = '',
  previousContext = '',
  videoTitle = '',
  signal,
  onUsage = null,
}) {
  if (!apiKey || !apiKey.trim()) throw new Error('請先在右上角 ⚙️ 設定 Gemini API Key');
  const ytUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const startOffset = `${Math.max(0, Math.floor(startSec))}s`;
  const endOffset = `${Math.max(Math.floor(startSec) + 2, Math.ceil(endSec))}s`;
  const prompt = buildPrompt({
    durationSec: Math.max(2, endSec - startSec),
    targetLang,
    glossary,
    previousContext,
    videoTitle,
  });

  const thinkingLevel = model.includes('flash-lite') ? 'minimal' : 'low';
  let data = null;

  // Attempt 1: Interactions API with audio layer only (cheapest + fastest)
  try {
    data = await postInteractions(
      apiKey,
      {
        model,
        store: false,
        input: [
          {
            type: 'video',
            uri: ytUrl,
            processing: {
              type: 'static',
              start_offset: startOffset,
              end_offset: endOffset,
              content_layers: ['audio'],
            },
          },
          { type: 'text', text: prompt },
        ],
        generation_config: { thinking_level: thinkingLevel },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: SUBTITLE_SCHEMA,
        },
      },
      signal
    );
  } catch (err1) {
    if (err1.name === 'AbortError' || err1.status === 401 || err1.status === 403 || err1.status === 429) {
      throw err1;
    }
    // Attempt 2: Interactions API with low-FPS static video + audio
    try {
      data = await postInteractions(
        apiKey,
        {
          model,
          store: false,
          input: [
            {
              type: 'video',
              uri: ytUrl,
              processing: {
                type: 'static',
                start_offset: startOffset,
                end_offset: endOffset,
                fps: 0.25,
              },
            },
            { type: 'text', text: prompt },
          ],
          generation_config: { thinking_level: thinkingLevel },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: SUBTITLE_SCHEMA,
          },
        },
        signal
      );
    } catch (err2) {
      if (err2.name === 'AbortError' || err2.status === 401 || err2.status === 403 || err2.status === 429) {
        throw err2;
      }
      // Attempt 3: Classic generateContent REST fallback with videoMetadata clipping
      data = await postGenerateContent(
        apiKey,
        model,
        [
          {
            fileData: { fileUri: ytUrl },
            videoMetadata: { startOffset, endOffset, fps: 0.25 },
          },
          { text: prompt },
        ],
        signal
      );
    }
  }

  const usage = data.usage || data.usageMetadata;
  if (onUsage && usage) {
    try { onUsage({ model, usage, costUsd: calculateCostUsd(model, usage) }); } catch {}
  }

  const parsed = parseJsonSafe(extractText(data));
  if (!parsed) throw new Error('字幕 JSON 解析失敗');

  const detectedLanguage = String(parsed.detected_language || '').trim().toLowerCase();
  const isNativeChinese =
    Boolean(parsed.is_native_chinese) ||
    /^(zh|zh-tw|zh-cn|zh-hk|zh-hant|zh-hans|cmn|yue|chinese|mandarin|cantonese)$/.test(detectedLanguage);

  return {
    detectedLanguage,
    isNativeChinese,
    cues: isNativeChinese ? [] : normalizeSegmentCues(parsed.cues, startSec, endSec),
  };
}

export async function testGeminiApiKey(apiKey, model = 'gemini-3.5-flash-lite') {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) return { ok: false, message: '請先輸入 Gemini API Key' };
  const t0 = performance.now();
  try {
    await postInteractions(cleanKey, {
      model,
      store: false,
      input: '請只回覆 OK',
      generation_config: { max_output_tokens: 12, thinking_level: 'minimal' },
    });
    return { ok: true, message: `連線成功！（${model}，回應 ${Math.round(performance.now() - t0)}ms）` };
  } catch (err) {
    return { ok: false, message: `連線失敗：${redactSecrets(err.message)}` };
  }
}
