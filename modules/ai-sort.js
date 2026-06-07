// AI Features — optional Gemini API enhancements
// 1. Smart folder sorting (when local pattern confidence < 40%)
// 2. Auto-tagging (generate relevant tags from metadata)
// 3. Title cleanup (remove junk from video titles)
// 4. Annotation (generate brief summary)
// 5. Smart rename (create titles for garbage-named files)
// 6. Batch reorg (analyze history and suggest folder restructuring)
// Falls back gracefully if offline/rate-limited/no API key

const https = require('https');
const state = require('./state');
const contentFilter = require('./content-filter');

const API_BASE_TEMPLATE = 'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent';
const TIMEOUT_MS = 5000;
const DEFAULT_RATE_DELAY_MS = 200;
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash-lite';
const GEMINI_KEY_QUOTA_BLOCK_MS = 24 * 60 * 60 * 1000;

const MODEL_CONFIG = Object.freeze({
  'gemini-2.5-flash-lite': Object.freeze({
    label: '2.5 Flash-Lite',
    description: 'Cheapest 2.5 model for high-volume sorting and metadata cleanup',
    structuredOutput: true,
    tier: 'cheap'
  }),
  'gemini-2.5-flash': Object.freeze({
    label: '2.5 Flash',
    description: 'Stronger 2.5 model for messy metadata and ambiguous folder choices',
    structuredOutput: true,
    tier: 'balanced'
  }),
  'gemini-2.5-pro': Object.freeze({
    label: '2.5 Pro',
    description: 'Best for complex library analysis, slower and more limited',
    structuredOutput: true,
    tier: 'deep'
  })
});

const LEGACY_MODEL_ALIASES = Object.freeze({
  'gemini-2.0-flash': DEFAULT_GEMINI_MODEL,
  'gemini-2.0-flash-lite': DEFAULT_GEMINI_MODEL,
  'gemini-3-flash-preview': DEFAULT_GEMINI_MODEL
});

function normalizeModelName(model) {
  var name = String(model || '').trim();
  if (!name) return DEFAULT_GEMINI_MODEL;
  if (LEGACY_MODEL_ALIASES[name]) return LEGACY_MODEL_ALIASES[name];
  return MODEL_CONFIG[name] ? name : DEFAULT_GEMINI_MODEL;
}

function getCurrentModel() {
  return normalizeModelName(state.settings && state.settings.geminiModel);
}

function getModelConfig(model) {
  var normalized = normalizeModelName(model);
  return Object.assign({ id: normalized }, MODEL_CONFIG[normalized]);
}

function getAvailableModels() {
  return Object.keys(MODEL_CONFIG).map(function(id) {
    return getModelConfig(id);
  });
}

function getApiBase(model) {
  var resolvedModel = normalizeModelName(model || getCurrentModel());
  return API_BASE_TEMPLATE.replace('{model}', resolvedModel);
}

let callbacks = {};
let lastCallAt = 0;
let rateDelayMs = DEFAULT_RATE_DELAY_MS;
let testGeminiResponder = null;
const MAX_LOG_ENTRIES = 100;
var _lastHttpError = null;

// Gemini API key pool. Settings keep the actual keys; public status only returns masked values.
function hashKey(value) {
  var hash = 0;
  var text = String(value || '');
  for (var i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
}

function parseGeminiKeyText(value) {
  return String(value || '')
    .split(/[\s,;]+/)
    .map(function(part) { return part.trim(); })
    .filter(function(part) { return part.length >= 12; });
}

function readGeminiKey(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return entry.trim();
  return String(entry.key || entry.value || '').trim();
}

function makeGeminiKeyId(key) {
  return 'gk_' + hashKey(key) + '_' + key.slice(-4).replace(/[^a-z0-9]/gi, '');
}

function maskGeminiKey(key) {
  var text = String(key || '');
  if (!text) return '';
  if (text.length <= 10) return text[0] + '...' + text.slice(-2);
  return text.slice(0, 6) + '...' + text.slice(-4);
}

function toCounter(value) {
  var n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function normalizeGeminiApiKeySettings(settingsObj) {
  var target = settingsObj || {};
  var previous = {};
  (Array.isArray(target.geminiApiKeys) ? target.geminiApiKeys : []).forEach(function(entry) {
    var key = readGeminiKey(entry);
    if (key && typeof entry === 'object') previous[key] = entry;
  });

  var rawKeys = [];
  (Array.isArray(target.geminiApiKeys) ? target.geminiApiKeys : []).forEach(function(entry) {
    if (typeof entry === 'string') {
      rawKeys = rawKeys.concat(parseGeminiKeyText(entry));
      return;
    }
    var key = readGeminiKey(entry);
    if (key) rawKeys.push(key);
  });
  rawKeys = rawKeys.concat(parseGeminiKeyText(target.geminiApiKey));

  var seen = {};
  var keys = rawKeys.filter(function(key) {
    if (!key || seen[key]) return false;
    seen[key] = true;
    return true;
  });

  var entries = keys.map(function(key, index) {
    var old = previous[key] || {};
    return {
      id: old.id || makeGeminiKeyId(key),
      key: key,
      label: old.label || ('Key ' + (index + 1)),
      calls: toCounter(old.calls),
      success: toCounter(old.success),
      fail: toCounter(old.fail),
      quotaHits: toCounter(old.quotaHits),
      quotaBlockedUntil: toCounter(old.quotaBlockedUntil),
      lastUsedAt: toCounter(old.lastUsedAt),
      lastError: String(old.lastError || '').slice(0, 120),
      lastStatus: String(old.lastStatus || '')
    };
  });

  var activeIndex = Number(target.geminiActiveKeyIndex);
  if (!Number.isFinite(activeIndex) || activeIndex < 0) activeIndex = 0;
  activeIndex = Math.min(entries.length ? entries.length - 1 : 0, Math.floor(activeIndex));

  target.geminiApiKeys = entries;
  target.geminiActiveKeyIndex = activeIndex;
  target.geminiApiKey = entries[activeIndex] ? entries[activeIndex].key : '';
  return target;
}

function getGeminiKeyEntries() {
  if (!state.settings) return [];
  normalizeGeminiApiKeySettings(state.settings);
  return state.settings.geminiApiKeys || [];
}

function isGeminiQuotaError(error) {
  return /(HTTP 429|RESOURCE_EXHAUSTED|quota|rate limit|rate-limit|too many requests|exceeded)/i.test(String(error || ''));
}

function findNextAvailableKeyIndex(entries, startAfter) {
  if (!entries || !entries.length) return -1;
  var now = Date.now();
  var start = Number(startAfter);
  if (!Number.isFinite(start)) start = -1;
  for (var offset = 1; offset <= entries.length; offset++) {
    var index = (start + offset) % entries.length;
    if (!entries[index].quotaBlockedUntil || entries[index].quotaBlockedUntil <= now) return index;
  }
  return -1;
}

function selectGeminiKey() {
  var entries = getGeminiKeyEntries();
  if (!entries.length) return null;
  var active = Number(state.settings.geminiActiveKeyIndex) || 0;
  var now = Date.now();
  for (var offset = 0; offset < entries.length; offset++) {
    var index = (active + offset) % entries.length;
    var entry = entries[index];
    if (!entry.quotaBlockedUntil || entry.quotaBlockedUntil <= now) {
      state.settings.geminiActiveKeyIndex = index;
      state.settings.geminiApiKey = entry.key;
      return { entry: entry, index: index, total: entries.length };
    }
  }
  return null;
}

function notifyGeminiKeyStateChanged() {
  if (callbacks && typeof callbacks.onGeminiKeyStateChanged === 'function') {
    try { callbacks.onGeminiKeyStateChanged(getGeminiKeySummary()); } catch (e) {}
  }
}

function recordGeminiKeyResult(selection, success, error) {
  if (!selection || !state.settings) return;
  var entries = getGeminiKeyEntries();
  var entry = entries[selection.index];
  if (!entry) return;

  var now = Date.now();
  entry.calls = toCounter(entry.calls) + 1;
  entry.lastUsedAt = now;
  if (success) {
    entry.success = toCounter(entry.success) + 1;
    entry.lastStatus = 'ok';
    entry.lastError = '';
    state.settings.geminiActiveKeyIndex = selection.index;
    state.settings.geminiApiKey = entry.key;
  } else {
    entry.fail = toCounter(entry.fail) + 1;
    entry.lastStatus = isGeminiQuotaError(error) ? 'quota' : 'error';
    entry.lastError = String(error || 'empty response').slice(0, 120);
    if (isGeminiQuotaError(error)) {
      entry.quotaHits = toCounter(entry.quotaHits) + 1;
      entry.quotaBlockedUntil = now + GEMINI_KEY_QUOTA_BLOCK_MS;
      var next = findNextAvailableKeyIndex(entries, selection.index);
      if (next >= 0) {
        state.settings.geminiActiveKeyIndex = next;
        state.settings.geminiApiKey = entries[next].key;
      }
    }
  }
  notifyGeminiKeyStateChanged();
}

function getGeminiKeySummary() {
  var entries = getGeminiKeyEntries();
  var activeIndex = state.settings ? Number(state.settings.geminiActiveKeyIndex) || 0 : 0;
  var now = Date.now();
  var available = 0;
  var quotaBlocked = 0;
  var totalCalls = 0;
  var totalSuccess = 0;
  var totalFail = 0;

  var keys = entries.map(function(entry, index) {
    var blocked = !!(entry.quotaBlockedUntil && entry.quotaBlockedUntil > now);
    if (blocked) quotaBlocked++; else available++;
    totalCalls += toCounter(entry.calls);
    totalSuccess += toCounter(entry.success);
    totalFail += toCounter(entry.fail);
    return {
      id: entry.id,
      label: entry.label || ('Key ' + (index + 1)),
      masked: maskGeminiKey(entry.key),
      active: index === activeIndex,
      blocked: blocked,
      blockedUntil: entry.quotaBlockedUntil || 0,
      calls: toCounter(entry.calls),
      success: toCounter(entry.success),
      fail: toCounter(entry.fail),
      quotaHits: toCounter(entry.quotaHits),
      lastUsedAt: entry.lastUsedAt || 0,
      lastError: entry.lastError || '',
      lastStatus: entry.lastStatus || ''
    };
  });

  return {
    total: entries.length,
    activeIndex: activeIndex,
    activeMasked: entries[activeIndex] ? maskGeminiKey(entries[activeIndex].key) : '',
    available: available,
    quotaBlocked: quotaBlocked,
    totalCalls: totalCalls,
    totalSuccess: totalSuccess,
    totalFail: totalFail,
    keys: keys
  };
}

function addGeminiApiKeys(rawValue) {
  if (!state.settings) state.settings = {};
  normalizeGeminiApiKeySettings(state.settings);
  var existing = state.settings.geminiApiKeys || [];
  var seen = {};
  existing.forEach(function(entry) { if (entry.key) seen[entry.key] = true; });
  var added = 0;
  parseGeminiKeyText(rawValue).forEach(function(key) {
    if (seen[key]) return;
    seen[key] = true;
    existing.push({
      id: makeGeminiKeyId(key),
      key: key,
      label: 'Key ' + (existing.length + 1),
      calls: 0,
      success: 0,
      fail: 0,
      quotaHits: 0,
      quotaBlockedUntil: 0,
      lastUsedAt: 0,
      lastError: '',
      lastStatus: ''
    });
    added++;
  });
  state.settings.geminiApiKeys = existing;
  normalizeGeminiApiKeySettings(state.settings);
  notifyGeminiKeyStateChanged();
  return added;
}

function removeGeminiApiKey(id) {
  if (!state.settings) return false;
  normalizeGeminiApiKeySettings(state.settings);
  var before = state.settings.geminiApiKeys.length;
  state.settings.geminiApiKeys = state.settings.geminiApiKeys.filter(function(entry) {
    return entry.id !== id;
  });
  normalizeGeminiApiKeySettings(state.settings);
  notifyGeminiKeyStateChanged();
  return state.settings.geminiApiKeys.length !== before;
}

function resetGeminiKeyQuota(id) {
  if (!state.settings) return 0;
  var count = 0;
  getGeminiKeyEntries().forEach(function(entry) {
    if (id && entry.id !== id) return;
    entry.quotaBlockedUntil = 0;
    if (entry.lastStatus === 'quota') entry.lastStatus = '';
    if (/quota|HTTP 429|RESOURCE_EXHAUSTED/i.test(entry.lastError || '')) entry.lastError = '';
    count++;
  });
  normalizeGeminiApiKeySettings(state.settings);
  notifyGeminiKeyStateChanged();
  return count;
}

// ── AI Activity Log & Stats ──

const aiLog = [];
const aiStats = {
  sort: createEmptyStats(),
  tags: createEmptyStats(),
  titleCleanup: createEmptyStats(),
  annotation: createEmptyStats(),
  smartRename: createEmptyStats(),
  reorg: createEmptyStats()
};

function createEmptyStats() {
  return { calls: 0, success: 0, fail: 0, totalMs: 0, structured: 0 };
}

function logAiCall(feature, input, result, durationMs, error, meta) {
  // Enrich error with HTTP details if available
  var errorStr = error ? String(error).slice(0, 120) : null;
  if (errorStr === 'empty response' && _lastHttpError) {
    errorStr = _lastHttpError;
  }
  var callMeta = meta || {};
  var entry = {
    feature: feature,
    input: (input || '').slice(0, 80),
    result: result === null ? 'null' : typeof result === 'string' ? result.slice(0, 100) : JSON.stringify(result).slice(0, 100),
    success: result !== null && !errorStr,
    error: errorStr,
    durationMs: durationMs,
    time: new Date().toISOString(),
    model: callMeta.model || getCurrentModel(),
    structuredOutput: callMeta.structuredOutput === true,
    apiKeyLabel: callMeta.apiKeyLabel || '',
    apiKeyMasked: callMeta.apiKeyMasked || ''
  };
  aiLog.unshift(entry);
  if (aiLog.length > MAX_LOG_ENTRIES) aiLog.length = MAX_LOG_ENTRIES;

  var s = aiStats[feature];
  if (s) {
    s.calls++;
    if (entry.success) s.success++; else s.fail++;
    if (entry.structuredOutput) s.structured++;
    s.totalMs += durationMs || 0;
  }
}

function getLog() { return aiLog; }
function getStats() { return aiStats; }
function clearLog() { aiLog.length = 0; Object.keys(aiStats).forEach(function(k) { aiStats[k] = createEmptyStats(); }); }

function init(cb) { callbacks = cb || {}; }

function isAvailable() {
  // AI sort is active whenever smart sort is on and a key is configured — no separate toggle needed
  return !!(state.settings && state.settings.smartSort && getGeminiKeyEntries().length);
}

function isKeyConfigured() {
  return !!(state.settings && getGeminiKeyEntries().length);
}

// ── Rate limiter ──

async function rateLimit() {
  if (rateDelayMs <= 0) return;
  const now = Date.now();
  const elapsed = now - lastCallAt;
  if (elapsed < rateDelayMs) {
    await new Promise(r => setTimeout(r, rateDelayMs - elapsed));
  }
  lastCallAt = Date.now();
}

// ── Shared metadata helpers ──

function getItemMeta(item) {
  return item.meta || item.richMeta || {};
}

function getItemDomain(item, meta) {
  let domain = meta.domain || '';
  if (!domain && item.url) { try { domain = new URL(item.url).hostname.replace(/^www\./, ''); } catch {} }
  return domain;
}

function getItemUploader(item, meta) {
  return meta.channel || meta.uploader || meta.artist || item.metaChannel || item.metaUploader || item.artist || '';
}

function getItemArtist(item, meta) {
  return meta.artist || meta.trackArtist || item.artist || item.metaArtist || '';
}

function getItemAlbum(item, meta) {
  return meta.album || item.album || item.metaAlbum || '';
}

function getItemExtension(item, meta) {
  var ext = item.ext || meta.ext || meta.extension || '';
  if (!ext && item.filePath) {
    var match = String(item.filePath).match(/\.([a-z0-9]+)$/i);
    if (match) ext = match[1];
  }
  if (!ext && item.name) {
    var nameMatch = String(item.name).match(/\.([a-z0-9]+)$/i);
    if (nameMatch) ext = nameMatch[1];
  }
  ext = String(ext || '').replace(/^\./, '').toLowerCase();
  return ext;
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return value.split(',').map(function(part) { return part.trim(); }).filter(Boolean);
  return [];
}

function getFolderName(folder) {
  return typeof folder === 'string' ? folder : (folder && folder.name) || '';
}

function flattenFolders(folders) {
  var out = [];
  var seen = {};

  function visit(folder, parentId, parentPath) {
    if (!folder || typeof folder === 'string') {
      if (folder) out.push(folder);
      return;
    }
    if (folder.id && seen[folder.id]) return;
    if (folder.id) seen[folder.id] = true;
    var name = getFolderName(folder);
    var pathValue = folder.folderPath || folder.path || (parentPath ? parentPath + ' / ' + name : name);
    out.push(Object.assign({}, folder, {
      parent: folder.parent || folder.parentId || parentId || null,
      parentId: folder.parent || folder.parentId || parentId || null,
      folderPath: pathValue,
      path: pathValue
    }));
    (folder.children || []).forEach(function(child) {
      visit(child, folder.id || parentId || null, pathValue);
    });
  }

  (folders || []).forEach(function(folder) {
    visit(folder, folder && (folder.parent || folder.parentId) || null, '');
  });
  return out;
}

function normalizeFolderPath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\s*>\s*/g, '/')
    .replace(/\s*\/\s*/g, ' / ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function buildFolderLookup(folders) {
  var list = flattenFolders(folders || []).filter(Boolean);
  var byId = {};
  list.forEach(function(folder) {
    if (folder && typeof folder !== 'string' && folder.id) byId[folder.id] = folder;
  });

  function pathFor(folder, seen) {
    if (!folder || typeof folder === 'string') return getFolderName(folder);
    if (folder.folderPath) return folder.folderPath;
    if (folder.path) return folder.path;
    var name = getFolderName(folder);
    var parentId = folder.parent || folder.parentId;
    if (!parentId || !byId[parentId] || seen[parentId]) return name;
    seen[parentId] = true;
    var parentPath = pathFor(byId[parentId], seen);
    return parentPath ? parentPath + ' / ' + name : name;
  }

  return list.map(function(folder) {
    var name = getFolderName(folder);
    return {
      folder: folder,
      id: folder && typeof folder !== 'string' ? folder.id || null : null,
      name: name,
      path: pathFor(folder, {})
    };
  });
}

function resolveFolderMatch(parsed, folders) {
  var lookup = buildFolderLookup(folders);
  var wantedId = parsed.folderId || parsed.id || null;
  var wantedPath = parsed.folderPath || parsed.path || parsed.fullPath || '';
  var wantedName = parsed.folder || parsed.name || '';
  var normalizedPath = normalizeFolderPath(wantedPath || wantedName);
  var normalizedName = normalizeFolderPath(wantedName);

  if (wantedId) {
    var byId = lookup.find(function(entry) { return String(entry.id) === String(wantedId); });
    if (byId) return byId;
  }

  if (normalizedPath) {
    var byPath = lookup.find(function(entry) { return normalizeFolderPath(entry.path) === normalizedPath; });
    if (byPath) return byPath;
  }

  if (normalizedName) {
    var byName = lookup.filter(function(entry) { return normalizeFolderPath(entry.name) === normalizedName; });
    if (byName.length) return byName[0];
  }

  return null;
}

// ── 1. Folder Sorting ──

const SORT_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    folder: { type: 'string', description: 'Leaf folder name to use or create' },
    folderPath: { type: 'string', description: 'Full existing folder path when using an existing nested folder' },
    folderPathPlan: { type: 'array', items: { type: 'string' }, description: 'Editable path segments to create when no existing destination fits' },
    proposedFolderPath: { type: 'string', description: 'Full proposed new folder path when no existing destination fits' },
    isNew: { type: 'boolean', description: 'True only when no existing folder fits' },
    parentFolderPath: { type: 'string', description: 'Existing parent path when creating a nested folder' },
    parentFolderId: { type: 'string', description: 'Existing parent id when available' },
    confidence: { type: 'integer', minimum: 0, maximum: 100 },
    reason: { type: 'string', description: 'Brief evidence-based reason' }
  },
  required: ['folder', 'isNew', 'confidence', 'reason']
});

const TAGS_RESPONSE_SCHEMA = Object.freeze({
  type: 'array',
  minItems: 0,
  maxItems: 8,
  items: { type: 'string' }
});

const TITLE_CLEANUP_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    cleanedTitle: { type: 'string' },
    changed: { type: 'boolean' },
    reason: { type: 'string' }
  },
  required: ['cleanedTitle', 'changed']
});

const ANNOTATION_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    summary: { type: 'string' }
  },
  required: ['summary']
});

const RENAME_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    title: { type: 'string' },
    confidence: { type: 'integer', minimum: 0, maximum: 100 },
    reason: { type: 'string' }
  },
  required: ['title', 'confidence']
});

const REORG_RESPONSE_SCHEMA = Object.freeze({
  type: 'array',
  minItems: 0,
  maxItems: 8,
  items: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['merge', 'create', 'rename', 'split'] },
      from: { type: 'array', items: { type: 'string' } },
      into: { type: 'string' },
      name: { type: 'string' },
      to: { type: 'string' },
      folder: { type: 'string' },
      children: { type: 'array', items: { type: 'string' } },
      reason: { type: 'string' }
    },
    required: ['action', 'reason']
  }
});

function clampConfidence(value, fallback) {
  var n = Number(value);
  if (!Number.isFinite(n)) n = fallback;
  return Math.min(95, Math.max(10, Math.round(n)));
}

function sanitizeTitleText(value) {
  return String(value || '')
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
}

function deterministicCleanTitle(title) {
  var value = String(title || '').trim();
  value = value.replace(/\.(mp4|webm|mkv|mov|avi|flv|mp3|m4a|wav|ogg|aac)$/i, '');
  value = value.replace(/https?:\/\/\S+/gi, ' ');
  value = value.replace(/\[[^\]]*\]/g, function(match) {
    return /(hd|uhd|4k|8k|2160p|1440p|1080p|720p|480p|60fps|120fps|youtube|twitter|tiktok|x\.com|official|download)/i.test(match) ? ' ' : match;
  });
  value = value.replace(/\([^)]*\)/g, function(match) {
    return /(official|audio|video|lyrics?|hd|uhd|4k|8k|2160p|1440p|1080p|720p|480p|60fps|120fps|youtube|twitter|tiktok|x\.com|download)/i.test(match) ? ' ' : match;
  });
  value = value.replace(/\b(official music video|official video|official audio|full video|lyric video|lyrics|60fps|120fps|2160p|1440p|1080p|720p|480p|4k|8k|hd|uhd|youtube|twitter|tiktok|x\.com|download)\b/gi, ' ');
  value = value.replace(/\s*[|]\s*/g, ' ');
  value = value.replace(/[_]+/g, ' ');
  value = value.replace(/!+/g, '');
  value = value.replace(/\s+/g, ' ').trim();
  value = value.replace(/^[\s#\-_.|]+|[\s#\-_.|]+$/g, '');
  return value || String(title || '').trim();
}

function parseJsonObjectResponse(response) {
  if (!response) return null;
  var text = String(response).trim();
  try {
    var parsed = JSON.parse(text);
    return parsed && !Array.isArray(parsed) && typeof parsed === 'object' ? parsed : null;
  } catch (e) {}

  var match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    var obj = JSON.parse(match[0]);
    return obj && !Array.isArray(obj) && typeof obj === 'object' ? obj : null;
  } catch (e) {
    return null;
  }
}

function parseJsonArrayResponse(response) {
  if (!response) return null;
  var text = String(response).trim();
  try {
    var parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch (e) {}

  var match = text.match(/\[[\s\S]*\]/);
  if (!match) return null;
  try {
    var arr = JSON.parse(match[0]);
    return Array.isArray(arr) ? arr : null;
  } catch (e) {
    return null;
  }
}

function makeJsonOptions(feature, maxTokens, schema) {
  return {
    feature: feature,
    maxTokens: maxTokens,
    responseMimeType: 'application/json',
    responseSchema: schema,
    structuredOutput: true
  };
}

function splitFolderPath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\s*>\s*/g, '/')
    .split('/')
    .map(function(part) { return part.replace(/\s+/g, ' ').trim(); })
    .filter(Boolean);
}

function normalizeFolderPathPlan(parsed, folderName, parentFolderPath) {
  var rawPlan = parsed.folderPathPlan || parsed.pathPlan || parsed.pathSegments || parsed.segments || null;
  var plan = Array.isArray(rawPlan) ? rawPlan.map(function(part) {
    return String(part || '').replace(/\s+/g, ' ').trim();
  }).filter(Boolean) : [];

  if (!plan.length) {
    var pathValue = parsed.proposedFolderPath || parsed.newFolderPath || parsed.folderPath || parsed.path || '';
    plan = splitFolderPath(pathValue);
  }

  if (!plan.length && parentFolderPath) {
    plan = splitFolderPath(parentFolderPath);
    if (folderName) plan.push(folderName);
  }

  if (!plan.length && folderName) plan = [folderName];
  return plan.slice(0, 6);
}

function findDeepestExistingPath(pathPlan, folders) {
  var best = null;
  var current = [];
  (pathPlan || []).forEach(function(segment) {
    current.push(segment);
    var path = current.join(' / ');
    var match = resolveFolderMatch({ folderPath: path, folder: path }, folders || []);
    if (match) best = { entry: match, depth: current.length, path: match.path || path };
  });
  return best;
}

function titleCaseFolderSegment(value) {
  var text = String(value || '')
    .replace(/[_-]+/g, ' ')
    .replace(/[^a-z0-9 ]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.split(' ').map(function(part) {
    return part ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase() : '';
  }).join(' ').slice(0, 48);
}

function hasAdultSortSignal(item) {
  var meta = getItemMeta(item);
  var parts = [
    item.name,
    item.displayName,
    item.url,
    getItemDomain(item, meta),
    meta.description,
    item.metaDescription
  ].concat(toArray(meta.tags || item.metaTags), toArray(meta.categories || item.metaCategories));
  var text = parts.join(' ');
  if (/\b(adult|nsfw|xxx|porn|explicit|18\+|hentai|jav|pmv|gooner|blowjob|deepthroat|pussy|onlyfans|fansly)\b/i.test(text)) return true;
  try {
    return contentFilter.evaluateItem(item).nsfw === true;
  } catch (e) {
    return false;
  }
}

function hasAdultDestination(folders) {
  return buildFolderLookup(folders || []).some(function(entry) {
    return /\b(adult|nsfw|xxx|hentai|jav|onlyfans|fansly|pmv|hmv)\b/i.test([entry.name, entry.path].join(' '));
  });
}

function isBroadMediaDestination(result) {
  var value = normalizeFolderPath([result.folderPath, result.folderName, result.proposedFolderPath].filter(Boolean).join(' / '));
  return /(^| \/ )(media library|media|videos?|downloads?|unsorted|misc|needs review)( \/ (media library|media|videos?|downloads?|unsorted|misc|needs review))*$/i.test(value);
}

function isAdultCompatibleDestination(result, item) {
  var value = normalizeFolderPath([result.folderPath, result.folderName, result.proposedFolderPath].filter(Boolean).join(' / '));
  if (/\b(adult|nsfw|xxx|hentai|jav|onlyfans|fansly|pmv|hmv)\b/i.test(value)) return true;
  var itemText = '';
  if (item) {
    var meta = getItemMeta(item);
    itemText = [
      item.name,
      item.displayName,
      item.url,
      getItemDomain(item, meta)
    ].concat(toArray(meta.tags || item.metaTags), toArray(meta.categories || item.metaCategories)).join(' ');
  }
  return /\b(hmv|pmv)\b/i.test(itemText) && /music videos?/i.test(value);
}

function inferAdultCategoryFromText(item) {
  var meta = getItemMeta(item);
  var text = [
    item.name,
    item.displayName,
    item.url,
    getItemDomain(item, meta),
    meta.description,
    item.metaDescription
  ].concat(toArray(meta.tags || item.metaTags), toArray(meta.categories || item.metaCategories)).join(' ');
  var matches = [
    [/pmv|gooner/i, 'PMV'],
    [/hentai/i, 'Hentai'],
    [/\bjav\b|javlibrary|javdb|missav/i, 'JAV'],
    [/onlyfans/i, 'OnlyFans'],
    [/fansly/i, 'Fansly'],
    [/cosplay/i, 'Cosplay'],
    [/roleplay/i, 'Roleplay'],
    [/blowjob|deepthroat|road head/i, 'Blowjob'],
    [/car sex/i, 'Car'],
    [/gif/i, 'GIF']
  ];
  for (var i = 0; i < matches.length; i++) {
    if (matches[i][0].test(text)) return matches[i][1];
  }
  return '';
}

function inferAdultCategorySegment(item) {
  var meta = getItemMeta(item);
  var candidates = []
    .concat(toArray(meta.categories || item.metaCategories))
    .concat(toArray(meta.tags || item.metaTags));
  for (var i = 0; i < candidates.length; i++) {
    var raw = String(candidates[i] || '').trim();
    if (!raw || /\b(adult|nsfw|xxx|explicit|18\+|category|categories|video|clip|scene|download)\b/i.test(raw)) continue;
    var segment = titleCaseFolderSegment(raw);
    if (segment) return segment;
  }
  return inferAdultCategoryFromText(item) || 'Review';
}

function applyAdultNewFolderGuardrail(item, folders, result) {
  if (!result || !hasAdultSortSignal(item) || isAdultCompatibleDestination(result, item)) return result;
  var leaf = inferAdultCategorySegment(item);
  var plan = ['NSFW', 'Categories', leaf];
  return Object.assign({}, result, {
    folderId: null,
    folderName: leaf,
    folderPath: '',
    parentFolderId: null,
    parentFolderPath: '',
    folderPathPlan: plan,
    proposedFolderPath: plan.join(' / '),
    isNew: true,
    confidence: Math.min(result.confidence || 70, 82),
    reason: isBroadMediaDestination(result)
      ? 'Adult/NSFW item had no existing adult destination; using editable new folder plan'
      : 'Adult/NSFW item was routed to a non-adult folder; using editable new folder plan'
  });
}

function buildSortPrompt(item, treeContext) {
  const meta = getItemMeta(item);

  let prompt = 'You are a media library organizer. Pick the best folder for this downloaded or selected library media item.\n\n';
  prompt += 'Library folder structure:\n' + (treeContext || '(no folders yet)') + '\n\n';
  prompt += 'Media details:\n';
  prompt += 'Title: ' + (item.name || item.displayName || 'Unknown') + '\n';

  const ext = getItemExtension(item, meta);
  if (ext) prompt += 'File type: ' + ext + '\n';

  const domain = getItemDomain(item, meta);
  if (domain) prompt += 'Source: ' + domain + '\n';

  const uploader = getItemUploader(item, meta);
  if (uploader) prompt += 'Uploader: ' + uploader + '\n';

  const artist = getItemArtist(item, meta);
  if (artist && artist !== uploader) prompt += 'Artist: ' + artist + '\n';

  const album = getItemAlbum(item, meta);
  if (album) prompt += 'Album: ' + album + '\n';

  if (meta.duration) prompt += 'Duration: ' + meta.duration + 's\n';

  const tags = toArray(meta.tags || item.metaTags).slice(0, 8);
  if (tags.length) prompt += 'Tags: ' + tags.join(', ') + '\n';

  const desc = (meta.description || item.metaDescription || '').slice(0, 200);
  if (desc) prompt += 'Description: ' + desc + '\n';

  prompt += '\nRules:\n';
  prompt += '- Prefer the most specific matching subfolder over a broad parent\n';
  prompt += '- For music/audio files, use artist, album, title, and existing music folder patterns\n';
  prompt += '- For HMV, PMV, AMV, or other music-video signals, prefer existing Music Videos subfolders such as HMV, PMV, 3D, Anime, Asian, or Edits when present\n';
  prompt += '- For 2D/3D signals, prefer exact 2D/3D creator or content taxonomy folders when present\n';
  prompt += '- Only suggest a new folder if nothing in the structure fits\n';
  prompt += '- If suggesting a new folder, choose the best existing parent first, then add only the missing child folder\n';
  prompt += '- If suggesting a new folder, propose an editable path plan, not just one leaf, and keep the new leaf short and predictable\n';
  prompt += '- Good new folder leaves are stable categories or creator/source names; never use a noisy full video title as a folder name\n';
  prompt += '- For adult/NSFW material with no obvious existing destination, propose a neutral hierarchy such as NSFW / Categories / [specific category]\n';
  prompt += '- Do not put adult/NSFW material into broad generic folders like Videos, Downloads, Misc, or Media Library when no adult destination exists\n';
  prompt += '- For new creator-based folders, put the creator under the most relevant existing media parent when one exists\n';
  prompt += '- If suggesting a new nested folder under an existing parent, include the existing parent folder path\n';
  prompt += '- Use only the provided library structure; do not invent a folder when an existing path fits\n';
  prompt += '- If the evidence is weak, lower confidence instead of guessing\n';
  prompt += '\nRespond as valid JSON matching this shape:\n';
  prompt += '{ "folder": "folder leaf name", "folderPath": "Parent / Child if existing nested folder", "folderPathPlan": ["Parent", "Child", "Leaf"], "proposedFolderPath": "Parent / Child / Leaf", "isNew": false, "parentFolderPath": "Parent path if creating under an existing parent", "confidence": 0-100, "reason": "brief explanation" }';

  return prompt;
}

async function suggest(item, folders, treeContext) {
  if (!isAvailable()) return null;
  var t0 = Date.now();
  var itemName = item.name || item.displayName || '';

  await rateLimit();

  const prompt = buildSortPrompt(item, treeContext);
  const apiKey = state.settings.geminiApiKey;

  try {
    var callOptions = makeJsonOptions('sort', 220, SORT_RESPONSE_SCHEMA);
    const response = await callGemini(prompt, apiKey, callOptions);
    if (!response) { logAiCall('sort', itemName, null, Date.now() - t0, 'empty response', callOptions); return null; }

    const parsed = parseJsonObjectResponse(response);
    if (!parsed) { logAiCall('sort', itemName, null, Date.now() - t0, 'no JSON object in response', callOptions); return null; }
    if (!parsed.folder && !parsed.folderPath) { logAiCall('sort', itemName, null, Date.now() - t0, 'no folder in JSON', callOptions); return null; }

    var pathPlan = normalizeFolderPathPlan(parsed, parsed.folder, parsed.parentFolderPath || parsed.parentPath || '');
    const folderName = (parsed.folder || pathPlan[pathPlan.length - 1] || String(parsed.folderPath || '').split('/').pop()).trim();
    const isNew = parsed.isNew === true;
    let folderId = null;
    let folderPath = parsed.folderPath || parsed.path || '';
    let parentFolderId = parsed.parentFolderId || null;
    let parentFolderPath = parsed.parentFolderPath || parsed.parentPath || '';

    if (!isNew) {
      const match = resolveFolderMatch(parsed, folders || []);
      if (match) {
        folderId = match.id || null;
        folderPath = match.path || folderPath;
      }
    } else if (parentFolderPath && !parentFolderId) {
      const parentMatch = resolveFolderMatch({ folderPath: parentFolderPath, folder: parentFolderPath }, folders || []);
      if (parentMatch) parentFolderId = parentMatch.id || null;
    } else if (isNew && pathPlan.length > 1) {
      var deepest = findDeepestExistingPath(pathPlan.slice(0, -1), folders || []);
      if (deepest) {
        parentFolderId = deepest.entry.id || null;
        parentFolderPath = deepest.path;
      } else {
        parentFolderPath = pathPlan.slice(0, -1).join(' / ');
      }
    }

    var proposedFolderPath = parsed.proposedFolderPath || parsed.newFolderPath || (pathPlan.length ? pathPlan.join(' / ') : '');
    var result = {
      folderId,
      folderName,
      folderPath,
      parentFolderId,
      parentFolderPath,
      folderPathPlan: pathPlan,
      proposedFolderPath: proposedFolderPath,
      isNew: isNew || !folderId,
      confidence: clampConfidence(parsed.confidence, 50),
      reason: (parsed.reason || '').slice(0, 100)
    };
    result = applyAdultNewFolderGuardrail(item, folders || [], result);
    logAiCall('sort', itemName, result.folderName + ' (' + result.confidence + '%)', Date.now() - t0, null, callOptions);
    return result;
  } catch (e) {
    logAiCall('sort', itemName, null, Date.now() - t0, e, { structuredOutput: true });
    return null;
  }
}

// ── 2. Auto-Tags ──

function buildTagsPrompt(item) {
  const meta = getItemMeta(item);
  const title = item.name || item.displayName || 'Unknown';

  let prompt = 'Generate 3-8 relevant tags for this video in an asset library.\n';
  prompt += 'Title: ' + title + '\n';

  const domain = getItemDomain(item, meta);
  if (domain) prompt += 'Source: ' + domain + '\n';

  const uploader = getItemUploader(item, meta);
  if (uploader) prompt += 'Uploader: ' + uploader + '\n';

  if (meta.duration) prompt += 'Duration: ' + meta.duration + 's\n';

  const existing = (meta.tags || item.metaTags || []).slice(0, 10);
  if (existing.length) prompt += 'Tags already assigned: ' + existing.join(', ') + '\n';

  const cats = (meta.categories || item.metaCategories || []).slice(0, 5);
  if (cats.length) prompt += 'Categories: ' + cats.join(', ') + '\n';

  const desc = (meta.description || item.metaDescription || '').slice(0, 300);
  if (desc) prompt += 'Description: ' + desc + '\n';

  prompt += '\nRules:\n';
  prompt += '- Return a JSON array of strings: ["tag1", "tag2", ...]\n';
  prompt += '- Lowercase, 1-3 words each\n';
  prompt += '- Focus on topic, genre, style, subject\n';
  prompt += '- Don\'t repeat uploader name, domain, or existing tags\n';
  prompt += '- Don\'t include generic words like "video", "content", "download"\n';
  prompt += '- If there are no useful signals, return []';

  return prompt;
}

async function suggestTags(item) {
  if (!isKeyConfigured()) return null;
  var t0 = Date.now();
  var itemName = item.name || item.displayName || '';

  await rateLimit();

  const prompt = buildTagsPrompt(item);
  const apiKey = state.settings.geminiApiKey;

  try {
    var callOptions = makeJsonOptions('tags', 200, TAGS_RESPONSE_SCHEMA);
    const response = await callGemini(prompt, apiKey, callOptions);
    if (!response) { logAiCall('tags', itemName, null, Date.now() - t0, 'empty response', callOptions); return null; }

    const parsed = parseJsonArrayResponse(response);
    if (!Array.isArray(parsed)) { logAiCall('tags', itemName, null, Date.now() - t0, 'parsed not array', callOptions); return null; }

    const existing = new Set((item.metaTags || []).map(t => t.toLowerCase()));

    var tags = parsed
      .filter(t => typeof t === 'string' && t.length >= 2 && t.length <= 40)
      .map(t => t.trim().toLowerCase())
      .filter(function(t) { return !/^(video|content|download|file|media)$/i.test(t); })
      .filter(t => t && !existing.has(t))
      .filter(function(t, index, arr) { return arr.indexOf(t) === index; })
      .slice(0, 8);
    logAiCall('tags', itemName, tags.join(', '), Date.now() - t0, null, callOptions);
    return tags;
  } catch (e) {
    logAiCall('tags', itemName, null, Date.now() - t0, e, { structuredOutput: true });
    return null;
  }
}

// ── 3. Title Cleanup ──

function buildTitlePrompt(title) {
  let prompt = 'Clean up this video title for a file library. Remove:\n';
  prompt += '- Quality tags ([HD], 1080p, 4K, [60fps], etc.)\n';
  prompt += '- Site names and watermarks (YouTube, Twitter, TikTok, etc.)\n';
  prompt += '- Redundant brackets, parentheses with metadata\n';
  prompt += '- File extensions (.mp4, .webm)\n';
  prompt += '- Excessive punctuation or decorators\n';
  prompt += '- Leading/trailing dashes or separators\n';
  prompt += 'Keep the actual content title intact. Preserve non-English characters.\n\n';
  prompt += 'Title: "' + title + '"\n\n';
  prompt += 'Respond as JSON: { "cleanedTitle": "clean title", "changed": true, "reason": "brief reason" }. Use changed=false when no cleanup is needed.';

  return prompt;
}

async function cleanTitle(item) {
  if (!isKeyConfigured()) return null;

  const original = item.name || item.displayName || '';
  if (!original || original.length < 5) return null;
  var t0 = Date.now();

  await rateLimit();

  const prompt = buildTitlePrompt(original);
  const apiKey = state.settings.geminiApiKey;

  try {
    var callOptions = makeJsonOptions('titleCleanup', 120, TITLE_CLEANUP_RESPONSE_SCHEMA);
    const response = await callGemini(prompt, apiKey, callOptions);
    if (!response) { logAiCall('titleCleanup', original, null, Date.now() - t0, 'empty response', callOptions); return null; }

    const parsed = parseJsonObjectResponse(response);
    const cleaned = deterministicCleanTitle(sanitizeTitleText(parsed ? parsed.cleanedTitle || parsed.title : response));
    if (parsed && parsed.changed === false) { logAiCall('titleCleanup', original, null, Date.now() - t0, 'no change', callOptions); return null; }

    if (cleaned.length < 3) { logAiCall('titleCleanup', original, null, Date.now() - t0, 'result too short', callOptions); return null; }
    if (cleaned.length > original.length + 10) { logAiCall('titleCleanup', original, null, Date.now() - t0, 'result longer than original', callOptions); return null; }
    if (cleaned.toLowerCase() === original.toLowerCase()) { logAiCall('titleCleanup', original, null, Date.now() - t0, 'no change', callOptions); return null; }

    logAiCall('titleCleanup', original, cleaned, Date.now() - t0, null, callOptions);
    return cleaned;
  } catch (e) {
    logAiCall('titleCleanup', original, null, Date.now() - t0, e, { structuredOutput: true });
    return null;
  }
}

// ── 4. Annotation ──

function buildAnnotationPrompt(item) {
  const meta = getItemMeta(item);
  const title = item.name || item.displayName || 'Unknown';

  let prompt = 'Write a 1-2 sentence summary of this video for a media library.\n';
  prompt += 'Title: ' + title + '\n';

  const domain = getItemDomain(item, meta);
  if (domain) prompt += 'Source: ' + domain + '\n';

  const uploader = getItemUploader(item, meta);
  if (uploader) prompt += 'Uploader: ' + uploader + '\n';

  if (meta.duration) prompt += 'Duration: ' + meta.duration + 's\n';

  const cats = (meta.categories || item.metaCategories || []).slice(0, 5);
  if (cats.length) prompt += 'Categories: ' + cats.join(', ') + '\n';

  const desc = (meta.description || item.metaDescription || '').slice(0, 400);
  if (desc) prompt += 'Description: ' + desc + '\n';

  prompt += '\nRules:\n';
  prompt += '- 1-2 sentences max, plain text\n';
  prompt += '- Describe the content, not the metadata\n';
  prompt += '- Be factual, not promotional\n';
  prompt += '- Respond as JSON: { "summary": "brief factual summary" }';

  return prompt;
}

async function generateAnnotation(item) {
  if (!isKeyConfigured()) return null;

  const title = item.name || item.displayName || '';
  if (!title || title.length < 3) return null;
  var t0 = Date.now();

  await rateLimit();

  const prompt = buildAnnotationPrompt(item);
  const apiKey = state.settings.geminiApiKey;

  try {
    var callOptions = makeJsonOptions('annotation', 160, ANNOTATION_RESPONSE_SCHEMA);
    const response = await callGemini(prompt, apiKey, callOptions);
    if (!response) { logAiCall('annotation', title, null, Date.now() - t0, 'empty response', callOptions); return null; }

    const parsed = parseJsonObjectResponse(response);
    const annotation = sanitizeTitleText(parsed ? parsed.summary : response);
    if (annotation.length < 10 || annotation.length > 300) { logAiCall('annotation', title, null, Date.now() - t0, 'length out of range (' + annotation.length + ')', callOptions); return null; }

    logAiCall('annotation', title, annotation, Date.now() - t0, null, callOptions);
    return annotation;
  } catch (e) {
    logAiCall('annotation', title, null, Date.now() - t0, e, { structuredOutput: true });
    return null;
  }
}

// ── 5. Smart Rename ──
// Detects garbage/generic titles that title cleanup can't fix (UUIDs, dates, output_final, etc.)

const GARBAGE_PATTERNS = [
  /^[0-9a-f]{8,}$/i,                    // hex hashes
  /^[0-9a-f]{8}-[0-9a-f]{4}-/i,         // UUIDs
  /^\d{4}[-_]\d{2}[-_]\d{2}/,           // date-based (2024-01-15...)
  /^(video|clip|output|download|file|media|untitled)[-_ ]?\d*/i, // generic names
  /^[\w]+-[\w]+-[\w]+-[\w]+$/,           // slug-like gibberish (word-word-word-word)
  /^\d{6,}$/,                            // pure numeric IDs
  /^IMG[-_]\d+/i,                        // camera defaults
  /^VID[-_]\d+/i,                        // camera defaults
  /^screen[-_ ]?record/i,               // screen recordings
  /^rec[-_]\d+/i,                        // rec_001 style
  /^tmp[-_]/i,                           // temp files
  /^[A-Za-z0-9_-]{1,3}\.(mp4|webm|mkv|mov)$/i // very short + extension only
];

function isGarbageTitle(title) {
  if (!title) return true;
  const clean = title.replace(/\.(mp4|webm|mkv|mov|avi|flv)$/i, '').trim();
  if (clean.length < 4) return true;
  return GARBAGE_PATTERNS.some(function(p) { return p.test(clean); });
}

function buildRenamePrompt(item) {
  var meta = getItemMeta(item);
  var original = item.name || item.displayName || '';

  var prompt = 'This video has a generic/garbage filename. Generate a proper descriptive title.\n';
  prompt += 'Original filename: "' + original + '"\n';

  var domain = getItemDomain(item, meta);
  if (domain) prompt += 'Source: ' + domain + '\n';

  var uploader = getItemUploader(item, meta);
  if (uploader) prompt += 'Uploader: ' + uploader + '\n';

  if (meta.duration) prompt += 'Duration: ' + meta.duration + 's\n';

  var tags = (meta.tags || item.metaTags || []).slice(0, 10);
  if (tags.length) prompt += 'Tags: ' + tags.join(', ') + '\n';

  var cats = (meta.categories || item.metaCategories || []).slice(0, 5);
  if (cats.length) prompt += 'Categories: ' + cats.join(', ') + '\n';

  var desc = (meta.description || item.metaDescription || '').slice(0, 400);
  if (desc) prompt += 'Description: ' + desc + '\n';

  prompt += '\nRules:\n';
  prompt += '- Create a concise, descriptive title (3-10 words)\n';
  prompt += '- Based on description, tags, uploader, and context\n';
  prompt += '- If uploader is known, you may include "[Uploader] - Title" format\n';
  prompt += '- If not enough context, return an empty title and confidence below 50\n';
  prompt += '- Respond as JSON: { "title": "new title", "confidence": 0-100, "reason": "brief reason" }';

  return prompt;
}

async function smartRename(item) {
  if (!isKeyConfigured()) return null;

  var original = item.name || item.displayName || '';
  if (!isGarbageTitle(original)) return null;

  var meta = getItemMeta(item);
  var hasContext = !!(
    meta.description || item.metaDescription ||
    meta.channel || meta.uploader || item.metaChannel || item.metaUploader ||
    (meta.tags && meta.tags.length) || (item.metaTags && item.metaTags.length)
  );
  if (!hasContext) return null;
  var t0 = Date.now();

  await rateLimit();

  var prompt = buildRenamePrompt(item);
  var apiKey = state.settings.geminiApiKey;

  try {
    var callOptions = makeJsonOptions('smartRename', 120, RENAME_RESPONSE_SCHEMA);
    var response = await callGemini(prompt, apiKey, callOptions);
    if (!response) { logAiCall('smartRename', original, null, Date.now() - t0, 'empty response', callOptions); return null; }

    var parsed = parseJsonObjectResponse(response);
    var renamed = sanitizeTitleText(parsed ? parsed.title || parsed.renamedTitle : response);
    if (parsed && Number(parsed.confidence) < 50) { logAiCall('smartRename', original, null, Date.now() - t0, 'low confidence rename', callOptions); return null; }
    if (renamed.length < 3 || renamed.length > 120) { logAiCall('smartRename', original, null, Date.now() - t0, 'length out of range', callOptions); return null; }
    if (isGarbageTitle(renamed)) { logAiCall('smartRename', original, null, Date.now() - t0, 'AI returned garbage title', callOptions); return null; }

    logAiCall('smartRename', original, renamed, Date.now() - t0, null, callOptions);
    return renamed;
  } catch (e) {
    logAiCall('smartRename', original, null, Date.now() - t0, e, { structuredOutput: true });
    return null;
  }
}

// ── 6. Batch Reorg ──
// Analyzes download history to suggest folder consolidation/restructuring

function buildReorgPrompt(historySummary, folders) {
  var folderNames = folders.map(function(f) { return f.name || f; }).filter(Boolean);

  var prompt = 'You are a media library organizer. Analyze this download history and suggest folder improvements.\n\n';
  prompt += 'Current folders (' + folderNames.length + '):\n';
  prompt += folderNames.slice(0, 60).join(', ') + '\n\n';
  prompt += 'Download history summary:\n' + historySummary + '\n\n';
  prompt += 'Suggest improvements. Consider:\n';
  prompt += '- Merge near-duplicate folders (e.g., "Music Videos" + "Music Vids")\n';
  prompt += '- Create missing folders for orphaned content patterns\n';
  prompt += '- Split overly broad folders into subcategories\n';
  prompt += '- Rename unclear folder names\n\n';
  prompt += 'Respond with ONLY valid JSON (no markdown):\n';
  prompt += '[\n';
  prompt += '  { "action": "merge", "from": ["folder1", "folder2"], "into": "merged name", "reason": "why" },\n';
  prompt += '  { "action": "create", "name": "new folder", "reason": "what goes here" },\n';
  prompt += '  { "action": "rename", "from": "old name", "to": "new name", "reason": "why" },\n';
  prompt += '  { "action": "split", "folder": "broad folder", "children": ["sub1", "sub2"], "reason": "why" }\n';
  prompt += ']\n';
  prompt += 'Return 3-8 suggestions max. Only suggest high-confidence improvements. Prefer review/no suggestion over risky reorganization.';

  return prompt;
}

function buildHistorySummary(history) {
  // Compress history into a text summary Gemini can analyze
  var domainCounts = {};
  var uploaderCounts = {};
  var folderCounts = {};
  var unfoldered = 0;
  var tagCounts = {};

  history.forEach(function(h) {
    var domain = '';
    if (h.url) { try { domain = new URL(h.url).hostname.replace(/^www\./, ''); } catch (e) {} }
    if (domain) domainCounts[domain] = (domainCounts[domain] || 0) + 1;

    var up = h.uploader || h.channel || '';
    if (up) uploaderCounts[up] = (uploaderCounts[up] || 0) + 1;

    if (h.folder) {
      folderCounts[h.folder] = (folderCounts[h.folder] || 0) + 1;
    } else {
      unfoldered++;
    }

    (h.tags || []).forEach(function(t) {
      tagCounts[t] = (tagCounts[t] || 0) + 1;
    });
  });

  var lines = [];
  lines.push('Total downloads: ' + history.length);
  if (unfoldered) lines.push('Without folder: ' + unfoldered);

  var topDomains = Object.entries(domainCounts).sort(function(a, b) { return b[1] - a[1]; }).slice(0, 10);
  if (topDomains.length) lines.push('Top sources: ' + topDomains.map(function(d) { return d[0] + ' (' + d[1] + ')'; }).join(', '));

  var topUploaders = Object.entries(uploaderCounts).sort(function(a, b) { return b[1] - a[1]; }).slice(0, 10);
  if (topUploaders.length) lines.push('Top uploaders: ' + topUploaders.map(function(u) { return u[0] + ' (' + u[1] + ')'; }).join(', '));

  var topFolders = Object.entries(folderCounts).sort(function(a, b) { return b[1] - a[1]; }).slice(0, 15);
  if (topFolders.length) lines.push('Folder usage: ' + topFolders.map(function(f) { return f[0] + ' (' + f[1] + ')'; }).join(', '));

  var topTags = Object.entries(tagCounts).sort(function(a, b) { return b[1] - a[1]; }).slice(0, 15);
  if (topTags.length) lines.push('Common tags: ' + topTags.map(function(t) { return t[0] + ' (' + t[1] + ')'; }).join(', '));

  return lines.join('\n');
}

async function analyzeReorg(history, folders) {
  if (!isKeyConfigured()) return null;
  if (!history || history.length < 5) return null;
  var t0 = Date.now();

  await rateLimit();

  var summary = buildHistorySummary(history);
  var prompt = buildReorgPrompt(summary, folders);
  var apiKey = state.settings.geminiApiKey;

  try {
    var callOptions = makeJsonOptions('reorg', 700, REORG_RESPONSE_SCHEMA);
    var response = await callGemini(prompt, apiKey, callOptions);
    if (!response) { logAiCall('reorg', history.length + ' items', null, Date.now() - t0, 'empty response', callOptions); return null; }

    var parsed = parseJsonArrayResponse(response);
    if (!Array.isArray(parsed)) { logAiCall('reorg', history.length + ' items', null, Date.now() - t0, 'parsed not array', callOptions); return null; }

    var results = parsed.filter(function(s) {
      if (!s || !s.action || !s.reason) return false;
      if (s.action === 'merge') return s.from && s.from.length >= 2 && s.into;
      if (s.action === 'create') return !!s.name;
      if (s.action === 'rename') return s.from && s.to;
      if (s.action === 'split') return s.folder && ((Array.isArray(s.children) && s.children.length >= 2) || (Array.isArray(s.into) && s.into.length >= 2));
      return false;
    }).map(function(s) {
      if (s.action === 'split' && !s.children && Array.isArray(s.into)) s.children = s.into;
      return s;
    }).slice(0, 8);

    logAiCall('reorg', history.length + ' items', results.length + ' suggestions', Date.now() - t0, null, callOptions);
    return results;
  } catch (e) {
    logAiCall('reorg', history.length + ' items', null, Date.now() - t0, e, { structuredOutput: true });
    return null;
  }
}

// ── Gemini API Call ──

function normalizeCallOptions(options) {
  if (typeof options === 'number') {
    return {
      maxTokens: options,
      temperature: 0.1,
      feature: 'general',
      model: getCurrentModel(),
      structuredOutput: false
    };
  }
  var out = Object.assign({ maxTokens: 150, temperature: 0.1, feature: 'general' }, options || {});
  out.maxTokens = Number(out.maxTokens) || 150;
  out.temperature = Number.isFinite(Number(out.temperature)) ? Number(out.temperature) : 0.1;
  out.model = normalizeModelName(out.model || (state.settings && state.settings.geminiModel));
  out.structuredOutput = out.structuredOutput === true || !!out.responseSchema || out.responseMimeType === 'application/json';
  return out;
}

function buildGenerationConfig(options) {
  var config = {
    temperature: options.temperature,
    maxOutputTokens: options.maxTokens
  };

  if (options.responseSchema) {
    config.responseMimeType = options.responseMimeType || 'application/json';
    config.responseJsonSchema = options.responseSchema;
  } else if (options.responseMimeType) {
    config.responseMimeType = options.responseMimeType;
  }

  return config;
}

function callGeminiOnce(prompt, apiKey, callOptions, selection) {
  if (testGeminiResponder) {
    return Promise.resolve()
      .then(function() {
        return testGeminiResponder(prompt, {
          apiKey: apiKey,
          apiKeyId: selection && selection.entry ? selection.entry.id : '',
          apiKeyLabel: selection && selection.entry ? selection.entry.label : '',
          apiKeyIndex: selection ? selection.index : 0,
          apiKeyTotal: selection ? selection.total : 1,
          maxTokens: callOptions.maxTokens,
          model: callOptions.model,
          feature: callOptions.feature,
          temperature: callOptions.temperature,
          responseMimeType: callOptions.responseMimeType || null,
          responseSchema: callOptions.responseSchema || null,
          structuredOutput: callOptions.structuredOutput
        });
      })
      .then(function(result) {
        if (result && typeof result === 'object' && result.error) {
          _lastHttpError = String(result.error).slice(0, 120);
          return null;
        }
        if (result && typeof result === 'object' && result.text !== undefined) {
          _lastHttpError = null;
          return result.text === null || result.text === undefined ? null : String(result.text);
        }
        _lastHttpError = null;
        return result === null || result === undefined ? null : String(result);
      }, function(error) {
        _lastHttpError = String(error && error.message || error).slice(0, 120);
        return null;
      });
  }

  return new Promise((resolve) => {
    const url = new URL(getApiBase(callOptions.model) + '?key=' + apiKey);
    const body = JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: buildGenerationConfig(callOptions)
    });

    const req = https.request({
      hostname: url.hostname,
      path: url.pathname + url.search,
      method: 'POST',
      timeout: TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          // Log HTTP error details for dashboard
          var errMsg = 'HTTP ' + res.statusCode;
          try { var errJson = JSON.parse(data); if (errJson.error) errMsg += ': ' + (errJson.error.message || '').slice(0, 80); } catch {}
          _lastHttpError = errMsg;
          resolve(null);
          return;
        }
        _lastHttpError = null;
        try {
          const json = JSON.parse(data);
          const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
          resolve(text || null);
        } catch { resolve(null); }
      });
    });

    req.on('timeout', () => { _lastHttpError = 'timeout'; req.destroy(); resolve(null); });
    req.on('error', (e) => { _lastHttpError = 'network: ' + (e.message || '').slice(0, 60); resolve(null); });
    req.write(body);
    req.end();
  });
}

async function callGemini(prompt, apiKey, options) {
  var callOptions = normalizeCallOptions(options);
  normalizeGeminiApiKeySettings(state.settings || {});
  var entries = getGeminiKeyEntries();
  if (!entries.length && apiKey) {
    addGeminiApiKeys(apiKey);
    entries = getGeminiKeyEntries();
  }
  if (!entries.length) {
    _lastHttpError = 'No API key set';
    return null;
  }

  var lastError = null;
  for (var attempt = 0; attempt < entries.length; attempt++) {
    var selection = selectGeminiKey();
    if (!selection) {
      _lastHttpError = lastError || 'All Gemini API keys are quota blocked';
      return null;
    }

    callOptions.apiKeyLabel = selection.entry.label || ('Key ' + (selection.index + 1));
    callOptions.apiKeyMasked = maskGeminiKey(selection.entry.key);
    var result = await callGeminiOnce(prompt, selection.entry.key, callOptions, selection);
    if (result !== null && result !== undefined) {
      recordGeminiKeyResult(selection, true, null);
      return result;
    }

    lastError = _lastHttpError || 'empty response';
    recordGeminiKeyResult(selection, false, lastError);
    if (!isGeminiQuotaError(lastError)) break;
  }

  _lastHttpError = lastError || _lastHttpError || 'empty response';
  return null;
}

async function testConnection() {
  var apiKey = state.settings && state.settings.geminiApiKey;
  if (!isKeyConfigured() && !apiKey) return { ok: false, error: 'No API key set' };
  var t0 = Date.now();
  try {
    var result = await callGemini('Reply with just: OK', apiKey, { feature: 'connection', maxTokens: 10 });
    var ms = Date.now() - t0;
    var summary = getGeminiKeySummary();
    if (result) return { ok: true, ms: ms, model: getCurrentModel(), keyCount: summary.total, activeKey: summary.activeMasked };
    var errMsg = _lastHttpError || 'empty response';
    return { ok: false, error: errMsg, ms: ms, keyCount: summary.total, activeKey: summary.activeMasked };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 80), ms: Date.now() - t0 };
  }
}

// ── Library Summary (accepts pre-built tree string from script.js) ──

async function generateSummary(treeContext, rules) {
  var apiKey = state.settings && state.settings.geminiApiKey;
  if (!apiKey) return null;
  var t0 = Date.now();

  var prompt = 'Describe how this media library is organized in 2-3 plain sentences. Be specific about what content goes where based on the folder names.\n\n';
  prompt += 'Folder structure:\n' + treeContext + '\n';

  if (rules && rules.length > 0) {
    prompt += '\nActive sort rules (' + rules.length + '):\n';
    rules.slice(0, 8).forEach(function(r) {
      prompt += '- ' + (r.description || r.signal) + '\n';
    });
  }

  prompt += '\nRespond with ONLY the summary paragraph, no headings or bullet points.';

  try {
    var callOptions = { feature: 'summary', maxTokens: 200 };
    var result = await callGemini(prompt, apiKey, callOptions);
    logAiCall('sort', 'library summary', result ? result.slice(0, 80) : null, Date.now() - t0, result ? null : 'empty', callOptions);
    return result ? result.trim() : null;
  } catch (e) {
    logAiCall('sort', 'library summary', null, Date.now() - t0, e);
    return null;
  }
}

function setTestGeminiResponder(responder) {
  testGeminiResponder = typeof responder === 'function' ? responder : null;
}

function setTestRateDelayMs(ms) {
  var n = Number(ms);
  rateDelayMs = Number.isFinite(n) && n >= 0 ? n : DEFAULT_RATE_DELAY_MS;
  lastCallAt = 0;
}

function resetTestHooks() {
  testGeminiResponder = null;
  rateDelayMs = DEFAULT_RATE_DELAY_MS;
  lastCallAt = 0;
  _lastHttpError = null;
}

module.exports = {
  init, isAvailable, isKeyConfigured, suggest, suggestTags, cleanTitle, generateAnnotation,
  isGarbageTitle, smartRename, analyzeReorg, buildHistorySummary, getLog, getStats, clearLog,
  testConnection, generateSummary,
  DEFAULT_GEMINI_MODEL, getAvailableModels, getModelConfig, normalizeModelName,
  normalizeGeminiApiKeySettings, getGeminiKeySummary, addGeminiApiKeys, removeGeminiApiKey,
  resetGeminiKeyQuota, maskGeminiKey,
  __test: {
    setGeminiResponder: setTestGeminiResponder,
    setRateDelayMs: setTestRateDelayMs,
    reset: resetTestHooks,
    buildSortPrompt: buildSortPrompt,
    buildTagsPrompt: buildTagsPrompt,
    buildTitlePrompt: buildTitlePrompt,
    deterministicCleanTitle: deterministicCleanTitle,
    buildAnnotationPrompt: buildAnnotationPrompt,
    buildRenamePrompt: buildRenamePrompt,
    buildReorgPrompt: buildReorgPrompt,
    buildFolderLookup: buildFolderLookup,
    resolveFolderMatch: resolveFolderMatch,
    parseJsonObjectResponse: parseJsonObjectResponse,
    parseJsonArrayResponse: parseJsonArrayResponse,
    schemas: {
      sort: SORT_RESPONSE_SCHEMA,
      tags: TAGS_RESPONSE_SCHEMA,
      titleCleanup: TITLE_CLEANUP_RESPONSE_SCHEMA,
      annotation: ANNOTATION_RESPONSE_SCHEMA,
      smartRename: RENAME_RESPONSE_SCHEMA,
      reorg: REORG_RESPONSE_SCHEMA
    }
  }
};
