const fs = require('fs');
const path = require('path');
const LIBRARY_ANALYSIS_PATH = path.join(__dirname, 'library-analysis.json');
const https = require('https');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { StringDecoder } = require('string_decoder');
const crypto = require('crypto');

// Shared state + modules
const state = require(path.join(__dirname, 'modules', 'state'));
const installer = require(path.join(__dirname, 'modules', 'installer'));
const engine = require(path.join(__dirname, 'modules', 'download-engine'));
const { cleanupTempFiles, cleanupOldTempFiles } = require(path.join(__dirname, 'modules', 'download-temp'));
const siteProfiles = require(path.join(__dirname, 'modules', 'site-profiles'));
const sourceMonitor = require(path.join(__dirname, 'modules', 'source-monitor'));
const nsfwDetector = require(path.join(__dirname, 'modules', 'nsfw-detector'));
const contentFilter = require(path.join(__dirname, 'modules', 'content-filter'));
const botSync = require(path.join(__dirname, 'modules', 'bot-sync'));
const networkDiagnostics = require(path.join(__dirname, 'modules', 'network-diagnostics'));
const smartSort = require(path.join(__dirname, 'modules', 'smart-sort'));
const smartSortView = require(path.join(__dirname, 'modules', 'smart-sort-view-model'));
const libraryIndex = require(path.join(__dirname, 'modules', 'library-index'));
const aiSort = require(path.join(__dirname, 'modules', 'ai-sort'));
const historyDedupe = require(path.join(__dirname, 'modules', 'history-dedupe'));
const historyThumbnails = require(path.join(__dirname, 'modules', 'history-thumbnails'));
const persistence = require(path.join(__dirname, 'modules', 'persistence'));
const processRegistry = require(path.join(__dirname, 'modules', 'process-registry'));
const secureStore = require(path.join(__dirname, 'modules', 'secure-store'));
const commandUtils = require(path.join(__dirname, 'modules', 'command-utils'));
const i18n = require(path.join(__dirname, 'modules', 'i18n'));

// Catch stray Eagle API rejections (e.g. corrupted library items)
window.addEventListener('unhandledrejection', (e) => {
  if (e.reason && e.reason.message && e.reason.message.includes("Cannot read properties of undefined (reading 'id')")) {
    e.preventDefault();
  }
});

// HTML escape helper to prevent garbled UTF-8 display
function escapeHtml(text) {
  if (!text) return '';
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function escapeAttr(text) {
  return escapeHtml(String(text || ''))
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;')
    .replace(/[\r\n\t]/g, ' ');
}

function escapeJsSingleQuotedString(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r?\n/g, ' ')
    .replace(/\u2028|\u2029/g, ' ');
}

function openExternalUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    if (typeof eagle !== 'undefined' && eagle.shell && eagle.shell.openExternal) {
      eagle.shell.openExternal(url.toString());
    }
  } catch {}
}

function buildYtDlpSpawnEnv() {
  const env = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8'
  };

  if (state.resolvedDenoPath && state.resolvedDenoPath !== 'deno') {
    try {
      const denoDir = path.dirname(state.resolvedDenoPath);
      if (denoDir && fs.existsSync(denoDir)) {
        env.PATH = `${denoDir}${path.delimiter}${process.env.PATH || ''}`;
      }
    } catch (e) {
      // Keep default PATH if deno path parsing fails.
    }
  }

  return env;
}

function addYtDlpJsRuntimeArgs(args) {
  if (state.resolvedDenoPath) {
    args.push('--js-runtimes', 'deno');
    args.push('--js-runtimes', 'node');
  }
}

function addCookieArgs(args) {
  if (settings.cookieMethod === 'browser' && settings.cookieBrowser) {
    const browserId = settings.cookieBrowser;
    const copyDir = engine.ensureCookieCopy(browserId);
    if (copyDir) {
      args.push('--cookies-from-browser', browserId + ':' + copyDir);
    } else {
      args.push('--cookies-from-browser', resolveBrowserCookieArg(browserId));
    }
  } else if (settings.cookieMethod === 'file' && settings.cookiesPath && fs.existsSync(settings.cookiesPath)) {
    args.push('--cookies', settings.cookiesPath);
  }
}

// Opera GX uses a different profile path than regular Opera — yt-dlp defaults to Opera Stable
function shouldRetryMetadataWithoutCookies(error) {
  if (!settings || settings.cookieMethod === 'none') return false;
  const lower = String((error && error.message) || error || '').toLowerCase();
  return lower.includes('cookie')
    && (
      lower.includes('could not copy')
      || lower.includes('database')
      || lower.includes('locked')
      || lower.includes('resource busy')
      || lower.includes('cookies-from-browser')
    );
}

function resolveBrowserCookieArg(browserId) {
  if (browserId === 'opera') {
    const gxProfile = path.join(process.env.APPDATA || '', 'Opera Software', 'Opera GX Stable');
    if (fs.existsSync(gxProfile)) return 'opera:' + gxProfile;
  }
  return browserId;
}

// ============================================================================
// LOADING SCREEN HELPERS
// ============================================================================

function updateLoadingProgress(percent, status) {
  const loadingBar = document.getElementById('loadingBar');
  const loadingStatus = document.getElementById('loadingStatus');

  if (loadingBar) {
    loadingBar.style.width = `${percent}%`;
  }
  if (loadingStatus && status) {
    loadingStatus.textContent = t(status);
  }
}

function showLoadingScreen(status) {
  const loadingScreen = document.getElementById('loadingScreen');
  if (loadingScreen) {
    updateLoadingProgress(0, status || 'Please wait...');
    loadingScreen.classList.remove('hidden');
  }
}

function hideLoadingScreen() {
  const loadingScreen = document.getElementById('loadingScreen');
  if (loadingScreen) {
    // Complete the bar first
    updateLoadingProgress(100, 'Ready!');

    // Then fade out after a short delay
    setTimeout(() => {
      loadingScreen.classList.add('hidden');
    }, 300);
  }
}

// ============================================================================
// THEME MANAGEMENT - Matches Eagle's Theme Variants
// Supports: 9 themes — Blue (default), Dark, Gray, Light Gray, Light, Purple, Green, Rose, Amber
// ============================================================================

/**
 * Detect Eagle's current theme and return a normalized theme name.
 * Eagle returns uppercase strings like "DARK", "BLUE", "LIGHTGRAY", etc.
 * @returns {string} Normalized theme name
 */
function detectEagleTheme() {
  try {
    const eagleTheme = eagle.app.theme;
    switch (eagleTheme) {
      case 'DARK': return 'dark';
      case 'GRAY': return 'gray';
      case 'LIGHTGRAY': return 'light-gray';
      case 'LIGHT': return 'light';
      case 'PURPLE': return 'purple';
      case 'GREEN': return 'green';
      case 'ROSE': return 'rose';
      case 'AMBER': return 'amber';
      case 'BLUE': default: return 'blue';
    }
  } catch (e) { return 'blue'; }
}

/**
 * All possible theme classes (blue is default — no class needed)
 */
const ALL_THEME_CLASSES = ['theme-dark', 'theme-gray', 'theme-light-gray', 'theme-light',
                            'theme-purple', 'theme-green', 'theme-rose', 'theme-amber'];

/**
 * Apply theme to the document via CSS classes
 * @param {string} themeName - Normalized theme name (e.g. 'dark', 'light-gray')
 */
function applyThemeToDocument(themeName) {
  const html = document.documentElement;
  html.classList.remove(...ALL_THEME_CLASSES);
  // Blue is default — no class needed
  if (themeName && themeName !== 'blue') {
    html.classList.add(`theme-${themeName}`);
  }
  eagle.log.info('Theme applied to document: ' + themeName);
}

/**
 * Apply theme based on settings and Eagle's current theme
 * If settings.theme is 'auto', follow Eagle's theme
 * Otherwise use the manual selection
 */
function applyTheme() {
  const themeSetting = settings.theme || 'auto';
  if (themeSetting === 'auto') {
    applyThemeToDocument(detectEagleTheme());
  } else {
    applyThemeToDocument(themeSetting);
  }
}

/**
 * Setup listener for Eagle theme changes
 * Only applies if settings.theme is 'auto'
 */
function setupThemeListener() {
  if (eagle.onThemeChanged) {
    eagle.onThemeChanged(async (theme) => {
      eagle.log.info('Eagle theme changed to: ' + theme);
      // Only auto-switch if in auto mode
      if (settings.theme === 'auto') {
        applyTheme();
      }
    });
    eagle.log.info('Theme change listener registered');
  } else {
    eagle.log.warn('eagle.onThemeChanged not available');
  }
}

/**
 * Handle theme setting change from UI
 * @param {string} newTheme - 'auto', 'dark', 'blue', or 'purple'
 */
function setTheme(newTheme) {
  settings.theme = newTheme;
  applyTheme();
  saveSettings();
}

let folders = [];
let libraryAnalysis = null; // persisted library analysis result
let activeSmartSortIndex = libraryIndex.createFolderOnlyIndex('', []);
let smartSortIndexBuildId = 0;
let selectedFolder = null;
let selectedQuality = 'best';
let selectedFormat = 'mp4';
// Shared state: ytDlpPath, resolvedDenoPath, tempDir, downloadQueue, activeProcesses, settings
// are accessed via state.X (see modules/state.js)

// Kill a process and its entire tree (Windows: taskkill /T /F, others: SIGTERM)
function killProcess(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { timeout: 3000, windowsHide: true });
    } else {
      proc.kill('SIGTERM');
    }
  } catch (e) {
    // Process already dead — ignore
  }
}

// Derived active download count — always accurate, never desyncs
function getActiveDownloadCount() {
  return state.downloadQueue.filter(i => i.status === 'downloading').length;
}

// ── Wake Lock (prevent sleep during downloads) ────────────────────
let wakeLockSentinel = null;

async function updateWakeLock() {
  const active = getActiveDownloadCount();
  if (active > 0 && !wakeLockSentinel) {
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => { wakeLockSentinel = null; });
    } catch {}
  } else if (active === 0 && wakeLockSentinel) {
    try { wakeLockSentinel.release(); } catch {}
    wakeLockSentinel = null;
  }
}

// Re-acquire on tab visibility change (wake lock auto-releases when tab is hidden)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && getActiveDownloadCount() > 0) {
    updateWakeLock();
  }
});

// Scale concurrent fragments inversely with active downloads
// 1 download → 8 fragments (max speed), 2 → 4, 3+ → 2 (preserve bandwidth)
function getConcurrentFragments() {
  const active = getActiveDownloadCount();
  if (active <= 1) return 8;
  if (active === 2) return 4;
  return 2;
}

// ── Fetch Thumbnails for Selected Eagle Items ─────────────────────
let fetchThumbRunning = false;

function extractThumbnailFromHtml(html) {
  if (!html) return null;
  // 1. og:image / twitter:image (both attribute orders)
  const metaRe = /<meta\s+[^>]*(?:property|name)=["']([^"']+)["'][^>]*content=["']([^"']*?)["'][^>]*>/gi;
  const metaRe2 = /<meta\s+[^>]*content=["']([^"']*?)["'][^>]*(?:property|name)=["']([^"']+)["'][^>]*>/gi;
  const metas = {};
  let m;
  while ((m = metaRe.exec(html)) !== null) metas[m[1].toLowerCase()] = m[2];
  while ((m = metaRe2.exec(html)) !== null) metas[m[2].toLowerCase()] = m[1];
  if (metas['og:image']) return metas['og:image'];
  if (metas['twitter:image']) return metas['twitter:image'];
  // 2. JSON-LD thumbnailUrl
  const ldMatch = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
  if (ldMatch) {
    try {
      const ld = JSON.parse(ldMatch[1]);
      const obj = Array.isArray(ld) ? ld[0] : ld;
      if (obj.thumbnailUrl) return typeof obj.thumbnailUrl === 'string' ? obj.thumbnailUrl : obj.thumbnailUrl[0];
      if (obj.image) return typeof obj.image === 'string' ? obj.image : (obj.image.url || obj.image[0]);
    } catch {}
  }
  // 3. <video poster="...">
  const posterMatch = html.match(/<video[^>]+poster=["']([^"']+)["']/i);
  if (posterMatch && posterMatch[1].startsWith('http')) return posterMatch[1];
  // 4. <link rel="image_src">
  if (metas['image_src']) return metas['image_src'];
  return null;
}

// Try yt-dlp --print thumbnail as a fallback (handles cookies/auth)
function fetchThumbnailViaYtDlp(url, skipCookies = false) {
  return new Promise((resolve, reject) => {
    if (!state.ytDlpPath) return reject(new Error('yt-dlp not available'));
    const args = [
      '--no-playlist', '--playlist-items', '1', '--print', 'thumbnail', '--skip-download',
      '--encoding', 'utf-8', '--no-colors', '--no-warnings',
      '--user-agent', state.USER_AGENT,
      '--extractor-args', 'generic:impersonate', '--impersonate', 'chrome'
    ];
    if (!skipCookies) addCookieArgs(args);
    addYtDlpJsRuntimeArgs(args);
    args.push(url);

    const decoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    const proc = spawn(state.ytDlpPath, args, { windowsHide: true, env: buildYtDlpSpawnEnv() });
    const procKey = `fetchthumb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    state.activeProcesses.set(procKey, proc);
    const timeout = setTimeout(() => {
      state.activeProcesses.delete(procKey);
      killProcess(proc);
      reject(new Error('Timeout'));
    }, 20000);
    proc.stdout.on('data', d => { stdout += decoder.write(d); });
    proc.stderr.on('data', d => { stderr += stderrDecoder.write(d); });
    proc.on('close', code => {
      clearTimeout(timeout);
      state.activeProcesses.delete(procKey);
      stdout += decoder.end();
      stderr += stderrDecoder.end();
      const thumbUrl = stdout.trim().split('\n').find(l => l.startsWith('http'));
      if (thumbUrl) resolve(thumbUrl);
      else {
        const stderrLines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        reject(new Error(stderrLines[stderrLines.length - 1] || 'yt-dlp returned no thumbnail'));
      }
    });
    proc.on('error', err => {
      clearTimeout(timeout);
      state.activeProcesses.delete(procKey);
      reject(err);
    });
  });
}

function getOEmbedEndpoint(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    if (host === 'vimeo.com' || host.endsWith('.vimeo.com')) {
      return 'https://vimeo.com/api/oembed.json?url=' + encodeURIComponent(rawUrl);
    }
  } catch {}
  return null;
}

function fetchTextUrl(rawUrl, timeoutMs = 15000, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Too many redirects'));
    let urlObj;
    try {
      urlObj = new URL(rawUrl);
    } catch (error) {
      reject(error);
      return;
    }
    const protocol = urlObj.protocol === 'https:' ? https : http;
    const request = protocol.get({
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname + urlObj.search,
      timeout: timeoutMs,
      headers: {
        'User-Agent': state.USER_AGENT,
        'Accept': 'application/json,text/html,*/*'
      }
    }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const location = response.headers.location;
        if (!location) return reject(new Error('Redirect failed'));
        const nextUrl = location.startsWith('http') ? location : new URL(location, rawUrl).toString();
        response.resume();
        return fetchTextUrl(nextUrl, timeoutMs, redirects + 1).then(resolve).catch(reject);
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error('HTTP ' + response.statusCode));
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
        if (body.length > 2 * 1024 * 1024) {
          request.destroy(new Error('Response too large'));
        }
      });
      response.on('end', () => resolve(body));
    });
    request.on('timeout', () => request.destroy(new Error('Timeout')));
    request.on('error', reject);
  });
}

async function fetchOEmbedPreviewMetadata(url) {
  const endpoint = getOEmbedEndpoint(url);
  if (!endpoint) return null;
  const body = await fetchTextUrl(endpoint, 15000);
  const json = JSON.parse(body);
  const title = engine.selectBestVideoTitle({
    title: json.title,
    description: json.description,
    uploader: json.author_name
  }, json.title);
  const thumbnail = String(json.thumbnail_url || json.thumbnail_url_with_play_button || '').trim();
  if (!title && !thumbnail) return null;
  return {
    title: title || 'Unknown',
    thumbnail: thumbnail || null,
    duration: json.duration ? String(json.duration) : '',
    tbr: 0
  };
}

async function downloadAndSetThumbnail(item, thumbUrl) {
  const tempDir = await eagle.app.getPath('temp');
  const ext = /\.png/i.test(thumbUrl) ? '.png' : '.jpg';
  const thumbPath = path.join(tempDir, `eagle_fetchthumb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`);
  await engine.downloadFile(thumbUrl, thumbPath);

  if (!fs.existsSync(thumbPath) || fs.statSync(thumbPath).size < 500) {
    try { fs.unlinkSync(thumbPath); } catch {}
    throw new Error('Downloaded thumbnail too small');
  }

  await item.setCustomThumbnail(thumbPath);
  setTimeout(() => { try { fs.unlinkSync(thumbPath); } catch {} }, 3000);
}

async function fetchOneThumbnail(item) {
  // Tier 1: Page scrape (fast, no yt-dlp needed)
  let thumbUrl = null;
  try {
    const html = await engine.fetchPageHtml(item.url);
    thumbUrl = extractThumbnailFromHtml(html);
  } catch {}

  if (thumbUrl) {
    try {
      await downloadAndSetThumbnail(item, thumbUrl);
      return;
    } catch {}
  }

  // Tier 2: yt-dlp --print thumbnail (handles auth/cookies, slower)
  let ytdlpThumb;
  let ytdlpError = null;
  try {
    ytdlpThumb = await fetchThumbnailViaYtDlp(item.url);
  } catch (error) {
    ytdlpError = error;
    if (shouldRetryMetadataWithoutCookies(error)) {
      eagle.log.warn('Thumbnail cookie extraction failed; retrying public metadata without cookies');
      try {
        ytdlpThumb = await fetchThumbnailViaYtDlp(item.url, true);
        ytdlpError = null;
      } catch (retryError) {
        ytdlpError = retryError;
      }
    }
  }
  if (ytdlpThumb) {
    await downloadAndSetThumbnail(item, ytdlpThumb);
    return;
  }

  // Tier 3: public oEmbed endpoints for sites that block direct yt-dlp metadata under VPN/proxy.
  try {
    const fallback = await fetchOEmbedPreviewMetadata(item.url);
    if (fallback && fallback.thumbnail) {
      await downloadAndSetThumbnail(item, fallback.thumbnail);
      return;
    }
  } catch {}

  throw ytdlpError || new Error('No thumbnail found');
}

async function fetchThumbnailsForSelected() {
  if (fetchThumbRunning) return;

  let items;
  try {
    items = await eagle.item.getSelected();
  } catch (e) {
    showStatus('Could not get selected items', 'error');
    return;
  }

  if (!items || items.length === 0) {
    showStatus('Select items in Eagle first', 'warning');
    return;
  }

  const eligible = items.filter(item => item.url && item.url.startsWith('http'));
  if (eligible.length === 0) {
    showStatus('No selected items have a source URL', 'warning');
    return;
  }

  fetchThumbRunning = true;
  const btn = document.getElementById('fetchThumbBtn');
  if (btn) btn.classList.add('active');

  let success = 0;
  let failed = 0;
  const total = eligible.length;
  const CONCURRENCY = 4;

  showStatus(`Fetching thumbnails: 0/${total}...`, 'info');

  // Process in batches of CONCURRENCY
  for (let i = 0; i < eligible.length; i += CONCURRENCY) {
    const batch = eligible.slice(i, i + CONCURRENCY);
    await Promise.allSettled(batch.map(item =>
      fetchOneThumbnail(item).then(() => {
        success++;
        showStatus(`Fetching thumbnails: ${success + failed}/${total}...`, 'info');
      }).catch(err => {
        failed++;
        eagle.log.info(`Thumbnail fetch failed for ${item.name || item.id}: ${err.message}`);
        showStatus(`Fetching thumbnails: ${success + failed}/${total}...`, 'info');
        throw err;
      })
    ));
  }

  fetchThumbRunning = false;
  if (btn) btn.classList.remove('active');

  const msg = success > 0
    ? `Updated ${success} thumbnail${success > 1 ? 's' : ''}${failed > 0 ? `, ${failed} failed` : ''}`
    : `No thumbnails found (${failed} failed)`;
  showStatus(msg, success > 0 ? 'success' : 'error');
}

// New features
let downloadHistory = [];
let historySearchTerm = '';
let historyFilter = 'all';
let historySort = 'newest';
let historyRenderCount = 50;
const HISTORY_PAGE_SIZE = 50;
let historyBulkMode = false;
let historyGroupBy = 'none';
let smartSortHistoryRange = 'month';
let historySelectedIds = new Set();
let historyViewMode = 'grid';
let historyThumbObserver = null;
let historyUndoStack = [];
const UNDO_TIMEOUT_MS = 8000;
const PLUGIN_SESSION_ID = crypto.randomBytes(8).toString('hex');

// Search indexes — rebuilt on load/add/delete for instant search + group-by
let searchIndex = {
  tokens: new Map(),    // token → Set<id>
  domains: new Map(),   // domain → Set<id>
  folders: new Map(),   // folder → Set<id>
  months: new Map(),    // "YYYY-MM" → Set<id>
  idMap: new Map()      // id → item reference
};
let clipboardInterval = null;
let lastClipboardContent = '';
let clipboardUrlBuffer = [];
let clipboardProcessing = false;

const BOT_SYNC_POLL_INTERVAL_SECONDS = 30;
let settingsSecretsLoadFailed = false;

// Settings with defaults
let settings = {
  // Data schema
  schemaVersion: 1,
  // Appearance
  theme: 'auto',  // 'auto', 'dark', 'blue', 'purple'
  language: i18n.DEFAULT_LANGUAGE,
  alwaysOnTop: false,
  notifications: true,
  lastQuality: 'best',
  lastFormat: 'mp4',
  lastFolder: null,
  lastFolderName: '',
  // Legal
  legalAccepted: false,
  // Installation
  installOffered: false,
  // Smart features
  clipboardListener: true,
  autoDownload: false,
  duplicateDetection: true,
  maxConcurrentDownloads: 3,
  // Queue
  clearCompletedOnStartup: true,
  maxBitrateMbps: 0, // 0 = no limit, otherwise cap in Mbps
  // Authentication
  cookieMethod: 'none', // 'none' | 'browser' | 'file'
  cookieBrowser: '',    // e.g. 'chrome', 'edge', 'firefox'
  cookiesPath: '',
  customCookieSites: [], // user-added domains e.g. ['pornhub.com', 'nhentai.net']
  // Playlists
  playlistDetection: true,
  // Fallback extraction
  enableHeadlessExtraction: true,
  // Network
  proxyUrl: '',
  // Post-processing
  sponsorBlock: false,
  downloadSubtitles: false,
  // Privacy
  nsfwBlur: false,
  // Source health monitor
  sourceHealthCheck: true,
  sourceCheckOnStartup: true,
  sourceCheckIntervalHours: 72,
  compactAfterMonths: 6,
  // Bot Sync
  botSyncFeatureEnabled: false,
  botSyncEnabled: false,
  botSyncIntervalSeconds: BOT_SYNC_POLL_INTERVAL_SECONDS,
  discordBotToken: '',
  discordUserId: '',
  discordChannelId: '',
  telegramBotToken: '',
  folderPresets: {},
  botSyncAutoQueue: false,
  botSyncNotifySound: false,
  botSyncLastDiscordId: null,
  botSyncLastTelegramId: null,
  botSyncDmCursors: {},
  // Auto-tagging from metadata (hidden — code kept but default off)
  autoTag: false,
  // Smart Sort
  smartSort: false,
  smartSortThreshold: 5,
  aiAutoTags: false,
  aiTitleCleanup: false,
  aiAnnotation: false,
  aiSmartRename: false,
  geminiApiKey: '',
  geminiApiKeys: [],
  geminiActiveKeyIndex: 0,
  geminiModel: 'gemini-2.5-flash-lite',
  smartSortAutoSuggest: true,
  // Auto-update policy
  autoCheckYtDlp: true,
  ytdlpStartupCheckAt: 0,
  ytdlpFailureCheckAt: 0,
  // Developer
  devTools: false,
  // UI State
  expandOptions: false,
  showQueueWarning: false,
  // First-run tutorial
  tutorialShown: false
};

const PLUGIN_VERSION = 'v3.1.4';

const SETTINGS_SCHEMA_VERSION = 2;
const HISTORY_SCHEMA_VERSION = 4;
const QUEUE_SCHEMA_VERSION = 1;
const THUMB_CACHE_DIR = path.join(__dirname, 'cache', 'thumbs');
const SMART_SORT_AUTO_APPLY_CONFIDENCE = 70;

const AUTO_UPDATE_POLICY = {
  startupCheckIntervalMs: 24 * 60 * 60 * 1000, // 24h
  failureWindowMs: 45 * 60 * 1000,             // 45m
  failureThreshold: 2,
  failureCheckCooldownMs: 6 * 60 * 60 * 1000   // 6h
};

const YTDLP_STALE_PATTERNS = [
  'sign in to confirm you\'re not a bot',
  'unable to extract',
  'signature extraction failed',
  'player response',
  'nsig',
  'youtube said',
  'yt-dlp failed with code',
  'requested format not available',
  'no video formats'
];

let ytdlpFailureSignals = [];

function toFiniteNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeSettingsForSchema(loaded) {
  const merged = { ...settings, ...loaded };
  merged.language = i18n.normalizeLanguage(merged.language);
  if (merged.theme === 'lightgray') merged.theme = 'light-gray';
  // Migrate legacy useCookies boolean → cookieMethod
  if (merged.useCookies !== undefined) {
    if (merged.useCookies === true && !merged.cookieMethod) {
      merged.cookieMethod = merged.cookiesPath ? 'file' : 'none';
    }
    delete merged.useCookies;
  }
  if (!merged.cookieMethod) merged.cookieMethod = 'none';
  if (!merged.cookieBrowser) merged.cookieBrowser = '';
  merged.duplicateDetection = true;
  merged.playlistDetection = true;
  merged.enableHeadlessExtraction = true;
  merged.autoCheckYtDlp = true;
  merged.sourceHealthCheck = true;
  merged.sourceCheckOnStartup = true;
  merged.sourceCheckIntervalHours = 72;
  if (aiSort && typeof aiSort.normalizeModelName === 'function') {
    merged.geminiModel = aiSort.normalizeModelName(merged.geminiModel);
  } else if (!merged.geminiModel) {
    merged.geminiModel = 'gemini-2.5-flash-lite';
  }
  if (aiSort && typeof aiSort.normalizeGeminiApiKeySettings === 'function') {
    aiSort.normalizeGeminiApiKeySettings(merged);
  } else if (!Array.isArray(merged.geminiApiKeys)) {
    merged.geminiApiKeys = merged.geminiApiKey ? [{ key: merged.geminiApiKey }] : [];
  }
  merged.botSyncFeatureEnabled = merged.botSyncFeatureEnabled === true;
  if (!merged.botSyncFeatureEnabled) merged.botSyncEnabled = false;
  merged.botSyncIntervalSeconds = BOT_SYNC_POLL_INTERVAL_SECONDS;
  merged.schemaVersion = SETTINGS_SCHEMA_VERSION;
  merged.ytdlpStartupCheckAt = toFiniteNumber(merged.ytdlpStartupCheckAt, 0);
  merged.ytdlpFailureCheckAt = toFiniteNumber(merged.ytdlpFailureCheckAt, 0);
  return merged;
}

function syncStateSettingsReference() {
  state.settings = settings;
}

function decodeVersionedItems(raw, key) {
  if (Array.isArray(raw)) {
    return { schemaVersion: 0, [key]: raw };
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw[key])) {
    return {
      schemaVersion: toFiniteNumber(raw.schemaVersion, 0),
      [key]: raw[key]
    };
  }
  return { schemaVersion: 0, [key]: [] };
}

function markYtDlpCheckTimestamp(fieldName) {
  settings[fieldName] = Date.now();
  saveSettings();
}

function shouldRunTimedCheck(lastCheckAt, intervalMs) {
  return (Date.now() - toFiniteNumber(lastCheckAt, 0)) >= intervalMs;
}

function isYouTubeHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.includes('youtube.com') || host.includes('youtu.be') || host.includes('music.youtube.com');
  } catch {
    return false;
  }
}

function isLikelyYtDlpStaleness(errorMessage, url) {
  if (!errorMessage) return false;
  const msg = String(errorMessage).toLowerCase();
  const hasPattern = YTDLP_STALE_PATTERNS.some(pattern => msg.includes(pattern));
  if (!hasPattern) return false;
  return isYouTubeHost(url) || msg.includes('youtube');
}

async function maybeRunStartupYtDlpUpdateCheck() {
  if (!state.ytDlpPath) return;
  if (!shouldRunTimedCheck(settings.ytdlpStartupCheckAt, AUTO_UPDATE_POLICY.startupCheckIntervalMs)) return;

  markYtDlpCheckTimestamp('ytdlpStartupCheckAt');
  try {
    await installer.checkYtDlpUpdate(true);
  } catch (e) {
    eagle.log.warn('Startup yt-dlp update check failed: ' + (e?.message || String(e)));
  }
}

function maybeRunFailureTriggeredYtDlpUpdateCheck(err, videoUrl) {
  if (!state.ytDlpPath) return;
  const message = err?.message || String(err || '');
  if (!isLikelyYtDlpStaleness(message, videoUrl)) return;

  const now = Date.now();
  ytdlpFailureSignals.push(now);
  ytdlpFailureSignals = ytdlpFailureSignals.filter(ts => now - ts <= AUTO_UPDATE_POLICY.failureWindowMs);

  if (ytdlpFailureSignals.length < AUTO_UPDATE_POLICY.failureThreshold) return;
  if (!shouldRunTimedCheck(settings.ytdlpFailureCheckAt, AUTO_UPDATE_POLICY.failureCheckCooldownMs)) return;

  ytdlpFailureSignals = [];
  markYtDlpCheckTimestamp('ytdlpFailureCheckAt');
  eagle.log.warn('Detected repeated extractor-like failures; checking yt-dlp updates');
  installer.checkYtDlpUpdate(true).catch((e) => {
    eagle.log.warn('Failure-triggered yt-dlp update check failed: ' + (e?.message || String(e)));
  });
}

// Pending playlist data for modal
let pendingPlaylistData = null;

// Source tag mapping
const SOURCE_TAGS = {
  'youtube.com': 'YouTube',
  'youtu.be': 'YouTube',
  'vimeo.com': 'Vimeo',
  'twitter.com': 'Twitter',
  'x.com': 'Twitter',
  'tiktok.com': 'TikTok',
  'instagram.com': 'Instagram',
  'facebook.com': 'Facebook',
  'fb.watch': 'Facebook',
  'twitch.tv': 'Twitch',
  'dailymotion.com': 'Dailymotion',
  'reddit.com': 'Reddit',
  'v.redd.it': 'Reddit',
  'streamable.com': 'Streamable',
  'gfycat.com': 'Gfycat',
  'imgur.com': 'Imgur',
  'bilibili.com': 'Bilibili',
  'nicovideo.jp': 'NicoNico',
  'soundcloud.com': 'SoundCloud',
  'bandcamp.com': 'Bandcamp'
};

// Notification throttling
let lastNotificationTime = 0;
let pendingNotifications = [];
const NOTIFICATION_DELAY = 2000;

const STATUS_DURATION_MS = {
  success: 2400,
  info: 3000,
  warning: 4200,
  error: 6200
};
const STATUS_DEDUPE_WINDOW_MS = 900;
const STATUS_BATCH_WINDOW_MS = 2000;
let statusHideTimer = null;
let lastStatusKey = '';
let lastStatusAt = 0;
let statusBatchCount = 0;
let statusBatchBase = '';
let statusBatchTimer = null;

// Global error handler (use console since eagle.log isn't available yet)
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err.message, err.stack);
  // Try to log to Eagle if available
  if (typeof eagle !== 'undefined' && eagle.log) {
    try {
      eagle.log.error('Uncaught exception:', err.message, err.stack);
    } catch(e) {}
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
  // Try to log to Eagle if available
  if (typeof eagle !== 'undefined' && eagle.log) {
    try {
      eagle.log.error('Unhandled rejection:', reason);
    } catch(e) {}
  }
});

// Initialize modules with callbacks (must happen before onPluginCreate)
installer.init({
  expandWindowForModal,
  registerModalOpen,
  registerModalClose,
  lockMinSizeForInstall,
  unlockMinSize,
  restoreWindowSize,
  showLegalDisclaimer,
  initializePlugin,
  showConfirmation,
  updateIndicator,
  showLoadingScreen,
  hideLoadingScreen,
});

function getFolderById(folderId) {
  if (!folderId || !folders || !folders.length) return null;
  return getActiveFlatFolders().find(function(folder) { return folder && String(folder.id) === String(folderId); }) || null;
}

function getFolderPathById(folderId) {
  var folder = getFolderById(folderId);
  if (!folder) return '';
  if (folder.folderPath) return folder.folderPath;
  if (folder.path) return folder.path;

  var byId = {};
  getActiveFlatFolders().forEach(function(entry) {
    if (entry && entry.id) byId[entry.id] = entry;
  });

  function walk(entry, seen) {
    if (!entry) return '';
    var name = entry.name || '';
    var parentId = entry.parent || entry.parentId;
    if (!parentId || !byId[parentId] || seen[parentId]) return name;
    seen[parentId] = true;
    var parentPath = walk(byId[parentId], seen);
    return parentPath ? parentPath + ' / ' + name : name;
  }

  return walk(folder, {});
}

function getFolderPathForDecision(folderId, fallbackName) {
  return getFolderPathById(folderId) || fallbackName || '';
}

function buildSortDecisionFromSuggestion(suggestion, mode, source) {
  if (!suggestion) return null;
  var folderPath = suggestion.folderPath
    || suggestion.proposedFolderPath
    || (suggestion.parentFolderPath && suggestion.folderName ? suggestion.parentFolderPath + ' / ' + suggestion.folderName : '')
    || getFolderPathForDecision(suggestion.folderId, suggestion.folderName);

  return smartSortView.buildSortDecision({
    mode: mode || 'suggested',
    suggestion: suggestion,
    folderId: suggestion.folderId || null,
    folderName: suggestion.folderName || folderPath || '',
    folderPath: folderPath || suggestion.folderName || '',
    confidence: suggestion.confidence || 0,
    reason: suggestion.reason || '',
    source: source || (suggestion.aiGenerated ? 'gemini' : 'local'),
    isNew: suggestion.isNew === true
  });
}

function buildSortDecisionFromFolder(folderId, folderName, mode, options) {
  var opts = options || {};
  var folderPath = opts.folderPath || getFolderPathForDecision(folderId, folderName);
  return smartSortView.buildSortDecision({
    mode: mode || 'manual',
    folderId: folderId || null,
    folderName: folderName || folderPath || '',
    folderPath: folderPath || folderName || '',
    confidence: opts.confidence || 0,
    reason: opts.reason || '',
    source: opts.source || 'user',
    isNew: opts.isNew === true,
    edited: opts.edited === true,
    decidedAt: opts.decidedAt
  });
}

function applySortDecisionToQueueItem(queueItem, decision) {
  if (!queueItem || !decision) return false;
  queueItem.sortDecision = decision;
  queueItem.sortFolderName = decision.folderPath || decision.folderName || '';
  if (decision.folderId) queueItem.folderIds = [decision.folderId];
  queueItem.sortAutoApplied = decision.mode === 'auto' || decision.mode === 'rule';
  queueItem.sortSuggested = decision.mode === 'suggested';
  queueItem.sortConfirmed = decision.mode === 'manual' || decision.mode === 'created' || decision.mode === 'edited';
  queueItem.sortAutoSource = decision.source || null;
  queueItem.sortAutoConfidence = decision.confidence || null;
  queueItem.sortAutoReason = decision.reason || '';
  return true;
}

function pickAutoSortSuggestion(suggestions) {
  if (settings.smartSortAutoSuggest === false) return null;
  if (!Array.isArray(suggestions) || suggestions.length === 0) return null;

  const top = suggestions[0];
  if (!top || top.isNew || top.ambiguous || !top.folderId) return null;
  if (top.autoEligible !== true && top.mode !== 'auto') return null;
  if (Number(top.confidence || 0) < SMART_SORT_AUTO_APPLY_CONFIDENCE) return null;
  return top;
}

function applySmartSortFolder(queueItem, folderId, folderName, source, options) {
  if (!queueItem || !folderId) return false;
  var opts = options || {};
  var mode = source === 'rule' ? 'rule' : 'auto';
  var decision = buildSortDecisionFromFolder(folderId, folderName, mode, {
    source: source || 'suggestion',
    confidence: opts.confidence || 0,
    reason: opts.reason || ''
  });
  return applySortDecisionToQueueItem(queueItem, decision);
}

engine.init({
  updateProgressOnly,
  updateQueueUI,
  queueNotification,
  addToHistory,
  proxyThumbnail,
  escapeHtml,
  killProcess,
  getConcurrentFragments,
  processNextDownload,
  saveQueue,
  checkYtDlp,
  showStatus,
  isValidUrl,
  getBrowserDefinitions() { return BROWSER_DEFINITIONS; },
  updateDownloadStatus(itemId, text) {
    const item = state.downloadQueue.find(i => i.id === itemId);
    if (item) {
      item.statusText = text;
      updateProgressOnly(itemId, item.progress || 0);
    }
  },
  async onMetadataReady(queueItem) {
    const aiKeyReady = aiSort.isKeyConfigured();

    // AI Title Cleanup (runs first so cleaned title feeds into sort)
    if (settings.aiTitleCleanup && aiKeyReady) {
      try {
        const cleaned = await aiSort.cleanTitle(queueItem);
        if (cleaned) {
          queueItem.name = cleaned;
          queueItem.displayName = cleaned;
          queueItem.aiTitleCleaned = true;
          updateQueueUI();
        }
      } catch (e) {}
    }

    // AI Smart Rename (only if title is still garbage after cleanup)
    if (settings.aiSmartRename && aiKeyReady) {
      try {
        var renamed = await aiSort.smartRename(queueItem);
        if (renamed) {
          queueItem.name = renamed;
          queueItem.displayName = renamed;
          queueItem.aiRenamed = true;
          updateQueueUI();
        }
      } catch (e) {}
    }

    // AI Auto-Tags
    if (settings.aiAutoTags && aiKeyReady) {
      try {
        const tags = await aiSort.suggestTags(queueItem);
        if (tags && tags.length) {
          queueItem.aiTags = tags;
          queueItem.metaTags = [...(queueItem.metaTags || []), ...tags];
        }
      } catch (e) {}
    }

    // AI Annotation
    if (settings.aiAnnotation && aiKeyReady) {
      try {
        const note = await aiSort.generateAnnotation(queueItem);
        if (note) {
          queueItem.annotation = (queueItem.annotation ? queueItem.annotation + '\n' : '') + note;
          queueItem.aiAnnotated = true;
        }
      } catch (e) {}
    }

    // Smart Sort
    if (settings.smartSort) {
      try {
        const result = await smartSort.suggest(queueItem, buildSmartFolderContext('flat'), buildSmartFolderContext('tree'));
        const suggestions = result && Array.isArray(result.suggestions) ? result.suggestions : [];
        queueItem.sortSuggestions = suggestions;
        queueItem.sortRule = result ? result.rule : null;
        queueItem.sortAutoApplied = false;
        queueItem.sortAutoSource = null;
        queueItem.sortSuggested = false;
        queueItem.sortAutoConfidence = null;
        queueItem.sortAutoReason = '';
        queueItem.sortDecision = null;

        if (result && result.rule) {
          applySmartSortFolder(queueItem, result.rule.folderId, result.rule.folderName, 'rule', {
            confidence: 99,
            reason: result.rule.description || 'Trusted rule'
          });
        } else {
          const autoSuggestion = pickAutoSortSuggestion(suggestions);
          if (autoSuggestion) {
            const decision = buildSortDecisionFromSuggestion(autoSuggestion, 'auto', autoSuggestion.source || 'folder-signature');
            applySortDecisionToQueueItem(queueItem, decision);
            queueItem.sortAutoConfidence = Number(autoSuggestion.confidence || 0);
            queueItem.sortAutoReason = autoSuggestion.reason || '';
          } else {
            queueItem.sortSuggested = suggestions.length > 0;
            if (suggestions.length > 0) {
              queueItem.sortDecision = buildSortDecisionFromSuggestion(suggestions[0], 'suggested', suggestions[0].aiGenerated ? 'gemini' : 'local');
            }
          }
        }
      } catch (e) {}
    }

    updateQueueUI();
  },
});

smartSort.init({
  onTrustPrompt: showTrustPrompt,
  showStatus,
  aiSort
});
aiSort.init({
  showStatus,
  onGeminiKeyStateChanged: function() {
    saveSettings();
    renderGeminiKeyManager();
    renderAiDashboard();
  }
});

eagle.onPluginCreate(async (plugin) => {
  eagle.log.info('Video Downloader ' + PLUGIN_VERSION + ' starting...');

  try {
    // Show initial loading state
    updateLoadingProgress(5, 'Starting...');

    // Pre-initialization: setup essentials
    updateLoadingProgress(10, 'Loading settings...');
    state.tempDir = await eagle.app.getPath('temp');
    // eagle.log.info('Temp directory: ' + state.tempDir);

    await loadSettings();
    state.settings = settings;
    applyLanguage();
    siteProfiles.load();
    updateLoadingProgress(20, 'Settings loaded');

    // Initialize theme after settings are loaded (so we know user preference)
    applyTheme();
    setupThemeListener();

    // Step 1: Check dependencies first
    updateLoadingProgress(30, 'Checking dependencies...');
    eagle.log.info('Checking dependencies...');
    const missing = await installer.checkDependencies();
    // eagle.log.info('Missing dependencies:', JSON.stringify(missing));

    // Step 2: Show install modal if critical dependencies are missing
    // Deno is YouTube-only — missing Deno does NOT block plugin startup for non-YouTube users
    if (missing.ytdlp || missing.ffmpeg) {
      hideLoadingScreen(); // Hide loading to show install modal
      const modalShown = installer.showInstallModal(missing);
      if (modalShown) {
        // eagle.log.info('Install modal shown, waiting for user action...');
        return; // Install modal will continue the flow
      }
    }

    updateLoadingProgress(50, 'Dependencies OK');

    // Step 3: Check if user has accepted legal terms
    if (!settings.legalAccepted) {
      hideLoadingScreen(); // Hide loading to show legal modal
      showLegalDisclaimer();
      return; // Legal modal will call initializePlugin() after acceptance
    }

    // All checks passed - proceed with initialization
    await initializePlugin();

  } catch (err) {
    const errorMsg = err.toString();
    const stackMsg = err.stack ? err.stack.toString() : 'No stack trace';
    eagle.log.error('INITIALIZATION FAILED: ' + errorMsg);
    eagle.log.error('Stack trace: ' + stackMsg);
    updateIndicator('Init failed', 'error');
  }
});

// ============================================================================
// MAIN INITIALIZATION FUNCTION
// Called after legal acceptance - either directly or from legal modal
// ============================================================================
async function initializePlugin() {
  try {
    updateLoadingProgress(55, 'Loading history...');
    await loadHistory();

    // Smart Sort — load data and build folder profiles from history
    smartSort.load();

    sourceMonitor.init({
      onItemChecked: () => { saveHistory(); updateHistoryUI(); },
      onBatchComplete: () => { saveHistory(); updateHistoryUI(); hideSourceProgress(); },
      onProgress: (checked, total) => { updateSourceProgress(checked, total); }
    });

    botSync.init({
      showStatus,
      isDuplicateUrl: (url, normalizedUrl) => {
        var norm = normalizedUrl || botSync.normalizeUrl(url).toLowerCase();
        return state.downloadQueue.some(i => botSync.normalizeUrl(i.url).toLowerCase() === norm);
      },
      shouldAutoQueue: () => settings.botSyncAutoQueue === true,
      onAutoQueue: (urls) => {
        queueBotSyncUrls(urls);
        botSyncNotify(urls.length);
        saveBotSyncLog();
        updateBotSyncLogUI();
        updateConnectionStatusUI();
      },
      onNewUrls: (newCount, totalCount) => {
        updateBotSyncBadge(totalCount);
        botSyncNotify(newCount);
        saveBotSyncLog();
        updateBotSyncLogUI();
        updateConnectionStatusUI();
      },
      onError: () => {
        updateConnectionStatusUI();
        updateBotSyncErrorLogUI();
      }
    });

    updateLoadingProgress(65, 'Loading queue...');
    await loadQueue();

    updateLoadingProgress(75, 'Loading folders...');
    await loadFolders();
    configureSmartSortForActiveLibrary({ background: true });
    loadLibraryAnalysis();

    // Prune smart sort data for deleted folders
    const flatFolders = getActiveFlatFolders();
    if (flatFolders.length > 0) {
      smartSort.pruneProfiles(flatFolders.map(function(f) { return f.id; }));
    }

    updateLoadingProgress(80, 'Checking yt-dlp...');
    const ytdlpFound = await checkYtDlp();

    updateLoadingProgress(90, 'Setting up UI...');
    setupEventListeners();

    // Wait for DOM to be fully ready before applying settings
    setTimeout(() => {
      applySettings();
      updateReencodeBadge();
      const feedbackVer = document.getElementById('feedbackVersion');
      if (feedbackVer) feedbackVer.textContent = PLUGIN_VERSION;
    }, 100);

    // Start clipboard listener if enabled
    if (settings.clipboardListener) {
      startClipboardListener();
    }

    // Cleanup any leftover temp files from previous sessions
    cleanupOldTempFiles(state.tempDir);

    updateIndicator(ytdlpFound ? 'Ready' : 'yt-dlp missing', ytdlpFound ? 'success' : 'error');
    updateNetworkDot(navigator.onLine);
    eagle.log.info('Plugin initialized successfully');

    // Hide loading screen
    hideLoadingScreen();

    // Non-blocking: check for yt-dlp updates after init
    if (ytdlpFound) {
      setTimeout(() => {
        maybeRunStartupYtDlpUpdateCheck();
      }, 3000);
    }

    // Non-blocking: source health check on startup
    setTimeout(() => {
      const maxAgeMs = settings.sourceCheckIntervalHours * 3600000;
      const count = sourceMonitor.startCheck(downloadHistory, maxAgeMs);
      if (count > 0) eagle.log.info('Source health check: checking ' + count + ' URLs');
    }, 5000);

    // Non-blocking: load NSFW image detector if blur is enabled
  if (settings.nsfwBlur) {
      setTimeout(() => initNsfwDetector(), 6000);
    }

    // Non-blocking: start bot sync polling if enabled
    if (settings.botSyncFeatureEnabled && settings.botSyncEnabled && (settings.discordBotToken || settings.telegramBotToken)) {
      setTimeout(() => {
        botSync.loadCursors();
        loadBotSyncLog();
        botSync.startPolling(BOT_SYNC_POLL_INTERVAL_SECONDS * 1000);
        updateBotSyncButton(true);
        updateBotSyncLogUI();
        updateBotSyncBadge(botSync.getPendingCount()); // restore badge from persisted pending
      }, 4000);
    } else if (settings.botSyncFeatureEnabled) {
      loadBotSyncLog();
      updateBotSyncLogUI();
      updateBotSyncBadge(botSync.getPendingCount()); // restore badge from persisted pending
    } else {
      updateBotSyncButton(false);
    }
  } catch (err) {
    const errorMsg = err.toString();
    const stackMsg = err.stack ? err.stack.toString() : 'No stack trace';
    eagle.log.error('INITIALIZATION FAILED: ' + errorMsg);
    eagle.log.error('Stack trace: ' + stackMsg);
    updateIndicator('Init failed', 'error');
    hideLoadingScreen(); // Still hide on error
  }
}

// Cleanup when plugin is about to close
if (eagle.onPluginBeforeExit) {
  eagle.onPluginBeforeExit(async () => {
    const hasActive = () => state.downloadQueue.some(i => i.status === 'downloading');

    eagle.log.info('Plugin closing, ' + state.activeProcesses.size + ' active processes');

    // Flush any debounced settings write before shutdown
    if (_saveSettingsTimer) saveSettings(true);
    if (queueSaveTimer) {
      clearTimeout(queueSaveTimer);
      queueSaveTimer = null;
      saveQueue();
    }

    // Flush site profiles to disk before shutdown
    siteProfiles.forceSave();

    // Stop background tasks + kill bridge children
    stopClipboardListener();
    sourceMonitor.stop();
    botSync.stopPolling();
    botSync.killBridgeChildren();

    // Grace period: wait up to 5s for in-progress downloads to finish naturally
    if (hasActive()) {
      const deadline = Date.now() + 5000;
      while (hasActive() && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 500));
      }
    }

    // Force-kill whatever remains — synchronous so kills complete before Eagle tears down
    const procs = [...state.activeProcesses.values()];
    state.activeProcesses.clear();
    eagle.log.info('Killing ' + procs.length + ' remaining processes');
    for (const proc of procs) {
      killProcess(proc);
    }

    // Delayed temp file cleanup after kills complete
    setTimeout(() => {
      state.downloadQueue.forEach(item => {
        if (item.tempFiles) cleanupTempFiles(item.tempFiles);
      });
    }, 2500);
  });
}

// Handle library switching - reload folders when user changes library
eagle.onLibraryChanged(async (libraryPath) => {
  eagle.log.info('Library changed to:', libraryPath);

  // Reload folders for the new library
  await loadFolders();

  // Clear folder selection (folder IDs are library-specific)
  selectedFolder = null;
  settings.lastFolder = null;
  settings.lastFolderName = '';
  saveSettings();

  const folderDisplay = document.getElementById('folderDisplay');
  if (folderDisplay) {
    folderDisplay.value = '';
  }

  updateOptionsHint();

  configureSmartSortForActiveLibrary({ libraryPath: libraryPath, background: true });

  showStatus('Library changed - folders reloaded', 'info');
});

async function loadSettings() {
  try {
    const settingsPath = path.join(__dirname, 'settings.json');
    const read = persistence.readJsonFile(settingsPath, null);
    if (read.found && read.error) {
      eagle.log.warn('Settings JSON was corrupt and has been backed up to: ' + (read.backupPath || 'unavailable'));
    }
    if (read.found && read.value) {
      settings = normalizeSettingsForSchema(read.value);
      syncStateSettingsReference();
      // eagle.log.info('Settings loaded: ' + JSON.stringify(settings, null, 2));
    } else {
      // eagle.log.warn('No settings.json file found, using defaults');
      settings = normalizeSettingsForSchema(settings);
      syncStateSettingsReference();
    }

    const secretMigration = secureStore.migrateSettingsSecrets(settings, __dirname);
    settingsSecretsLoadFailed = !!secretMigration.error;
    if (secretMigration.error) {
      eagle.log.warn('Could not load encrypted local secrets: ' + (secretMigration.error.message || secretMigration.error));
    }
    settings = normalizeSettingsForSchema(secretMigration.settings);
    syncStateSettingsReference();

    // Sync devTools from manifest
    const manifestPath = path.join(__dirname, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      settings.devTools = manifest.devTools === true;
      // eagle.log.info('DevTools synced from manifest: ' + settings.devTools);
    }

    // Persist schema migrations/normalization immediately
    saveSettings(true);
  } catch(e) {
    eagle.log.error('Could not load settings:', e);
  }
}

let _saveSettingsTimer = null;
function saveSettings(immediate = false) {
  if (!immediate) {
    clearTimeout(_saveSettingsTimer);
    _saveSettingsTimer = setTimeout(() => saveSettings(true), 100);
    return true;
  }
  _saveSettingsTimer = null;
  try {
    const settingsPath = path.join(__dirname, 'settings.json');
    settings = normalizeSettingsForSchema(settings);
    syncStateSettingsReference();
    secureStore.saveSensitiveSettings(settings, __dirname, {
      preserveExistingOnEmpty: settingsSecretsLoadFailed
    });
    persistence.atomicWriteJson(settingsPath, secureStore.sanitizeSettings(settings));
    settingsSecretsLoadFailed = false;
    // eagle.log.info('Settings saved: ' + JSON.stringify(settings, null, 2));
    return true;
  } catch(e) {
    eagle.log.error('Could not save settings:', e);
    try { showStatus('Could not save settings. Check plugin folder permissions.', 'error'); } catch {}
    return false;
  }
}

// ============ HISTORY MANAGEMENT ============

async function loadHistory() {
  try {
    const historyPath = path.join(__dirname, 'history.json');
    const read = persistence.readJsonFile(historyPath, null);
    if (read.found && read.error) {
      eagle.log.warn('History JSON was corrupt and has been backed up to: ' + (read.backupPath || 'unavailable'));
    }
    if (read.found && read.value) {
      const parsed = read.value;
      const decoded = decodeVersionedItems(parsed, 'items');
      downloadHistory = Array.isArray(decoded.items) ? decoded.items : [];
      // Migrate v1→v2: add meta field
      if (decoded.schemaVersion < 2) {
        downloadHistory.forEach(item => {
          if (!item.hasOwnProperty('meta')) item.meta = null;
        });
      }
      // Migrate v2→v3: add session/batch fields
      if (decoded.schemaVersion < 3) {
        downloadHistory.forEach(item => {
          if (!item.hasOwnProperty('sessionId')) item.sessionId = null;
          if (!item.hasOwnProperty('batchId')) item.batchId = null;
          if (!item.hasOwnProperty('batchLabel')) item.batchLabel = null;
        });
      }
      // v4: keep durable local thumbnail cache paths instead of deleting them on reload.
      let historyDirty = false;
      downloadHistory.forEach(item => {
        historyDirty = historyThumbnails.normalizeHistoryItemThumbnail(item, THUMB_CACHE_DIR) || historyDirty;
      });
      const deduped = historyDedupe.dedupeHistoryItems(downloadHistory);
      if (deduped.changed) {
        downloadHistory.length = 0;
        deduped.items.forEach(item => downloadHistory.push(item));
        historyDirty = true;
        eagle.log.info('History cleanup merged ' + deduped.removed + ' redundant duplicate entr' + (deduped.removed === 1 ? 'y' : 'ies'));
      }
      if (historyDirty || decoded.schemaVersion !== HISTORY_SCHEMA_VERSION) {
        saveHistory();
      }
      // eagle.log.info('Loaded history: ' + downloadHistory.length + ' items');
    }
  } catch(e) {
    eagle.log.warn('Could not load history:', e);
    downloadHistory = [];
  }
  rebuildSearchIndex();
}

function saveHistory() {
  try {
    const historyPath = path.join(__dirname, 'history.json');
    // Keep only last 10000 items
    if (downloadHistory.length > 10000) {
      downloadHistory.splice(0, downloadHistory.length - 10000);
    }
    // Data compaction (4E): strip heavy meta from entries older than threshold
    const compactMonths = settings.compactAfterMonths || 6;
    if (compactMonths > 0) {
      compactOldEntries(compactMonths);
    }
    const payload = {
      schemaVersion: HISTORY_SCHEMA_VERSION,
      items: downloadHistory
    };
    persistence.atomicWriteJson(historyPath, payload);
  } catch(e) {
    eagle.log.error('Could not save history:', e);
  }
}

function compactOldEntries(months) {
  const cutoff = Date.now() - (months * 30 * 24 * 3600000);
  downloadHistory.forEach(item => {
    if (!item.meta || item._compacted) return;
    const d = new Date(item.date).getTime();
    if (isNaN(d) || d >= cutoff) return;
    // Keep only essential fields, strip the rest
    const essentials = {};
    if (item.meta.domain) essentials.domain = item.meta.domain;
    if (item.meta.duration) essentials.duration = item.meta.duration;
    if (item.meta.width) essentials.width = item.meta.width;
    if (item.meta.height) essentials.height = item.meta.height;
    if (item.meta.fps) essentials.fps = item.meta.fps;
    item.meta = Object.keys(essentials).length > 0 ? essentials : null;
    item._compacted = true;
  });
}

// ============ SEARCH INDEX (4A) ============

function rebuildSearchIndex() {
  searchIndex.tokens.clear();
  searchIndex.domains.clear();
  searchIndex.folders.clear();
  searchIndex.months.clear();
  searchIndex.idMap.clear();
  downloadHistory.forEach(item => indexHistoryItem(item));
}

function indexHistoryItem(item) {
  const id = item.id;
  searchIndex.idMap.set(id, item);

  // Tokenize searchable text
  const parts = [
    item.name || '',
    item.url || '',
    (item.meta && item.meta.uploader) || '',
    (item.meta && item.meta.channel) || '',
    (item.meta && item.meta.domain) || ''
  ];
  if (item.meta && item.meta.tags) parts.push(...item.meta.tags);
  const text = parts.join(' ').toLowerCase();
  const tokens = text.split(/[\s\-_./\\:?&=#+,;|()\[\]{}]+/).filter(t => t.length >= 2);
  tokens.forEach(token => {
    if (!searchIndex.tokens.has(token)) searchIndex.tokens.set(token, new Set());
    searchIndex.tokens.get(token).add(id);
  });

  // Domain index
  const domain = (item.meta && item.meta.domain) || 'Unknown Site';
  if (!searchIndex.domains.has(domain)) searchIndex.domains.set(domain, new Set());
  searchIndex.domains.get(domain).add(id);

  // Folder index
  const folder = item.folder || 'No Folder';
  if (!searchIndex.folders.has(folder)) searchIndex.folders.set(folder, new Set());
  searchIndex.folders.get(folder).add(id);

  // Month index
  const d = new Date(item.date);
  const monthKey = isNaN(d.getTime()) ? 'Unknown Date' : d.toLocaleDateString('en-US', { year: 'numeric', month: 'long' });
  if (!searchIndex.months.has(monthKey)) searchIndex.months.set(monthKey, new Set());
  searchIndex.months.get(monthKey).add(id);
}

function removeFromSearchIndex(id) {
  searchIndex.idMap.delete(id);
  for (const set of searchIndex.tokens.values()) set.delete(id);
  for (const set of searchIndex.domains.values()) set.delete(id);
  for (const set of searchIndex.folders.values()) set.delete(id);
  for (const set of searchIndex.months.values()) set.delete(id);
}

function searchByTokens(query) {
  const queryTokens = query.toLowerCase().split(/[\s\-_./\\:?&=#+,;|()\[\]{}]+/).filter(t => t.length >= 2);
  if (queryTokens.length === 0) return null;
  let resultIds = null;
  for (const qt of queryTokens) {
    const matchingIds = new Set();
    for (const [token, ids] of searchIndex.tokens) {
      if (token.includes(qt)) {
        ids.forEach(id => matchingIds.add(id));
      }
    }
    if (resultIds === null) resultIds = matchingIds;
    else {
      // Intersect: all query tokens must match
      resultIds = new Set([...resultIds].filter(id => matchingIds.has(id)));
    }
  }
  return resultIds || new Set();
}

// ============ THUMBNAIL CACHE (4B) ============

const THUMB_CACHE_MAX_SIZE = 200 * 1024 * 1024; // 200MB
const THUMB_CACHE_MAX_FILES = 5000;

function thumbCacheKey(url) {
  return crypto.createHash('md5').update(url).digest('hex') + '.jpg';
}

function ensureThumbDir() {
  historyThumbnails.ensureThumbDir(THUMB_CACHE_DIR);
}

function getThumbCachePath(url) {
  if (!url) return null;
  const localPath = historyThumbnails.normalizeLocalPath(url);
  if (historyThumbnails.isUsableThumbnailFile(localPath)) return localPath;
  if (!historyThumbnails.isRemoteUrl(url)) return null;
  return historyThumbnails.findCachedRemoteThumbnail(THUMB_CACHE_DIR, url);
}

function downloadThumbToCache(url) {
  return new Promise((resolve) => {
    if (!url || !url.startsWith('http')) return resolve(null);
    const cached = getThumbCachePath(url);
    if (cached) return resolve(cached);
    ensureThumbDir();
    const dest = historyThumbnails.getRemoteCacheDestination(THUMB_CACHE_DIR, url);
    const protocol = url.startsWith('https') ? https : http;
    const req = protocol.get(url, { timeout: 10000 }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        if (res.headers.location) {
          downloadThumbToCache(res.headers.location).then(resolve);
          res.resume();
          return;
        }
      }
      if (res.statusCode !== 200) { res.resume(); return resolve(null); }
      const ws = fs.createWriteStream(dest);
      res.pipe(ws);
      ws.on('finish', () => resolve(historyThumbnails.isUsableThumbnailFile(dest) ? dest : null));
      ws.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function cacheHistoryThumbs() {
  ensureThumbDir();
  const uncached = downloadHistory.filter(i => {
    const remoteUrl = i.thumbnailRemoteUrl || i.thumbnail;
    return historyThumbnails.isRemoteUrl(remoteUrl) && !getThumbCachePath(remoteUrl);
  });
  let idx = 0;
  let dirty = false;
  function next() {
    if (idx >= uncached.length) {
      if (dirty) saveHistory();
      return;
    }
    const item = uncached[idx++];
    const remoteUrl = item.thumbnailRemoteUrl || item.thumbnail;
    downloadThumbToCache(remoteUrl).then((cachePath) => {
      if (cachePath && item.thumbnailCachePath !== cachePath) {
        item.thumbnailCachePath = cachePath;
        dirty = true;
      }
      setTimeout(next, 100);
    });
  }
  // Download 2 at a time
  next(); next();
}

function evictThumbCache() {
  try {
    if (!fs.existsSync(THUMB_CACHE_DIR)) return;
    const referenced = historyThumbnails.getReferencedThumbnailPaths(downloadHistory);
    const files = fs.readdirSync(THUMB_CACHE_DIR).map(name => {
      const fp = path.join(THUMB_CACHE_DIR, name);
      if (referenced.has(path.resolve(fp).toLowerCase())) return null;
      try {
        const stat = fs.statSync(fp);
        return { path: fp, size: stat.size, mtime: stat.mtimeMs };
      } catch { return null; }
    }).filter(Boolean);
    files.sort((a, b) => a.mtime - b.mtime); // oldest first
    let totalSize = files.reduce((s, f) => s + f.size, 0);
    let totalFiles = files.length;
    let i = 0;
    while (i < files.length && (totalSize > THUMB_CACHE_MAX_SIZE || totalFiles > THUMB_CACHE_MAX_FILES)) {
      try { fs.unlinkSync(files[i].path); } catch {}
      totalSize -= files[i].size;
      totalFiles--;
      i++;
    }
  } catch {}
}

function buildHistoryMeta(item) {
  const m = {};
  if (item.richMeta) Object.assign(m, item.richMeta);
  if (item.metaUploader) m.uploader = item.metaUploader;
  if (item.metaChannel && item.metaChannel !== item.metaUploader) m.channel = item.metaChannel;
  if (item.metaTags && item.metaTags.length) m.tags = item.metaTags;
  if (item.metaCategories && item.metaCategories.length) m.categories = item.metaCategories;
  if (item.metaDescription) m.description = item.metaDescription.slice(0, 500);
  if (item.metaActors && item.metaActors.length) m.actors = item.metaActors;
  if (item.metaStudio) m.studio = item.metaStudio;
  if (item.queuedAt || item.startedAt || item.firstProgressAt) {
    m.downloadTiming = {
      queuedAt: item.queuedAt || null,
      startedAt: item.startedAt || null,
      firstProgressAt: item.firstProgressAt || null,
      timeToStartMs: item.timeToStartMs == null ? null : item.timeToStartMs,
      timeToFirstProgressMs: item.timeToFirstProgressMs == null ? null : item.timeToFirstProgressMs
    };
  }
  return Object.keys(m).length > 0 ? m : null;
}

function buildHistorySortDecision(item, historyItem, failed) {
  if (failed) return null;
  if (item && item.sortDecision) {
    return smartSortView.buildSortDecision(Object.assign({}, item.sortDecision, {
      folderId: historyItem.folderId || item.sortDecision.folderId || null,
      folderName: historyItem.folder || item.sortDecision.folderName || '',
      folderPath: item.sortDecision.folderPath || historyItem.folder || '',
      decidedAt: historyItem.date
    }));
  }
  if (!historyItem.folderId && !historyItem.folder) return null;
  var mode = item && item.sortConfirmed ? 'manual' : (item && item.sortAutoApplied ? 'auto' : 'folder');
  return buildSortDecisionFromFolder(historyItem.folderId, historyItem.folder || '', mode, {
    source: item && item.sortAutoSource ? item.sortAutoSource : (mode === 'manual' ? 'user' : 'download'),
    confidence: item && item.sortAutoConfidence ? item.sortAutoConfidence : 0,
    reason: item && item.sortAutoReason ? item.sortAutoReason : '',
    decidedAt: historyItem.date
  });
}

function addToHistory(item, failed = false, errorMessage = null) {
  const thumbnailFields = historyThumbnails.buildHistoryThumbnailFields(item, THUMB_CACHE_DIR);
  const historyItem = {
    id: Date.now() + Math.random(),
    url: item.url,
    name: item.displayName || item.name || 'Unknown',
    thumbnail: thumbnailFields.thumbnail,
    thumbnailRemoteUrl: thumbnailFields.thumbnailRemoteUrl,
    thumbnailCachePath: thumbnailFields.thumbnailCachePath,
    folder: item.sortFolderName || settings.lastFolderName || null,
    folderId: item.folderIds?.[0] || null,
    tags: item.tags || [],
    quality: item.quality,
    format: item.format,
    date: new Date().toISOString(),
    failed: failed,
    error: errorMessage || null,
    fixSuggestion: failed ? (item.fixSuggestion || engine.getFixSuggestion(errorMessage, item.url)) : null,
    cookieDomain: failed ? (item.cookieDomain || engine.getErrorCookieDomain(errorMessage, item.url)) : null,
    eagleItemId: item.eagleItemId || null,
    fileSize: item.fileSize || 0,
    meta: buildHistoryMeta(item),
    sortDecision: null,
    sessionId: PLUGIN_SESSION_ID,
    batchId: item.batchId || null,
    batchLabel: item.batchLabel || null,
    nsfwDetected: typeof item.nsfwDetected === 'boolean' ? item.nsfwDetected : null,
    nsfwScores: item.nsfwScores || null,
    nsfwReason: item.nsfwReason || null,
    nsfwConfidence: Number(item.nsfwConfidence || 0),
    nsfwScanned: item.nsfwScanned === true,
    nsfwScanKey: item.nsfwScanKey || null,
    nsfwFilterVersion: item.nsfwFilterVersion || null
  };
  historyItem.sortDecision = buildHistorySortDecision(item, historyItem, failed);
  // Smart Sort — record decision and update profile
  if (settings.smartSort && !failed && historyItem.folderId) {
    smartSort.confirmChoice(item, historyItem.folderId, historyItem.folder || '');
    smartSort.updateProfile(historyItem);
  }

  const existingIndex = downloadHistory.findIndex(existing => historyDedupe.isSameHistoryUrl(existing && existing.url, historyItem.url));
  if (existingIndex >= 0) {
    const existing = downloadHistory.splice(existingIndex, 1)[0];
    removeFromSearchIndex(existing.id);
    const merged = historyDedupe.mergeHistoryItems(historyItem, existing);
    downloadHistory.unshift(merged);
    indexHistoryItem(merged);
  } else {
    historyItem.attemptCount = 1;
    historyItem.duplicateCount = 0;
    historyItem.firstAttemptAt = historyItem.date;
    historyItem.lastAttemptAt = historyItem.date;
    historyItem.normalizedUrl = historyDedupe.normalizeHistoryUrl(historyItem.url);
    downloadHistory.unshift(historyItem);
    indexHistoryItem(historyItem);
  }
  saveHistory();
  updateHistoryUI();
  updateReencodeBadge();
  updateSmartSortHistoryBadge();
}



function getFilteredHistory() {
  let items = [...downloadHistory];
  if (historyFilter === 'success') items = items.filter(i => !i.failed);
  else if (historyFilter === 'failed') items = items.filter(i => i.failed);
  else if (historyFilter === 'dead') items = items.filter(i => i.sourceStatus === 'dead');
  if (historySearchTerm) {
    const matchIds = searchByTokens(historySearchTerm);
    if (matchIds) {
      items = items.filter(i => matchIds.has(i.id));
    }
  }
  switch (historySort) {
    case 'oldest':  items.sort((a, b) => new Date(a.date) - new Date(b.date)); break;
    case 'newest':  items.sort((a, b) => new Date(b.date) - new Date(a.date)); break;
    case 'largest': items.sort((a, b) => (b.fileSize || 0) - (a.fileSize || 0)); break;
    case 'smallest': items.sort((a, b) => (a.fileSize || 0) - (b.fileSize || 0)); break;
    case 'site': items.sort((a, b) => {
      const da = (a.meta && a.meta.domain) || '';
      const db = (b.meta && b.meta.domain) || '';
      return da.localeCompare(db);
    }); break;
    case 'name': items.sort((a, b) => (a.name || '').localeCompare(b.name || '')); break;
  }
  return items;
}

function isNsfwItem(item) {
  return contentFilter.evaluateItem(item).nsfw === true;
}

function initNsfwDetector() {
  nsfwDetector.init({
    onStatus: (msg) => { if (msg) showStatus(msg, 'info'); },
    onReady: () => {
      showStatus('Content filter ready', 'success');
      scanThumbnailsForNsfw();
    },
    onError: (err) => {
      eagle.log.warn('Content filter failed: ' + err);
      showStatus('Content filter failed to load — using text detection only', 'warning');
    }
  });
  nsfwDetector.load();
}

let nsfwScanRunning = false;
let nsfwScanQueued = false;
let nsfwScanTimer = null;
const NSFW_SCAN_RETRY_MS = 30000;
const NSFW_REVEAL_MS = 10000;
const nsfwRevealTimers = new WeakMap();
async function scanThumbnailsForNsfw() {
  return runContentFilterScan();
}

window.toggleNsfwReveal = function toggleNsfwReveal(element) {
  if (!element) return;
  const existing = nsfwRevealTimers.get(element);
  if (existing) {
    clearTimeout(existing);
    nsfwRevealTimers.delete(element);
  }

  if (element.classList.contains('nsfw-revealed')) {
    element.classList.remove('nsfw-revealed');
    return;
  }

  element.classList.add('nsfw-revealed');
  const timer = setTimeout(() => {
    element.classList.remove('nsfw-revealed');
    nsfwRevealTimers.delete(element);
  }, NSFW_REVEAL_MS);
  nsfwRevealTimers.set(element, timer);
};

function scheduleNsfwScan(delayMs = 150) {
  if (!settings.nsfwBlur) return;
  if (nsfwScanRunning) {
    nsfwScanQueued = true;
    return;
  }
  if (!nsfwDetector.isReady()) {
    if (!nsfwDetector.isLoading()) initNsfwDetector();
    return;
  }
  if (nsfwScanTimer) clearTimeout(nsfwScanTimer);
  nsfwScanTimer = setTimeout(() => {
    nsfwScanTimer = null;
    scanThumbnailsForNsfw();
  }, delayMs);
}

function getContentFilterThumbUrl(item) {
  return item.thumbnailPreview || item.thumbnailUrl || getHistoryThumbnailSource(item) || null;
}

function getRenderedHistoryItemsForNsfw() {
  const ids = Array.from(document.querySelectorAll('.history-item[data-id]'))
    .map(el => Number(el.dataset.id))
    .filter(Number.isFinite);
  if (ids.length === 0) return downloadHistory.slice(0, historyRenderCount);

  const byId = new Map(downloadHistory.map(item => [Number(item.id), item]));
  return ids.map(id => byId.get(id)).filter(Boolean);
}

function shouldScanNsfwItem(item, thumbUrl) {
  if (!item || !thumbUrl) return false;
  if (item.nsfwScanState === 'pending') return false;
  if (
    item.nsfwScanned === true &&
    item.nsfwScanKey === thumbUrl &&
    item.nsfwFilterVersion === contentFilter.CONTENT_FILTER_VERSION
  ) {
    return false;
  }
  if (
    item.nsfwScanState === 'failed' &&
    item.nsfwScanKey === thumbUrl &&
    item.nsfwScanFailedAt &&
    Date.now() - item.nsfwScanFailedAt < NSFW_SCAN_RETRY_MS
  ) {
    return false;
  }
  return true;
}

async function classifyContentFilterThumb(item, thumbUrl) {
  const wasNsfw = isNsfwItem(item);
  item.nsfwScanState = 'pending';
  item.nsfwScanKey = thumbUrl;

  const result = await nsfwDetector.classify(thumbUrl);
  if (!result) {
    item.nsfwScanned = false;
    item.nsfwScanState = 'failed';
    item.nsfwScanFailedAt = Date.now();
    return { changed: false, retry: true };
  }

  item.nsfwDetected = result.nsfw;
  item.nsfwScores = result.scores;
  item.nsfwReason = result.reason || null;
  item.nsfwConfidence = Number(result.confidence || 0);
  item.nsfwScanned = true;
  item.nsfwScanState = 'done';
  item.nsfwFilterVersion = contentFilter.CONTENT_FILTER_VERSION;
  item.nsfwScanFailedAt = null;

  return { changed: wasNsfw !== isNsfwItem(item), retry: false };
}

async function runContentFilterScan() {
  if (!settings.nsfwBlur) return;
  if (!nsfwDetector.isReady()) {
    if (!nsfwDetector.isLoading()) initNsfwDetector();
    return;
  }
  if (nsfwScanRunning) {
    nsfwScanQueued = true;
    return;
  }

  nsfwScanRunning = true;
  let queueDirty = false;
  let historyDirty = false;
  let shouldRetry = false;

  try {
    for (const item of state.downloadQueue) {
      const thumbUrl = getContentFilterThumbUrl(item);
      if (!shouldScanNsfwItem(item, thumbUrl)) continue;
      const result = await classifyContentFilterThumb(item, thumbUrl);
      queueDirty = queueDirty || result.changed || result.retry;
      shouldRetry = shouldRetry || result.retry;
    }

    for (const item of getRenderedHistoryItemsForNsfw()) {
      const thumbUrl = getContentFilterThumbUrl(item);
      if (!shouldScanNsfwItem(item, thumbUrl)) continue;
      const result = await classifyContentFilterThumb(item, thumbUrl);
      historyDirty = historyDirty || result.changed || result.retry;
      shouldRetry = shouldRetry || result.retry;
    }

    if (queueDirty) {
      updateQueueUI();
      saveQueue();
    }
    if (historyDirty) {
      saveHistory();
      updateHistoryUI();
    }
  } finally {
    nsfwScanRunning = false;
    if (nsfwScanQueued || shouldRetry) {
      nsfwScanQueued = false;
      scheduleNsfwScan(shouldRetry ? NSFW_SCAN_RETRY_MS : 150);
    }
  }
}

function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
               : m + ':' + String(s).padStart(2, '0');
}

function formatCount(n) {
  if (!n) return null;
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(n);
}

function formatUploadDate(str) {
  if (!str || str.length !== 8) return null;
  return str.slice(0, 4) + '-' + str.slice(4, 6) + '-' + str.slice(6, 8);
}

window.toggleHistoryDetail = function(el) {
  const detail = el.querySelector('.history-detail');
  if (!detail) return;
  if (detail.classList.contains('expanded')) {
    detail.style.maxHeight = '0';
    detail.classList.remove('expanded');
  } else {
    detail.classList.add('expanded');
    detail.style.maxHeight = detail.scrollHeight + 'px';
  }
};

window.deleteHistoryItem = function(itemId) {
  const idx = downloadHistory.findIndex(h => h.id === itemId);
  if (idx === -1) return;
  const removed = downloadHistory.splice(idx, 1);
  removeFromSearchIndex(itemId);
  pushHistoryUndo(removed);
  saveHistory();
  updateHistoryUI();
};

// ============ COLLECTION STATS ============

function computeCollectionStats() {
  const items = downloadHistory;
  const total = items.length;
  if (total === 0) return null;

  const success = items.filter(i => !i.failed);
  const failed = items.filter(i => i.failed);

  // Date range
  const dates = items.map(i => new Date(i.date).getTime()).filter(d => !isNaN(d));
  const firstDate = dates.length ? new Date(Math.min(...dates)) : null;
  const lastDate = dates.length ? new Date(Math.max(...dates)) : null;

  // File sizes
  const sizes = success.map(i => i.fileSize || 0).filter(s => s > 0);
  const totalSize = sizes.reduce((a, b) => a + b, 0);
  const avgSize = sizes.length ? Math.round(totalSize / sizes.length) : 0;

  // Total duration
  const durations = items.map(i => i.meta && i.meta.duration).filter(d => d > 0);
  const totalDuration = durations.reduce((a, b) => a + b, 0);

  // Domain breakdown (top 10)
  const domainCounts = {};
  items.forEach(i => {
    let d = (i.meta && i.meta.domain) || '';
    if (!d && i.url) {
      try { d = new URL(i.url).hostname.replace(/^www\./, ''); } catch {}
    }
    if (d) domainCounts[d] = (domainCounts[d] || 0) + 1;
  });
  const topDomains = Object.entries(domainCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);

  // Format breakdown
  const formatCounts = {};
  items.forEach(i => {
    const f = (i.format || 'unknown').toLowerCase();
    formatCounts[f] = (formatCounts[f] || 0) + 1;
  });
  const topFormats = Object.entries(formatCounts).sort((a, b) => b[1] - a[1]);

  // Resolution breakdown
  const resCounts = {};
  items.forEach(i => {
    const h = i.meta && i.meta.height;
    let label = 'Unknown';
    if (h >= 2160) label = '4K';
    else if (h >= 1440) label = '1440p';
    else if (h >= 1080) label = '1080p';
    else if (h >= 720) label = '720p';
    else if (h >= 480) label = '480p';
    else if (h > 0) label = h + 'p';
    resCounts[label] = (resCounts[label] || 0) + 1;
  });
  const topRes = Object.entries(resCounts).sort((a, b) => b[1] - a[1]);

  // Top uploaders/channels
  const uploaderCounts = {};
  items.forEach(i => {
    const name = (i.meta && (i.meta.channel || i.meta.uploader)) || '';
    if (name) uploaderCounts[name] = (uploaderCounts[name] || 0) + 1;
  });
  const topUploaders = Object.entries(uploaderCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);

  // NSFW breakdown
  const nsfwItems = items.filter(i => isNsfwItem(i));
  const sfwItems = items.filter(i => !isNsfwItem(i));

  // NSFW subcategories from scores
  const nsfwSubs = { porn: 0, sexy: 0, hentai: 0, drawing: 0 };
  items.forEach(i => {
    if (!i.nsfwScores) return;
    const top = Object.entries(i.nsfwScores)
      .filter(([k]) => k !== 'neutral')
      .sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] > 0.3 && nsfwSubs.hasOwnProperty(top[0])) {
      nsfwSubs[top[0]]++;
    }
  });

  // NSFW by domain
  const nsfwDomainCounts = {};
  nsfwItems.forEach(i => {
    let d = (i.meta && i.meta.domain) || '';
    if (!d && i.url) {
      try { d = new URL(i.url).hostname.replace(/^www\./, ''); } catch {}
    }
    if (d) nsfwDomainCounts[d] = (nsfwDomainCounts[d] || 0) + 1;
  });
  const topNsfwDomains = Object.entries(nsfwDomainCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);

  // Timeline — downloads per month
  const monthCounts = {};
  let busiestDay = '';
  const dayCounts = {};
  items.forEach(i => {
    const d = new Date(i.date);
    if (isNaN(d.getTime())) return;
    const month = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    monthCounts[month] = (monthCounts[month] || 0) + 1;
    const day = d.toISOString().slice(0, 10);
    dayCounts[day] = (dayCounts[day] || 0) + 1;
  });
  const monthTimeline = Object.entries(monthCounts).sort((a, b) => a[0].localeCompare(b[0]));
  const busiestEntry = Object.entries(dayCounts).sort((a, b) => b[1] - a[1])[0];
  if (busiestEntry) busiestDay = busiestEntry[0] + ' (' + busiestEntry[1] + ' downloads)';

  // Folder breakdown
  const folderCounts = {};
  items.forEach(i => {
    const f = i.folder || 'No Folder';
    folderCounts[f] = (folderCounts[f] || 0) + 1;
  });
  const topFolders = Object.entries(folderCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);

  // Day-of-week breakdown
  const dayOfWeekCounts = [0, 0, 0, 0, 0, 0, 0]; // Sun-Sat
  const hourCounts = new Array(24).fill(0);
  items.forEach(i => {
    const d = new Date(i.date);
    if (isNaN(d.getTime())) return;
    dayOfWeekCounts[d.getDay()]++;
    hourCounts[d.getHours()]++;
  });

  // Session stats
  const sessionItems = items.filter(i => i.sessionId === PLUGIN_SESSION_ID);
  const sessionSuccess = sessionItems.filter(i => !i.failed).length;
  const sessionSize = sessionItems.reduce((s, i) => s + (i.fileSize || 0), 0);

  // Source health
  const sourceAlive = items.filter(i => i.sourceStatus === 'alive').length;
  const sourceDead = items.filter(i => i.sourceStatus === 'dead').length;
  const sourceRestricted = items.filter(i => i.sourceStatus === 'restricted').length;
  const sourceUnchecked = items.filter(i => !i.sourceStatus).length;

  return {
    total, success: success.length, failed: failed.length,
    firstDate, lastDate,
    totalSize, avgSize, totalDuration,
    topDomains, topFormats, topRes, topUploaders, topFolders,
    nsfwCount: nsfwItems.length, sfwCount: sfwItems.length, nsfwSubs, topNsfwDomains,
    monthTimeline, busiestDay,
    dayOfWeekCounts, hourCounts,
    sessionTotal: sessionItems.length, sessionSuccess, sessionSize,
    sourceAlive, sourceDead, sourceRestricted, sourceUnchecked
  };
}

function renderCollectionStats() {
  const container = document.getElementById('collectionStatsContent');
  if (!container) return;

  const s = computeCollectionStats();
  if (!s) {
    container.innerHTML = '<div class="stats-empty">No downloads yet</div>';
    return;
  }

  const fmtDate = (d) => d ? d.toISOString().slice(0, 10) : '—';
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  let html = '';

  // This Session banner
  if (s.sessionTotal > 0) {
    html += '<div class="stats-session-banner">';
    html += '<div class="stats-session-title">This Session</div>';
    html += '<span class="stats-session-stat"><strong>' + s.sessionTotal + '</strong> downloads</span>';
    html += '<span class="stats-session-stat"><strong>' + s.sessionSuccess + '</strong> success</span>';
    if (s.sessionSize > 0) html += '<span class="stats-session-stat"><strong>' + formatFileSize(s.sessionSize) + '</strong></span>';
    html += '</div>';
  }

  // Two-column dashboard
  html += '<div class="stats-dashboard">';

  // LEFT COLUMN
  html += '<div class="stats-col">';

  // Overview cards
  html += '<div class="stats-section">';
  html += '<div class="stats-section-title">Overview</div>';
  html += '<div class="stats-grid">';
  html += '<div class="stats-card"><div class="stats-num" data-count="' + s.total + '">0</div><div class="stats-label">Total</div></div>';
  html += '<div class="stats-card"><div class="stats-num stats-success" data-count="' + s.success + '">0</div><div class="stats-label">Success</div></div>';
  html += '<div class="stats-card"><div class="stats-num stats-fail" data-count="' + s.failed + '">0</div><div class="stats-label">Failed</div></div>';
  html += '<div class="stats-card"><div class="stats-num" data-count="' + (s.total > 0 ? Math.round(s.success / s.total * 100) : 0) + '" data-suffix="%">0</div><div class="stats-label">Success Rate</div></div>';
  html += '</div>';
  html += '<div class="stats-row"><span class="stats-row-label">Total Size</span><span>' + formatFileSize(s.totalSize) + '</span></div>';
  html += '<div class="stats-row"><span class="stats-row-label">Avg Size</span><span>' + formatFileSize(s.avgSize) + '</span></div>';
  if (s.totalDuration > 0) {
    html += '<div class="stats-row"><span class="stats-row-label">Total Duration</span><span>' + formatDuration(s.totalDuration) + '</span></div>';
  }
  html += '<div class="stats-row"><span class="stats-row-label">Date Range</span><span>' + fmtDate(s.firstDate) + ' → ' + fmtDate(s.lastDate) + '</span></div>';
  html += '</div>';

  // Timeline
  if (s.monthTimeline.length > 1) {
    html += '<div class="stats-section">';
    html += '<div class="stats-section-title">Timeline</div>';
    const maxMonth = Math.max(...s.monthTimeline.map(e => e[1]));
    html += '<div class="stats-timeline">';
    s.monthTimeline.forEach(([month, count]) => {
      const barPct = Math.max(4, Math.round(count / maxMonth * 100));
      html += '<div class="stats-timeline-bar" title="' + month + ': ' + count + '">';
      html += '<div class="stats-timeline-fill" style="height:' + barPct + '%"></div>';
      html += '<div class="stats-timeline-label">' + month.slice(2) + '</div>';
      html += '</div>';
    });
    html += '</div>';
    if (s.busiestDay) {
      html += '<div class="stats-row"><span class="stats-row-label">Busiest Day</span><span>' + s.busiestDay + '</span></div>';
    }
    html += '</div>';
  }

  // Day-of-week heatmap
  html += '<div class="stats-section">';
  html += '<div class="stats-section-title">Download Patterns</div>';
  const maxDow = Math.max(...s.dayOfWeekCounts, 1);
  html += '<div class="stats-heatmap-row">';
  s.dayOfWeekCounts.forEach((count, i) => {
    const intensity = Math.round((count / maxDow) * 100);
    html += '<div class="stats-heatmap-cell" title="' + dayNames[i] + ': ' + count + ' downloads" style="opacity:' + Math.max(0.15, intensity / 100) + '">';
    html += '<div class="stats-heatmap-label">' + dayNames[i] + '</div>';
    html += '<div class="stats-heatmap-value">' + count + '</div>';
    html += '</div>';
  });
  html += '</div>';
  // Peak hour
  const peakHour = s.hourCounts.indexOf(Math.max(...s.hourCounts));
  const peakLabel = (peakHour % 12 || 12) + (peakHour < 12 ? 'am' : 'pm');
  html += '<div class="stats-row"><span class="stats-row-label">Peak Hour</span><span>' + peakLabel + ' (' + s.hourCounts[peakHour] + ' downloads)</span></div>';
  const peakDay = s.dayOfWeekCounts.indexOf(Math.max(...s.dayOfWeekCounts));
  html += '<div class="stats-row"><span class="stats-row-label">Peak Day</span><span>' + dayNames[peakDay] + ' (' + s.dayOfWeekCounts[peakDay] + ' downloads)</span></div>';
  html += '</div>';

  // Source health
  if (s.sourceAlive + s.sourceDead + s.sourceRestricted > 0) {
    html += '<div class="stats-section">';
    html += '<div class="stats-section-title">Source Health</div>';
    html += '<div class="stats-grid">';
    html += '<div class="stats-card"><div class="stats-num stats-success" data-count="' + s.sourceAlive + '">0</div><div class="stats-label">Alive</div></div>';
    html += '<div class="stats-card"><div class="stats-num stats-fail" data-count="' + s.sourceDead + '">0</div><div class="stats-label">Dead</div></div>';
    html += '<div class="stats-card"><div class="stats-num stats-warn" data-count="' + s.sourceRestricted + '">0</div><div class="stats-label">Restricted</div></div>';
    html += '<div class="stats-card"><div class="stats-num" data-count="' + s.sourceUnchecked + '">0</div><div class="stats-label">Unchecked</div></div>';
    html += '</div>';
    html += '</div>';
  }

  html += '</div>'; // end left col

  // RIGHT COLUMN
  html += '<div class="stats-col">';

  if (s.topDomains.length > 0) {
    html += '<div class="stats-section">';
    html += '<div class="stats-section-title">Sites</div>';
    html += renderBarChart(s.topDomains, s.total, 'site');
    html += '</div>';
  }
  if (s.topFolders.length > 0) {
    html += '<div class="stats-section">';
    html += '<div class="stats-section-title">Folders</div>';
    html += renderBarChart(s.topFolders, s.total, 'folder');
    html += '</div>';
  }
  if (s.topFormats.length > 0) {
    html += '<div class="stats-section">';
    html += '<div class="stats-section-title">Formats</div>';
    html += renderBarChart(s.topFormats, s.total);
    html += '</div>';
  }
  if (s.topRes.length > 0 && !(s.topRes.length === 1 && s.topRes[0][0] === 'Unknown')) {
    html += '<div class="stats-section">';
    html += '<div class="stats-section-title">Resolution</div>';
    html += renderBarChart(s.topRes, s.total);
    html += '</div>';
  }
  if (s.topUploaders.length > 0) {
    html += '<div class="stats-section">';
    html += '<div class="stats-section-title">Top Uploaders</div>';
    html += renderBarChart(s.topUploaders, s.total);
    html += '</div>';
  }

  // NSFW breakdown
  if (s.nsfwCount > 0 || settings.nsfwBlur) {
    html += '<div class="stats-section">';
    html += '<div class="stats-section-title">Content Filter</div>';
    html += '<div class="stats-grid" style="grid-template-columns: repeat(2, 1fr)">';
    html += '<div class="stats-card"><div class="stats-num stats-nsfw" data-count="' + s.nsfwCount + '">0</div><div class="stats-label">Flagged</div></div>';
    html += '<div class="stats-card"><div class="stats-num stats-sfw" data-count="' + s.sfwCount + '">0</div><div class="stats-label">Clean</div></div>';
    html += '</div>';
    const subEntries = Object.entries(s.nsfwSubs).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    if (subEntries.length > 0) {
      html += '<div class="stats-subsection">Categories</div>';
      html += renderBarChart(subEntries, s.nsfwCount || 1);
    }
    if (s.topNsfwDomains.length > 0) {
      html += '<div class="stats-subsection">Flagged Sites</div>';
      html += renderBarChart(s.topNsfwDomains, s.nsfwCount || 1);
    }
    html += '</div>';
  }

  html += '</div>'; // end right col
  html += '</div>'; // end dashboard

  container.innerHTML = html;

  // Animate counters
  container.querySelectorAll('.stats-num[data-count]').forEach(el => {
    const target = parseInt(el.dataset.count, 10);
    const suffix = el.dataset.suffix || '';
    if (target === 0) { el.textContent = '0' + suffix; return; }
    const duration = 600;
    const start = performance.now();
    function tick(now) {
      const t = Math.min((now - start) / duration, 1);
      const ease = 1 - Math.pow(1 - t, 3); // ease-out cubic
      el.textContent = Math.round(target * ease) + suffix;
      if (t < 1) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  });
}

function renderBarChart(entries, total, filterKey) {
  let html = '<div class="stats-bars">';
  entries.forEach(([label, count]) => {
    const pct = Math.max(2, Math.round(count / total * 100));
    const displayLabel = label.length > 24 ? label.slice(0, 22) + '…' : label;
    const clickAttr = filterKey ? ' onclick="statsFilterHistory(\'' + filterKey + '\', \'' + escapeHtml(label).replace(/'/g, "\\'") + '\')" style="cursor:pointer"' : '';
    html += '<div class="stats-bar-row"' + clickAttr + ' title="' + escapeHtml(label) + '">';
    html += '<span class="stats-bar-label">' + escapeHtml(displayLabel) + '</span>';
    html += '<div class="stats-bar-track"><div class="stats-bar-fill" style="width:' + pct + '%"></div></div>';
    html += '<span class="stats-bar-pct">' + pct + '%</span>';
    html += '<span class="stats-bar-count">' + count + '</span>';
    html += '</div>';
  });
  html += '</div>';
  return html;
}

window.toggleCollectionStats = function() {
  const modal = document.getElementById('statsModal');
  if (!modal) return;
  const visible = modal.classList.contains('show');
  if (visible) {
    modal.classList.remove('show');
  } else {
    renderCollectionStats();
    modal.classList.add('show');
  }
};

window.statsFilterHistory = function(filterKey, value) {
  // Close stats modal
  const statsModal = document.getElementById('statsModal');
  if (statsModal) statsModal.classList.remove('show');
  // Open history modal
  const historyModal = document.getElementById('historyModal');
  if (historyModal && !historyModal.classList.contains('show')) {
    historyModal.classList.add('show');
  }
  // Set the appropriate filter based on key type
  if (filterKey === 'site') {
    const searchInput = document.getElementById('historySearch');
    if (searchInput) {
      searchInput.value = value;
      searchInput.dispatchEvent(new Event('input'));
    }
    const filterSelect = document.getElementById('historyFilterSelect');
    if (filterSelect) { filterSelect.value = 'all'; filterSelect.dispatchEvent(new Event('change')); }
  } else if (filterKey === 'folder') {
    const searchInput = document.getElementById('historySearch');
    if (searchInput) {
      searchInput.value = value;
      searchInput.dispatchEvent(new Event('input'));
    }
  }
};

function buildHistoryDetailHtml(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const lines = [];
  const uploaderStr = meta.uploader || meta.channel || null;
  if (uploaderStr) lines.push('<div class="meta-row"><span class="meta-label">Source</span>' + escapeHtml(uploaderStr) + '</div>');
  if (meta.domain) lines.push('<div class="meta-row"><span class="meta-label">Site</span>' + escapeHtml(meta.domain) + '</div>');
  if (meta.viewCount) lines.push('<div class="meta-row"><span class="meta-label">Views</span>' + formatCount(meta.viewCount) + '</div>');
  if (meta.likeCount) lines.push('<div class="meta-row"><span class="meta-label">Likes</span>' + formatCount(meta.likeCount) + '</div>');
  const resolution = meta.width && meta.height ? meta.width + 'x' + meta.height : null;
  if (resolution) lines.push('<div class="meta-row"><span class="meta-label">Resolution</span>' + resolution + (meta.fps ? ' @ ' + meta.fps + 'fps' : '') + '</div>');
  if (meta.vcodec) lines.push('<div class="meta-row"><span class="meta-label">Video</span>' + escapeHtml(meta.vcodec) + '</div>');
  if (meta.acodec) lines.push('<div class="meta-row"><span class="meta-label">Audio</span>' + escapeHtml(meta.acodec) + '</div>');
  if (meta.uploadDate) lines.push('<div class="meta-row"><span class="meta-label">Uploaded</span>' + formatUploadDate(meta.uploadDate) + '</div>');
  if (meta.subtitleLangs && meta.subtitleLangs.length) lines.push('<div class="meta-row"><span class="meta-label">Subs</span>' + meta.subtitleLangs.slice(0, 8).join(', ') + '</div>');
  if (meta.tags && meta.tags.length) {
    const tagHtml = meta.tags.slice(0, 12).map(t => '<span class="meta-tag">' + escapeHtml(t) + '</span>').join('');
    lines.push('<div class="meta-row meta-tags">' + tagHtml + '</div>');
  }
  if (meta.description) {
    const trimmed = meta.description.length > 200 ? meta.description.slice(0, 200) + '...' : meta.description;
    lines.push('<div class="meta-desc">' + escapeHtml(trimmed) + '</div>');
  }
  if (lines.length === 0) return '';
  return '<div class="history-detail">' + lines.join('') + '</div>';
}

// ============ PHASE 2: POWER FEATURES ============

function groupHistoryItems(items, groupBy) {
  if (!groupBy || groupBy === 'none') return null;
  // Use pre-built index if grouping the full filtered set
  const indexMap = groupBy === 'site' ? searchIndex.domains
    : groupBy === 'folder' ? searchIndex.folders
    : groupBy === 'month' ? searchIndex.months
    : null;
  if (indexMap && indexMap.size > 0) {
    const itemIds = new Set(items.map(i => i.id));
    const groups = new Map();
    for (const [key, ids] of indexMap) {
      const matched = items.filter(i => ids.has(i.id) && itemIds.has(i.id));
      if (matched.length > 0) groups.set(key, matched);
    }
    return groups;
  }
  // Fallback: manual grouping
  const groups = new Map();
  items.forEach(item => {
    let key;
    switch (groupBy) {
      case 'site':
        key = (item.meta && item.meta.domain) || 'Unknown Site';
        break;
      case 'folder':
        key = item.folder || 'No Folder';
        break;
      case 'month': {
        const d = new Date(item.date);
        key = isNaN(d.getTime()) ? 'Unknown Date' : d.toLocaleDateString('en-US', { year: 'numeric', month: 'long' });
        break;
      }
      case 'session':
        key = item.sessionId ? 'Session ' + item.sessionId.slice(0, 8) : 'No Session';
        break;
      case 'batch':
        key = item.batchLabel || (item.batchId ? 'Batch ' + item.batchId.slice(0, 8) : 'Single Downloads');
        break;
      default:
        key = 'Other';
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  });
  return groups;
}

function getHistoryThumbnailSource(item) {
  const resolved = historyThumbnails.resolveHistoryThumbnail(item, THUMB_CACHE_DIR);
  if (!resolved) return null;
  return resolved.localPath || resolved.remoteUrl || null;
}

function getDisplayThumbUrl(source) {
  return historyThumbnails.toDisplayUrl(source);
}

function getHistoryThumbAttr(item, thumbSource) {
  if (thumbSource) {
    return ' data-thumb-url="' + escapeAttr(thumbSource) + '"';
  }
  if (item.eagleItemId) {
    return ' data-eagle-item-id="' + escapeAttr(item.eagleItemId) + '"';
  }
  return '';
}

function buildHistorySortPathHtml(item) {
  const decision = smartSortView.getHistorySortDecision(item);
  if (!decision) return '';
  const compact = smartSortView.compactBreadcrumb(decision.folderPath || decision.folderName || '', { segmentMax: 16 });
  if (!compact.full && !compact.display) return '';
  return '<div class="history-sort-path" title="' + escapeAttr(compact.full || compact.display) + '">' +
    escapeHtml(compact.display || compact.full) +
    '</div>';
}

function buildHistoryCardHtml(item) {
  const date = new Date(item.date).toLocaleDateString();
  const thumbSource = getHistoryThumbnailSource(item);
  const thumbAttr = getHistoryThumbAttr(item, thumbSource);
  const failedClass = item.failed ? ' failed' : '';
  const statusIcon = item.failed ? '&#10060;' : (thumbSource ? '' : '&#127916;');
  const escapedUrl = escapeJsSingleQuotedString(item.url);
  const attrUrl = escapeAttr(item.url);
  const attrId = escapeAttr(item.id);
  const meta = item.meta;
  const domain = (meta && meta.domain) || '';

  const durationStr = meta && formatDuration(meta.duration);
  const durationBadge = durationStr ? '<span class="thumb-duration">' + durationStr + '</span>' : '';
  const sourceDot = item.sourceStatus
    ? '<span class="source-dot ' + escapeAttr(item.sourceStatus) + '" title="Source ' + escapeAttr(item.sourceStatus) + '"></span>'
    : '';

  // Meta line: format + resolution + size
  const metaParts = [];
  metaParts.push(item.format.toUpperCase());
  const resolution = meta && meta.width && meta.height ? meta.width + 'x' + meta.height : null;
  if (resolution) metaParts.push(resolution);
  else if (item.quality) metaParts.push(item.quality);
  if (item.fileSize > 0) metaParts.push(formatFileSize(item.fileSize));
  if (durationStr) metaParts.push(durationStr);
  if (item.duplicateCount > 0 || item.attemptCount > 1) {
    metaParts.push((item.attemptCount || item.duplicateCount + 1) + ' attempts');
  }

  const detailHtml = buildHistoryDetailHtml(meta);
  const sortPathHtml = buildHistorySortPathHtml(item);

  let archiveBtn = '';
  if (item.sourceStatus === 'dead' || item.failed) {
    if (item.archiveAvailable) {
      archiveBtn = '<button class="history-archive-btn" onclick="event.stopPropagation(); tryArchiveDownload(\'' + escapedUrl + '\', \'' + escapeJsSingleQuotedString(item.archiveUrl || '') + '\')">Try Archive</button>';
    } else if (item.archiveCheckedAt) {
      archiveBtn = '<span class="archive-unavailable">No archive</span>';
    } else {
      archiveBtn = '<button class="history-archive-btn" onclick="event.stopPropagation(); checkArchive(\'' + escapedUrl + '\')">Check Archive</button>';
    }
  }

  const itemNsfw = settings.nsfwBlur && isNsfwItem(item);
  const blurClass = itemNsfw ? ' nsfw-blur' : '';
  const historyClick = 'toggleHistoryDetail(this)' + (itemNsfw ? '; toggleNsfwReveal(this)' : '');

  // Hover overlay with action buttons on thumbnail
  const overlayHtml = '<div class="history-thumb-actions">' +
    '<button class="history-redownload" onclick="event.stopPropagation(); redownloadFromHistory(\'' + escapedUrl + '\')" title="' + escapeAttr(t(item.failed ? 'Try again' : 'Download again')) + '">&#8635;</button>' +
    '<button class="history-delete-btn" onclick="event.stopPropagation(); deleteHistoryItem(' + item.id + ')" title="' + escapeAttr(t('Delete')) + '">&times;</button>' +
  '</div>';

  const checkboxHtml = historyBulkMode
    ? '<label class="history-bulk-checkbox" onclick="event.stopPropagation()"><input type="checkbox" ' + (historySelectedIds.has(item.id) ? 'checked' : '') + ' onchange="historyToggleItem(' + item.id + ', this.checked)"></label>'
    : '';

  // Site pill badge
  const sitePill = domain ? '<span class="history-site-pill">' + escapeHtml(domain) + '</span>' : '';

  // Top meta line: site pill + date + source dot
  const metaTop = '<div class="history-meta-top">' + sitePill + '<span>' + date + '</span>' + sourceDot + '</div>';

  if (item.failed) {
    const cookieDomainJs = escapeJsSingleQuotedString(item.cookieDomain || '');
    const cookieDomainAttr = escapeAttr(item.cookieDomain || '');
    const cookieBtn = item.cookieDomain
      ? '<button class="history-cookie-add" onclick="event.stopPropagation(); addCookiesAndRedownload(\'' + cookieDomainJs + '\', \'' + escapedUrl + '\')" title="Add ' + cookieDomainAttr + ' to cookies & retry">Add to cookies & retry</button>'
      : '';
    const errorText = item.error || 'Download failed';
    const fixText = item.fixSuggestion || 'Try downloading again';
    const errorSection = '<div class="history-error-section">' +
      '<div class="history-error-header" onclick="event.stopPropagation(); this.parentElement.classList.toggle(\'expanded\')">' +
        '<span class="history-error-label">' + escapeHtml(t('Failed')) + '</span>' +
        '<button class="history-copy-error" onclick="event.stopPropagation(); navigator.clipboard.writeText(\'' + escapeJsSingleQuotedString(errorText) + '\')">' + escapeHtml(t('Copy')) + '</button>' +
      '</div>' +
      '<div class="history-error-body">' +
        '<div class="history-error">' + escapeHtml(t(errorText)) + '</div>' +
        '<div class="history-fix">' + escapeHtml(t(fixText)) + cookieBtn + archiveBtn + '</div>' +
      '</div>' +
    '</div>';
    return '<div class="history-item' + failedClass + '" data-url="' + attrUrl + '" data-id="' + attrId + '" onclick="' + escapeAttr(historyClick) + '">' +
      checkboxHtml +
      '<div class="history-thumb failed-thumb' + blurClass + '"' + thumbAttr + '>' + statusIcon + overlayHtml + '</div>' +
      '<div class="history-info">' +
        '<div class="history-name' + blurClass + '">' + escapeHtml(item.name) + '</div>' +
        metaTop +
        '<div class="history-meta">' + metaParts.join(' &bull; ') + '</div>' +
        sortPathHtml +
        errorSection +
        detailHtml +
      '</div>' +
    '</div>';
  }

  return '<div class="history-item" data-url="' + attrUrl + '" data-id="' + attrId + '" onclick="' + escapeAttr(historyClick) + '">' +
    checkboxHtml +
    '<div class="history-thumb' + blurClass + '"' + thumbAttr + '>' + statusIcon + durationBadge + overlayHtml + '</div>' +
    '<div class="history-info">' +
      '<div class="history-name' + blurClass + '">' + escapeHtml(item.name) + '</div>' +
      metaTop +
      '<div class="history-meta">' + metaParts.join(' &bull; ') + '</div>' +
      sortPathHtml +
      detailHtml +
    '</div>' +
  '</div>';
}

function updateSmartSortHistoryBadge() {
  var badge = document.getElementById('smartSortHistoryBadge');
  if (!badge) return;
  var count = smartSortView.filterSortHistory(downloadHistory, 'month').length;
  badge.textContent = count > 99 ? '99+' : String(count);
  badge.classList.toggle('show', count > 0);
}

function buildSmartSortHistoryThumbHtml(item) {
  var thumbSource = getHistoryThumbnailSource(item);
  if (!thumbSource) {
    return '<div class="smart-sort-history-thumb">V</div>';
  }
  var url = getDisplayThumbUrl(thumbSource).replace(/"/g, '%22');
  return '<div class="smart-sort-history-thumb" style="background-image:url(\'' + escapeAttr(url) + '\')"></div>';
}

function buildSmartSortHistoryRowHtml(record) {
  var item = record.item;
  var decision = record.decision;
  var title = item.name || 'Unknown';
  var shortTitle = title.length > 56 ? title.slice(0, 53).trimEnd() + '...' : title;
  var compact = smartSortView.compactBreadcrumb(decision.folderPath || decision.folderName || '', { segmentMax: 16 });
  var mode = decision.mode || 'sorted';
  return '<div class="smart-sort-history-row">' +
    buildSmartSortHistoryThumbHtml(item) +
    '<div class="smart-sort-history-main">' +
      '<div class="smart-sort-history-title" title="' + escapeAttr(title) + '">' + escapeHtml(shortTitle) + '</div>' +
      '<div class="smart-sort-history-path" title="' + escapeAttr(compact.full) + '">' + escapeHtml(compact.display || compact.full) + '</div>' +
    '</div>' +
    '<div class="smart-sort-history-mode" title="' + escapeAttr(mode) + '">' + escapeHtml(mode) + '</div>' +
  '</div>';
}

function renderSmartSortHistory() {
  var modal = document.getElementById('smartSortHistoryModal');
  var list = document.getElementById('smartSortHistoryList');
  var summary = document.getElementById('smartSortHistorySummary');
  if (!list || !summary) return;
  updateSmartSortHistoryBadge();

  document.querySelectorAll('.smart-sort-range-btn').forEach(function(btn) {
    btn.classList.toggle('active', btn.dataset.range === smartSortHistoryRange);
  });

  var records = smartSortView.filterSortHistory(downloadHistory, smartSortHistoryRange);
  if (!records.length) {
    summary.textContent = 'No Smart Sort history for this range.';
    list.innerHTML = '<div class="smart-sort-review-empty">No sorted downloads yet.</div>';
    return;
  }

  var groups = smartSortView.groupSortHistory(records);
  summary.textContent = records.length + ' sorted download' + (records.length === 1 ? '' : 's') + ' across ' + groups.length + ' folder' + (groups.length === 1 ? '' : 's');
  list.innerHTML = groups.map(function(group) {
    var compact = smartSortView.compactBreadcrumb(group.key, { segmentMax: 18 });
    return '<div class="smart-sort-history-group">' +
      '<div class="smart-sort-history-group-header">' +
        '<span title="' + escapeAttr(compact.full || group.key) + '">' + escapeHtml(compact.display || group.key) + '</span>' +
        '<span class="smart-sort-history-count">' + group.items.length + '</span>' +
      '</div>' +
      '<div class="smart-sort-history-items">' + group.items.map(buildSmartSortHistoryRowHtml).join('') + '</div>' +
    '</div>';
  }).join('');
  if (modal && modal.classList.contains('show')) updateDialogAccessibilityState(modal);
}

function openSmartSortHistory() {
  var modal = document.getElementById('smartSortHistoryModal');
  if (!modal) return;
  closeAllPanels();
  renderSmartSortHistory();
  modal.classList.add('show');
  updateDialogAccessibilityState(modal);
  registerModalOpen('smartSortHistory');
}

function closeSmartSortHistory() {
  var modal = document.getElementById('smartSortHistoryModal');
  if (!modal) return;
  modal.classList.remove('show');
  updateDialogAccessibilityState(modal);
  registerModalClose('smartSortHistory');
}

function updateHistorySummaryBar() {
  const bar = document.getElementById('historySummaryBar');
  if (!bar) return;
  const total = downloadHistory.length;
  if (total === 0) { bar.innerHTML = ''; return; }
  const success = downloadHistory.filter(i => !i.failed).length;
  const rate = Math.round((success / total) * 100);
  const totalSize = downloadHistory.reduce((sum, i) => sum + (i.fileSize || 0), 0);
  bar.innerHTML =
    '<span class="history-stat">' + total + ' downloads</span>' +
    '<span class="history-stat-sep"></span>' +
    '<span class="history-stat">' + rate + '% success</span>' +
    (totalSize > 0 ? '<span class="history-stat-sep"></span><span class="history-stat">' + formatFileSize(totalSize) + ' total</span>' : '');
}

function exportHistoryJSON(items) {
  const data = { exported: new Date().toISOString(), count: items.length, items: items };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'download-history-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function exportHistoryCSV(items) {
  const headers = ['Name', 'URL', 'Date', 'Status', 'Format', 'Quality', 'File Size', 'Site', 'Folder'];
  const esc = (s) => '"' + String(s || '').replace(/"/g, '""') + '"';
  const rows = items.map(i => [
    esc(i.name), esc(i.url), esc(i.date),
    i.failed ? 'Failed' : 'Success', esc(i.format), esc(i.quality),
    i.fileSize || 0, esc(i.meta && i.meta.domain || ''), esc(i.folder || '')
  ].join(','));
  const csv = [headers.join(','), ...rows].join('\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'download-history-' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function toggleHistoryBulkMode() {
  historyBulkMode = !historyBulkMode;
  historySelectedIds.clear();
  const bar = document.getElementById('historyBulkBar');
  const btn = document.getElementById('historyBulkToggle');
  if (bar) bar.style.display = historyBulkMode ? '' : 'none';
  if (btn) btn.classList.toggle('active', historyBulkMode);
  const selectAll = document.getElementById('historySelectAll');
  if (selectAll) selectAll.checked = false;
  updateHistoryBulkCount();
  updateHistoryUI();
}

function updateHistoryBulkCount() {
  const el = document.getElementById('historyBulkCount');
  if (el) el.textContent = t('{count} selected', { count: historySelectedIds.size });
}

function historyBulkDelete() {
  if (historySelectedIds.size === 0) return;
  const kept = downloadHistory.filter(i => !historySelectedIds.has(i.id));
  downloadHistory.length = 0;
  kept.forEach(i => downloadHistory.push(i));
  historySelectedIds.clear();
  const selectAll = document.getElementById('historySelectAll');
  if (selectAll) selectAll.checked = false;
  saveHistory();
  updateHistoryBulkCount();
  updateHistoryUI();
}

// ============ UNDO SYSTEM (4D) ============

let undoTimer = null;

function pushHistoryUndo(removedItems) {
  if (!removedItems || removedItems.length === 0) return;
  historyUndoStack.push(removedItems);
  showUndoToast(removedItems.length);
}

function showUndoToast(count) {
  const toast = document.getElementById('historyUndoToast');
  const text = document.getElementById('historyUndoText');
  if (!toast || !text) return;
  text.textContent = 'Deleted ' + count + ' item' + (count > 1 ? 's' : '');
  toast.style.display = '';
  if (undoTimer) clearTimeout(undoTimer);
  undoTimer = setTimeout(() => {
    toast.style.display = 'none';
    // Clear expired undo entries
    historyUndoStack.length = 0;
  }, UNDO_TIMEOUT_MS);
}

function historyUndo() {
  if (historyUndoStack.length === 0) return;
  const items = historyUndoStack.pop();
  items.forEach(item => {
    downloadHistory.push(item);
    indexHistoryItem(item);
  });
  // Re-sort by date descending
  downloadHistory.sort((a, b) => new Date(b.date) - new Date(a.date));
  saveHistory();
  updateHistoryUI();
  const toast = document.getElementById('historyUndoToast');
  if (toast) toast.style.display = 'none';
  if (undoTimer) { clearTimeout(undoTimer); undoTimer = null; }
  showStatus('Restored ' + items.length + ' item' + (items.length > 1 ? 's' : ''), 'success');
}

window.historyToggleItem = function(id, checked) {
  if (checked) historySelectedIds.add(id);
  else historySelectedIds.delete(id);
  updateHistoryBulkCount();
  const filtered = getFilteredHistory();
  const selectAll = document.getElementById('historySelectAll');
  if (selectAll) selectAll.checked = filtered.length > 0 && filtered.every(i => historySelectedIds.has(i.id));
};

async function hydrateHistoryThumbFromEagle(el, eagleItemId) {
  if (!eagleItemId) return;
  const item = downloadHistory.find(h => h.eagleItemId === eagleItemId);
  if (!item || getHistoryThumbnailSource(item)) return;

  try {
    const eagleItem = await eagle.item.getById(eagleItemId);
    const cachePath = historyThumbnails.cacheEagleThumbnailForHistory(item, eagleItem, THUMB_CACHE_DIR);
    if (!cachePath) return;

    item.thumbnailCachePath = cachePath;
    saveHistory();
    el.style.backgroundImage = 'url("' + getDisplayThumbUrl(cachePath).replace(/"/g, '%22') + '")';
    el.innerHTML = el.innerHTML.replace('&#127916;', '');
  } catch (e) {
    // Item may have been deleted from Eagle; history should still render without a thumb.
  } finally {
    el.removeAttribute('data-eagle-item-id');
  }
}

function observeHistoryThumbs() {
  if (historyThumbObserver) historyThumbObserver.disconnect();
  historyThumbObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        const el = entry.target;
        const url = el.dataset.thumbUrl;
        if (url) {
          // Check local thumb cache first
          const cached = getThumbCachePath(url);
          const src = getDisplayThumbUrl(cached || url);
          el.style.backgroundImage = 'url("' + src.replace(/"/g, '%22') + '")';
          const itemEl = el.closest('.history-item[data-id]');
          const itemId = itemEl ? Number(itemEl.dataset.id) : null;
          const item = Number.isFinite(itemId) ? searchIndex.idMap.get(itemId) : null;
          if (item && cached && item.thumbnailCachePath !== cached) {
            item.thumbnailCachePath = cached;
            saveHistory();
          }
          el.removeAttribute('data-thumb-url');
        } else if (el.dataset.eagleItemId) {
          hydrateHistoryThumbFromEagle(el, el.dataset.eagleItemId);
        }
        historyThumbObserver.unobserve(el);
      }
    });
  }, { root: document.getElementById('historyScrollContainer'), rootMargin: '200px' });
  document.querySelectorAll('.history-thumb[data-thumb-url], .history-thumb[data-eagle-item-id]').forEach(el => {
    historyThumbObserver.observe(el);
  });
}

function updateSourceProgress(checked, total) {
  const bar = document.getElementById('historySourceProgress');
  const fill = document.getElementById('historySourceProgressBar');
  const text = document.getElementById('historySourceProgressText');
  if (!bar) return;
  bar.style.display = '';
  const pct = Math.round((checked / total) * 100);
  if (fill) fill.style.width = pct + '%';
  if (text) text.textContent = 'Checking sources: ' + checked + '/' + total;
}

function hideSourceProgress() {
  const bar = document.getElementById('historySourceProgress');
  if (bar) bar.style.display = 'none';
}

function applyHistoryViewMode() {
  const list = document.getElementById('historyList');
  if (!list) return;
  list.classList.toggle('list-view', historyViewMode === 'list');
  document.querySelectorAll('.history-group-items').forEach(el => {
    el.classList.toggle('list-view', historyViewMode === 'list');
  });
  document.querySelectorAll('.history-view-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === historyViewMode);
  });
}

function updateHistoryUI() {
  const historyList = document.getElementById('historyList');
  if (!historyList) return;

  const filtered = getFilteredHistory();
  const loadMore = document.getElementById('historyLoadMore');
  updateSmartSortHistoryBadge();
  updateHistorySummaryBar();

  if (filtered.length === 0) {
    historyList.innerHTML = '<div class="history-empty">' +
      escapeHtml(t(historySearchTerm || historyFilter !== 'all' ? 'No matching items' : 'No download history yet')) +
      '</div>';
    if (loadMore) loadMore.style.display = 'none';
    return;
  }

  let html = '';
  const groups = groupHistoryItems(filtered, historyGroupBy);

  if (groups) {
    let rendered = 0;
    for (const [groupName, groupItems] of groups) {
      if (rendered >= historyRenderCount) break;
      const sliceEnd = Math.min(groupItems.length, historyRenderCount - rendered);
      html += '<div class="history-group">';
      html += '<div class="history-group-header" onclick="this.parentElement.classList.toggle(\'collapsed\')">';
      html += '<span class="history-group-arrow">&#9660;</span> ';
      html += escapeHtml(groupName) + ' <span class="history-group-count">(' + groupItems.length + ')</span>';
      html += '</div>';
      html += '<div class="history-group-items">';
      groupItems.slice(0, sliceEnd).forEach(item => {
        html += buildHistoryCardHtml(item);
        rendered++;
      });
      html += '</div></div>';
    }
    if (loadMore) {
      const totalGrouped = Array.from(groups.values()).reduce((s, g) => s + g.length, 0);
      loadMore.style.display = rendered < totalGrouped ? '' : 'none';
      if (rendered < totalGrouped) {
        const btn = document.getElementById('loadMoreBtn');
        if (btn) btn.textContent = t('Load More ({count} remaining)', { count: totalGrouped - rendered });
      }
    }
  } else {
    filtered.slice(0, historyRenderCount).forEach(item => {
      html += buildHistoryCardHtml(item);
    });
    if (loadMore) {
      loadMore.style.display = historyRenderCount < filtered.length ? '' : 'none';
      const remaining = filtered.length - historyRenderCount;
      const btn = document.getElementById('loadMoreBtn');
      if (btn && remaining > 0) btn.textContent = t('Load More ({count} remaining)', { count: remaining });
    }
  }

  // View transition: fade out, swap, fade in
  historyList.style.opacity = '0';
  requestAnimationFrame(() => {
    historyList.innerHTML = html;
    applyHistoryViewMode();
    observeHistoryThumbs();
    scheduleNsfwScan();
    requestAnimationFrame(() => { historyList.style.opacity = '1'; });
  });
}

window.redownloadFromHistory = function(url) {
  document.getElementById('videoUrl').value = url;
  validateUrl(url);
  fetchThumbnailPreview(url);
  showStatus('URL loaded from history', 'success');
};

window.addCookiesAndRedownload = function(domain, url) {
  // Enable cookies if not already configured
  if (settings.cookieMethod !== 'browser') {
    settings.cookieMethod = 'browser';
    if (!settings.cookieBrowser) {
      const defs = getBrowserDefinitions();
      const preferred = ['chrome', 'edge', 'brave', 'opera', 'vivaldi', 'firefox'];
      for (const id of preferred) {
        const def = defs.find(b => b.id === id);
        if (def && def.paths.some(p => { try { return fs.existsSync(p); } catch { return false; } })) {
          settings.cookieBrowser = id;
          break;
        }
      }
    }
  }
  if (!settings.customCookieSites) settings.customCookieSites = [];
  if (!settings.customCookieSites.includes(domain)) {
    settings.customCookieSites.push(domain);
  }
  saveSettings();
  if (settings.cookieBrowser) updateCookieSites(settings.cookieBrowser);
  showStatus(`Added ${domain} to cookie sites. Retrying...`, 'success');
  // Re-download from history
  document.getElementById('videoUrl').value = url;
  validateUrl(url);
  fetchThumbnailPreview(url);
};

// ============ ARCHIVE.ORG HANDLERS ============

window.tryArchiveDownload = function(originalUrl, archiveUrl) {
  if (!archiveUrl) return;
  const urlInput = document.getElementById('videoUrl');
  if (urlInput) {
    urlInput.value = archiveUrl;
    urlInput.dispatchEvent(new Event('input'));
  }
  showStatus('Downloading from Archive.org...', 'info');
};

window.checkArchive = async function(url) {
  showStatus('Checking Archive.org...', 'info');
  try {
    const result = await sourceMonitor.checkWayback(url);
    const item = downloadHistory.find(h => h.url === url);
    if (item) {
      item.archiveAvailable = result.available;
      item.archiveUrl = result.url || null;
      item.archiveCheckedAt = new Date().toISOString();
      saveHistory();
      updateHistoryUI();
    }
    showStatus(result.available ? 'Archive found!' : 'No archive available', result.available ? 'success' : 'warning');
  } catch {
    showStatus('Archive check failed', 'error');
  }
};

// ============ RE-ENCODE MODAL ============

function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return (bytes / Math.pow(1024, i)).toFixed(i > 1 ? 1 : 0) + ' ' + units[i];
}

function getReencodeableItems() {
  const cap = settings.maxBitrateMbps || 0;
  if (cap <= 0) return []; // Only show when bitrate cap is set

  // cap Mbps → bytes/sec, assume at least 60s video
  const minFileSize = (cap * 1000000 / 8) * 60;

  return downloadHistory.filter(item =>
    !item.failed &&
    item.eagleItemId &&
    item.fileSize > minFileSize &&
    item.format !== 'mp3'
  );
}

// Rough bitrate estimates by resolution and quality preset
function estimateEncodedMbps(resolution, quality) {
  const estimates = {
    quality:  { '1080p': 12, '720p': 7, '480p': 4 },   // CRF 18
    balanced: { '1080p': 7,  '720p': 4, '480p': 2 },    // CRF 23
    small:    { '1080p': 4,  '720p': 2, '480p': 1 },    // CRF 28
  };
  const preset = estimates[quality] || estimates.balanced;
  return preset[resolution] || preset['720p'];
}

// Suggest a resolution that brings the video under the bitrate cap after re-encode
function suggestResolution(currentMbps, capMbps) {
  if (capMbps >= 8 || currentMbps <= capMbps * 1.5) return '1080p';
  if (capMbps >= 4 || currentMbps <= capMbps * 3) return '720p';
  return '480p';
}

let reencodeScanAbort = false;

async function getFFmpegPath() {
  try {
    const ffmpeg = eagle.extraModule.ffmpeg;
    if (ffmpeg && await ffmpeg.isInstalled()) {
      const paths = await ffmpeg.getPaths();
      state.resolvedFfmpegPath = paths.ffmpeg;
      return paths.ffmpeg;
    }
  } catch {}

  const ffmpegExe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [state.resolvedFfmpegPath];
  try {
    const sharedBinDir = await installer.getSharedBinDir();
    candidates.push(path.join(sharedBinDir, ffmpegExe));
  } catch {}
  candidates.push(path.join(__dirname, ffmpegExe), path.join(__dirname, 'Bin', ffmpegExe));

  for (const candidate of candidates.filter(Boolean)) {
    try {
      if (fs.existsSync(candidate)) {
        const result = commandUtils.execFileChecked(candidate, ['-version'], { timeout: 10000, encoding: 'utf8' });
        if (result && result.includes('ffmpeg')) {
          state.resolvedFfmpegPath = candidate;
          return candidate;
        }
      }
    } catch {}
  }

  try {
    const result = commandUtils.execFileChecked('ffmpeg', ['-version'], { timeout: 10000, encoding: 'utf8' });
    if (result && result.includes('ffmpeg')) {
      state.resolvedFfmpegPath = 'ffmpeg';
      return 'ffmpeg';
    }
  } catch {}
  return null;
}

// Probe candidates and return only those above the bitrate cap
// progressFn(scanned, total) called during scan
async function probeAndFilter(candidates, cap, ffmpegPath, progressFn) {
  const qualified = [];
  for (let i = 0; i < candidates.length; i++) {
    if (reencodeScanAbort) break;
    const c = candidates[i];
    if (progressFn) progressFn(i + 1, candidates.length);
    try {
      const filePath = c.filePath || (c.eagleItemId ? (await eagle.item.getById(c.eagleItemId))?.filePath : null);
      if (!filePath) continue;
      const fileSize = c.fileSize || (fs.existsSync(filePath) ? fs.statSync(filePath).size : 0);
      if (!fileSize) continue;
      const info = await engine.probeVideoInfo(filePath, ffmpegPath);
      if (info.duration <= 0) continue;
      const mbps = Math.round((fileSize * 8) / (info.duration * 1000000));
      if (cap > 0 && mbps <= cap) continue;
      const srcRes = info.height > 0 ? info.height + 'p' : '?';
      const itemData = { eagleItemId: c.eagleItemId || c.id, name: c.name, fileSize };
      qualified.push({ item: itemData, mbps, srcRes, resolution: suggestResolution(mbps, cap) });
    } catch { /* skip */ }
  }
  return qualified;
}

function populateReencodeList(qualified) {
  const list = document.getElementById('reencodeList');
  const startBtn = document.getElementById('reencodeStartBtn');
  const qualitySel = document.getElementById('reencodeQuality');
  const getQuality = () => (qualitySel ? qualitySel.value : 'balanced');

  if (qualified.length === 0) {
    list.innerHTML = '<div class="reencode-empty">No videos above the bitrate cap</div>';
    if (startBtn) startBtn.disabled = true;
    return;
  }

  let html = '';
  const q = getQuality();
  qualified.forEach((entry, i) => {
    const est = estimateEncodedMbps(entry.resolution, q);
    const name = entry.item.name.length > 30 ? entry.item.name.substring(0, 30) + '...' : entry.item.name;
    html += `
      <div class="reencode-item" data-index="${i}" data-id="${entry.item.eagleItemId}">
        <input type="checkbox" checked class="reencode-check">
        <span class="reencode-item-name" title="${escapeAttr(entry.item.name)}">${escapeHtml(name)}</span>
        <span class="reencode-item-info" data-src-res="${entry.srcRes}" data-mbps="${entry.mbps}">${entry.srcRes} ${entry.mbps} Mbps <span class="reencode-arrow">&rarr;</span> ~${est} Mbps</span>
        <select class="reencode-res-select" data-mbps="${entry.mbps}">
          <option value="1080p"${entry.resolution === '1080p' ? ' selected' : ''}>1080p</option>
          <option value="720p"${entry.resolution === '720p' ? ' selected' : ''}>720p</option>
          <option value="480p"${entry.resolution === '480p' ? ' selected' : ''}>480p</option>
        </select>
      </div>`;
  });
  list.innerHTML = html;

  function updateRowEstimate(row) {
    const infoEl = row.querySelector('.reencode-item-info');
    const resSel = row.querySelector('.reencode-res-select');
    if (!infoEl || !resSel) return;
    const srcRes = infoEl.dataset.srcRes;
    const orig = infoEl.dataset.mbps;
    const est = estimateEncodedMbps(resSel.value, getQuality());
    infoEl.innerHTML = srcRes + ' ' + orig + ' Mbps <span class="reencode-arrow">&rarr;</span> ~' + est + ' Mbps';
  }

  list.querySelectorAll('.reencode-res-select').forEach(sel => {
    sel.addEventListener('change', function() { updateRowEstimate(this.closest('.reencode-item')); });
  });

  if (qualitySel) {
    qualitySel.onchange = () => {
      list.querySelectorAll('.reencode-item').forEach(updateRowEstimate);
    };
  }

  if (startBtn) {
    startBtn.disabled = false;
    startBtn.textContent = 'Compress';
    startBtn.onclick = startReencode;
  }
  const selectAllBtn = document.getElementById('reencodeSelectAllBtn');
  if (selectAllBtn) selectAllBtn.style.display = '';
  const cancelBtn = document.getElementById('reencodeCancelBtn');
  if (cancelBtn) cancelBtn.textContent = 'Cancel';
}

async function showReencodeModal() {
  const candidates = getReencodeableItems();
  const list = document.getElementById('reencodeList');
  const progress = document.getElementById('reencodeProgress');
  const startBtn = document.getElementById('reencodeStartBtn');
  const scanBtn = document.getElementById('reencodeScanBtn');
  const cap = settings.maxBitrateMbps || 0;

  if (!list) return;
  reencodeScanAbort = false;

  const modal = document.getElementById('reencodeModal');
  if (modal) modal.classList.add('show');

  if (startBtn) startBtn.disabled = true;
  if (progress) progress.textContent = '';
  if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = 'Scan Library'; }

  if (candidates.length === 0) {
    list.innerHTML = '<div class="reencode-empty">No recent downloads to compress</div>';
    return;
  }

  list.innerHTML = '<div class="reencode-empty">Analyzing bitrates...</div>';

  const ffmpegPath = await getFFmpegPath();
  const qualified = await probeAndFilter(candidates, cap, ffmpegPath, (done, total) => {
    if (progress) progress.textContent = `Analyzing ${done}/${total}...`;
  });
  if (progress) progress.textContent = '';

  updateReencodeBadge(qualified.length);
  populateReencodeList(qualified);
}

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mkv', '.mov', '.avi', '.m4v', '.wmv', '.flv']);

function isVideoItem(item) {
  if (!item || !item.ext) return false;
  const ext = item.ext.startsWith('.') ? item.ext.toLowerCase() : ('.' + item.ext.toLowerCase());
  return VIDEO_EXTS.has(ext);
}

// Get top-level folders from the cached folder tree
function getTopLevelFolders() {
  // `folders` is the cached result from loadFolders()
  if (!folders || !folders.length) return [];
  // If folders have .children, they're already a tree — top-level is the root array
  if (folders[0].children !== undefined) return folders;
  // Flat list — top-level has no parent
  return folders.filter(f => !f.parent);
}

function getActiveLibraryPath() {
  try {
    return eagle && eagle.library && eagle.library.path ? String(eagle.library.path) : '';
  } catch (e) {
    return '';
  }
}

function getActiveFlatFolders() {
  return libraryIndex.flattenFolders(folders || []);
}

function configureSmartSortForActiveLibrary(options) {
  const opts = options || {};
  const libraryPath = opts.libraryPath || getActiveLibraryPath();
  const flatFolders = getActiveFlatFolders();
  smartSort.setActiveLibrary(libraryPath);
  smartSort.buildProfiles(downloadHistory);
  if (flatFolders.length > 0) {
    smartSort.pruneProfiles(flatFolders.map(function(folder) { return folder.id; }));
  }

  activeSmartSortIndex = libraryIndex.createFolderOnlyIndex(libraryPath, folders || []);
  smartSort.setLibraryIndex(activeSmartSortIndex);

  if (opts.rebuild === false || !libraryPath) return Promise.resolve(activeSmartSortIndex);
  return rebuildActiveSmartSortLibraryIndex({ background: opts.background !== false });
}

function rebuildActiveSmartSortLibraryIndex(options) {
  const opts = options || {};
  const libraryPath = opts.libraryPath || getActiveLibraryPath();
  const buildId = ++smartSortIndexBuildId;
  if (!libraryPath) return Promise.resolve(activeSmartSortIndex);

  const rebuild = libraryIndex.rebuildIndex({
    libraryPath: libraryPath,
    folders: folders || []
  }).then(function(index) {
    if (buildId !== smartSortIndexBuildId) return activeSmartSortIndex;
    activeSmartSortIndex = index;
    smartSort.setLibraryIndex(index);
    smartSort.save();
    if (!opts.silent && !opts.background) {
      showStatus('Smart Sort indexed ' + (index.itemCount || 0) + ' library items', 'success');
    }
    return index;
  }).catch(function(error) {
    eagle.log.warn('Smart Sort library index rebuild failed: ' + (error && error.message ? error.message : String(error)));
    return activeSmartSortIndex;
  });

  if (opts.background !== false) {
    rebuild.catch(function() {});
    return rebuild;
  }
  return rebuild;
}

// Build a smart folder context for AI calls.
// mode 'tree': indented text for library analysis prompts
// mode 'flat': priority-ordered folder object array for per-download sort
function buildSmartFolderContext(mode) {
  if (mode === 'flat') {
    return getActiveFlatFolders();
  }

  const profiles = (smartSort && smartSort.getAllProfiles) ? smartSort.getAllProfiles() : {};
  const profiledIds = new Set(Object.keys(profiles));
  const CHILD_INLINE_MAX = 8;   // expand all children inline if folder has <= this many
  const CHILD_HINT_MAX = 50;    // show "N subcategories: first3..." if <= this many
  const BUDGET = 60;

  // buildFolderTree returns new objects with .children populated — getTopLevelFolders() returns raw flat objects with no children
  const roots = buildFolderTree(folders);
  const lines = [];       // for tree mode
  const flatList = [];    // for flat mode

  function walk(folder, depth) {
    if (flatList.length >= BUDGET || lines.length >= BUDGET) return;
    const children = folder.children || [];
    const isProfiled = profiledIds.has(folder.id);
    const taxonomyText = [folder.name, folder.path, folder.folderPath].filter(Boolean).join(' ').toLowerCase();
    const isTaxonomyBranch = /\b(music videos?|hmv|pmv|3d|2d|hentai|jav|onlyfans|only fans|cosplay|cosplayers?|creators?|animators?)\b/i.test(taxonomyText);

    if (mode === 'flat') {
      flatList.push(folder);
    } else {
      const indent = '  '.repeat(depth);
      if (children.length === 0) {
        lines.push(indent + folder.name);
      } else if (children.length <= CHILD_INLINE_MAX) {
        lines.push(indent + folder.name + ': ' + children.map(function(c) { return c.name; }).join(', '));
      } else if (children.length <= CHILD_HINT_MAX) {
        var first3 = children.slice(0, 3).map(function(c) { return c.name; }).join(', ');
        var more = children.length - 3;
        lines.push(indent + folder.name + ' (' + children.length + ' subcategories: ' + first3 + (more > 0 ? ', +' + more + ' more' : '') + ')');
      } else {
        lines.push(indent + folder.name + ' (' + children.length + ' subcategories)');
      }
    }

    if (depth === 0) {
      if (children.length <= CHILD_INLINE_MAX) {
        children.forEach(function(c) { walk(c, depth + 1); });
      } else if (mode === 'flat') {
        children.slice(0, 20).forEach(function(c) { walk(c, depth + 1); });
      }
    } else if ((isProfiled || isTaxonomyBranch) && depth <= 3) {
      if (children.length > 0 && children.length <= 12) {
        children.forEach(function(c) { walk(c, depth + 1); });
      }
    }
  }

  roots.forEach(function(f) { walk(f, 0); });

  return lines.join('\n');
}

function loadLibraryAnalysis() {
  try {
    if (!fs.existsSync(LIBRARY_ANALYSIS_PATH)) return;
    var raw = fs.readFileSync(LIBRARY_ANALYSIS_PATH, 'utf8');
    libraryAnalysis = JSON.parse(raw);
    renderLibraryAnalysis();
  } catch (e) {
    libraryAnalysis = null;
  }
}

function saveLibraryAnalysis(data) {
  try {
    libraryAnalysis = data;
    fs.writeFileSync(LIBRARY_ANALYSIS_PATH, JSON.stringify(data, null, 2));
  } catch (e) {}
}

function renderLibraryAnalysis() {
  var card = document.getElementById('libraryAnalysisCard');
  var metaEl = document.getElementById('analysisMeta');
  var summaryEl = document.getElementById('librarySummaryText');
  var reorgSection = document.getElementById('libraryReorgSection');
  var reorgContainer = document.getElementById('reorgResults');

  if (!libraryAnalysis) return;

  if (card) card.style.display = '';

  if (metaEl && libraryAnalysis.generatedAt) {
    var ago = formatTimeAgo(new Date(libraryAnalysis.generatedAt));
    metaEl.textContent = 'Last analyzed ' + ago;
  }

  if (summaryEl) {
    if (libraryAnalysis.summary) {
      summaryEl.textContent = libraryAnalysis.summary;
      summaryEl.className = 'ai-summary-text loaded';
    } else if (libraryAnalysis._summaryLoading) {
      summaryEl.textContent = 'Generating summary...';
      summaryEl.className = 'ai-summary-text';
    }
  }

  if (!reorgContainer) return;
  if (!libraryAnalysis.suggestions) {
    if (reorgSection) reorgSection.style.display = libraryAnalysis._reorgLoading ? '' : 'none';
    if (libraryAnalysis._reorgLoading) reorgContainer.innerHTML = '<div class="setting-description" style="font-style:italic;padding:4px 0">Finding suggestions...</div>';
    return;
  }
  if (reorgSection) reorgSection.style.display = '';

  window._reorgSuggestions = libraryAnalysis.suggestions;

  if (!libraryAnalysis.suggestions.length) {
    reorgContainer.innerHTML = '<div class="setting-description" style="font-style:italic">No suggestions — your library looks well organized.</div>';
    return;
  }

  var html = '';
  libraryAnalysis.suggestions.forEach(function(s, i) {
    var icon = '';
    var desc = '';
    if (s.action === 'merge') {
      icon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>';
      desc = 'Merge <strong>' + escapeHtml(s.from.join(', ')) + '</strong> &rarr; <strong>' + escapeHtml(s.into) + '</strong>';
    } else if (s.action === 'create') {
      icon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M12 5v14M5 12h14"/></svg>';
      desc = 'Create <strong>' + escapeHtml(s.name) + '</strong>';
    } else if (s.action === 'rename') {
      icon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>';
      desc = 'Rename <strong>' + escapeHtml(s.from) + '</strong> &rarr; <strong>' + escapeHtml(s.to) + '</strong>';
    } else if (s.action === 'split') {
      icon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>';
      desc = 'Split <strong>' + escapeHtml(s.folder) + '</strong> &rarr; ' + s.into.map(function(n) { return '<strong>' + escapeHtml(n) + '</strong>'; }).join(', ');
    }
    var actionLabel = s.action === 'merge' ? 'Create Rules' : s.action === 'create' ? 'Create Folder' : s.action === 'rename' ? 'Rename Folder' : 'Split Folder';
    html += '<div class="reorg-item">';
    html += '<div class="reorg-item-header">' + icon + '<span style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.5px;color:var(--accent)">' + s.action + '</span></div>';
    html += '<div class="reorg-item-desc">' + desc + '</div>';
    html += '<div class="reorg-item-reason">' + escapeHtml(s.reason || '') + '</div>';
    html += '<button class="reorg-apply-btn" onclick="applyReorgAction(this, ' + i + ')">' + actionLabel + '</button>';
    html += '</div>';
  });
  reorgContainer.innerHTML = html;
}

function formatTimeAgo(date) {
  var now = Date.now();
  var diff = now - date.getTime();
  var minutes = Math.floor(diff / 60000);
  if (minutes < 2) return 'just now';
  if (minutes < 60) return minutes + ' minutes ago';
  var hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' hour' + (hours !== 1 ? 's' : '') + ' ago';
  var days = Math.floor(hours / 24);
  return days + ' day' + (days !== 1 ? 's' : '') + ' ago';
}

async function runLibraryAnalysis() {
  if (!aiSort.isKeyConfigured()) {
    showStatus('Set a Gemini API key in AI settings first', 'error');
    return;
  }

  var btn = document.getElementById('analyzeLibraryBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Analyzing...'; }

  libraryAnalysis = { _summaryLoading: true, _reorgLoading: true, generatedAt: new Date().toISOString() };
  var card = document.getElementById('libraryAnalysisCard');
  if (card) card.style.display = '';
  renderLibraryAnalysis();

  var treeContext = buildSmartFolderContext('tree');
  var smartFolders = buildSmartFolderContext('flat');
  var rules = smartSort.getRules ? smartSort.getRules() : [];

  var summaryDone = false;
  var reorgDone = false;

  function maybeSave() {
    if (summaryDone && reorgDone) {
      delete libraryAnalysis._summaryLoading;
      delete libraryAnalysis._reorgLoading;
      saveLibraryAnalysis(libraryAnalysis);
      if (btn) { btn.disabled = false; btn.textContent = 'Analyze'; }
    }
  }

  aiSort.generateSummary(treeContext, rules).then(function(summary) {
    summaryDone = true;
    libraryAnalysis.summary = summary || '';
    var summaryEl = document.getElementById('librarySummaryText');
    if (summaryEl) {
      if (summary) {
        summaryEl.textContent = summary;
        summaryEl.className = 'ai-summary-text loaded';
      } else {
        summaryEl.textContent = 'Could not generate summary.';
        summaryEl.className = 'ai-summary-text';
      }
    }
    maybeSave();
  });

  aiSort.analyzeReorg(downloadHistory, smartFolders).then(function(suggestions) {
    reorgDone = true;
    libraryAnalysis.suggestions = suggestions || [];
    libraryAnalysis.folderCount = folders.length;
    renderLibraryAnalysis();
    maybeSave();
  });
}

async function scanLibraryForReencode() {
  const list = document.getElementById('reencodeList');
  const progress = document.getElementById('reencodeProgress');
  const startBtn = document.getElementById('reencodeStartBtn');
  const scanBtn = document.getElementById('reencodeScanBtn');
  const cap = settings.maxBitrateMbps || 0;

  if (cap <= 0) {
    if (list) list.innerHTML = '<div class="reencode-empty">Set a bitrate cap in Settings first</div>';
    return;
  }

  reencodeScanAbort = false;
  if (startBtn) startBtn.disabled = true;
  if (scanBtn) { scanBtn.disabled = true; scanBtn.textContent = 'Stop'; scanBtn.onclick = () => { reencodeScanAbort = true; }; }
  if (list) list.innerHTML = '<div class="reencode-empty">Loading library...</div>';

  // Fetch all items once, filter to videos client-side
  let allItems;
  try {
    allItems = await eagle.item.get();
  } catch (err) {
    if (list) list.innerHTML = '<div class="reencode-empty">Failed to load library</div>';
    if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = 'Scan Library'; scanBtn.onclick = scanLibraryForReencode; }
    return;
  }

  if (!allItems || !allItems.length) {
    if (list) list.innerHTML = '<div class="reencode-empty">Library is empty</div>';
    if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = 'Scan Library'; scanBtn.onclick = scanLibraryForReencode; }
    return;
  }

  const allVideos = allItems.filter(i => i && isVideoItem(i));
  if (!allVideos.length) {
    if (list) list.innerHTML = '<div class="reencode-empty">No videos in library</div>';
    if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = 'Scan Library'; scanBtn.onclick = scanLibraryForReencode; }
    return;
  }

  // Build folder name lookup from cached folder tree
  const topFolders = getTopLevelFolders();
  const folderNameMap = {};
  function mapFolders(list) {
    for (const f of list) {
      folderNameMap[f.id] = f.name || 'Unnamed';
      if (f.children) mapFolders(f.children);
    }
  }
  mapFolders(topFolders);

  // Find top-level folder for each item
  function getTopFolderId(item) {
    if (!item.folders || !item.folders.length) return '__uncategorized__';
    // Walk up folder tree to find the top-level ancestor
    const folderId = item.folders[0];
    // Check flat folder list for parent chain
    const flatFolders = folders || [];
    let current = folderId;
    for (let i = 0; i < 20; i++) { // max depth guard
      const folder = flatFolders.find ? flatFolders.find(f => f.id === current) : null;
      if (!folder || !folder.parent) break;
      current = folder.parent;
    }
    return current;
  }

  // Group videos by top-level folder
  const groups = new Map();
  for (const v of allVideos) {
    const topId = getTopFolderId(v);
    if (!groups.has(topId)) groups.set(topId, []);
    groups.get(topId).push(v);
  }

  const ffmpegPath = await getFFmpegPath();
  const allQualified = [];
  let groupIndex = 0;
  const totalGroups = groups.size;

  for (const [folderId, videos] of groups) {
    if (reencodeScanAbort) break;
    groupIndex++;
    const folderName = folderId === '__uncategorized__' ? 'Uncategorized' : (folderNameMap[folderId] || 'Unknown');

    if (list) list.innerHTML = `<div class="reencode-empty">Scanning: ${escapeHtml(folderName)}</div>`;

    const candidates = videos.map(v => ({
      eagleItemId: v.id,
      name: v.name,
      fileSize: v.size || 0,
      filePath: v.filePath
    }));

    const qualified = await probeAndFilter(candidates, cap, ffmpegPath, (done, total) => {
      if (progress) progress.textContent = `${folderName} (${groupIndex}/${totalGroups}) — ${done}/${total} videos`;
    });

    allQualified.push(...qualified);
  }

  if (progress) progress.textContent = '';
  if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = 'Scan Library'; scanBtn.onclick = scanLibraryForReencode; }

  if (reencodeScanAbort && allQualified.length > 0) {
    populateReencodeList(allQualified);
    return;
  }
  populateReencodeList(allQualified);
}

function hideReencodeModal() {
  reencodeScanAbort = true;
  const modal = document.getElementById('reencodeModal');
  if (modal) modal.classList.remove('show');
}

function toggleReencodeSelectAll() {
  const checks = document.querySelectorAll('#reencodeList .reencode-check');
  const allChecked = Array.from(checks).every(c => c.checked);
  checks.forEach(c => { c.checked = !allChecked; });
  const btn = document.getElementById('reencodeSelectAllBtn');
  if (btn) btn.textContent = allChecked ? 'Select All' : 'Deselect All';
}

async function startReencode() {
  const allItems = getReencodeableItems();
  const itemsById = {};
  allItems.forEach(item => { if (item.eagleItemId) itemsById[item.eagleItemId] = item; });
  const rows = document.querySelectorAll('#reencodeList .reencode-item');
  const selected = [];

  rows.forEach(row => {
    const check = row.querySelector('.reencode-check');
    const id = row.dataset.id;
    if (check && check.checked && id && itemsById[id]) {
      const resSelect = row.querySelector('.reencode-res-select');
      const resolution = resSelect ? resSelect.value : '720p';
      selected.push({ item: itemsById[id], row, resolution });
    }
  });

  if (selected.length === 0) {
    showStatus('No videos selected', 'error');
    return;
  }
  const startBtn = document.getElementById('reencodeStartBtn');
  const cancelBtn = document.getElementById('reencodeCancelBtn');
  const progress = document.getElementById('reencodeProgress');
  const selectAllBtn = document.getElementById('reencodeSelectAllBtn');

  const qualitySel = document.getElementById('reencodeQuality');
  const quality = qualitySel ? qualitySel.value : 'balanced';

  if (startBtn) startBtn.disabled = true;
  if (cancelBtn) cancelBtn.textContent = 'Close';
  if (selectAllBtn) selectAllBtn.style.display = 'none';
  if (qualitySel) qualitySel.disabled = true;
  document.querySelectorAll('.reencode-check, .reencode-res-select').forEach(c => { c.disabled = true; });

  let totalSaved = 0;
  let completed = 0;

  for (const { item, row, resolution } of selected) {
    completed++;
    if (progress) progress.textContent = `Compressing ${completed}/${selected.length}...`;

    try {
      const result = await engine.reencodeVideo(item.eagleItemId, resolution, quality, (pct) => {
        if (progress) progress.textContent = `Compressing ${completed}/${selected.length}... ${pct}%`;
      });

      totalSaved += result.savings;
      const infoEl = row.querySelector('.reencode-item-info');
      if (infoEl) infoEl.textContent = formatFileSize(result.newSize) + ' (-' + formatFileSize(result.savings) + ')';

      // Update history entry
      item.fileSize = result.newSize;
      saveHistory();

    } catch (err) {
      console.error('Re-encode failed for ' + item.name + ':\n' + err.message);
      const infoEl = row.querySelector('.reencode-item-info');
      if (infoEl) { infoEl.textContent = 'Failed'; infoEl.style.color = 'var(--error)'; }
      row.style.opacity = '0.5';
    }
  }

  if (progress) progress.textContent = `Done! Saved ${formatFileSize(totalSaved)} across ${completed} videos`;
  showStatus(`Compressed ${completed} videos, saved ${formatFileSize(totalSaved)}`, 'success');
  if (startBtn) {
    startBtn.disabled = false;
    startBtn.textContent = 'Done';
    startBtn.onclick = hideReencodeModal;
  }
  updateReencodeBadge();
}

let lastReencodeBadgeCount = -1; // -1 = never probed

function updateReencodeBadge(count) {
  const badge = document.getElementById('reencodeBadge');
  if (!badge) return;
  if (typeof count === 'number') lastReencodeBadgeCount = count;
  const n = lastReencodeBadgeCount;
  badge.textContent = n > 0 ? n : '';
  badge.classList.toggle('show', n > 0);
}

// ============ QUEUE PERSISTENCE ============

async function loadQueue() {
  try {
    const queuePath = path.join(__dirname, 'queue.json');
    const read = persistence.readJsonFile(queuePath, null);
    if (read.found && read.error) {
      eagle.log.warn('Queue JSON was corrupt and has been backed up to: ' + (read.backupPath || 'unavailable'));
    }
    if (read.found && read.value) {
      const parsed = read.value;
      const decoded = decodeVersionedItems(parsed, 'items');
      let loadedQueue = Array.isArray(decoded.items) ? decoded.items : [];

      // Reset downloading status and clean stale thumbnails
      loadedQueue.forEach(item => {
        item.captureInProgress = false;
        item.autoLoginCaptureStarted = false;
        if (item.status === 'downloading') {
          item.status = 'interrupted';
          item.progress = 0;
        }
        if (item.thumbnailPreview) {
          // Clear remote URLs (CDNs block direct <img> loads) and stale local files
          if (item.thumbnailPreview.startsWith('http')) {
            item.thumbnailPreview = null;
          } else {
            // Resolve file:/// URIs to a real path before checking existence
            const localPath = item.thumbnailPreview.startsWith('file:///')
              ? item.thumbnailPreview.replace('file:///', '').replace(/\//g, path.sep)
              : item.thumbnailPreview;
            if (!fs.existsSync(localPath)) {
              item.thumbnailPreview = null;
            }
          }
        }
      });

      // Filter out completed items if clearCompletedOnStartup is enabled
      if (settings.clearCompletedOnStartup) {
        loadedQueue = loadedQueue.filter(item => item.status !== 'completed');
      }

      state.downloadQueue.length = 0;
      state.downloadQueue.push(...loadedQueue);
      if (decoded.schemaVersion !== QUEUE_SCHEMA_VERSION) {
        saveQueue();
      }
      // eagle.log.info(`Loaded ${state.downloadQueue.length} queue items from disk`);

      // Update UI
      updateQueueUI();

      // Purge thumb cache files older than 30 days (deferred so startup isn't blocked)
      setTimeout(() => {
        try {
          if (fs.existsSync(THUMB_CACHE_DIR)) {
            const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
            const referenced = historyThumbnails.getReferencedThumbnailPaths(downloadHistory);
            fs.readdirSync(THUMB_CACHE_DIR).forEach(f => {
              try {
                const fp = path.join(THUMB_CACHE_DIR, f);
                if (referenced.has(path.resolve(fp).toLowerCase())) return;
                if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp);
              } catch {}
            });
          }
        } catch {}
      }, 5000);

      // Auto-resume pending downloads
      const pendingCount = state.downloadQueue.filter(i => i.status === 'pending').length;
      if (pendingCount > 0) {
        // eagle.log.info(`Found ${pendingCount} pending downloads, will resume...`);
        updateIndicator(`Resuming ${pendingCount} download${pendingCount > 1 ? 's' : ''}`, 'info');
        // Start processing after a short delay
        scheduleQueuePump(500);
      }
    }
  } catch(e) {
    eagle.log.error('Failed to load queue:', e);
    state.downloadQueue.length = 0;
  }
}

let queueSaveTimer = null;
let lastSavedQueueJson = null;

function sanitizeQueueItemForSave(item) {
  const clone = {};
  Object.keys(item || {}).forEach((key) => {
    if (key[0] === '_') return;
    if (key === 'statusText' || key === 'downloadSpeed' || key === 'tempFiles') return;
    if (key === 'captureInProgress' || key === 'autoLoginCaptureStarted') return;
    clone[key] = item[key];
  });
  return clone;
}

function buildQueuePayload() {
  let queueToSave = state.downloadQueue;
  if (queueToSave.length > 100) {
    queueToSave = queueToSave.slice(-100);
  }
  return {
    schemaVersion: QUEUE_SCHEMA_VERSION,
    items: queueToSave.map(sanitizeQueueItemForSave)
  };
}

function scheduleQueueSave(delay = 250) {
  clearTimeout(queueSaveTimer);
  queueSaveTimer = setTimeout(() => {
    queueSaveTimer = null;
    saveQueue();
  }, delay);
}

function saveQueue() {
  try {
    const queuePath = path.join(__dirname, 'queue.json');
    const serialized = JSON.stringify(buildQueuePayload(), null, 2);
    if (serialized === lastSavedQueueJson) return;
    persistence.atomicWriteFile(queuePath, serialized, 'utf8');
    lastSavedQueueJson = serialized;
  } catch(e) {
    eagle.log.error('Failed to save queue:', e);
  }
}

// ============ CLIPBOARD LISTENER ============

async function startClipboardListener() {
  if (clipboardInterval) return;

  // eagle.log.info('Starting clipboard listener (auto-download:', settings.autoDownload, ')');

  // Initialize with current clipboard content to prevent auto-download of stale URLs
  try {
    lastClipboardContent = await eagle.clipboard.readText() || '';
    // eagle.log.info('Initialized clipboard monitor, ignoring existing clipboard content');
  } catch(e) {
    lastClipboardContent = '';
  }

  clipboardInterval = setInterval(async () => {
    try {
      const clipText = await eagle.clipboard.readText();
      if (clipText && clipText !== lastClipboardContent) {
        lastClipboardContent = clipText;
        const trimmed = clipText.trim();

        // Check if it's a valid URL
        if (isValidUrl(trimmed) && isVideoUrl(trimmed)) {
          if (settings.autoDownload) {
            // Buffer URL for sequential processing — never blocks the poll loop
            if (!clipboardUrlBuffer.some(u => u === trimmed) && !isDuplicateUrl(trimmed)) {
              clipboardUrlBuffer.push(trimmed);
              showStatus(`Queued from clipboard (${clipboardUrlBuffer.length} buffered)`, 'info');
              processClipboardBuffer();
            }
          } else {
            // Manual mode: just populate input and show preview
            const urlInput = document.getElementById('videoUrl');
            if (urlInput && urlInput.value !== trimmed) {
              urlInput.value = trimmed;
              validateUrl(trimmed);
              fetchThumbnailPreview(trimmed);
              showStatus('URL detected from clipboard', 'info');
              updateIndicator('URL detected', 'success');
            }
          }
        }
      }
    } catch(e) {
      // Clipboard read can fail silently
    }
  }, 500); // Fast poll for rapid copy detection
}

function stopClipboardListener() {
  if (clipboardInterval) {
    clearInterval(clipboardInterval);
    clipboardInterval = null;
  }
  clipboardUrlBuffer.length = 0;
  clipboardProcessing = false;
}

async function processClipboardBuffer() {
  if (clipboardProcessing) return; // Already draining the buffer
  clipboardProcessing = true;

  while (clipboardUrlBuffer.length > 0) {
    const url = clipboardUrlBuffer.shift();

    // Skip if it got added to queue while buffered
    if (isDuplicateUrl(url)) continue;

    // Check Eagle library for duplicates
    try {
      const duplicate = await checkDuplicate(url);
      if (duplicate && duplicate.exists) {
        const proceed = await showDuplicateConfirmation(duplicate);
        if (!proceed) {
          eagle.log.info('Clipboard auto-download skipped duplicate: ' + url);
          showStatus('Skipped duplicate: ' + (duplicate.name || url).substring(0, 40), 'info');
          continue;
        }
      }
    } catch {}

    // Populate input so handleSubmit picks it up
    const urlInput = document.getElementById('videoUrl');
    if (urlInput) urlInput.value = url;
    validateUrl(url);

    // Fetch preview (title + thumbnail) before submitting
    showStatus('Fetching video info...', 'info');
    updateIndicator(`Auto-download (${clipboardUrlBuffer.length + 1} remaining)`, 'info');
    await fetchThumbnailPreview(url);

    // Submit to queue
    showStatus('Auto-downloading...', 'info');
    const form = document.getElementById('downloadForm');
    if (form) form.dispatchEvent(new Event('submit'));

    // Small delay between submissions to avoid hammering
    if (clipboardUrlBuffer.length > 0) {
      await new Promise(r => setTimeout(r, 300));
    }
  }

  clipboardProcessing = false;
  const active = getActiveDownloadCount();
  updateIndicator(active > 0 ? t('Downloading {count}', { count: active }) : 'Ready', active > 0 ? 'info' : 'success');
}

function isVideoUrl(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    // Check if it's a known video site
    const videoSites = Object.keys(SOURCE_TAGS);
    if (videoSites.some(site => hostname.includes(site.replace('www.', '')))) {
      return true;
    }
    // Check for direct video URLs
    const videoExts = ['.mp4', '.webm', '.mov', '.avi', '.mkv', '.mp3', '.m4a'];
    if (videoExts.some(ext => url.toLowerCase().includes(ext))) {
      return true;
    }
    // Non-video extensions — warn but allow (yt-dlp extracts embedded players)
    const nonVideoExts = ['.pdf', '.jpg', '.jpeg', '.png', '.gif', '.svg', '.txt', '.doc', '.docx', '.zip', '.rar'];
    if (nonVideoExts.some(ext => url.toLowerCase().endsWith(ext))) {
      showStatus('This looks like a file, not a video page — will try anyway', 'warning');
    }
    return true; // Allow any URL — yt-dlp can extract videos embedded in pages
  } catch {
    return false;
  }
}

function isKnownVideoSite(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    const videoSites = Object.keys(SOURCE_TAGS);
    return videoSites.some(site => hostname.includes(site.replace('www.', '')));
  } catch { return false; }
}

// ============ DUPLICATE DETECTION ============

function normalizeUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '').replace(/^m\./, '');
    // Remove common tracking parameters
    const paramsToRemove = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'ref', 'feature', 'si', 'list', 'index', 'pp', 'fbclid', 'igshid'];
    paramsToRemove.forEach(p => u.searchParams.delete(p));
    // Normalize YouTube URLs — all forms → youtube:{videoId}
    if (host === 'youtube.com' || host === 'youtu.be') {
      let videoId = u.searchParams.get('v');
      if (!videoId && host === 'youtu.be') videoId = u.pathname.slice(1).split(/[/?]/)[0];
      if (!videoId && u.pathname.startsWith('/shorts/')) videoId = u.pathname.split('/')[2];
      if (!videoId && u.pathname.startsWith('/embed/')) videoId = u.pathname.split('/')[2];
      if (!videoId && u.pathname.startsWith('/live/')) videoId = u.pathname.split('/')[2];
      if (videoId && videoId.length === 11) return 'youtube:' + videoId;
    }
    return u.origin + u.pathname + (u.search || '');
  } catch {
    return url.toLowerCase().trim();
  }
}

async function checkDuplicate(url) {
  try {
    const normalizedUrl = historyDedupe.normalizeHistoryUrl(url);

    // Check history (fast, no Eagle API call)
    const historyMatch = downloadHistory.find(h => historyDedupe.normalizeHistoryUrl(h.url) === normalizedUrl);
    if (historyMatch) {
      return {
        exists: true,
        fromHistory: true,
        name: historyMatch.name
      };
    }

    // Check Eagle library — eagle.item.get() can crash on corrupted libraries
    // so wrap extra defensively
    let items;
    try {
      items = await eagle.item.get({ ext: ['mp4', 'webm', 'mkv', 'mov', 'mp3', 'm4a'] });
    } catch(e) {
      return null;
    }
    if (!items) return null;

    for (const item of items) {
      if (item && item.url && historyDedupe.normalizeHistoryUrl(item.url) === normalizedUrl) {
        return {
          exists: true,
          item: item,
          name: item.name
        };
      }
    }
  } catch(e) {
    // eagle.log.warn('Duplicate check failed:', e);
  }

  return null;
}

// ============ THUMBNAIL PREVIEW ============

// Proxy-fetch a remote thumbnail to a persistent cache file (avoids CDN 403 and survives app restarts)
async function proxyThumbnail(thumbUrl, videoUrl) {
  let referer = '';
  try {
    referer = new URL(videoUrl).origin + '/';
  } catch {}

  const baseHeaders = {
    'User-Agent': state.USER_AGENT,
    'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
  };
  if (referer) {
    baseHeaders.Referer = referer;
    baseHeaders.Origin = referer.replace(/\/$/, '');
  }
  const ext = (thumbUrl.match(/\.(jpe?g|png|webp|gif)/i) || [, 'jpg'])[1];

  // Stable hash-based filename — same URL always maps to same file, no re-fetch needed
  let urlHash = 0;
  for (let i = 0; i < thumbUrl.length; i++) urlHash = (Math.imul(31, urlHash) + thumbUrl.charCodeAt(i)) | 0;
  const cacheName = `thumb_${Math.abs(urlHash).toString(36)}.${ext}`;

  try { if (!fs.existsSync(THUMB_CACHE_DIR)) fs.mkdirSync(THUMB_CACHE_DIR, { recursive: true }); } catch {}
  const cachePath = path.join(THUMB_CACHE_DIR, cacheName);

  function isUsableCacheFile(filePath) {
    try {
      return fs.existsSync(filePath) && fs.statSync(filePath).size > 512;
    } catch {
      return false;
    }
  }

  function cleanPartialFile() {
    try {
      if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
    } catch {}
  }

  // Return cached file immediately if it already exists and is not a failed partial write
  if (isUsableCacheFile(cachePath)) return cachePath;
  cleanPartialFile();

  function resolveRedirect(location, currentUrl) {
    try {
      return new URL(location, currentUrl).toString();
    } catch {
      return location;
    }
  }

  function doFetch(url, redirects, headers) {
    return new Promise((resolve) => {
      let settled = false;
      function done(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }

      try {
        const mod = url.startsWith('https') ? https : http;
        const req = mod.get(url, { headers, timeout: 8000 }, (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 3) {
            res.resume();
            done(doFetch(resolveRedirect(res.headers.location, url), redirects + 1, headers));
            return;
          }
          const contentType = String(res.headers['content-type'] || '').toLowerCase();
          if (res.statusCode !== 200 || (contentType && !contentType.startsWith('image/'))) {
            res.resume();
            done(null);
            return;
          }
          let bytes = 0;
          res.on('data', (chunk) => { bytes += chunk.length; });
          const ws = fs.createWriteStream(cachePath);
          res.pipe(ws);
          ws.on('finish', () => {
            if (bytes > 512 && isUsableCacheFile(cachePath)) {
              done(cachePath);
            } else {
              cleanPartialFile();
              done(null);
            }
          });
          ws.on('error', () => {
            cleanPartialFile();
            done(null);
          });
        });
        req.on('error', () => {
          cleanPartialFile();
          done(null);
        });
        req.on('timeout', () => {
          req.destroy();
          cleanPartialFile();
          done(null);
        });
      } catch {
        cleanPartialFile();
        done(null);
      }
    });
  }

  const noOriginHeaders = { ...baseHeaders };
  delete noOriginHeaders.Origin;
  const attempts = [baseHeaders, noOriginHeaders, { 'User-Agent': state.USER_AGENT, 'Accept': '*/*' }];

  const retryDelays = [0, 750, 2000, 4000];
  for (let round = 0; round < retryDelays.length; round++) {
    if (retryDelays[round] > 0) await new Promise((resolve) => setTimeout(resolve, retryDelays[round]));
    for (let i = 0; i < attempts.length; i++) {
      const result = await doFetch(thumbUrl, 0, attempts[i]);
      if (result) return result;
      if (i < attempts.length - 1) await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  return null;
}

async function fetchThumbnailPreview(url) {
  // If already fetching this URL, return the existing promise
  if (state.pendingPreviews.has(url)) {
    return state.pendingPreviews.get(url);
  }

  const fetchPromise = _doFetchThumbnailPreview(url);
  state.pendingPreviews.set(url, fetchPromise);

  // Clean up after completion
  fetchPromise.finally(() => {
    state.pendingPreviews.delete(url);
  });

  return fetchPromise;
}

async function _doFetchThumbnailPreview(url, skipCookies = false) {
  // Always fetch thumbnail data for queue, even if preview UI is disabled
  if (!state.ytDlpPath) {
    eagle.log.warn('ytDlpPath is not set, attempting to find it...');
    const found = await checkYtDlp();
    if (!found) {
      eagle.log.error('Could not find yt-dlp');
      return null;
    }
    eagle.log.info('Found yt-dlp at:', state.ytDlpPath);
  }

  const previewContainer = document.getElementById('thumbnailPreview');
  if (!previewContainer) {
    eagle.log.warn('⚠ Preview container not found');
    return null;
  }

  // Clear any stale preview data
  previewContainer.innerHTML = '';
  previewContainer.classList.remove('show');
  previewContainer.dataset.title = '';
  previewContainer.dataset.thumbnail = '';
  previewContainer.dataset.rawThumbnail = '';

  try {
    // Build args array for spawn (handles paths with spaces better)
    const args = [
      '--no-playlist',
      '--playlist-items', '1',
      '--print', 'thumbnail',
      '--print', 'title',
      '--print', 'duration_string',
      '--print', '%(tbr)s',
      '--print', '%(description).100s',
      '--skip-download',
      '--encoding', 'utf-8',
      '--no-colors',
      '--no-warnings',
      '--user-agent', state.USER_AGENT,
      '--extractor-args', 'generic:impersonate',
      '--impersonate', 'chrome'
    ];

    // Add cookies if enabled
    if (!skipCookies) addCookieArgs(args);

    addYtDlpJsRuntimeArgs(args);

    args.push(url);

    const result = await new Promise((resolve, reject) => {
      const decoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let stdout = '';
      let stderr = '';

      const proc = spawn(state.ytDlpPath, args, {
        windowsHide: true,
        env: buildYtDlpSpawnEnv()
      });

      const procKey = `preview-${Date.now()}`;
      state.activeProcesses.set(procKey, proc);

      const timeout = setTimeout(() => {
        state.activeProcesses.delete(procKey);
        killProcess(proc);
        reject(new Error('Preview timeout'));
      }, 30000);

      proc.stdout.on('data', (data) => { stdout += decoder.write(data); });
      proc.stderr.on('data', (data) => { stderr += stderrDecoder.write(data); });

      proc.on('close', (code) => {
        clearTimeout(timeout);
        state.activeProcesses.delete(procKey);
        stdout += decoder.end(); // Flush any remaining bytes
        stderr += stderrDecoder.end();
        const lines = stdout.trim().split('\n');
        if (code !== 0) {
          const stderrLines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
          const stderrTail = (stderrLines[stderrLines.length - 1] || '').slice(0, 240);
          reject(new Error(stderrTail || `Preview exited with code ${code}`));
          return;
        }
        let title = (lines[1] || '').trim();
        const desc = (lines[4] || '').trim();
        // Instagram/social: "Video by X" or "Photo by X" is useless — prefer description
        if (desc && desc !== 'NA' && /^(Video|Photo|Reel|Post) by /i.test(title)) {
          const uploader = title.replace(/^(Video|Photo|Reel|Post) by /i, '').trim();
          title = uploader ? uploader + ' - ' + desc : desc;
        }
        // Clean site name suffixes and junk from page titles
        title = title
          .replace(/\s*[-|–—]\s*[A-Za-z0-9]+\.(com|net|org|io|tv|xxx|tube)(\/\S*)?\s*$/i, '')
          .replace(/\s*[-|–—]\s*(Watch|Free|Online|HD|Full|Download|Streaming|Video).*$/i, '')
          .replace(/,\s*,/g, ',').replace(/,\s*$/, '').trim();
        resolve({
          thumbnail: lines[0] || null,
          title: title || 'Unknown',
          duration: lines[2] || '',
          tbr: parseFloat(lines[3]) || 0 // total bitrate in kbps
        });
      });

      proc.on('error', (err) => {
        clearTimeout(timeout);
        state.activeProcesses.delete(procKey);
        reject(err);
      });
    });

    eagle.log.info('✓ Preview fetched - title:', result.title, 'thumbnail:', result.thumbnail ? 'yes' : 'no');

    if (result.thumbnail && result.thumbnail.startsWith('http')) {
      // Proxy-fetch thumbnail to local file (avoids CDN 403 on direct <img> loads)
      const localThumb = await proxyThumbnail(result.thumbnail, url);

      // IMPORTANT: Set dataset for queue use — no inline preview shown
      // Store local proxy path for queue use — raw HTTP URLs get 403'd by CDN referer checks
      previewContainer.dataset.thumbnail = localThumb || '';
      previewContainer.dataset.title = result.title;
      previewContainer.dataset.rawThumbnail = result.thumbnail || '';

      // Update any queue item with this URL that doesn't have a thumbnail yet
      // Only use local proxy path — raw HTTP URLs get 403'd by CDN referer checks
      const matchingQueueItem = state.downloadQueue.find(item => item.url === url && !item.thumbnailPreview);
      if (matchingQueueItem && localThumb) {
        matchingQueueItem.thumbnailPreview = localThumb;
        updateQueueUI();
        saveQueue();
      }

      // Auto-fill video name if empty
      const nameInput = document.getElementById('videoName');
      if (nameInput && !nameInput.value) {
        nameInput.placeholder = result.title;
      }

      // Bitrate warning
      if (result.tbr > 0) {
        const tbrMbps = Math.round(result.tbr / 1000);
        const cap = settings.maxBitrateMbps || 0;
        if (cap > 0 && tbrMbps > cap) {
          showStatus(`High bitrate (${tbrMbps} Mbps) — capped to ${cap} Mbps`, 'warning');
        } else if (tbrMbps >= 20) {
          showStatus(`High bitrate video (${tbrMbps} Mbps) — consider lower quality`, 'warning');
        }
      }

      // Check for duplicates
      const duplicate = await checkDuplicate(url);
      if (duplicate && duplicate.exists) {
        showDuplicateWarning(duplicate);
      }

      return result.title;
    } else {
      // yt-dlp returned no thumbnail — try page-scrape for og:image
      let scraped = null;
      try {
        const html = await engine.fetchPageHtml(url);
        scraped = extractThumbnailFromHtml(html);
      } catch {}
      if (scraped && scraped.startsWith('http')) {
        result.thumbnail = scraped;
        const localThumb = await proxyThumbnail(scraped, url);
        if (localThumb) {
          previewContainer.dataset.thumbnail = localThumb;
          previewContainer.dataset.title = result.title;
          previewContainer.dataset.rawThumbnail = scraped;
          const matchingQueueItem = state.downloadQueue.find(item => item.url === url && !item.thumbnailPreview);
          if (matchingQueueItem) {
            matchingQueueItem.thumbnailPreview = localThumb;
            updateQueueUI();
            saveQueue();
          }
          const nameInput = document.getElementById('videoName');
          if (nameInput && !nameInput.value) nameInput.placeholder = result.title;
          return result.title;
        }
      }
      previewContainer.dataset.title = result.title;
      previewContainer.dataset.rawThumbnail = '';
      const nameInput = document.getElementById('videoName');
      if (nameInput && !nameInput.value) nameInput.placeholder = result.title;
      return result.title || null;
    }
  } catch(e) {
    if (!skipCookies && shouldRetryMetadataWithoutCookies(e)) {
      eagle.log.warn('Preview cookie extraction failed; retrying public metadata without cookies');
      return _doFetchThumbnailPreview(url, true);
    }
    try {
      const fallback = await fetchOEmbedPreviewMetadata(url);
      if (fallback && (fallback.title || fallback.thumbnail)) {
        let localThumb = '';
        if (fallback.thumbnail && fallback.thumbnail.startsWith('http')) {
          try { localThumb = await proxyThumbnail(fallback.thumbnail, url) || ''; } catch {}
        }
        previewContainer.dataset.title = fallback.title || '';
        previewContainer.dataset.thumbnail = localThumb || fallback.thumbnail || '';
        previewContainer.dataset.rawThumbnail = fallback.thumbnail || '';
        const nameInput = document.getElementById('videoName');
        if (nameInput && !nameInput.value && fallback.title) nameInput.placeholder = fallback.title;
        eagle.log.info('Preview metadata fallback used oEmbed for ' + url);
        return fallback.title || null;
      }
    } catch (fallbackError) {
      eagle.log.warn('Preview metadata fallback failed:', fallbackError.message || String(fallbackError));
    }
    eagle.log.warn('✗ Preview fetch failed:', e.message);
    return null;
  }
}

function showDuplicateWarning(duplicate) {
  const warning = document.getElementById('duplicateWarning');
  if (warning) {
    warning.textContent = t('Duplicate possible') + (duplicate.name ? `: "${duplicate.name}"` : '');
    warning.classList.add('show');
  }
}

function hideDuplicateWarning() {
  const warning = document.getElementById('duplicateWarning');
  if (warning) {
    warning.classList.remove('show');
  }
}

// ============ EXPORT/IMPORT SETTINGS ============

// Export/Import functions removed - not needed

let localizeStaticUi;

function t(message, values) {
  return i18n.translate(settings.language, message, values);
}

function applyLanguage() {
  if (!localizeStaticUi) localizeStaticUi = i18n.bindStaticUi(document);
  localizeStaticUi(settings.language);
  document.getElementById('languageSelect').value = settings.language;
}

function applySettings() {
  // eagle.log.info('Applying settings to UI: ' + JSON.stringify(settings, null, 2));

  // Theme selector (button grid)
  document.querySelectorAll('.theme-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.theme === (settings.theme || 'auto'));
  });

  // Apply toggle states
  const alwaysOnTopToggle = document.getElementById('alwaysOnTopToggle');
  if (alwaysOnTopToggle) {
    alwaysOnTopToggle.checked = settings.alwaysOnTop;
    // eagle.log.info('alwaysOnTop set to:', settings.alwaysOnTop);
  } else {
    // eagle.log.warn('alwaysOnTopToggle element not found');
  }

  const notificationsToggle = document.getElementById('notificationsToggle');
  if (notificationsToggle) notificationsToggle.checked = settings.notifications;

  // Concurrent downloads selector
  const maxConcurrentSelect = document.getElementById('maxConcurrentSelect');
  if (maxConcurrentSelect) maxConcurrentSelect.value = settings.maxConcurrentDownloads || 3;

  // New toggles
  const clipboardToggle = document.getElementById('clipboardListenerToggle');
  if (clipboardToggle) clipboardToggle.checked = settings.clipboardListener;

  const autoDownloadToggle = document.getElementById('autoDownloadToggle');
  if (autoDownloadToggle) autoDownloadToggle.checked = settings.autoDownload;

  settings.duplicateDetection = true;

  // DevTools toggle
  const devToolsToggle = document.getElementById('devToolsToggle');
  if (devToolsToggle) devToolsToggle.checked = settings.devTools;

  // Queue toggles
  const clearCompletedToggle = document.getElementById('clearCompletedToggle');
  if (clearCompletedToggle) clearCompletedToggle.checked = settings.clearCompletedOnStartup !== false;
  settings.enableHeadlessExtraction = true;
  const sponsorBlockToggle = document.getElementById('sponsorBlockToggle');
  if (sponsorBlockToggle) sponsorBlockToggle.checked = settings.sponsorBlock === true;
  const nsfwBlurToggle = document.getElementById('nsfwBlurToggle');
  if (nsfwBlurToggle) nsfwBlurToggle.checked = settings.nsfwBlur === true;
  const subtitleToggle = document.getElementById('subtitleToggle');
  if (subtitleToggle) subtitleToggle.checked = settings.downloadSubtitles === true;
  const proxyInput = document.getElementById('proxyUrlInput');
  if (proxyInput) proxyInput.value = settings.proxyUrl || '';
  settings.sourceHealthCheck = true;
  settings.sourceCheckOnStartup = true;
  settings.sourceCheckIntervalHours = 72;
  updateBotSyncFeatureVisibility();

  // Smart Sort
  var smartSortToggle = document.getElementById('smartSortToggle');
  if (smartSortToggle) {
    var hasKey = aiSort.isKeyConfigured ? aiSort.isKeyConfigured() : !!(settings.geminiApiKey);
    smartSortToggle.checked = settings.smartSort === true;
    smartSortToggle.disabled = !hasKey;
    var gateDesc = document.getElementById('smartSortGateDesc');
    if (gateDesc && !hasKey) gateDesc.textContent = t('Requires a Gemini API key — set one above.');
  }
  var thresholdSelect = document.getElementById('smartSortThresholdSelect');
  if (thresholdSelect) thresholdSelect.value = String(settings.smartSortThreshold || 5);
  var smartSortSub = document.getElementById('smartSortSubSettings');
  if (smartSortSub) smartSortSub.style.display = settings.smartSort ? '' : 'none';
  renderSortRules();

  // AI Features
  const aiAutoTagsToggle = document.getElementById('aiAutoTagsToggle');
  if (aiAutoTagsToggle) aiAutoTagsToggle.checked = settings.aiAutoTags === true;
  const aiTitleCleanupToggle = document.getElementById('aiTitleCleanupToggle');
  if (aiTitleCleanupToggle) aiTitleCleanupToggle.checked = settings.aiTitleCleanup === true;
  const aiAnnotationToggle = document.getElementById('aiAnnotationToggle');
  if (aiAnnotationToggle) aiAnnotationToggle.checked = settings.aiAnnotation === true;
  const aiSmartRenameToggle = document.getElementById('aiSmartRenameToggle');
  if (aiSmartRenameToggle) aiSmartRenameToggle.checked = settings.aiSmartRename === true;
  const geminiApiKeyInput = document.getElementById('geminiApiKeyInput');
  if (geminiApiKeyInput) geminiApiKeyInput.value = '';
  renderGeminiKeyManager();
  updateAiStatusDot(aiSort.isKeyConfigured ? aiSort.isKeyConfigured() : !!(settings.geminiApiKey));
  var geminiModelSelect = document.getElementById('geminiModelSelect');
  var selectedModel = aiSort.normalizeModelName ? aiSort.normalizeModelName(settings.geminiModel) : (settings.geminiModel || 'gemini-2.5-flash-lite');
  settings.geminiModel = selectedModel;
  if (geminiModelSelect) geminiModelSelect.value = selectedModel;
  updateGeminiModelDesc(selectedModel);

  // Bot Sync
  const botSyncToggle = document.getElementById('botSyncToggle');
  if (botSyncToggle) botSyncToggle.checked = settings.botSyncEnabled === true;
  settings.botSyncIntervalSeconds = BOT_SYNC_POLL_INTERVAL_SECONDS;
  const discordTokenInput = document.getElementById('discordBotTokenInput');
  if (discordTokenInput) discordTokenInput.value = settings.discordBotToken || '';
  const discordUserInput = document.getElementById('discordUserIdInput');
  if (discordUserInput) discordUserInput.value = settings.discordUserId || '';
  const discordChannelInput = document.getElementById('discordChannelIdInput');
  if (discordChannelInput) discordChannelInput.value = settings.discordChannelId || '';
  const telegramTokenInput = document.getElementById('telegramBotTokenInput');
  if (telegramTokenInput) telegramTokenInput.value = settings.telegramBotToken || '';
  const autoQueueToggle = document.getElementById('botSyncAutoQueueToggle');
  if (autoQueueToggle) autoQueueToggle.checked = settings.botSyncAutoQueue === true;
  const notifySoundToggle = document.getElementById('botSyncNotifySoundToggle');
  if (notifySoundToggle) notifySoundToggle.checked = settings.botSyncNotifySound === true;
  updateBotSyncButton(!!(settings.botSyncEnabled && (settings.discordBotToken || settings.telegramBotToken)));

  // Bitrate slider
  const bitrateSlider = document.getElementById('maxBitrateSlider');
  if (bitrateSlider) {
    bitrateSlider.value = settings.maxBitrateMbps || 0;
    const bitrateLabel = document.getElementById('bitrateValue');
    if (bitrateLabel) bitrateLabel.textContent = settings.maxBitrateMbps ? settings.maxBitrateMbps + ' Mbps' : t('No limit');
  }

  // Apply always on top setting
  if (settings.alwaysOnTop && eagle.window?.setAlwaysOnTop) {
    eagle.window.setAlwaysOnTop(true).catch(() => {});
  }

  // Apply last quality
  if (settings.lastQuality) {
    selectedQuality = settings.lastQuality;
    const qualitySelect = document.getElementById('qualitySelect');
    // eagle.log.info('Quality element exists:', !!qualitySelect);
    if (qualitySelect) {
      // eagle.log.info('Quality element current value:', qualitySelect.value);
      qualitySelect.value = settings.lastQuality;
      // eagle.log.info('Quality element after setting:', qualitySelect.value);
      // eagle.log.info('Quality set to: ' + settings.lastQuality);
    } else {
      // eagle.log.warn('qualitySelect element not found');
    }
  }

  // Apply last format
  if (settings.lastFormat) {
    selectedFormat = settings.lastFormat;
    const formatOptions = document.querySelectorAll('.format-option');
    // eagle.log.info('Format buttons found:', formatOptions.length);
    formatOptions.forEach(opt => {
      const isActive = opt.dataset.format === settings.lastFormat;
      // eagle.log.info('Format button:', opt.dataset.format, 'should be active:', isActive, 'currently has active class:', opt.classList.contains('active'));
      opt.classList.toggle('active', isActive);
    });
    // eagle.log.info('Format set to: ' + settings.lastFormat);
    // Show/hide quality based on format
    const qualitySelector = document.getElementById('qualitySelector');
    if (qualitySelector) qualitySelector.classList.toggle('hidden', settings.lastFormat === 'mp3');
    // Sync auto-mode format buttons
    syncAutoFormatButtons();
  }

  // Apply last folder
  if (settings.lastFolder && settings.lastFolderName) {
    selectedFolder = settings.lastFolder;
    const folderDisplay = document.getElementById('folderDisplay');
    // eagle.log.info('Folder element exists:', !!folderDisplay);
    if (folderDisplay) {
      // eagle.log.info('Folder element current value:', folderDisplay.value);
      folderDisplay.value = settings.lastFolderName;
      // eagle.log.info('Folder element after setting:', folderDisplay.value);
      // eagle.log.info('Folder set to: ' + settings.lastFolderName);
    }
  }

  // Update options hint
  updateOptionsHint();

  // Update history UI
  updateHistoryUI();

  // Show auto-download badge if enabled
  const autoDownloadBadge = document.getElementById('autoDownloadBadge');
  if (autoDownloadBadge) autoDownloadBadge.classList.toggle('show', settings.autoDownload);

  // Update auto-mode UI (hides manual input when both clipboard + auto-download enabled)
  updateAutoModeUI();

  // Apply cookies settings
  const cookieMethodSelect = document.getElementById('cookieMethodSelect');
  if (cookieMethodSelect) cookieMethodSelect.value = settings.cookieMethod || 'none';

  const cookiesPathInput = document.getElementById('cookiesPathInput');
  if (cookiesPathInput) cookiesPathInput.value = settings.cookiesPath || '';

  updateCookieUIVisibility();

  settings.playlistDetection = true;

  const moreOptionsToggle = document.getElementById('moreOptionsToggle');
  const moreOptionsPanel = document.getElementById('moreOptions');
  if (moreOptionsToggle && moreOptionsPanel) {
    const expanded = settings.expandOptions === true;
    moreOptionsToggle.classList.toggle('expanded', expanded);
    moreOptionsToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    moreOptionsPanel.classList.toggle('show', expanded);
    moreOptionsPanel.hidden = !expanded;
  }

  const urlInput = document.getElementById('videoUrl');
  validateUrl(urlInput ? urlInput.value : '');

  // Final verification
  // const finalQuality = document.getElementById('qualitySelect')?.value;
  // const finalFormat = document.querySelector('.format-option.active')?.dataset.format;
  // const finalFolder = document.getElementById('folderDisplay')?.value;
  // eagle.log.info('FINAL UI STATE - Quality:', finalQuality, 'Format:', finalFormat, 'Folder:', finalFolder);
  // eagle.log.info('All settings applied successfully');
}

// Sync format button states between main and auto-mode toggles
function syncAutoFormatButtons() {
  document.querySelectorAll('.auto-format-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.format === selectedFormat);
  });
}

function syncMainFormatButtons() {
  document.querySelectorAll('.format-option').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.format === selectedFormat);
  });
  document.getElementById('qualitySelector')?.classList.toggle('hidden', selectedFormat === 'mp3');
}

// Toggle auto-mode UI — show indicator only when fully auto (clipboard + auto-download)
function updateAutoModeUI() {
  const hasClipboard = settings.clipboardListener;
  const isAutoMode = hasClipboard && settings.autoDownload;
  const mainInputSection = document.querySelector('.main-input-section');
  const autoModeIndicator = document.getElementById('autoModeIndicator');

  // Only show indicator when fully in auto-mode
  if (autoModeIndicator) {
    autoModeIndicator.classList.toggle('show', isAutoMode);
    autoModeIndicator.classList.remove('paused');
  }
  // Hide manual input when fully auto
  if (mainInputSection) {
    mainInputSection.classList.toggle('auto-mode', isAutoMode);
  }

  // Sync main-screen toggle state
  const mainSwitch = document.getElementById('autoModeSwitch');
  if (mainSwitch) mainSwitch.checked = settings.autoDownload;

  // Sync auto-mode button in options-row
  const autoModeBtn = document.getElementById('autoModeBtn');
  if (autoModeBtn) autoModeBtn.classList.toggle('active', isAutoMode);
}

function updateOptionsHint() {
  const hints = [];
  if (selectedFolder) hints.push(settings.lastFolderName);
  const tags = document.getElementById('tags').value.trim();
  if (tags) hints.push(t('{count} tags', { count: tags.split(',').length }));

  const hint = document.getElementById('optionsHint');
  hint.textContent = hints.length > 0 ? hints.join(' • ') : '';
}

async function checkYtDlp() {
  const ytdlpExe = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const possiblePaths = [state.ytDlpPath];

  try {
    const sharedBinDir = await installer.getSharedBinDir();
    possiblePaths.push(path.join(sharedBinDir, ytdlpExe));
  } catch {}

  possiblePaths.push(
    path.join(__dirname, 'yt-dlp.exe'),
    path.join(__dirname, 'Bin', 'yt-dlp.exe'),
    path.join(process.env.USERPROFILE || '', 'scoop', 'shims', 'yt-dlp.exe'),
    path.join(process.env.USERPROFILE || '', 'scoop', 'apps', 'yt-dlp', 'current', 'yt-dlp.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages', 'yt-dlp.yt-dlp_Microsoft.Winget.Source_8wekyb3d8bbwe', 'yt-dlp.exe'),
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin', 'yt-dlp.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'Scripts', 'yt-dlp.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python311', 'Scripts', 'yt-dlp.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python310', 'Scripts', 'yt-dlp.exe'),
    path.join(__dirname, 'yt-dlp'),
    path.join(__dirname, 'yt-dlp_macos'),
    '/usr/local/bin/yt-dlp',
    '/usr/bin/yt-dlp',
    '/opt/homebrew/bin/yt-dlp'
  );

  for (const testPath of possiblePaths.filter(Boolean)) {
    try {
      if (fs.existsSync(testPath)) {
        const result = commandUtils.execFileChecked(testPath, ['--version'], { timeout: 10000, encoding: 'utf8' });
        if (result && result.trim()) {
          state.ytDlpPath = testPath;
          document.getElementById('ytDlpWarning').classList.remove('show');
          return true;
        }
      }
    } catch(e) {}
  }

  try {
    const result = commandUtils.execFileChecked('yt-dlp', ['--version'], { timeout: 10000, encoding: 'utf8' });
    if (result && result.trim()) {
      state.ytDlpPath = 'yt-dlp';
      document.getElementById('ytDlpWarning').classList.remove('show');
      return true;
    }
  } catch(e) {}

  document.getElementById('ytDlpWarning').classList.add('show');
  return false;
}

async function loadFolders() {
  try {
    // Retry once for intermittent Eagle "plugin-create" race on some builds.
    let result = null;
    let firstError = null;
    try {
      result = await eagle.folder.getAll();
    } catch (err) {
      firstError = err;
      const lower = String(err?.message || '').toLowerCase();
      const isPluginCreateRace = lower.includes('plugin-create') || lower.includes('plugin create');
      if (isPluginCreateRace) {
        await new Promise(resolve => setTimeout(resolve, 500));
        result = await eagle.folder.getAll();
      } else {
        throw err;
      }
    }
    // eagle.log.info('eagle.folder.getAll() returned: ' + typeof result);

    if (Array.isArray(result)) {
      // eagle.log.info('Result is array: ' + Array.isArray(result));
      // eagle.log.info('Result length: ' + result.length);

      // if (result.length > 0) {
      //   eagle.log.info('First folder object: ' + JSON.stringify(result[0], null, 2));
      //   eagle.log.info('First folder keys: ' + Object.keys(result[0]).join(', '));
      // }

      folders = result;
    } else {
      // eagle.log.warn('eagle.folder.getAll() returned null/undefined');
      folders = [];
    }

    if (firstError) {
      eagle.log.warn('Folder load recovered after retry: ' + (firstError?.message || String(firstError)));
    }

    renderFolderTree();
  } catch (err) {
    const lower = String(err?.message || '').toLowerCase();
    const isPluginCreateRace = lower.includes('plugin-create') || lower.includes('plugin create');
    if (isPluginCreateRace) {
      eagle.log.warn('Folder list unavailable due to plugin-create race; using fallback empty list');
    } else {
      eagle.log.error('Error loading folders: ' + err.message);
      eagle.log.error('Error stack: ' + err.stack);
    }
    folders = [];
    renderFolderTree();
  }
}

function buildFolderTree(folders) {
  // eagle.log.info('buildFolderTree called with', folders.length, 'folders');

  // Check if folders already have nested children structure
  if (folders.length > 0 && folders[0].children !== undefined) {
    // eagle.log.info('Folders already have children property - using as-is');
    // Filter to only root folders (no parent)
    const rootFolders = folders.filter(f => !f.parent);
    // eagle.log.info('Found', rootFolders.length, 'root folders');
    return rootFolders;
  }

  // Build tree from flat list
  // eagle.log.info('Building tree from flat folder list');
  const folderMap = {};
  const rootFolders = [];

  folders.forEach(folder => {
    folderMap[folder.id] = { ...folder, children: folder.children || [] };
  });

  folders.forEach(folder => {
    if (folder.parent && folderMap[folder.parent]) {
      folderMap[folder.parent].children.push(folderMap[folder.id]);
    } else if (!folder.parent) {
      rootFolders.push(folderMap[folder.id]);
    }
  });

  // eagle.log.info('Built tree with', rootFolders.length, 'root folders');
  return rootFolders;
}

function renderFolderTree() {
  const folderList = document.getElementById('folderList');
  if (!folderList) {
    // eagle.log.error('folderList element not found!');
    return;
  }

  // eagle.log.info('renderFolderTree called, folders.length: ' + folders.length);
  renderFilteredFolders('');
}

function renderFilteredFolders(searchTerm) {
  const folderList = document.getElementById('folderList');
  if (!folderList) return;

  const term = searchTerm.toLowerCase().trim();

  // Build flat list with hierarchy info for searching
  const flatList = flattenFolders(folders, 0);

  // Filter by search term
  let filtered = flatList;
  if (term) {
    filtered = flatList.filter(f => f.name.toLowerCase().includes(term));
  }

  // Always show "No Folder" option first (unless searching)
  let html = '';
  if (!term) {
    html = '<div class="folder-item" data-folder-id="">No Folder</div>';
  }

  if (filtered.length > 0) {
    filtered.forEach(folder => {
      const indent = term ? 0 : folder.level * 16; // No indent when searching
      html += `<div class="folder-item" data-folder-id="${folder.id}" style="padding-left: ${12 + indent}px;">${escapeHtml(folder.name)}</div>`;
    });
  } else if (term) {
    html = '<div class="folder-item no-results">' + escapeHtml(t('No folders found')) + '</div>';
  } else {
    html += '<div class="folder-item no-results">' + escapeHtml(t('No folders in library')) + '</div>';
  }

  folderList.innerHTML = html;

  // Attach click handlers
  folderList.querySelectorAll('.folder-item[data-folder-id]').forEach(item => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const folderId = item.getAttribute('data-folder-id');
      let folderName = item.textContent.trim();
      // eagle.log.info('Folder selected:', folderId, folderName);
      selectFolder(folderId, folderName);
      // Clear search after selection
      const searchInput = document.getElementById('folderSearch');
      if (searchInput) searchInput.value = '';
    });
  });
}

function flattenFolders(folderList, level) {
  let result = [];

  if (!folderList || !Array.isArray(folderList)) return result;

  // First, separate root folders from children
  const rootFolders = folderList.filter(f => !f.parent);
  const childFolders = folderList.filter(f => f.parent);

  // Build a map for quick lookup
  const folderMap = {};
  folderList.forEach(f => { folderMap[f.id] = f; });

  // Recursive function to add folder and its children
  function addWithChildren(folder, lvl) {
    result.push({
      id: folder.id,
      name: folder.name,
      level: lvl
    });

    // Find children of this folder
    const children = childFolders.filter(f => f.parent === folder.id);
    children.forEach(child => addWithChildren(child, lvl + 1));

    // Also check folder.children array
    if (folder.children && Array.isArray(folder.children)) {
      folder.children.forEach(child => {
        if (!result.find(r => r.id === child.id)) {
          addWithChildren(child, lvl + 1);
        }
      });
    }
  }

  // Start with root folders
  rootFolders.forEach(folder => addWithChildren(folder, 0));

  // If no root folders found, just flatten all
  if (rootFolders.length === 0) {
    folderList.forEach(folder => {
      result.push({
        id: folder.id,
        name: folder.name,
        level: 0
      });
    });
  }

  return result;
}

function renderFolderItems(folderList, level) {
  let html = '';

  if (!folderList || !Array.isArray(folderList)) {
    // eagle.log.warn('renderFolderItems received invalid folderList:', typeof folderList);
    return html;
  }

  folderList.forEach(folder => {
    const indent = level * 16;
    const name = folder.name || 'Unnamed';
    const id = folder.id || '';

    html += `<div class="folder-item" data-folder-id="${id}" style="padding-left: ${12 + indent}px;">${escapeHtml(name)}</div>`;

    // Handle children - could be array or need to be fetched
    if (folder.children && Array.isArray(folder.children) && folder.children.length > 0) {
      html += renderFolderItems(folder.children, level + 1);
    }
  });

  return html;
}

function selectFolder(folderId, folderName) {
  // If sort picker target is set, route to that queue item instead
  if (state._sortPickerTargetId != null) {
    const targetId = state._sortPickerTargetId;
    state._sortPickerTargetId = null;
    const item = state.downloadQueue.find(function(i) { return i.id === targetId; });
    if (item && folderId) {
      const decision = buildSortDecisionFromFolder(folderId, folderName, 'manual', { source: 'user', edited: true });
      applySortDecisionToQueueItem(item, decision);
      item.sortConfirmed = true;
      item.sortAutoApplied = false;
      syncHistorySortDecisionForQueueItem(item);
      saveQueue();
      updateQueueUI();
    }
    document.getElementById('folderDropdown').classList.remove('show');
    return;
  }

  selectedFolder = folderId || null;
  document.getElementById('folderDisplay').value = folderId ? folderName : '';
  document.getElementById('folderDropdown').classList.remove('show');

  settings.lastFolder = folderId;
  settings.lastFolderName = folderName;

  // Load per-folder quality/format preset
  if (folderId && settings.folderPresets && settings.folderPresets[folderId]) {
    const preset = settings.folderPresets[folderId];
    if (preset.quality) {
      selectedQuality = preset.quality;
      const qualitySelect = document.getElementById('qualitySelect');
      if (qualitySelect) qualitySelect.value = selectedQuality;
    }
    if (preset.format) {
      selectedFormat = preset.format;
      document.querySelectorAll('.format-option').forEach(o => {
        o.classList.toggle('active', o.dataset.format === selectedFormat);
      });
      syncAutoFormatButtons();
      document.getElementById('qualitySelector')?.classList.toggle('hidden', selectedFormat === 'mp3');
    }
  }

  saveSettings();

  document.querySelectorAll('.folder-item').forEach(item => {
    item.classList.toggle('selected', item.dataset.folderId === (folderId || ''));
  });

  updateOptionsHint();
}

// --- Feedback email support ---
const CONTACT_EMAIL = 'karasuda.dev@gmail.com';
const EMAIL_COOLDOWN_MS = 2000;
let emailOpenInProgress = false;
let emailCooldownTimer = null;
let lastEmailOpenAt = 0;

function getEagleVersion() {
  try { return eagle.app.version || 'Unknown'; } catch (e) { return 'Unknown'; }
}

function getOSInfo() {
  try {
    const parts = [];
    if (eagle.os && typeof eagle.os.type === 'function') parts.push(eagle.os.type());
    else if (eagle.app && eagle.app.platform) parts.push(eagle.app.platform);
    if (eagle.os && typeof eagle.os.release === 'function') parts.push(eagle.os.release());
    if (eagle.app && eagle.app.arch) parts.push(eagle.app.arch);
    return parts.filter(Boolean).join(' ');
  } catch (e) { return 'Unknown'; }
}

function setEmailButtonsDisabled(disabled) {
  const bugBtn = document.getElementById('emailBugBtn');
  const suggestBtn = document.getElementById('emailSuggestBtn');
  if (bugBtn) bugBtn.disabled = disabled;
  if (suggestBtn) suggestBtn.disabled = disabled;
}

async function openSupportEmail(kind) {
  const now = Date.now();
  if (emailOpenInProgress || (now - lastEmailOpenAt) < EMAIL_COOLDOWN_MS) return;
  emailOpenInProgress = true;
  lastEmailOpenAt = now;
  if (emailCooldownTimer) clearTimeout(emailCooldownTimer);
  setEmailButtonsDisabled(true);

  const isBug = kind === 'bug';
  const pluginName = 'Video Downloader';
  const subject = `[${isBug ? 'Bug' : 'Suggestion'}] ${pluginName} ${PLUGIN_VERSION}`;
  const body = `${pluginName} ${PLUGIN_VERSION} | Eagle ${getEagleVersion()} | ${getOSInfo()}\n\n`;
  const mailto = `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  try {
    showStatus('Opening email client...', 'info');
    if (eagle.shell && typeof eagle.shell.openExternal === 'function') {
      await eagle.shell.openExternal(mailto);
    } else {
      window.open(mailto);
    }
  } catch (e) {
    showStatus('Could not open email client', 'error');
  } finally {
    emailCooldownTimer = setTimeout(() => {
      emailOpenInProgress = false;
      setEmailButtonsDisabled(false);
    }, EMAIL_COOLDOWN_MS);
  }
}

function createSafeAddListener() {
  return (id, event, handler) => {
    const element = document.getElementById(id);
    if (element) element.addEventListener(event, handler);
  };
}

function wireHistoryListeners(safeAddListener) {
  const searchInput = document.getElementById('historySearchInput');
  if (searchInput) {
    let timer;
    searchInput.addEventListener('input', function() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        historySearchTerm = this.value.trim();
        settings.historySearchTerm = historySearchTerm;
        historyRenderCount = HISTORY_PAGE_SIZE;
        updateHistoryUI();
        saveSettings();
      }, 200);
    });
  }
  document.querySelectorAll('.history-filter-btn').forEach(btn => {
    btn.addEventListener('click', function() {
      document.querySelectorAll('.history-filter-btn').forEach(b => b.classList.remove('active'));
      this.classList.add('active');
      historyFilter = this.dataset.filter;
      settings.historyFilter = historyFilter;
      historyRenderCount = HISTORY_PAGE_SIZE;
      updateHistoryUI();
      saveSettings();
    });
  });
  safeAddListener('historySortSelect', 'change', function() {
    historySort = this.value;
    settings.historySort = historySort;
    historyRenderCount = HISTORY_PAGE_SIZE;
    updateHistoryUI();
    saveSettings();
  });
  safeAddListener('loadMoreBtn', 'click', () => {
    historyRenderCount = Math.min(downloadHistory.length, historyRenderCount + HISTORY_PAGE_SIZE);
    updateHistoryUI();
  });
  safeAddListener('historyGroupSelect', 'change', function() {
    historyGroupBy = this.value;
    settings.historyGroupBy = historyGroupBy;
    historyRenderCount = HISTORY_PAGE_SIZE;
    updateHistoryUI();
    saveSettings();
  });
  safeAddListener('historyBulkToggle', 'click', toggleHistoryBulkMode);
  safeAddListener('historySelectAll', 'change', function() {
    const filtered = getFilteredHistory();
    if (this.checked) {
      filtered.forEach(i => historySelectedIds.add(i.id));
    } else {
      historySelectedIds.clear();
    }
    updateHistoryBulkCount();
    updateHistoryUI();
  });
  safeAddListener('historyBulkDelete', 'click', () => {
    if (historySelectedIds.size === 0) return;
    const removed = downloadHistory.filter(i => historySelectedIds.has(i.id));
    const kept = downloadHistory.filter(i => !historySelectedIds.has(i.id));
    downloadHistory.length = 0;
    kept.forEach(i => downloadHistory.push(i));
    removed.forEach(i => removeFromSearchIndex(i.id));
    historySelectedIds.clear();
    const selectAll = document.getElementById('historySelectAll');
    if (selectAll) selectAll.checked = false;
    pushHistoryUndo(removed);
    saveHistory();
    updateHistoryBulkCount();
    updateHistoryUI();
  });
  safeAddListener('historyBulkRedownload', 'click', () => {
    const items = downloadHistory.filter(i => historySelectedIds.has(i.id));
    if (items.length === 0) return;
    let queued = 0;
    items.forEach(i => {
      addToQueue(i.url, i.name || '', i.folderId ? [i.folderId] : selectedFolderIds, i.tags || [], '', null, i.thumbnail || null, 'history-redownload');
      queued++;
    });
    historySelectedIds.clear();
    const selectAll = document.getElementById('historySelectAll');
    if (selectAll) selectAll.checked = false;
    updateHistoryBulkCount();
    updateHistoryUI();
    showStatus(queued + ' item(s) re-queued', 'success');
  });
  safeAddListener('historyBulkExport', 'click', () => {
    const items = downloadHistory.filter(i => historySelectedIds.has(i.id));
    if (items.length === 0) return showStatus('No items selected', 'warning');
    exportHistoryJSON(items);
    showStatus('Exported ' + items.length + ' selected items', 'success');
  });
  safeAddListener('historyExportBtn', 'click', (e) => {
    const filtered = getFilteredHistory();
    if (filtered.length === 0) return showStatus('No items to export', 'warning');
    if (e.shiftKey) {
      exportHistoryCSV(filtered);
      showStatus('Exported ' + filtered.length + ' items as CSV', 'success');
    } else {
      exportHistoryJSON(filtered);
      showStatus('Exported ' + filtered.length + ' items as JSON', 'success');
    }
  });
  const checkBtn = document.getElementById('checkSourcesBtn');
  if (checkBtn) {
    checkBtn.addEventListener('click', () => {
      if (typeof sourceMonitor !== 'undefined' && sourceMonitor.isRunning()) {
        sourceMonitor.stop();
        showStatus('Check stopped', 'info');
        return;
      }
      if (typeof sourceMonitor === 'undefined') { showStatus('Source monitor not loaded', 'warning'); return; }
      const maxAgeMs = (settings.sourceCheckIntervalHours || 72) * 3600000;
      const count = sourceMonitor.startCheck(downloadHistory, maxAgeMs);
      showStatus(count > 0 ? 'Checking ' + count + ' sources...' : 'All sources recently checked', count > 0 ? 'info' : 'success');
    });
  }
  document.querySelectorAll('.history-view-btn').forEach(btn => {
    btn.addEventListener('click', function() {
      historyViewMode = this.dataset.view;
      settings.historyViewMode = historyViewMode;
      applyHistoryViewMode();
      saveSettings();
    });
  });
  safeAddListener('historyUndoBtn', 'click', historyUndo);
}

// ---- Bot Sync Notification ----

function botSyncNotify(count) {
  showStatus(count + ' new URL' + (count > 1 ? 's' : '') + ' from bot sync', 'info');
  // Pulse badge
  var badge = document.getElementById('botSyncBadge');
  if (badge) {
    badge.classList.remove('pulse');
    void badge.offsetWidth; // force reflow
    badge.classList.add('pulse');
  }
  // Sound
  if (settings.botSyncNotifySound) {
    try {
      var ctx = new (window.AudioContext || window.webkitAudioContext)();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.value = 800;
      osc.type = 'sine';
      gain.gain.value = 0.15;
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.3);
    } catch (_) {}
  }
}

// ---- Bot Sync URL Enrichment ----

function enrichBotSyncUrl(item) {
  var ytId = botSync.extractYoutubeId(item.url);
  if (ytId) {
    item.thumbnail = 'https://i.ytimg.com/vi/' + ytId + '/mqdefault.jpg';
    // Async title fetch via noembed
    fetch('https://noembed.com/embed?url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + ytId))
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.title) {
          item.title = data.title;
          var titleEl = document.querySelector('.bot-sync-item-title[data-url="' + CSS.escape(item.url) + '"]');
          if (titleEl) titleEl.textContent = data.title;
        }
      })
      .catch(function() {});
    return;
  }
  // Vimeo thumbnail
  var vimeoMatch = item.url.match(/vimeo\.com\/(\d+)/);
  if (vimeoMatch) {
    item.thumbnail = 'https://vumbnail.com/' + vimeoMatch[1] + '.jpg';
  }
}

function wireBotSyncListeners(safeAddListener) {
  safeAddListener('botSyncToggle', 'change', function() {
    settings.botSyncEnabled = this.checked;
    saveSettings();
    if (this.checked && (settings.discordBotToken || settings.telegramBotToken)) {
      botSync.loadCursors();
      botSync.startPolling(BOT_SYNC_POLL_INTERVAL_SECONDS * 1000);
      updateBotSyncButton(true);
    } else {
      botSync.stopPolling();
      updateBotSyncButton(false);
    }
  });

  safeAddListener('botSyncAutoQueueToggle', 'change', function() {
    settings.botSyncAutoQueue = this.checked;
    saveSettings();
  });

  safeAddListener('botSyncNotifySoundToggle', 'change', function() {
    settings.botSyncNotifySound = this.checked;
    saveSettings();
  });

  safeAddListener('discordBotTokenInput', 'change', function() {
    settings.discordBotToken = this.value.trim();
    saveSettings();
    updateBotSyncButton(!!(settings.botSyncEnabled && (settings.discordBotToken || settings.telegramBotToken)));
  });

  safeAddListener('discordUserIdInput', 'change', function() {
    settings.discordUserId = this.value.trim();
    saveSettings();
  });

  safeAddListener('discordChannelIdInput', 'change', function() {
    settings.discordChannelId = this.value.trim();
    saveSettings();
  });

  safeAddListener('telegramBotTokenInput', 'change', function() {
    settings.telegramBotToken = this.value.trim();
    saveSettings();
    updateBotSyncButton(!!(settings.botSyncEnabled && (settings.discordBotToken || settings.telegramBotToken)));
  });

  safeAddListener('testDiscordBtn', 'click', async function() {
    try {
      showStatus('Testing Discord...', 'info');
      var dot = document.getElementById('discordStatusDot');
      if (dot) dot.className = 'source-dot restricted'; // amber while testing
      const result = await botSync.testDiscord();
      var detail = result.mode === 'channel' ? '#' + result.channelName : result.userCount + ' DM' + (result.userCount > 1 ? 's' : '');
      showStatus('Discord connected: @' + result.botName + ' (' + detail + ')', 'success');
    } catch (e) {
      showStatus('Discord failed: ' + e.message, 'error');
    }
    updateConnectionStatusUI();
    updateBotSyncErrorLogUI();
  });

  safeAddListener('testTelegramBtn', 'click', async function() {
    try {
      showStatus('Testing Telegram...', 'info');
      var dot = document.getElementById('telegramStatusDot');
      if (dot) dot.className = 'source-dot restricted'; // amber while testing
      const result = await botSync.testTelegram();
      showStatus('Telegram connected: @' + result.botUsername, 'success');
    } catch (e) {
      showStatus('Telegram failed: ' + e.message, 'error');
    }
    updateConnectionStatusUI();
    updateBotSyncErrorLogUI();
  });

  safeAddListener('discordSetupGuideBtn', 'click', function() {
    const guide = document.getElementById('discordGuide');
    const showing = guide.style.display === 'none';
    guide.style.display = showing ? 'block' : 'none';
    this.textContent = showing ? 'Hide guide' : 'Setup guide';
    if (showing) guide.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  safeAddListener('telegramSetupGuideBtn', 'click', function() {
    const guide = document.getElementById('telegramGuide');
    const showing = guide.style.display === 'none';
    guide.style.display = showing ? 'block' : 'none';
    this.textContent = showing ? 'Hide guide' : 'Setup guide';
    if (showing) guide.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  safeAddListener('botSyncBtn', 'click', async function() {
    showStatus('Syncing...', 'info');
    await botSync.syncNow();
    const pending = botSync.getPendingUrls();
    if (pending.length > 0) {
      showBotSyncModal(pending);
    } else {
      showStatus('No new URLs found', 'info');
    }
  });

  safeAddListener('botSyncAllBtn', 'click', function() {
    const urls = botSync.getPendingUrls();
    hideBotSyncModal();
    queueBotSyncUrls(urls);
  });

  safeAddListener('botSyncSelectedBtn', 'click', function() {
    const checked = document.querySelectorAll('#botSyncList input[type="checkbox"]:checked');
    const urls = Array.from(checked).map(function(cb) {
      return { url: cb.dataset.url, source: cb.dataset.source };
    });
    hideBotSyncModal();
    if (urls.length > 0) queueBotSyncUrls(urls);
  });

  safeAddListener('botSyncDismissBtn', 'click', function() {
    hideBotSyncModal();
  });

  safeAddListener('botSyncSelectAll', 'change', function() {
    const checked = this.checked;
    document.querySelectorAll('#botSyncList input[type="checkbox"]').forEach(function(cb) {
      cb.checked = checked;
    });
  });

  // Filter pills (replaces select dropdown)
  var pillContainer = document.getElementById('botSyncLogFilterPills');
  if (pillContainer) {
    pillContainer.addEventListener('click', function(e) {
      var btn = e.target.closest('.history-filter-btn');
      if (!btn) return;
      pillContainer.querySelectorAll('.history-filter-btn').forEach(function(b) { b.classList.remove('active'); });
      btn.classList.add('active');
      botSyncLogFilter = btn.dataset.filter;
      updateBotSyncLogUI();
    });
  }

  safeAddListener('botSyncClearLogBtn', 'click', function() {
    botSync.clearSyncLog();
    saveBotSyncLog();
    updateBotSyncLogUI();
    showStatus('Bot sync log cleared', 'info');
  });

  // Clear error log
  safeAddListener('botSyncClearErrorBtn', 'click', function() {
    botSync.clearErrorLog();
    botSyncNetworkDiagnostic = null;
    botSyncNetworkDiagnosticAt = 0;
    updateBotSyncErrorLogUI();
  });

  safeAddListener('botSyncNetworkDiagRefreshBtn', 'click', function() {
    botSyncNetworkDiagnostic = null;
    botSyncNetworkDiagnosticAt = 0;
    refreshBotSyncNetworkDiagnostics(true).then(function() {
      showStatus('Bot network check refreshed', 'info');
    });
  });

  // Config section collapse toggles
  safeAddListener('discordConfigToggle', 'click', function() {
    var config = document.getElementById('discordConfig');
    var chevron = document.getElementById('discordChevron');
    if (!config) return;
    var collapsed = config.style.display === 'none';
    config.style.display = collapsed ? '' : 'none';
    if (chevron) chevron.classList.toggle('collapsed', !collapsed);
  });

  safeAddListener('telegramConfigToggle', 'click', function() {
    var config = document.getElementById('telegramConfig');
    var chevron = document.getElementById('telegramChevron');
    if (!config) return;
    var collapsed = config.style.display === 'none';
    config.style.display = collapsed ? '' : 'none';
    if (chevron) chevron.classList.toggle('collapsed', !collapsed);
  });

  // Clickable URLs + action buttons in log — delegated
  var logContainer = document.getElementById('botSyncLog');
  if (logContainer) {
    logContainer.addEventListener('click', function(e) {
      // Action buttons
      var actionBtn = e.target.closest('.bot-sync-log-action');
      if (actionBtn) {
        e.stopPropagation();
        var action = actionBtn.dataset.action;
        var url = actionBtn.dataset.url;
        if (action === 'copy' && url) {
          navigator.clipboard.writeText(url).then(function() { showStatus('URL copied', 'info'); });
          return;
        }
        if (action === 'queue' && url) {
          var source = actionBtn.dataset.source || 'unknown';
          addToQueue(url, '', selectedFolder ? [selectedFolder] : [], ['bot-sync', source], '', '', '', 'bot-sync');
          botSync.markLogEntries([{ url: url }], 'queued');
          saveBotSyncLog();
          updateBotSyncLogUI();
          showStatus('Queued from log', 'success');
          return;
        }
        if (action === 'dismiss' && url) {
          botSync.markLogEntries([{ url: url }], 'dismissed');
          saveBotSyncLog();
          updateBotSyncLogUI();
          return;
        }
        return;
      }
      // Clickable URL links
      var link = e.target.closest('.bot-sync-log-url-link');
      if (!link) return;
      var linkUrl = link.dataset.url;
      if (linkUrl) {
        openExternalUrl(linkUrl);
      }
    });
  }

  // External links in setup guides — open in system browser
  document.querySelectorAll('.bot-sync-guide a[href]').forEach(function(a) {
    a.addEventListener('click', function(e) {
      e.preventDefault();
      openExternalUrl(a.href);
    });
  });
}

// ---- Bot Sync UI helpers ----

function isBotSyncFeatureEnabled() {
  return settings.botSyncFeatureEnabled === true;
}

function activateSettingsTab(targetPane) {
  const tab = document.querySelector(`.settings-tab[data-tab="${targetPane}"]`);
  if (!tab || tab.hidden || tab.style.display === 'none') return false;

  document.querySelectorAll('.settings-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.settings-tab-pane').forEach(pane => pane.classList.remove('active'));
  tab.classList.add('active');

  const pane = document.querySelector(`[data-pane="${targetPane}"]`);
  if (pane) pane.classList.add('active');

  if (targetPane === 'botsync') {
    updateConnectionStatusUI();
    updateBotSyncErrorLogUI();
    updateBotSyncLogUI();
    maybeAutoTestConnections();
  }

  return true;
}

function updateBotSyncFeatureVisibility() {
  const enabled = isBotSyncFeatureEnabled();
  const tab = document.querySelector('.settings-tab[data-tab="botsync"]');
  const pane = document.querySelector('.settings-tab-pane[data-pane="botsync"]');
  const featureToggle = document.getElementById('botSyncFeatureToggle');

  document.body.classList.toggle('bot-sync-feature-hidden', !enabled);
  if (featureToggle) featureToggle.checked = enabled;
  if (tab) {
    tab.hidden = !enabled;
    tab.style.display = enabled ? '' : 'none';
    tab.setAttribute('aria-hidden', enabled ? 'false' : 'true');
  }
  if (pane) {
    pane.hidden = !enabled;
    pane.style.display = enabled ? '' : 'none';
    pane.setAttribute('aria-hidden', enabled ? 'false' : 'true');
  }

  if (!enabled) {
    if (settings.botSyncEnabled) {
      settings.botSyncEnabled = false;
      const botSyncToggle = document.getElementById('botSyncToggle');
      if (botSyncToggle) botSyncToggle.checked = false;
    }
    botSync.stopPolling();
    updateBotSyncButton(false);
    if (tab) tab.classList.remove('active');
    if (pane) pane.classList.remove('active');
    activateSettingsTab('advanced');
    return;
  }

  if (pane) pane.hidden = false;
  updateBotSyncButton(!!(settings.botSyncEnabled && (settings.discordBotToken || settings.telegramBotToken)));
}

function updateBotSyncButton(show) {
  const btn = document.getElementById('botSyncBtn');
  if (btn) btn.style.display = show && isBotSyncFeatureEnabled() ? '' : 'none';
}

function updateBotSyncBadge(count) {
  const badge = document.getElementById('botSyncBadge');
  if (!badge) return;
  if (count > 0) {
    badge.textContent = count > 99 ? '99+' : count;
    badge.style.display = '';
  } else {
    badge.style.display = 'none';
  }
}

function showBotSyncModal(urls) {
  const modal = document.getElementById('botSyncModal');
  const list = document.getElementById('botSyncList');
  const countEl = document.getElementById('botSyncCount');
  const badgesEl = document.getElementById('botSyncSourceBadges');
  const selectAll = document.getElementById('botSyncSelectAll');

  if (!modal || !list) return;

  countEl.textContent = urls.length;
  if (selectAll) selectAll.checked = true;

  // Source badges
  const discordCount = urls.filter(function(u) { return u.source === 'discord'; }).length;
  const telegramCount = urls.filter(function(u) { return u.source === 'telegram'; }).length;
  let badges = '';
  if (discordCount > 0) badges += '<span class="bot-sync-source-icon discord" style="display:inline-flex;margin-left:8px">D</span> ' + discordCount;
  if (telegramCount > 0) badges += '<span class="bot-sync-source-icon telegram" style="display:inline-flex;margin-left:8px">T</span> ' + telegramCount;
  if (badgesEl) badgesEl.innerHTML = badges;

  // Enrich URLs (thumbnails + async titles)
  for (var k = 0; k < urls.length; k++) enrichBotSyncUrl(urls[k]);

  // Build list
  let html = '';
  for (var i = 0; i < urls.length; i++) {
    var item = urls[i];
    var iconClass = item.source === 'discord' ? 'discord' : 'telegram';
    var iconLetter = item.source === 'discord' ? 'D' : 'T';
    var displayUrl = escapeHtml(item.url.length > 60 ? item.url.substring(0, 57) + '...' : item.url);
    var author = item.author ? escapeHtml(item.author) : '';
    var dateStr = '';
    if (item.timestamp) {
      try {
        var d = new Date(item.timestamp);
        dateStr = d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
      } catch (e) {}
    }
    var thumbHtml = item.thumbnail
      ? '<img class="bot-sync-thumb" src="' + escapeAttr(item.thumbnail) + '">'
      : '<div class="bot-sync-thumb-placeholder"></div>';
    var titleHtml = '<span class="bot-sync-item-title" data-url="' + escapeAttr(item.url) + '">' + (item.title ? escapeHtml(item.title) : '') + '</span>';
    var metaHtml = (author || dateStr)
      ? '<div class="bot-sync-item-meta">' +
          (author ? '<span class="bot-sync-author">@' + author + '</span>' : '') +
          (dateStr ? '<span class="bot-sync-date">' + escapeHtml(dateStr) + '</span>' : '') +
        '</div>'
      : '';
    html += '<div class="bot-sync-item"><label>' +
      '<input type="checkbox" checked data-url="' + escapeAttr(item.url) + '" data-source="' + escapeAttr(item.source) + '">' +
      thumbHtml +
      '<div class="bot-sync-item-info">' +
        '<div class="bot-sync-item-row">' +
          '<span class="bot-sync-source-icon ' + iconClass + '" style="width:14px;height:14px;font-size:8px">' + iconLetter + '</span>' +
          '<span class="bot-sync-url" title="' + escapeAttr(item.url) + '">' + displayUrl + '</span>' +
        '</div>' +
        titleHtml +
        metaHtml +
      '</div>' +
      '</label></div>';
  }
  list.innerHTML = html;

  modal.classList.add('show');
}

function hideBotSyncModal() {
  const modal = document.getElementById('botSyncModal');
  if (modal) modal.classList.remove('show');
}

function queueBotSyncUrls(urls) {
  const folderIds = selectedFolder ? [selectedFolder] : [];
  let added = 0;

  for (var i = 0; i < urls.length; i++) {
    var item = urls[i];
    if (!state.downloadQueue.some(function(q) { return q.url === item.url; })) {
      addToQueue(item.url, '', folderIds, ['bot-sync', item.source], '', '', '', 'bot-sync');
      added++;
    }
  }

  botSync.markLogEntries(urls, 'queued');
  showStatus('Queued ' + added + ' URL' + (added !== 1 ? 's' : '') + ' from bot sync', 'success');
  botSync.clearPending();
  updateBotSyncBadge(0);
  saveBotSyncLog();
  updateBotSyncLogUI();
  saveSettings(); // persist cursors
}

// ---- Bot Sync Log persistence & UI ----

let botSyncLogFilter = 'all';

function loadBotSyncLog() {
  try {
    const logPath = path.join(__dirname, 'bot-sync-log.json');
    if (fs.existsSync(logPath)) {
      const read = secureStore.readEncryptedJson(logPath, __dirname);
      if (read.value) botSync.loadSyncLog(read.value);
    }
  } catch (_) {}
}

function saveBotSyncLog() {
  try {
    const logPath = path.join(__dirname, 'bot-sync-log.json');
    secureStore.writeEncryptedJson(logPath, botSync.getSyncLogData(), __dirname);
  } catch (_) {}
}

function updateBotSyncLogUI() {
  var stats = botSync.getSyncStats();

  // Stats counters
  var el = document.getElementById('botSyncStatReceived');
  if (el) el.textContent = stats.totalReceived;
  el = document.getElementById('botSyncStatQueued');
  if (el) el.textContent = stats.totalQueued;
  el = document.getElementById('botSyncStatDismissed');
  if (el) el.textContent = stats.totalDismissed;
  el = document.getElementById('botSyncStatDuplicate');
  if (el) el.textContent = stats.totalDuplicate;

  // Detail row
  el = document.getElementById('botSyncStatDiscord');
  if (el) el.textContent = stats.discord;
  el = document.getElementById('botSyncStatTelegram');
  if (el) el.textContent = stats.telegram;
  el = document.getElementById('botSyncStatPolls');
  if (el) el.textContent = stats.pollCount + ' poll' + (stats.pollCount !== 1 ? 's' : '');
  el = document.getElementById('botSyncStatLastSync');
  if (el) {
    if (stats.lastSyncAt) {
      var d = new Date(stats.lastSyncAt);
      el.textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      el.title = d.toLocaleString();
    } else {
      el.textContent = 'Never';
    }
  }

  // Log list
  var log = botSync.getSyncLog();
  if (botSyncLogFilter !== 'all') {
    log = log.filter(function(e) { return e.status === botSyncLogFilter; });
  }

  var container = document.getElementById('botSyncLog');
  if (!container) return;

  if (log.length === 0) {
    container.innerHTML = '<div class="bot-sync-log-empty">' + (botSyncLogFilter !== 'all' ? 'No ' + botSyncLogFilter + ' entries' : 'No activity yet') + '</div>';
    return;
  }

  var html = '';
  var limit = Math.min(log.length, 100); // render max 100
  for (var i = 0; i < limit; i++) {
    var entry = log[i];
    var iconClass = entry.source === 'discord' ? 'discord' : 'telegram';
    var iconLetter = entry.source === 'discord' ? 'D' : 'T';
    var displayUrl = entry.url.length > 55 ? entry.url.substring(0, 52) + '...' : entry.url;
    var statusClass = 'bot-sync-log-status-' + escapeAttr(entry.status);
    var statusLabel = entry.status.charAt(0).toUpperCase() + entry.status.slice(1);
    var timeStr = '';
    if (entry.receivedAt) {
      var t = new Date(entry.receivedAt);
      timeStr = t.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    // Per-entry action buttons
    var actions = '<span class="bot-sync-log-actions">';
    if (entry.status === 'pending' || entry.status === 'dismissed') {
      actions += '<button class="bot-sync-log-action" data-action="queue" data-url="' + escapeAttr(entry.url) + '" data-source="' + escapeAttr(entry.source) + '" title="Queue">Q</button>';
    }
    if (entry.status === 'pending') {
      actions += '<button class="bot-sync-log-action" data-action="dismiss" data-url="' + escapeAttr(entry.url) + '" title="Dismiss">D</button>';
    }
    actions += '<button class="bot-sync-log-action" data-action="copy" data-url="' + escapeAttr(entry.url) + '" title="Copy URL">C</button>';
    actions += '</span>';

    html += '<div class="bot-sync-log-entry">' +
      '<span class="bot-sync-source-icon ' + iconClass + '" style="width:14px;height:14px;font-size:8px;display:inline-flex">' + iconLetter + '</span>' +
      '<span class="bot-sync-log-url bot-sync-log-url-link" data-url="' + escapeAttr(entry.url) + '" title="' + escapeAttr(entry.url) + '">' + escapeHtml(displayUrl) + '</span>' +
      '<span class="bot-sync-log-author">@' + escapeHtml(entry.author) + '</span>' +
      '<span class="bot-sync-log-badge ' + statusClass + '">' + escapeHtml(statusLabel) + '</span>' +
      actions +
      '<span class="bot-sync-log-time">' + escapeHtml(timeStr) + '</span>' +
      '</div>';
  }
  if (log.length > limit) {
    html += '<div class="bot-sync-log-empty">...and ' + (log.length - limit) + ' more</div>';
  }
  container.innerHTML = html;
}

// ---- Bot Sync Dashboard ----

function relativeTime(isoString) {
  if (!isoString) return '';
  var diff = Date.now() - new Date(isoString).getTime();
  if (diff < 0) diff = 0;
  var sec = Math.floor(diff / 1000);
  if (sec < 60) return 'Just now';
  var min = Math.floor(sec / 60);
  if (min < 60) return min + 'm ago';
  var hr = Math.floor(min / 60);
  if (hr < 24) return hr + 'h ago';
  var days = Math.floor(hr / 24);
  return days + 'd ago';
}

function updateConnectionStatusUI() {
  var cs = botSync.getConnectionState();

  // Discord card
  var dot = document.getElementById('discordStatusDot');
  var name = document.getElementById('discordConnName');
  var detail = document.getElementById('discordConnDetail');
  var time = document.getElementById('discordConnTime');
  var card = document.getElementById('discordStatusCard');
  if (dot) {
    dot.className = 'source-dot ' + (cs.discord.status === 'connected' ? 'alive' : cs.discord.status === 'error' ? 'dead' : 'unknown');
  }
  if (name) name.textContent = cs.discord.botName ? '@' + cs.discord.botName : 'Discord';
  if (detail) {
    if (cs.discord.status === 'error') detail.textContent = cs.discord.error || 'Error';
    else if (cs.discord.status === 'connected') detail.textContent = cs.discord.detail || 'Connected';
    else detail.textContent = 'Not configured';
  }
  if (time) time.textContent = cs.discord.testedAt ? 'Tested ' + relativeTime(cs.discord.testedAt) : '';
  if (card) card.classList.toggle('is-error', cs.discord.status === 'error');

  // Telegram card
  dot = document.getElementById('telegramStatusDot');
  name = document.getElementById('telegramConnName');
  detail = document.getElementById('telegramConnDetail');
  time = document.getElementById('telegramConnTime');
  card = document.getElementById('telegramStatusCard');
  if (dot) {
    dot.className = 'source-dot ' + (cs.telegram.status === 'connected' ? 'alive' : cs.telegram.status === 'error' ? 'dead' : 'unknown');
  }
  if (name) name.textContent = cs.telegram.botName || 'Telegram';
  if (detail) {
    if (cs.telegram.status === 'error') detail.textContent = cs.telegram.error || 'Error';
    else if (cs.telegram.status === 'connected') detail.textContent = 'Connected';
    else detail.textContent = 'Not configured';
  }
  if (time) time.textContent = cs.telegram.testedAt ? 'Tested ' + relativeTime(cs.telegram.testedAt) : '';
  if (card) card.classList.toggle('is-error', cs.telegram.status === 'error');
}

let botSyncNetworkDiagnostic = null;
let botSyncNetworkDiagnosticPromise = null;
let botSyncNetworkDiagnosticAt = 0;

function botSyncHasNetworkErrors(errors) {
  errors = errors || botSync.getErrorLog();
  for (var i = 0; i < errors.length; i++) {
    if (networkDiagnostics.isNetworkError(errors[i].message)) return true;
  }
  return false;
}

function formatBotSyncNetworkMeta(diag) {
  if (!diag) return '';
  var parts = [];
  if (diag.mullvad.installed) {
    parts.push('Mullvad ' + (diag.mullvad.connected ? 'connected' : 'not connected'));
    parts.push('split tunnel ' + (diag.mullvad.splitTunnelOn ? 'on' : 'off'));
    parts.push('Eagle ' + (diag.mullvad.appExcluded ? 'excluded' : 'not excluded'));
  } else {
    parts.push('Mullvad not found');
  }
  parts.push('Discord DNS ' + (diag.dns.discord.ok ? 'ok' : 'failed'));
  parts.push('Telegram DNS ' + (diag.dns.telegram.ok ? 'ok' : 'failed'));
  return parts.join(' | ');
}

function updateBotSyncNetworkDiagUI(errors) {
  var panel = document.getElementById('botSyncNetworkDiag');
  if (!panel) return;

  errors = errors || botSync.getErrorLog();
  if (!botSyncHasNetworkErrors(errors)) {
    panel.style.display = 'none';
    return;
  }

  var title = document.getElementById('botSyncNetworkDiagTitle');
  var detail = document.getElementById('botSyncNetworkDiagDetail');
  var meta = document.getElementById('botSyncNetworkDiagMeta');
  panel.style.display = '';

  if (!botSyncNetworkDiagnostic) {
    panel.className = 'bot-sync-network-diag is-checking';
    if (title) title.textContent = 'Checking VPN and DNS';
    if (detail) detail.textContent = 'A bot network error was detected. Checking Mullvad, split tunneling, and DNS now.';
    if (meta) meta.textContent = '';
    return;
  }

  panel.className = 'bot-sync-network-diag ' + (botSyncNetworkDiagnostic.severity === 'warning' ? 'is-warning' : 'is-info');
  if (title) title.textContent = botSyncNetworkDiagnostic.title;
  if (detail) detail.textContent = botSyncNetworkDiagnostic.detail + ' ' + botSyncNetworkDiagnostic.action;
  if (meta) meta.textContent = formatBotSyncNetworkMeta(botSyncNetworkDiagnostic);
}

function refreshBotSyncNetworkDiagnostics(force) {
  var errors = botSync.getErrorLog();
  if (!force && !botSyncHasNetworkErrors(errors)) {
    botSyncNetworkDiagnostic = null;
    botSyncNetworkDiagnosticAt = 0;
    updateBotSyncNetworkDiagUI(errors);
    return Promise.resolve(null);
  }

  var now = Date.now();
  if (!force && botSyncNetworkDiagnostic && now - botSyncNetworkDiagnosticAt < 60000) {
    updateBotSyncNetworkDiagUI(errors);
    return Promise.resolve(botSyncNetworkDiagnostic);
  }
  if (botSyncNetworkDiagnosticPromise) return botSyncNetworkDiagnosticPromise;

  updateBotSyncNetworkDiagUI(errors);
  botSyncNetworkDiagnosticPromise = networkDiagnostics.collectBotSyncDiagnostics({
    appPath: networkDiagnostics.DEFAULT_EAGLE_EXE
  }).then(function(diag) {
    botSyncNetworkDiagnostic = diag;
    botSyncNetworkDiagnosticAt = Date.now();
    updateBotSyncNetworkDiagUI();
    return diag;
  }).catch(function(e) {
    botSyncNetworkDiagnostic = {
      severity: 'info',
      title: 'Network check failed',
      detail: 'The plugin could not read VPN diagnostics.',
      action: String(e.message || e || 'Retry the check.'),
      mullvad: { installed: false },
      dns: { discord: { ok: false }, telegram: { ok: false } }
    };
    updateBotSyncNetworkDiagUI();
    return botSyncNetworkDiagnostic;
  }).finally(function() {
    botSyncNetworkDiagnosticPromise = null;
  });
  return botSyncNetworkDiagnosticPromise;
}

function getErrorFixHint(source, message) {
  var m = (message || '').toLowerCase();
  // Network errors (any source)
  if (/timeout|enotfound|getaddrinfo|econnrefused|econnreset/i.test(m)) {
    if (botSyncNetworkDiagnostic && botSyncNetworkDiagnostic.suspectedVpnIssue) {
      return botSyncNetworkDiagnostic.action;
    }
    return 'Network/DNS failure - check VPN split tunneling or internet connection';
  }
  if (source === 'discord') {
    if (/token invalid|401/i.test(m)) return 'Check your bot token in Developer Portal \u2192 Bot \u2192 Reset Token';
    if (/can.t dm user/i.test(m)) return 'Bot and user must share a server, and user must have DMs enabled';
    if (/dm user.*403|dm.*forbidden/i.test(m)) return 'Bot and user must share a server, and user must have DMs enabled in that server\'s privacy settings';
    if (/channel.*403|channel.*forbidden/i.test(m)) return 'Bot needs View Channel + Read Message History permissions for this channel';
    if (/403|forbidden/i.test(m)) return 'Bot lacks permissions \u2014 check channel permissions or re-invite the bot';
  }
  if (source === 'telegram') {
    if (/token invalid|invalid token|401/i.test(m)) return 'Check your token \u2014 get a fresh one from @BotFather using /token';
    if (/403|forbidden|401/i.test(m)) return 'Token may be revoked \u2014 get a new one from @BotFather';
    if (/unexpected/i.test(m)) return 'Bot may be blocked or token revoked \u2014 verify with @BotFather /mybot';
  }
  return null;
}

function updateBotSyncErrorLogUI() {
  var errors = botSync.getErrorLog();
  var container = document.getElementById('botSyncErrorLog');
  var entries = document.getElementById('botSyncErrorEntries');
  if (!container || !entries) return;
  updateBotSyncNetworkDiagUI(errors);

  if (errors.length === 0) {
    container.style.display = 'none';
    return;
  }

  if (botSyncHasNetworkErrors(errors)) refreshBotSyncNetworkDiagnostics(false);

  container.style.display = '';
  var html = '';
  var limit = Math.min(errors.length, 20);
  for (var i = 0; i < limit; i++) {
    var err = errors[i];
    var iconClass = err.source === 'discord' ? 'discord' : 'telegram';
    var iconLetter = err.source === 'discord' ? 'D' : 'T';
    var hint = getErrorFixHint(err.source, err.message);
    var hintHtml = hint ? '<span class="bot-sync-error-hint">' + escapeHtml(hint) + '</span>' : '';
    html += '<div class="bot-sync-error-entry">' +
      '<span class="bot-sync-source-icon ' + iconClass + '" style="width:14px;height:14px;font-size:8px;display:inline-flex">' + iconLetter + '</span>' +
      '<div class="bot-sync-error-body">' +
        '<span class="bot-sync-error-msg">' + escapeHtml(err.message) + '</span>' +
        hintHtml +
      '</div>' +
      '<span class="bot-sync-error-time">' + relativeTime(err.timestamp) + '</span>' +
      '</div>';
  }
  entries.innerHTML = html;
}

function maybeAutoTestConnections() {
  var cs = botSync.getConnectionState();
  var now = Date.now();
  var staleMs = 5 * 60 * 1000; // 5 minutes

  if (settings.discordBotToken && (settings.discordUserId || settings.discordChannelId)) {
    if (cs.discord.status === 'unconfigured' || !cs.discord.testedAt || (now - new Date(cs.discord.testedAt).getTime() > staleMs)) {
      botSync.testDiscord().then(function() { updateConnectionStatusUI(); }).catch(function() { updateConnectionStatusUI(); });
    }
  }

  if (settings.telegramBotToken) {
    if (cs.telegram.status === 'unconfigured' || !cs.telegram.testedAt || (now - new Date(cs.telegram.testedAt).getTime() > staleMs)) {
      botSync.testTelegram().then(function() { updateConnectionStatusUI(); }).catch(function() { updateConnectionStatusUI(); });
    }
  }
}

function setupEventListeners() {
  const safeAddListener = createSafeAddListener();

  wireModalAccessibility();
  wireWindowAndPanelListeners(safeAddListener);
  wireAutomationListeners(safeAddListener);
  wireMaintenanceListeners(safeAddListener);
  wireDependencyAndQueueListeners(safeAddListener);
  wireCookiesAndPlaylistSettingsListeners();
  wirePlaylistModalListeners();
  wireInputAndFormatListeners(safeAddListener);
  wireFolderAndGlobalListeners(safeAddListener);
  wireHistoryListeners(safeAddListener);
  wireBotSyncListeners(safeAddListener);
  setupResizeBehavior();
}

function getDialogOverlays() {
  return Array.from(document.querySelectorAll([
    '[id$="Modal"]',
    '.modal-overlay',
    '.legal-modal-overlay',
    '.confirmation-modal-overlay',
    '.install-modal-overlay',
    '.help-modal-overlay',
    '.stats-modal-overlay',
    '.history-modal-overlay'
  ].join(','))).filter(el => el && el.classList);
}

function getShownDialogOverlays() {
  return getDialogOverlays().filter(el => el.classList.contains('show'));
}

function focusFirstDialogControl(modal) {
  if (!modal) return;
  const target = modal.querySelector('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') || modal;
  try { target.focus({ preventScroll: true }); } catch { try { target.focus(); } catch {} }
}

function updateDialogAccessibilityState(modal) {
  const shown = modal.classList.contains('show');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-hidden', shown ? 'false' : 'true');
  if (!modal.hasAttribute('tabindex')) modal.setAttribute('tabindex', '-1');
  if (shown) {
    lockBodyScroll();
    setTimeout(() => focusFirstDialogControl(modal), 0);
  } else if (getShownDialogOverlays().length === 0) {
    unlockBodyScroll();
  }
}

function closeTopDismissibleDialog() {
  const shown = getShownDialogOverlays();
  const modal = shown[shown.length - 1];
  if (!modal || modal.id === 'legalModal' || modal.id === 'installModal') return false;
  modal.classList.remove('show');
  modal.setAttribute('aria-hidden', 'true');
  if (modal.id === 'historyModal') document.getElementById('historyBtn')?.classList.remove('active');
  if (modal.id === 'statsModal') document.getElementById('statsBtn')?.classList.remove('active');
  if (getShownDialogOverlays().length === 0) unlockBodyScroll();
  return true;
}

function trapDialogTabKey(event) {
  const shown = getShownDialogOverlays();
  const modal = shown[shown.length - 1];
  if (!modal) return;
  const focusables = Array.from(modal.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
    .filter(el => el.offsetParent !== null || el === document.activeElement);
  if (focusables.length === 0) {
    event.preventDefault();
    modal.focus();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function wireModalAccessibility() {
  if (window.__videoDlModalA11yWired) return;
  window.__videoDlModalA11yWired = true;
  const observer = new MutationObserver((records) => {
    records.forEach((record) => {
      if (record.attributeName === 'class') updateDialogAccessibilityState(record.target);
    });
  });
  getDialogOverlays().forEach((modal) => {
    updateDialogAccessibilityState(modal);
    observer.observe(modal, { attributes: true, attributeFilter: ['class'] });
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && closeTopDismissibleDialog()) {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.key === 'Tab' && getShownDialogOverlays().length > 0) {
      trapDialogTabKey(event);
    }
  }, true);
}

const RESIZE_BEHAVIOR = {
  disablePanelsWidth: 320,
  ultraCompactWidth: 360
};

let resizeUiTimer = null;
const PANEL_IDS = ['settingsPanel'];

function isPanelOpen(panelId) {
  return !!document.getElementById(panelId)?.classList.contains('show');
}

function setPanelScrimVisible(visible) {
  const scrim = document.getElementById('panelScrim');
  if (!scrim) return;
  scrim.classList.toggle('show', visible);
  scrim.hidden = !visible;
  scrim.setAttribute('aria-hidden', visible ? 'false' : 'true');
}

function isHistoryOpen() {
  return !!document.getElementById('historyModal')?.classList.contains('show');
}

function syncPanelUiState() {
  const settingsOpen = isPanelOpen('settingsPanel');
  const hasOpenPanel = settingsOpen;

  document.body.classList.toggle('panel-open', hasOpenPanel);
  document.body.classList.toggle('settings-panel-open', settingsOpen);

  document.getElementById('settingsBtn')?.classList.toggle('active', settingsOpen);
  document.getElementById('historyBtn')?.classList.toggle('active', isHistoryOpen());

  setPanelScrimVisible(hasOpenPanel);
}

function closePanel(panelId) {
  document.getElementById(panelId)?.classList.remove('show');
  syncPanelUiState();
}

function closeAllPanels() {
  PANEL_IDS.forEach((panelId) => {
    document.getElementById(panelId)?.classList.remove('show');
  });
  syncPanelUiState();
}

function togglePanel(panelId) {
  const shouldOpen = !isPanelOpen(panelId);
  PANEL_IDS.forEach((id) => {
    document.getElementById(id)?.classList.remove('show');
  });
  if (shouldOpen) {
    document.getElementById(panelId)?.classList.add('show');
  }
  syncPanelUiState();
  return shouldOpen;
}

function applyResizeBehaviorState() {
  const width = window.innerWidth || document.documentElement.clientWidth || 0;
  const shouldDisablePanels = width <= RESIZE_BEHAVIOR.disablePanelsWidth;
  const isUltraCompact = width <= RESIZE_BEHAVIOR.ultraCompactWidth;

  document.body.classList.toggle('size-ultra-compact', isUltraCompact);

  const settingsBtn = document.getElementById('settingsBtn');

  if (settingsBtn) {
    settingsBtn.classList.toggle('disabled', shouldDisablePanels);
    settingsBtn.setAttribute('aria-disabled', shouldDisablePanels ? 'true' : 'false');
    if (shouldDisablePanels) {
      settingsBtn.setAttribute('tabindex', '-1');
    } else {
      settingsBtn.removeAttribute('tabindex');
    }
  }

  if (shouldDisablePanels) {
    closeAllPanels();
  } else {
    syncPanelUiState();
  }
}

function setupResizeBehavior() {
  const handleResize = () => {
    document.body.classList.add('is-resizing');
    applyResizeBehaviorState();

    if (resizeUiTimer) clearTimeout(resizeUiTimer);
    resizeUiTimer = setTimeout(() => {
      document.body.classList.remove('is-resizing');
    }, 140);
  };

  window.addEventListener('resize', handleResize);
  handleResize();
}

function wireWindowAndPanelListeners(safeAddListener) {
  safeAddListener('minimizeBtn', 'click', () => {
    if (eagle.window?.minimize) eagle.window.minimize();
  });

  safeAddListener('closeBtn', 'click', async () => {
    try {
      if (typeof eagle.window.hide === 'function') await eagle.window.hide();
    } catch (e) {}
    window.close();
  });

  safeAddListener('settingsBtn', 'click', (e) => {
    const settingsBtn = document.getElementById('settingsBtn');
    if (settingsBtn && settingsBtn.classList.contains('disabled')) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    togglePanel('settingsPanel');
  });

  safeAddListener('closeSettingsBtn', 'click', () => {
    closePanel('settingsPanel');
  });

  document.querySelectorAll('.settings-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      activateSettingsTab(tab.dataset.tab);
    });
  });

  document.querySelectorAll('.theme-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.theme-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      setTheme(btn.dataset.theme);
    });
  });

  safeAddListener('alwaysOnTopToggle', 'change', async function() {
    settings.alwaysOnTop = this.checked;
    saveSettings();
    try {
      if (eagle.window?.setAlwaysOnTop) {
        await eagle.window.setAlwaysOnTop(this.checked);
      }
    } catch (e) {}
  });

  safeAddListener('notificationsToggle', 'change', function() {
    settings.notifications = this.checked;
    saveSettings();
  });

  safeAddListener('languageSelect', 'change', function() {
    const previousLanguage = settings.language;
    settings.language = i18n.normalizeLanguage(this.value);
    if (!saveSettings(true)) {
      settings.language = previousLanguage;
      this.value = previousLanguage;
      return;
    }

    applyLanguage();
    updateQueueUI();
    updateOptionsHint();
    syncSmartSortGeminiGate();
    updateGeminiModelDesc(settings.geminiModel);
    renderSortRules();
    if (!settings.maxBitrateMbps) document.getElementById('bitrateValue').textContent = t('No limit');
  });

  safeAddListener('maxConcurrentSelect', 'change', function() {
    settings.maxConcurrentDownloads = parseInt(this.value, 10) || 3;
    saveSettings();
  });

  safeAddListener('refreshFoldersBtn', 'click', async () => {
    showStatus('Refreshing folders...', 'info');
    await loadFolders();
    showStatus(t('Loaded {count} folders', { count: folders.length }), 'success');
  });

  safeAddListener('fetchThumbBtn', 'click', fetchThumbnailsForSelected);

  safeAddListener('historyBtn', 'click', () => {
    const modal = document.getElementById('historyModal');
    if (!modal) return;
    if (modal.classList.contains('show')) {
      modal.classList.remove('show');
    } else {
      closeAllPanels();
      // Restore persisted state
      historySearchTerm = settings.historySearchTerm || '';
      historyFilter = settings.historyFilter || 'all';
      historySort = settings.historySort || 'newest';
      historyGroupBy = settings.historyGroupBy || 'none';
      historyViewMode = settings.historyViewMode || 'grid';
      historyRenderCount = HISTORY_PAGE_SIZE;
      historyBulkMode = false;
      historySelectedIds.clear();
      const si = document.getElementById('historySearchInput');
      if (si) si.value = historySearchTerm;
      const ss = document.getElementById('historySortSelect');
      if (ss) ss.value = historySort;
      const gs = document.getElementById('historyGroupSelect');
      if (gs) gs.value = historyGroupBy;
      const bulkBar = document.getElementById('historyBulkBar');
      if (bulkBar) bulkBar.style.display = 'none';
      const bulkBtn = document.getElementById('historyBulkToggle');
      if (bulkBtn) bulkBtn.classList.remove('active');
      document.querySelectorAll('.history-filter-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.filter === historyFilter);
      });
      updateHistoryUI();
      modal.classList.add('show');
      // Background: cache thumbnails + evict old ones
      setTimeout(() => { evictThumbCache(); cacheHistoryThumbs(); }, 500);
    }
    document.getElementById('historyBtn')?.classList.toggle('active', modal.classList.contains('show'));
  });

  safeAddListener('closeHistoryBtn', 'click', () => {
    const modal = document.getElementById('historyModal');
    if (modal) modal.classList.remove('show');
    document.getElementById('historyBtn')?.classList.remove('active');
  });

  const historyOverlay = document.getElementById('historyModal');
  if (historyOverlay) {
    historyOverlay.addEventListener('click', (e) => {
      if (e.target === historyOverlay) {
        historyOverlay.classList.remove('show');
        document.getElementById('historyBtn')?.classList.remove('active');
      }
    });
  }

  safeAddListener('closeStatsBtn', 'click', () => {
    document.getElementById('statsModal').classList.remove('show');
  });

  const statsOverlay = document.getElementById('statsModal');
  if (statsOverlay) {
    statsOverlay.addEventListener('click', (e) => {
      if (e.target === statsOverlay) statsOverlay.classList.remove('show');
    });
  }

  safeAddListener('panelScrim', 'click', () => {
    closeAllPanels();
  });

  safeAddListener('clearHistoryBtn', 'click', () => {
    showConfirmation(
      'Clear History',
      'Are you sure you want to clear all download history?',
      'You can undo this within 8 seconds.',
      () => {
        const removed = [...downloadHistory];
        downloadHistory.length = 0;
        rebuildSearchIndex();
        pushHistoryUndo(removed);
        saveHistory();
        updateHistoryUI();
      }
    );
  });

  safeAddListener('viewLegalBtn', 'click', () => {
    const modal = document.getElementById('legalModal');
    const acceptBtn = document.getElementById('legalAcceptBtn');
    const declineBtn = document.getElementById('legalDeclineBtn');
    if (!modal || !acceptBtn || !declineBtn) return;

    registerModalOpen('legal');
    modal.classList.add('show');

    const handleClose = () => {
      modal.classList.remove('show');
      registerModalClose('legal');
      acceptBtn.removeEventListener('click', handleClose);
      declineBtn.removeEventListener('click', handleClose);
    };

    acceptBtn.addEventListener('click', handleClose);
    declineBtn.addEventListener('click', handleClose);
  });

  safeAddListener('helpBtn', 'click', () => {
    showHelpTutorial(false);
  });
  safeAddListener('topHelpBtn', 'click', () => {
    showHelpTutorial(false);
  });

  safeAddListener('emailBugBtn', 'click', () => openSupportEmail('bug'));
  safeAddListener('emailSuggestBtn', 'click', () => openSupportEmail('suggestion'));
}

function wireAutomationListeners(safeAddListener) {
  safeAddListener('clipboardListenerToggle', 'change', function() {
    settings.clipboardListener = this.checked;

    if (!this.checked) {
      settings.autoDownload = false;
      const autoDownloadToggle = document.getElementById('autoDownloadToggle');
      if (autoDownloadToggle) autoDownloadToggle.checked = false;
      const badge = document.getElementById('autoDownloadBadge');
      if (badge) badge.classList.remove('show');
      stopClipboardListener();
      showStatus('Clipboard listener disabled (auto-download also disabled)', 'info');
    } else {
      startClipboardListener();
      showStatus('Clipboard listener enabled', 'success');
    }

    saveSettings();
    updateAutoModeUI();
  });

  safeAddListener('autoDownloadToggle', 'change', function() {
    settings.autoDownload = this.checked;

    const badge = document.getElementById('autoDownloadBadge');
    if (badge) badge.classList.toggle('show', this.checked);

    const mainSwitch = document.getElementById('autoModeSwitch');
    if (mainSwitch) mainSwitch.checked = this.checked;

    if (this.checked) {
      settings.clipboardListener = true;
      const clipboardToggle = document.getElementById('clipboardListenerToggle');
      if (clipboardToggle) clipboardToggle.checked = true;
      startClipboardListener();
      showStatus('Auto-download enabled (clipboard listener activated)', 'success');
    }

    saveSettings();
    updateAutoModeUI();
  });

  safeAddListener('autoModeSwitch', 'change', function() {
    settings.autoDownload = this.checked;

    const settingsToggle = document.getElementById('autoDownloadToggle');
    if (settingsToggle) settingsToggle.checked = this.checked;

    const badge = document.getElementById('autoDownloadBadge');
    if (badge) badge.classList.toggle('show', this.checked);

    if (this.checked) {
      settings.clipboardListener = true;
      const clipboardToggle = document.getElementById('clipboardListenerToggle');
      if (clipboardToggle) clipboardToggle.checked = true;
      startClipboardListener();
    }

    saveSettings();
    updateAutoModeUI();
  });

  // Auto-mode button on main screen (toggles clipboard + auto-download together)
  safeAddListener('autoModeBtn', 'click', function() {
    const isAutoMode = settings.clipboardListener && settings.autoDownload;
    const enabling = !isAutoMode;

    settings.clipboardListener = enabling;
    settings.autoDownload = enabling;

    // Sync settings toggles
    const clipboardToggle = document.getElementById('clipboardListenerToggle');
    if (clipboardToggle) clipboardToggle.checked = enabling;
    const autoDownloadToggle = document.getElementById('autoDownloadToggle');
    if (autoDownloadToggle) autoDownloadToggle.checked = enabling;
    const badge = document.getElementById('autoDownloadBadge');
    if (badge) badge.classList.toggle('show', enabling);

    if (enabling) {
      startClipboardListener();
    } else {
      stopClipboardListener();
    }

    saveSettings();
    updateAutoModeUI();
  });

  // Smart Sort
  safeAddListener('smartSortToggle', 'change', function() {
    settings.smartSort = this.checked;
    var sub = document.getElementById('smartSortSubSettings');
    if (sub) sub.style.display = this.checked ? '' : 'none';
    saveSettings();
  });
  safeAddListener('smartSortThresholdSelect', 'change', function() {
    settings.smartSortThreshold = parseInt(this.value, 10);
    saveSettings();
  });
  safeAddListener('smartSortResetBtn', 'click', function() {
    showConfirmation('Clear Sort Data', 'Clear all learned patterns, rules, and decisions?', 'This cannot be undone.', function() {
      smartSort.reset();
      renderSortRules();
      showStatus('Sort data cleared', 'success');
    });
  });
  safeAddListener('analyzeLibraryBtn', 'click', function() {
    runLibraryAnalysis();
  });

  // AI Features
  safeAddListener('aiAutoTagsToggle', 'change', function() {
    settings.aiAutoTags = this.checked;
    saveSettings();
  });
  safeAddListener('aiTitleCleanupToggle', 'change', function() {
    settings.aiTitleCleanup = this.checked;
    saveSettings();
  });
  safeAddListener('aiAnnotationToggle', 'change', function() {
    settings.aiAnnotation = this.checked;
    saveSettings();
  });
  safeAddListener('aiSmartRenameToggle', 'change', function() {
    settings.aiSmartRename = this.checked;
    saveSettings();
  });
  safeAddListener('geminiApiKeyInput', 'change', function() {
    settings.geminiApiKey = this.value.trim();
    if (aiSort.normalizeGeminiApiKeySettings) aiSort.normalizeGeminiApiKeySettings(settings);
    var hasKey = !!settings.geminiApiKey;
    updateAiStatusDot(hasKey);
    // Re-evaluate smart sort gate
    var st = document.getElementById('smartSortToggle');
    var gateDesc = document.getElementById('smartSortGateDesc');
    if (st) {
      st.disabled = !hasKey;
      if (gateDesc) gateDesc.textContent = t(hasKey
        ? 'Suggests and learns which folder to put each download in, based on channel, site, and content patterns'
        : 'Requires a Gemini API key — set one above.');
    }
    saveSettings();
    renderGeminiKeyManager();
  });
  safeAddListener('geminiModelSelect', 'change', function() {
    settings.geminiModel = this.value;
    updateGeminiModelDesc(this.value);
    saveSettings();
  });
  safeAddListener('addGeminiKeyBtn', 'click', function() {
    addPendingGeminiKeys(true);
  });
  safeAddListener('geminiApiKeyInput', 'keydown', function(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      addPendingGeminiKeys(true);
    }
  });
  safeAddListener('geminiKeyList', 'click', function(event) {
    var btn = event.target.closest && event.target.closest('.gemini-key-remove');
    if (!btn) return;
    var id = btn.getAttribute('data-key-id');
    if (id && aiSort.removeGeminiApiKey && aiSort.removeGeminiApiKey(id)) {
      saveSettings();
      renderGeminiKeyManager();
      showStatus('Gemini key removed', 'success');
    }
  });
  safeAddListener('resetGeminiKeyLimitsBtn', 'click', function() {
    if (!aiSort.resetGeminiKeyQuota) return;
    var count = aiSort.resetGeminiKeyQuota();
    saveSettings();
    renderGeminiKeyManager();
    showStatus('Reset Gemini key limits for ' + count + ' key' + (count === 1 ? '' : 's'), 'success');
  });
  safeAddListener('testApiBtn', 'click', async function() {
    var btn = this;
    var pill = document.getElementById('testApiStatus');
    addPendingGeminiKeys(false);
    btn.disabled = true;
    btn.textContent = 'Testing...';
    if (pill) { pill.textContent = 'Connecting...'; pill.className = 'test-status-pill'; pill.style.display = ''; }
    var result = await aiSort.testConnection();
    btn.disabled = false;
    btn.textContent = 'Test';
    if (result.ok) {
      if (pill) { pill.textContent = '✓ ' + result.ms + 'ms'; pill.className = 'test-status-pill ok'; }
    } else {
      if (pill) { pill.textContent = '✗ ' + (result.error || 'Failed').slice(0, 40); pill.className = 'test-status-pill fail'; }
    }
    renderGeminiKeyManager();
    saveSettings();
    setTimeout(function() {
      if (pill) pill.style.display = 'none';
    }, 6000);
  });

  // AI Dashboard
  safeAddListener('aiDashboardBtn', 'click', function() {
    openAiDashboard();
  });
  safeAddListener('aiDashboardCloseBtn', 'click', function() {
    closeAiDashboard();
  });
  safeAddListener('aiDashClearBtn', 'click', function() {
    aiSort.clearLog();
    renderAiDashboard();
    showStatus('AI log cleared', 'success');
  });
}

function openSiteProfilesDashboard() {
  const modal = document.getElementById('siteProfilesModal');
  const list = document.getElementById('siteProfilesList');
  if (!modal || !list) return;

  const allProfiles = siteProfiles.getAllProfiles();
  const domains = Object.keys(allProfiles);

  if (domains.length === 0) {
    list.innerHTML = '<div class="site-profiles-empty">No site profiles yet. Download some videos to build profiles.</div>';
  } else {
    // Sort by total downloads descending
    domains.sort((a, b) => (allProfiles[b].total || 0) - (allProfiles[a].total || 0));

    let html = '<div class="site-profiles-table">';
    html += '<div class="sp-row sp-header"><span class="sp-domain">Domain</span><span class="sp-method">Best Method</span><span class="sp-stats">Success</span><span class="sp-cookies">Cookies</span><span class="sp-last">Last OK</span></div>';

    for (const domain of domains) {
      const p = allProfiles[domain];
      const best = p.best || 'learning...';

      // Calculate overall success rate
      let totalS = 0, totalF = 0;
      for (const stat of Object.values(p.stats || {})) {
        totalS += stat.s || 0;
        totalF += stat.f || 0;
      }
      const total = totalS + totalF;
      const rate = total > 0 ? Math.round((totalS / total) * 100) : 0;
      const rateClass = rate >= 80 ? 'sp-good' : rate >= 50 ? 'sp-ok' : 'sp-bad';

      const cookieStr = p.cookies ? 'Yes' : 'No';
      const cookieClass = p.cookies ? 'sp-cookie-yes' : '';

      let lastOk = 'Never';
      if (p.lastOk) {
        const diff = Date.now() - p.lastOk;
        if (diff < 60000) lastOk = 'Just now';
        else if (diff < 3600000) lastOk = Math.floor(diff / 60000) + 'm ago';
        else if (diff < 86400000) lastOk = Math.floor(diff / 3600000) + 'h ago';
        else lastOk = Math.floor(diff / 86400000) + 'd ago';
      }

      html += '<div class="sp-row">';
      html += '<span class="sp-domain" title="' + domain + '">' + domain + '</span>';
      html += '<span class="sp-method">' + best + '</span>';
      html += '<span class="sp-stats ' + rateClass + '">' + rate + '% (' + total + ')</span>';
      html += '<span class="sp-cookies ' + cookieClass + '">' + cookieStr + '</span>';
      html += '<span class="sp-last">' + lastOk + '</span>';
      html += '</div>';
    }
    html += '</div>';
    list.innerHTML = html;
  }

  modal.classList.add('show');

  const closeBtn = document.getElementById('siteProfilesCloseBtn');
  const resetBtn = document.getElementById('siteProfilesResetBtn');

  const closeHandler = () => {
    modal.classList.remove('show');
    closeBtn.removeEventListener('click', closeHandler);
  };
  closeBtn.addEventListener('click', closeHandler);

  resetBtn.onclick = () => {
    showConfirmation(
      'Reset Site Profiles',
      'This will clear all learned download methods.',
      'The plugin will re-learn optimal methods as you download.',
      () => {
        siteProfiles.reset();
        list.innerHTML = '<div class="site-profiles-empty">No site profiles yet. Download some videos to build profiles.</div>';
        showStatus('Site profiles cleared', 'success');
      }
    );
  };
}

function wireMaintenanceListeners(safeAddListener) {
  safeAddListener('devToolsToggle', 'change', async function() {
    settings.devTools = this.checked;
    saveSettings();
    showStatus('DevTools preference saved. Manifest stays release-safe; use Open DevTools for this session.', 'info');
  });

  safeAddListener('openDevToolsBtn', 'click', () => {
    try {
      if (eagle.window && eagle.window.openDevTools) {
        eagle.window.openDevTools();
        showStatus('DevTools opened', 'info');
      } else {
        showStatus('DevTools API is not available in this Eagle runtime', 'info');
      }
    } catch (e) {
      showStatus('Could not open DevTools - enable toggle above and restart', 'error');
    }
  });

  safeAddListener('resetLegalBtn', 'click', () => {
    showConfirmation(
      'Reset Legal Agreement',
      'This will show the legal disclaimer again on next plugin start.',
      'You will need to accept the terms again to use the plugin.',
      () => {
        settings.legalAccepted = false;
        saveSettings();
        showStatus('Legal agreement reset - will show on next start', 'success');
      }
    );
  });

  safeAddListener('clearAllDataBtn', 'click', () => {
    showConfirmation(
      'Clear All Plugin Data',
      'This will delete ALL plugin data including settings, history, and queue.',
      'This action cannot be undone. The plugin will restart after clearing.',
      () => {
        try {
          const dataFiles = [
            'settings.json',
            'settings.local.json',
            'history.json',
            'queue.json',
            'secrets.local.json',
            'site-profiles.json',
            'bot-sync-log.json',
            'smart-sort.json',
            'library-analysis.json',
            'dev-state.json',
            'dev-log.txt'
          ];
          dataFiles.forEach((name) => {
            const filePath = path.join(__dirname, name);
            try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}
          });
          try {
            fs.readdirSync(__dirname).forEach((name) => {
              if (/\.corrupt-\d{8}-\d{6}\.json$/i.test(name)) {
                try { fs.unlinkSync(path.join(__dirname, name)); } catch {}
              }
            });
          } catch {}
          ['sessions', 'cache', '.cache', 'downloads', 'temp', 'tmp'].forEach((name) => {
            const dirPath = path.join(__dirname, name);
            try { if (fs.existsSync(dirPath)) fs.rmSync(dirPath, { recursive: true, force: true }); } catch {}
          });

          const resetSettings = normalizeSettingsForSchema({});
          settingsSecretsLoadFailed = false;
          Object.keys(settings).forEach(key => delete settings[key]);
          Object.assign(settings, resetSettings);
          syncStateSettingsReference();

          siteProfiles.reset();
          downloadHistory.length = 0;
          state.downloadQueue.length = 0;
          selectedFolder = null;

          showStatus('All data cleared - reloading plugin...', 'success');
          setTimeout(() => window.location.reload(), 1500);
        } catch (e) {
          eagle.log.error('Failed to clear data:', e);
          showStatus('Error clearing data - check console', 'error');
        }
      }
    );
  });
}

function wireDependencyAndQueueListeners(safeAddListener) {
  safeAddListener('uninstallDepsBtn', 'click', () => {
    showConfirmation(
      'Uninstall Dependencies',
      'This will remove yt-dlp, FFmpeg, ffprobe, and Deno.',
      'You will need to reinstall dependencies to use the plugin again.',
      async () => {
        try {
          const { filesRemoved } = await installer.uninstallManagedDependencies();
          if (filesRemoved > 0) {
            showStatus('Dependencies removed (' + filesRemoved + ' files) - reloading...', 'success');
            setTimeout(() => window.location.reload(), 1500);
          } else {
            showStatus('No dependency files found to remove', 'info');
          }
        } catch (e) {
          eagle.log.error('Failed to uninstall dependencies:', e);
          showStatus('Error removing dependencies - check console', 'error');
        }
      }
    );
  });

  safeAddListener('clearCompletedToggle', 'change', function() {
    settings.clearCompletedOnStartup = this.checked;
    saveSettings();
  });

  safeAddListener('botSyncFeatureToggle', 'change', function() {
    settings.botSyncFeatureEnabled = this.checked;
    if (!this.checked) {
      settings.botSyncEnabled = false;
      botSync.stopPolling();
      updateBotSyncButton(false);
      showStatus('Bot Sync tab hidden and polling disabled', 'info');
    } else {
      showStatus('Bot Sync tab enabled', 'success');
    }
    updateBotSyncFeatureVisibility();
    saveSettings();
  });

  safeAddListener('sponsorBlockToggle', 'change', function() {
    settings.sponsorBlock = this.checked;
    saveSettings();
  });

  safeAddListener('nsfwBlurToggle', 'change', function() {
    settings.nsfwBlur = this.checked;
    saveSettings();
    updateQueueUI();
    updateHistoryUI();
    // Load NSFW image detector on first enable
    if (this.checked && !nsfwDetector.isReady() && !nsfwDetector.isLoading()) {
      initNsfwDetector();
    } else if (this.checked) {
      scheduleNsfwScan(0);
    } else if (nsfwScanTimer) {
      clearTimeout(nsfwScanTimer);
      nsfwScanTimer = null;
    }
  });

  safeAddListener('subtitleToggle', 'change', function() {
    settings.downloadSubtitles = this.checked;
    saveSettings();
  });

  safeAddListener('proxyUrlInput', 'change', function() {
    settings.proxyUrl = this.value.trim();
    saveSettings();
  });


  safeAddListener('maxBitrateSlider', 'input', function() {
    const val = parseInt(this.value, 10);
    settings.maxBitrateMbps = val;
    const label = document.getElementById('bitrateValue');
    if (label) label.textContent = val === 0 ? t('No limit') : val + ' Mbps';
    saveSettings();
  });
}

function wireCookiesAndPlaylistSettingsListeners() {
  // Cookie method selector
  document.getElementById('cookieMethodSelect')?.addEventListener('change', function() {
    settings.cookieMethod = this.value;
    if (this.value === 'none') {
      settings.cookieBrowser = '';
    }
    saveSettings();
    updateCookieUIVisibility();
    if (this.value === 'none') showStatus('Cookie authentication disabled', 'info');
    else if (this.value === 'browser') showStatus('Select a browser below', 'info');
    else if (this.value === 'file') showStatus('Set cookie file path below', 'info');
  });

  // File picker (kept for file mode)
  document.getElementById('browseCookiesBtn')?.addEventListener('click', async () => {
    try {
      const input = document.getElementById('cookiesPathInput');
      const currentPath = input?.value || '';
      const result = await eagle.dialog.showOpenDialog({
        title: 'Select Cookies File (Netscape format)',
        defaultPath: currentPath || undefined,
        buttonLabel: 'Select',
        filters: [
          { name: 'Text Files', extensions: ['txt'] },
          { name: 'All Files', extensions: ['*'] }
        ],
        properties: ['openFile']
      });
      if (!result.canceled && result.filePaths && result.filePaths.length > 0) {
        const selectedPath = result.filePaths[0];
        const validation = validateCookiesFile(selectedPath);
        if (validation.valid) {
          settings.cookiesPath = selectedPath;
          if (input) input.value = selectedPath;
          saveSettings();
          showStatus('Cookies file set: ' + path.basename(selectedPath), 'success');
        } else {
          showStatus(validation.error, 'error');
        }
      }
    } catch (err) {
      eagle.log.error('Browse cookies error:', err);
      showStatus('Failed to open file dialog', 'error');
    }
  });

  document.getElementById('cookiesPathInput')?.addEventListener('change', function() {
    const trimmedPath = this.value.trim();
    if (!trimmedPath) {
      settings.cookiesPath = '';
      saveSettings();
      showStatus('Cookies path cleared', 'info');
      return;
    }
    if (fs.existsSync(trimmedPath)) {
      const validation = validateCookiesFile(trimmedPath);
      if (validation.valid) {
        settings.cookiesPath = trimmedPath;
        saveSettings();
        showStatus('Cookies file set: ' + path.basename(trimmedPath), 'success');
      } else {
        showStatus(validation.error, 'error');
      }
    } else {
      showStatus('File not found: ' + trimmedPath, 'error');
    }
  });

  // Cookie sites: + button toggles add-row, refresh re-scans, add-row commits new domain
  const addSiteBtn = document.getElementById('addCookieSiteBtn');
  const refreshSitesBtn = document.getElementById('refreshCookieSitesBtn');
  const cookieAddRow = document.getElementById('cookieAddRow');
  const cookieAddInput = document.getElementById('cookieAddInput');
  const cookieAddConfirm = document.getElementById('cookieAddConfirm');

  if (addSiteBtn && cookieAddRow && cookieAddInput) {
    addSiteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const visible = cookieAddRow.style.display !== 'none';
      cookieAddRow.style.display = visible ? 'none' : 'flex';
      if (!visible) { cookieAddInput.value = ''; setTimeout(() => cookieAddInput.focus(), 50); }
    });
  }

  if (refreshSitesBtn) {
    refreshSitesBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (settings.cookieBrowser) updateCookieSites(settings.cookieBrowser);
    });
  }

  const commitCookieSiteAdd = () => {
    const domain = cookieAddInput.value.trim().toLowerCase()
      .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    if (!domain || !domain.includes('.')) return;

    // Check if already tracked as built-in
    const isBuiltin = COOKIE_SITES.some(s => s.domains.some(d => domain.includes(d) || d.includes(domain)));
    if (isBuiltin) {
      updateCookieStatus('info', 'Already tracked — log in via your browser, then click ↻');
      cookieAddRow.style.display = 'none';
      cookieAddInput.value = '';
      openInConnectedBrowser('https://' + domain);
      return;
    }

    if ((settings.customCookieSites || []).includes(domain)) {
      updateCookieStatus('info', 'Already added — log in via your browser, then click ↻');
      cookieAddRow.style.display = 'none';
      cookieAddInput.value = '';
      return;
    }
    if (!settings.customCookieSites) settings.customCookieSites = [];
    settings.customCookieSites.push(domain);
    saveSettings();
    cookieAddRow.style.display = 'none';
    cookieAddInput.value = '';
    openInConnectedBrowser('https://' + domain);
    updateCookieStatus('info', 'Log in to ' + domain + ', then click ↻ to refresh');
    if (settings.cookieBrowser) updateCookieSites(settings.cookieBrowser);
  };

  if (cookieAddConfirm) cookieAddConfirm.addEventListener('click', commitCookieSiteAdd);
  if (cookieAddInput) {
    cookieAddInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commitCookieSiteAdd();
      if (e.key === 'Escape') { cookieAddRow.style.display = 'none'; cookieAddInput.value = ''; }
    });
  }

  // Auto-refresh cookie sites when plugin window regains focus (user returns from browser)
  window.addEventListener('focus', () => {
    if (settings.cookieMethod === 'browser' && settings.cookieBrowser) {
      updateCookieSites(settings.cookieBrowser);
    }
  });

}

function wirePlaylistModalListeners() {
  document.getElementById('playlistCancelBtn')?.addEventListener('click', () => {
    hidePlaylistModal();
    showStatus('Cancelled', 'info');
  });

  document.getElementById('playlistFirstBtn')?.addEventListener('click', async () => {
    if (!pendingPlaylistData) return;

    const firstItem = pendingPlaylistData.info.items[0];
    const originalUrl = pendingPlaylistData.url;
    hidePlaylistModal();

    if (!firstItem) return;

    let videoUrl = firstItem.url;
    if (!videoUrl || videoUrl === originalUrl) {
      try {
        const urlObj = new URL(originalUrl);
        urlObj.searchParams.delete('list');
        urlObj.searchParams.delete('index');
        videoUrl = urlObj.toString();
      } catch {
        videoUrl = originalUrl;
      }
    }

    const tags = document.getElementById('tags').value.trim();
    const tagArray = tags ? tags.split(',').map(t => t.trim()).filter(Boolean) : [];
    const folderIds = selectedFolder ? [selectedFolder] : [];

    addToQueue(videoUrl, firstItem.title, folderIds, tagArray, '', '', '');
    clearFormAfterSubmit();
  });

  document.getElementById('playlistAllBtn')?.addEventListener('click', async () => {
    if (!pendingPlaylistData) return;

    const items = pendingPlaylistData.info.items;
    hidePlaylistModal();
    showStatus(t('Adding {count} videos to queue...', { count: items.length }), 'info');

    const tags = document.getElementById('tags').value.trim();
    const tagArray = tags ? tags.split(',').map(t => t.trim()).filter(Boolean) : [];
    const folderIds = selectedFolder ? [selectedFolder] : [];

    let addedCount = 0;
    for (const item of items) {
      const videoUrl = item.url || `https://www.youtube.com/watch?v=${item.id}`;
      if (!isDuplicateUrl(videoUrl)) {
        addToQueue(videoUrl, item.title, folderIds, [...tagArray], '', '', '');
        addedCount++;
      }
    }

    clearFormAfterSubmit();
    showStatus(t('Added {count} videos to queue', { count: addedCount }), 'success');
  });

  document.getElementById('togglePreviewBtn')?.addEventListener('click', () => {
    const list = document.getElementById('playlistPreviewList');
    const btn = document.getElementById('togglePreviewBtn');
    if (!list || !btn) return;

    if (list.classList.contains('show')) {
      list.classList.remove('show');
      btn.textContent = t('Show');
    } else {
      list.classList.add('show');
      btn.textContent = t('Hide');
    }
  });

  document.getElementById('playlistModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'playlistModal') hidePlaylistModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const modal = document.getElementById('playlistModal');
    if (modal && modal.classList.contains('show')) {
      hidePlaylistModal();
    }
  });
}

function wireInputAndFormatListeners(safeAddListener) {
  safeAddListener('moreOptionsToggle', 'click', function() {
    const expanded = !this.classList.contains('expanded');
    this.classList.toggle('expanded', expanded);
    this.setAttribute('aria-expanded', expanded ? 'true' : 'false');

    const moreOptions = document.getElementById('moreOptions');
    if (moreOptions) {
      moreOptions.classList.toggle('show', expanded);
      moreOptions.hidden = !expanded;
    }

    settings.expandOptions = expanded;
    saveSettings();
  });

  safeAddListener('pasteBtn', 'click', async () => {
    try {
      const clipboardText = await eagle.clipboard.readText();
      eagle.log.info('Paste button clicked, clipboard: ' + (clipboardText ? 'has content' : 'empty'));

      if (clipboardText && isValidUrl(clipboardText.trim())) {
        const url = clipboardText.trim();
        document.getElementById('videoUrl').value = url;
        validateUrl(url);
        fetchThumbnailPreview(url);
        showStatus('URL pasted', 'success');
      } else {
        showStatus('No valid URL in clipboard', 'error');
      }
    } catch (e) {
      showStatus('Failed to read clipboard', 'error');
      eagle.log.error('Paste button error: ' + (e?.message || String(e)));
    }
  });

  const videoUrlInput = document.getElementById('videoUrl');
  if (videoUrlInput) {
    videoUrlInput.addEventListener('input', (e) => {
      validateUrl(e.target.value);
      hideDuplicateWarning();
    });

    let previewTimeout = null;
    const handleUrlChange = (e) => {
      const url = e.target.value.trim();
      if (e.type === 'input') {
        clearTimeout(previewTimeout);
        previewTimeout = setTimeout(() => {
          if (isValidUrl(url)) fetchThumbnailPreview(url);
        }, 500);
      } else if (isValidUrl(url)) {
        fetchThumbnailPreview(url);
      }
    };

    videoUrlInput.addEventListener('change', handleUrlChange);
    videoUrlInput.addEventListener('input', handleUrlChange);
    videoUrlInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('downloadForm')?.dispatchEvent(new Event('submit'));
      }
    });
  }

  function saveFolderPreset() {
    if (!selectedFolder) return;
    if (!settings.folderPresets) settings.folderPresets = {};
    settings.folderPresets[selectedFolder] = { quality: selectedQuality, format: selectedFormat };
    // Keep presets lean — max 50 folders
    const keys = Object.keys(settings.folderPresets);
    if (keys.length > 50) delete settings.folderPresets[keys[0]];
  }

  document.querySelectorAll('.format-option').forEach(option => {
    option.addEventListener('click', function() {
      document.querySelectorAll('.format-option').forEach(o => o.classList.remove('active'));
      this.classList.add('active');
      selectedFormat = this.dataset.format;
      settings.lastFormat = selectedFormat;
      saveFolderPreset();
      saveSettings();
      syncAutoFormatButtons();
      document.getElementById('qualitySelector')?.classList.toggle('hidden', selectedFormat === 'mp3');
    });
  });

  document.querySelectorAll('.auto-format-btn').forEach(btn => {
    btn.addEventListener('click', function() {
      document.querySelectorAll('.auto-format-btn').forEach(b => b.classList.remove('active'));
      this.classList.add('active');
      selectedFormat = this.dataset.format;
      settings.lastFormat = selectedFormat;
      saveFolderPreset();
      saveSettings();
      syncMainFormatButtons();
    });
  });

  safeAddListener('qualitySelect', 'change', function() {
    selectedQuality = this.value;
    settings.lastQuality = selectedQuality;
    saveFolderPreset();
    saveSettings();
  });
}

function wireFolderAndGlobalListeners(safeAddListener) {
  const folderDisplayEl = document.getElementById('folderDisplay');
  const folderDropdownEl = document.getElementById('folderDropdown');
  const folderSearchEl = document.getElementById('folderSearch');

  if (folderDisplayEl && folderDropdownEl) {
    folderDisplayEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      folderDropdownEl.classList.toggle('show');
      if (folderDropdownEl.classList.contains('show') && folderSearchEl) {
        setTimeout(() => folderSearchEl.focus(), 50);
      }
    });
  }

  const folderDisplayContainer = document.querySelector('.folder-display');
  if (folderDisplayContainer && folderDropdownEl) {
    folderDisplayContainer.addEventListener('click', (e) => {
      if (e.target.id === 'clearFolder') return;
      e.preventDefault();
      e.stopPropagation();
      folderDropdownEl.classList.add('show');
      if (folderSearchEl) setTimeout(() => folderSearchEl.focus(), 50);
    });
  }

  if (folderSearchEl) {
    folderSearchEl.addEventListener('input', (e) => {
      renderFilteredFolders(e.target.value);
    });

    folderSearchEl.addEventListener('click', (e) => e.stopPropagation());

    folderSearchEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (folderDropdownEl) folderDropdownEl.classList.remove('show');
      folderSearchEl.value = '';
      renderFilteredFolders('');
    });
  }

  safeAddListener('clearFolder', 'click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    selectFolder('', '');
    document.getElementById('folderDropdown')?.classList.remove('show');
    const search = document.getElementById('folderSearch');
    if (search) {
      search.value = '';
      renderFilteredFolders('');
    }
  });

  safeAddListener('tags', 'change', updateOptionsHint);

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.folder-selector')) {
      const dropdown = document.getElementById('folderDropdown');
      if (dropdown) dropdown.classList.remove('show');
      const searchEl = document.getElementById('folderSearch');
      if (searchEl && searchEl.value) {
        searchEl.value = '';
        renderFilteredFolders('');
      }
    }
    const insidePanel = e.target.closest('.settings-panel, .history-panel');
    const insideModal = e.target.closest([
      '.modal-overlay',
      '.legal-modal-overlay',
      '.confirmation-modal-overlay',
      '.install-modal-overlay',
      '.help-modal-overlay',
      '.stats-modal-overlay',
      '.history-modal-overlay'
    ].join(', '));
    const panelTrigger = e.target.closest('.settings-btn, .history-btn');
    const scrimClick = e.target.id === 'panelScrim';
    if (!insidePanel && !insideModal && !panelTrigger && !scrimClick) {
      closeAllPanels();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const playlistModalOpen = document.getElementById('playlistModal')?.classList.contains('show');
    if (playlistModalOpen) return;
    if (document.body.classList.contains('panel-open')) {
      closeAllPanels();
      e.preventDefault();
    }
  });

  safeAddListener('ytDlpLink', 'click', (e) => {
    e.preventDefault();
    eagle.shell.openExternal('https://github.com/yt-dlp/yt-dlp#installation');
  });

  safeAddListener('autoInstallBtn', 'click', async () => {
    const missing = await installer.checkDependencies();
    if (missing.ytdlp || missing.ffmpeg) {
      installer.showInstallModal(missing);
    } else {
      showStatus('Dependencies already installed!', 'success');
      document.getElementById('ytDlpWarning')?.classList.remove('show');
    }
  });

  safeAddListener('downloadForm', 'submit', handleSubmit);
  safeAddListener('clearCompletedBtn', 'click', clearCompleted);
  safeAddListener('smartSortHistoryBtn', 'click', openSmartSortHistory);
  safeAddListener('smartSortHistoryCloseBtn', 'click', closeSmartSortHistory);
  safeAddListener('reencodeBtn', 'click', showReencodeModal);
  safeAddListener('reencodeCancelBtn', 'click', hideReencodeModal);
  safeAddListener('reencodeStartBtn', 'click', startReencode);
  safeAddListener('reencodeSelectAllBtn', 'click', toggleReencodeSelectAll);
  safeAddListener('reencodeScanBtn', 'click', scanLibraryForReencode);

  // Close reencode modal on overlay click
  const reencodeModal = document.getElementById('reencodeModal');
  if (reencodeModal) {
    reencodeModal.addEventListener('click', (e) => {
      if (e.target.id === 'reencodeModal') hideReencodeModal();
    });
  }

  const smartSortHistoryModal = document.getElementById('smartSortHistoryModal');
  if (smartSortHistoryModal) {
    smartSortHistoryModal.addEventListener('click', (e) => {
      if (e.target === smartSortHistoryModal) closeSmartSortHistory();
    });
  }
  document.querySelectorAll('.smart-sort-range-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      smartSortHistoryRange = btn.dataset.range || 'month';
      renderSmartSortHistory();
    });
  });
}

function isValidUrl(string) {
  if (!string) return false;
  try {
    const url = new URL(string);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function validateUrl(url) {
  const validation = document.getElementById('urlValidation');
  const submitBtn = document.getElementById('downloadBtn');
  const urlInput = document.getElementById('videoUrl');

  const setSubmitEnabled = (enabled) => {
    if (submitBtn) submitBtn.disabled = !enabled;
  };

  if (!url || url.length === 0) {
    validation.className = 'url-validation';
    validation.innerHTML = '';
    if (urlInput) urlInput.removeAttribute('aria-invalid');
    setSubmitEnabled(false);
    return false;
  }

  if (isValidUrl(url)) {
    validation.className = 'url-validation valid';
    validation.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>';
    if (urlInput) urlInput.setAttribute('aria-invalid', 'false');
    setSubmitEnabled(true);
    return true;
  } else {
    validation.className = 'url-validation invalid';
    validation.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    if (urlInput) urlInput.setAttribute('aria-invalid', 'true');
    setSubmitEnabled(false);
    return false;
  }
}

function normalizeUrlForQueue(url) {
  try {
    const urlObj = new URL(url);
    ['t', 'feature', 'start_radio', 'si'].forEach(p => urlObj.searchParams.delete(p));
    // Keep 'list' param for playlist detection but remove for queue dedup
    return urlObj.toString();
  } catch {
    return url;
  }
}

function isDuplicateUrl(url) {
  const normalized = normalizeUrlForQueue(url);
  return state.downloadQueue.some(item => {
    return normalizeUrlForQueue(item.url) === normalized &&
           ['pending', 'downloading'].includes(item.status);
  });
}

// ============ PLAYLIST DETECTION ============

// Quick check if URL might be a playlist (before expensive yt-dlp call)
function isPlaylistUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();

    // YouTube playlist indicators
    if (host.includes('youtube.com') || host.includes('youtu.be')) {
      if (parsed.searchParams.has('list')) return true;
      if (parsed.pathname.includes('/playlist')) return true;
    }

    // Vimeo showcase/album
    if (host.includes('vimeo.com')) {
      if (parsed.pathname.includes('/showcase/')) return true;
      if (parsed.pathname.includes('/album/')) return true;
    }

    // Soundcloud sets
    if (host.includes('soundcloud.com')) {
      if (parsed.pathname.includes('/sets/')) return true;
    }

    return false;
  } catch {
    return false;
  }
}

// Validate cookies file - basic checks only, yt-dlp will validate format
function validateCookiesFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return { valid: false, error: 'File not found' };
    }

    const stats = fs.statSync(filePath);

    // Check file size
    if (stats.size === 0) {
      return { valid: false, error: 'File is empty' };
    }

    if (stats.size > 50 * 1024 * 1024) { // 50MB max
      return { valid: false, error: 'File too large' };
    }

    // Accept .txt or no extension (some tools export without extension)
    const ext = path.extname(filePath).toLowerCase();
    if (ext && ext !== '.txt') {
      return { valid: false, error: 'Should be a .txt file' };
    }

    return { valid: true };
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

// ============ BROWSER COOKIE DETECTION ============

const BROWSER_DEFINITIONS = [
  { id: 'chrome', name: 'Chrome', paths: [
    path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  ]},
  { id: 'edge', name: 'Edge', paths: [
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ]},
  { id: 'firefox', name: 'Firefox', paths: [
    path.join(process.env.PROGRAMFILES || '', 'Mozilla Firefox', 'firefox.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Mozilla Firefox', 'firefox.exe')
  ]},
  { id: 'brave', name: 'Brave', paths: [
    path.join(process.env.PROGRAMFILES || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
  ]},
  { id: 'opera', name: 'Opera', paths: [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Opera', 'opera.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Opera GX', 'opera.exe'),
    path.join(process.env.APPDATA || '', 'Opera Software', 'Opera Stable', 'opera.exe'),
    path.join(process.env.APPDATA || '', 'Opera Software', 'Opera GX Stable', 'opera.exe')
  ]},
  { id: 'vivaldi', name: 'Vivaldi', paths: [
    path.join(process.env.LOCALAPPDATA || '', 'Vivaldi', 'Application', 'vivaldi.exe')
  ]}
];

function detectInstalledBrowsers() {
  return BROWSER_DEFINITIONS.filter(browser =>
    browser.paths.some(p => { try { return fs.existsSync(p); } catch { return false; } })
  );
}

// Sites that commonly need cookie auth for downloading
// authCookies: session/auth cookie names that indicate an active login
const COOKIE_SITES = [
  { domains: ['youtube.com'], name: 'YouTube', authCookies: ['SAPISID', 'SSID', '__Secure-1PSID'] },
  { domains: ['instagram.com'], name: 'Instagram', authCookies: ['sessionid', 'ds_user_id'] },
  { domains: ['twitter.com', 'x.com'], name: 'Twitter', authCookies: ['auth_token', 'ct0'] },
  { domains: ['facebook.com'], name: 'Facebook', authCookies: ['c_user', 'xs'] },
  { domains: ['tiktok.com'], name: 'TikTok', authCookies: ['sessionid_ss', 'sid_tt'] },
  { domains: ['reddit.com'], name: 'Reddit', authCookies: ['reddit_session', 'token_v2'] },
  { domains: ['twitch.tv'], name: 'Twitch', authCookies: ['auth-token'] },
  { domains: ['patreon.com'], name: 'Patreon', authCookies: ['session_id'] },
  { domains: ['crunchyroll.com'], name: 'Crunchyroll', authCookies: ['etp_rt'] },
  { domains: ['nicovideo.jp'], name: 'Niconico', authCookies: ['user_session'] },
  { domains: ['bilibili.com'], name: 'Bilibili', authCookies: ['SESSDATA', 'DedeUserID'] },
  { domains: ['pinterest.com'], name: 'Pinterest', authCookies: ['_pinterest_sess'] },
];

function getBrowserCookieDbPath(browserId) {
  const chromiumPaths = (profileDir) => [
    path.join(profileDir, 'Default', 'Network', 'Cookies'),
    path.join(profileDir, 'Network', 'Cookies'),
    path.join(profileDir, 'Cookies')
  ];

  const candidates = {
    chrome: chromiumPaths(path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data', 'Default')),
    edge: chromiumPaths(path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data', 'Default')),
    opera: [
      ...chromiumPaths(path.join(process.env.APPDATA || '', 'Opera Software', 'Opera GX Stable')),
      ...chromiumPaths(path.join(process.env.APPDATA || '', 'Opera Software', 'Opera Stable')),
      ...chromiumPaths(path.join(process.env.LOCALAPPDATA || '', 'Opera Software', 'Opera GX Stable')),
      ...chromiumPaths(path.join(process.env.LOCALAPPDATA || '', 'Opera Software', 'Opera Stable'))
    ],
    brave: chromiumPaths(path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default')),
    vivaldi: chromiumPaths(path.join(process.env.LOCALAPPDATA || '', 'Vivaldi', 'User Data', 'Default')),
  };

  // Firefox uses a profile directory with random prefix
  if (browserId === 'firefox') {
    try {
      const profilesDir = path.join(process.env.APPDATA || '', 'Mozilla', 'Firefox', 'Profiles');
      const profiles = fs.readdirSync(profilesDir);
      const defaultProfile = profiles.find(p => p.endsWith('.default-release')) || profiles.find(p => p.endsWith('.default'));
      if (defaultProfile) {
        const cookiePath = path.join(profilesDir, defaultProfile, 'cookies.sqlite');
        if (fs.existsSync(cookiePath)) return cookiePath;
      }
    } catch {}
    return null;
  }

  const paths = candidates[browserId] || [];
  return paths.find(p => { try { return fs.existsSync(p); } catch { return false; } }) || null;
}

function detectLoggedInSites(browserId) {
  try {
    const dbPath = getBrowserCookieDbPath(browserId);
    if (!dbPath) return { builtin: [], custom: [] };

    // Copy to temp to avoid browser lock issues
    const tempCopy = path.join(os.tmpdir(), `eagle_cookie_scan_${Date.now()}.db`);
    fs.copyFileSync(dbPath, tempCopy);
    const buffer = fs.readFileSync(tempCopy);
    try { fs.unlinkSync(tempCopy); } catch {}

    // Built-in sites: domain AND auth cookie must both exist
    const builtin = COOKIE_SITES.filter(site =>
      site.domains.some(d => buffer.includes(Buffer.from(d))) &&
      site.authCookies.some(c => buffer.includes(Buffer.from(c)))
    );

    // Custom sites: domain presence only (we don't know their auth cookie names)
    const custom = (settings.customCookieSites || []).filter(domain =>
      buffer.includes(Buffer.from(domain))
    );

    return { builtin, custom };
  } catch (err) {
    eagle.log.warn('Cookie site detection failed: ' + err.message);
    return { builtin: [], custom: [] };
  }
}

function updateCookieSites(browserId) {
  const container = document.getElementById('cookieSites');
  const row = document.getElementById('cookieSitesRow');
  if (!container || !row) return;

  const { builtin, custom } = detectLoggedInSites(browserId);
  const loggedInNames = new Set(builtin.map(s => s.name));
  const customHasCookies = new Set(custom);
  const customSites = settings.customCookieSites || [];

  // Only show sites the user is actually logged into
  let html = COOKIE_SITES
    .filter(site => loggedInNames.has(site.name))
    .map(site => `<span class="cookie-site logged-in">${site.name}</span>`)
    .join('');

  // Custom sites: show logged-in ones as green, others as dimmed (user explicitly added them)
  html += customSites.map(domain => {
    const name = domain.replace(/^www\./, '').split('.')[0];
    const displayName = name.charAt(0).toUpperCase() + name.slice(1);
    const hasSession = customHasCookies.has(domain);
    return `<span class="cookie-site custom${hasSession ? ' logged-in' : ''}" data-domain="${domain}">${displayName} <span class="cookie-site-remove">&times;</span></span>`;
  }).join('');

  container.innerHTML = html;
  row.style.display = 'flex';

  // Wire remove buttons
  container.querySelectorAll('.cookie-site-remove').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const domain = btn.parentElement.dataset.domain;
      settings.customCookieSites = (settings.customCookieSites || []).filter(d => d !== domain);
      saveSettings();
      updateCookieSites(browserId);
    });
  });
}

function openInConnectedBrowser(url) {
  const browserId = settings.cookieBrowser;
  if (!browserId) return;

  const browser = BROWSER_DEFINITIONS.find(b => b.id === browserId);
  if (!browser) return;

  const exePath = browser.paths.find(p => { try { return fs.existsSync(p); } catch { return false; } });
  if (exePath) {
    spawn(exePath, [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

function testBrowserCookies(browserId) {
  return new Promise((resolve) => {
    if (!state.ytDlpPath) return resolve({ success: false, error: 'yt-dlp not installed' });

    const args = [
      '--cookies-from-browser', resolveBrowserCookieArg(browserId),
      '--dump-single-json',
      '--skip-download',
      '--no-warnings',
      '--no-colors',
      'https://www.youtube.com/watch?v=jNQXAC9IVRw'
    ];
    addYtDlpJsRuntimeArgs(args);

    const proc = spawn(state.ytDlpPath, args, { windowsHide: true, env: buildYtDlpSpawnEnv() });
    const procKey = `cookie-test-${Date.now()}`;
    state.activeProcesses.set(procKey, proc);

    const timeout = setTimeout(() => {
      state.activeProcesses.delete(procKey);
      try { proc.kill(); } catch {}
      resolve({ success: false, error: 'Test timed out — try closing the browser first' });
    }, 20000);

    let stderr = '';
    proc.stderr.on('data', (data) => { stderr += data.toString(); });

    proc.on('close', (code) => {
      clearTimeout(timeout);
      state.activeProcesses.delete(procKey);
      if (code === 0) return resolve({ success: true });
      eagle.log.warn(`Cookie test failed for ${browserId} (code ${code}): ${stderr.trim()}`);
      const lower = stderr.toLowerCase();
      let error = 'Cookie extraction failed';
      if (lower.includes('dpapi') || lower.includes('app-bound')) {
        error = 'Chrome blocks cookie access on Windows — use a different browser';
      } else if (lower.includes('could not find') || lower.includes('no cookies') || lower.includes('browser not found')) {
        error = 'No cookies found — log into sites in this browser first';
      } else if (lower.includes('permission') || lower.includes('locked') || lower.includes('in use') || lower.includes('could not copy')) {
        error = 'Close the browser first, then try again';
      } else if (lower.includes('--cookies-from-browser')) {
        error = 'Update yt-dlp first (Settings > Maintenance)';
      }
      resolve({ success: false, error });
    });

    proc.on('error', () => {
      clearTimeout(timeout);
      state.activeProcesses.delete(procKey);
      resolve({ success: false, error: 'yt-dlp not found' });
    });
  });
}

// ============ COOKIE UI VISIBILITY ============

function updateCookieUIVisibility() {
  const browserSetting = document.getElementById('cookieBrowserSetting');
  const pathSetting = document.getElementById('cookiePathSetting');
  const sitesRow = document.getElementById('cookieSitesRow');
  const addRow = document.getElementById('cookieAddRow');
  if (browserSetting) browserSetting.style.display = settings.cookieMethod === 'browser' ? 'flex' : 'none';
  if (pathSetting) pathSetting.style.display = settings.cookieMethod === 'file' ? 'flex' : 'none';
  if (sitesRow && settings.cookieMethod !== 'browser') { sitesRow.style.display = 'none'; }
  if (addRow && settings.cookieMethod !== 'browser') { addRow.style.display = 'none'; }
  if (settings.cookieMethod === 'browser') populateBrowserPicker();
}

function populateBrowserPicker() {
  const picker = document.getElementById('browserPicker');
  if (!picker) return;

  const browsers = detectInstalledBrowsers();
  const hint = document.getElementById('cookieBrowserHint');

  if (browsers.length === 0) {
    picker.innerHTML = '<div class="cookie-status error" style="display:block">No supported browsers detected</div>';
    if (hint) hint.textContent = '';
    return;
  }

  if (hint) hint.textContent = browsers.length + ' browser' + (browsers.length > 1 ? 's' : '') + ' detected';

  picker.innerHTML = browsers.map(b => `
    <button type="button" class="browser-btn${settings.cookieBrowser === b.id ? ' active' : ''}"
            data-browser="${b.id}">${b.name}</button>
  `).join('');

  // Show status and sites for already-connected browser
  if (settings.cookieBrowser && browsers.some(b => b.id === settings.cookieBrowser)) {
    const savedBrowser = browsers.find(b => b.id === settings.cookieBrowser);
    updateCookieStatus('success', savedBrowser.name + ' cookies connected');
    updateCookieSites(settings.cookieBrowser);
  }

  picker.querySelectorAll('.browser-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const browserId = btn.dataset.browser;
      picker.querySelectorAll('.browser-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('testing');
      updateCookieStatus('testing', 'Testing ' + btn.textContent.trim() + ' cookies...');

      const result = await testBrowserCookies(browserId);
      btn.classList.remove('testing');

      if (result.success) {
        btn.classList.add('active');
        settings.cookieBrowser = browserId;
        saveSettings();
        updateCookieStatus('success', btn.textContent.trim() + ' cookies connected');
        updateCookieSites(browserId);
        showStatus('Cookie authentication active', 'success');
      } else {
        updateCookieStatus('error', result.error);
        document.getElementById('cookieSitesRow').style.display = 'none';
      }
    });
  });
}

function updateCookieStatus(type, message) {
  const status = document.getElementById('cookieStatus');
  if (!status) return;
  status.className = 'cookie-status ' + type;
  status.textContent = message;
}

// Check playlist info using yt-dlp --flat-playlist
async function checkPlaylistInfo(url) {
  return new Promise((resolve) => {
    if (!state.ytDlpPath) {
      resolve({ isPlaylist: false, count: 1, items: [] });
      return;
    }

    // Build args array
    const args = ['--flat-playlist', '--dump-json', '--no-warnings', '--ignore-errors', '--encoding', 'utf-8', '--no-colors'];

    // Add cookies if enabled
    addCookieArgs(args);

    addYtDlpJsRuntimeArgs(args);

    args.push(url);

    let output = '';
    let errorOutput = '';

    const proc = spawn(state.ytDlpPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildYtDlpSpawnEnv()
    });

    const procKey = `playlist-${Date.now()}`;
    state.activeProcesses.set(procKey, proc);

    // Timeout after 30 seconds
    const timeout = setTimeout(() => {
      state.activeProcesses.delete(procKey);
      killProcess(proc);
      resolve({ isPlaylist: false, count: 1, items: [] });
    }, 30000);

    proc.stdout.on('data', (data) => {
      output += data.toString('utf8');
    });

    proc.stderr.on('data', (data) => {
      errorOutput += data.toString('utf8');
    });

    proc.on('close', (code) => {
      clearTimeout(timeout);
      state.activeProcesses.delete(procKey);

      try {
        // Each video in playlist outputs one JSON line
        const lines = output.trim().split('\n').filter(line => line.trim());
        const items = [];

        for (const line of lines) {
          try {
            const json = JSON.parse(line);
            items.push({
              id: json.id,
              title: json.title || json.id,
              url: json.url || json.webpage_url || `https://www.youtube.com/watch?v=${json.id}`,
              duration: json.duration
            });
          } catch (e) {
            // Skip non-JSON lines
          }
        }

        const isPlaylist = items.length > 1;

        resolve({
          isPlaylist,
          count: items.length,
          items: items
        });
      } catch (err) {
        resolve({ isPlaylist: false, count: 1, items: [] });
      }
    });

    proc.on('error', () => {
      clearTimeout(timeout);
      resolve({ isPlaylist: false, count: 1, items: [] });
    });
  });
}

// Show playlist confirmation modal
function showPlaylistModal(playlistInfo, originalUrl) {
  pendingPlaylistData = { info: playlistInfo, url: originalUrl };

  const modal = document.getElementById('playlistModal');
  const countEl = document.getElementById('playlistCount');
  const previewList = document.getElementById('playlistPreviewList');

  if (!modal || !countEl || !previewList) {
    // eagle.log.error('Playlist modal elements not found');
    return;
  }

  registerModalOpen('playlist');

  // Update count
  countEl.textContent = playlistInfo.count;

  // Populate preview list (first 20 items max)
  previewList.innerHTML = '';
  const itemsToShow = playlistInfo.items.slice(0, 20);
  itemsToShow.forEach((item, index) => {
    const div = document.createElement('div');
    div.className = 'playlist-preview-item';
    div.innerHTML = `<span class="item-index">${index + 1}.</span> ${escapeHtml(item.title || item.id)}`;
    previewList.appendChild(div);
  });

  if (playlistInfo.items.length > 20) {
    const more = document.createElement('div');
    more.className = 'playlist-preview-item';
    more.style.color = '#666';
    more.textContent = t('... and {count} more', { count: playlistInfo.items.length - 20 });
    previewList.appendChild(more);
  }

  // Reset preview state
  previewList.classList.remove('show');
  const toggleBtn = document.getElementById('togglePreviewBtn');
  if (toggleBtn) toggleBtn.textContent = t('Show');

  // Show modal
  modal.classList.add('show');
  updateIndicator('Playlist detected', 'info');
}

// Hide playlist modal
function hidePlaylistModal() {
  const modal = document.getElementById('playlistModal');
  if (modal) modal.classList.remove('show');
  registerModalClose('playlist');
  pendingPlaylistData = null;
  updateIndicator('Ready', 'success');
}

async function handleSubmit(e) {
  e.preventDefault();

  const videoUrl = document.getElementById('videoUrl').value.trim();
  let videoName = document.getElementById('videoName').value.trim();
  const hasCustomVideoName = !!videoName;
  const tagsInput = document.getElementById('tags').value.trim();
  const annotation = '';
  const thumbnailUrl = '';

  // Get thumbnail preview data if available
  const previewEl = document.getElementById('thumbnailPreview');
  let thumbnailPreview = previewEl?.dataset?.thumbnail || null;
  let previewTitle = previewEl?.dataset?.title || null;

  // If there's a pending preview fetch for this URL, wait for it
  if (!thumbnailPreview && state.pendingPreviews.has(videoUrl)) {
    try {
      await state.pendingPreviews.get(videoUrl);
      // Re-read the data after fetch completes
      thumbnailPreview = previewEl?.dataset?.thumbnail || null;
      previewTitle = previewEl?.dataset?.title || null;
    } catch (e) {
      // Preview failed, continue without it
    }
  }

  // Use preview title if no custom name provided
  if (!videoName && previewTitle) {
    videoName = previewTitle;
  }

  if (!videoUrl) {
    showStatus('Please enter a URL', 'error');
    return;
  }

  if (!isValidUrl(videoUrl)) {
    showStatus('Invalid URL', 'error');
    return;
  }

  if (isDuplicateUrl(videoUrl)) {
    showStatus('Already in queue', 'error');
    return;
  }

  // Immediate feedback — disable button and show processing state
  const submitBtn = document.getElementById('downloadBtn');
  if (submitBtn) submitBtn.disabled = true;
  showStatus('Processing...', 'info');

  try {

  // Check if URL might be a playlist
  if (isPlaylistUrl(videoUrl)) {
    showStatus('Checking playlist...', 'info');
    updateIndicator('Checking...', 'info');

    const playlistInfo = await checkPlaylistInfo(videoUrl);

    if (playlistInfo.isPlaylist && playlistInfo.count > 1) {
      // Show confirmation modal — re-enable button before returning
      if (submitBtn) submitBtn.disabled = false;
      showPlaylistModal(playlistInfo, videoUrl);
      return;
    }
  }

  // Sanitize custom filename — strip filesystem-unsafe chars
  if (videoName) {
    videoName = videoName.replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();
  }

  // Not a playlist or single video - proceed normally
  // Tags: trim, dedup, limit per-tag length (50 chars), max 20 tags
  let tags = tagsInput ? tagsInput.split(',').map(t => t.trim().slice(0, 50)).filter(t => t) : [];
  const tagSet = new Set();
  tags = tags.filter(t => { const key = t.toLowerCase(); if (tagSet.has(key)) return false; tagSet.add(key); return true; });
  if (tags.length > 20) tags = tags.slice(0, 20);
  const folderIds = selectedFolder ? [selectedFolder] : [];

  // eagle.log.info('Submitting download with:');
  // eagle.log.info('- URL:', videoUrl);
  // eagle.log.info('- videoName:', videoName);
  // eagle.log.info('- previewTitle:', previewTitle);
  // eagle.log.info('- selectedFolder variable:', selectedFolder);
  // eagle.log.info('- folderIds array:', folderIds);
  // eagle.log.info('- tags:', tags);

  // Check for duplicates before queuing
  const duplicate = await checkDuplicate(videoUrl);
  if (duplicate && duplicate.exists) {
    const proceed = await showDuplicateConfirmation(duplicate);
    if (!proceed) {
      showStatus('Skipped duplicate', 'info');
      clearFormAfterSubmit();
      return;
    }
  }

  addToQueue(videoUrl, videoName, folderIds, tags, annotation, thumbnailUrl, thumbnailPreview, undefined, hasCustomVideoName);

  // Clear form and preview
  clearFormAfterSubmit();

  } finally {
    const currentUrl = document.getElementById('videoUrl')?.value?.trim() || '';
    validateUrl(currentUrl);
  }
}

// Clear form after submit
function clearFormAfterSubmit() {
  document.getElementById('videoUrl').value = '';
  document.getElementById('videoName').value = '';
  document.getElementById('videoName').placeholder = t('Leave empty to use video title');
  document.getElementById('thumbnailPreview').classList.remove('show');
  document.getElementById('thumbnailPreview').innerHTML = '';
  document.getElementById('thumbnailPreview').dataset.title = '';
  document.getElementById('thumbnailPreview').dataset.thumbnail = '';
  document.getElementById('thumbnailPreview').dataset.rawThumbnail = '';
  hideDuplicateWarning();
  validateUrl('');
}

function addToQueue(videoUrl, videoName, folderIds, tags, annotation, thumbnailUrl, thumbnailPreview, source, hasCustomName) {
  const maxQueue = source === 'bot-sync' ? 200 : 20;
  const pending = state.downloadQueue.filter(i => i.status === 'pending' || i.status === 'downloading').length;

  if (pending >= maxQueue) {
    showStatus(t('Queue full (max {count})', { count: maxQueue }), 'error');
    return;
  }

  // Use provided name, otherwise it will be fetched during download
  const initialName = videoName && videoName.length > 0 ? videoName : 'Fetching...';

  // eagle.log.info('addToQueue - videoName param:', videoName);
  // eagle.log.info('addToQueue - initialName:', initialName);

  const queuedAtMs = Date.now();
  const queueItem = {
    id: Date.now() + Math.random(),
    url: videoUrl,
    name: initialName,
    displayName: initialName,
    // A preview title is provisional metadata, not a user override. Let the
    // download metadata pass enrich it with the X account name and handle.
    autoName: typeof hasCustomName === 'boolean' ? !hasCustomName : !videoName,
    quality: selectedQuality,
    format: selectedFormat,
    folderIds,
    tags,
    annotation,
    thumbnailUrl,
    thumbnailPreview,
    status: 'pending',
    progress: 0,
    error: null,
    tempFiles: [],
    queuedAt: new Date(queuedAtMs).toISOString(),
    queuedAtMs,
    stallCount: 0,
    networkRetryCount: 0,
    rateLimitRetryCount: 0,
    downloadContext: engine.createDownloadContext()
  };

  state.downloadQueue.push(queueItem);
  saveQueue();
  updateQueueUI();
  scheduleQueuePump();
  showStatus('Added to queue', 'success');

  // Background info fetch for pending items — sets thumbnail + title before download starts
  const needsThumb = !queueItem.thumbnailPreview && !queueItem.thumbnailUrl;
  const needsTitle = queueItem.displayName === 'Fetching...' || queueItem.autoName;
  if (needsThumb || needsTitle) {
    fetchQueueItemThumbnail(queueItem);
  }
}

async function fetchQueueItemThumbnail(item, skipCookies = false) {
  if (!state.ytDlpPath) return;

  // yt-dlp: get thumbnail + rich title metadata in one call (handles auth, CDN, all sites)
  try {
    const args = [
      '--no-playlist', '--playlist-items', '1',
      '--dump-single-json',
      '--skip-download', '--encoding', 'utf-8', '--no-colors', '--no-warnings',
      '--user-agent', state.USER_AGENT,
      '--extractor-args', 'generic:impersonate', '--impersonate', 'chrome'
    ];
    if (!skipCookies) addCookieArgs(args);
    addYtDlpJsRuntimeArgs(args);
    args.push(item.url);

    const result = await new Promise((resolve, reject) => {
      const decoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let stdout = '';
      let stderr = '';
      const proc = spawn(state.ytDlpPath, args, { windowsHide: true, env: buildYtDlpSpawnEnv() });
      const procKey = `queuethumb-${item.id}`;
      processRegistry.registerQueueProcess(item, procKey, proc);
      const timeout = setTimeout(() => {
        processRegistry.unregisterQueueProcess(item, procKey);
        killProcess(proc);
        reject(new Error('Timeout'));
      }, 25000);
      proc.stdout.on('data', d => { stdout += decoder.write(d); });
      proc.stderr.on('data', d => { stderr += stderrDecoder.write(d); });
      proc.on('close', code => {
        clearTimeout(timeout);
        processRegistry.unregisterQueueProcess(item, procKey);
        stdout += decoder.end();
        stderr += stderrDecoder.end();
        if (item.status === 'cancelled' || !state.downloadQueue.includes(item)) return reject(new Error('cancelled'));
        if (code !== 0) {
          const stderrLines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
          return reject(new Error(stderrLines[stderrLines.length - 1] || 'yt-dlp metadata failed'));
        }
        const json = JSON.parse(stdout.trim());
        const thumbnails = Array.isArray(json.thumbnails) ? json.thumbnails.map(t => t && t.url).filter(Boolean) : [];
        resolve({
          thumbUrl: String(json.thumbnail || thumbnails[thumbnails.length - 1] || '').trim(),
          title: engine.selectBestVideoTitle(json),
          rawTitle: String(json.title || json.fulltitle || '').trim(),
          uploader: String(json.uploader || '').trim(),
          uploaderId: String(json.uploader_id || '').trim(),
          channel: String(json.channel || '').trim(),
          channelId: String(json.channel_id || '').trim(),
          extractorKey: String(json.extractor_key || json.extractor || '').trim(),
          webpageUrl: String(json.webpage_url || json.original_url || item.url || '').trim(),
          mediaExtension: String(json.ext || '').trim().toLowerCase()
        });
      });
      proc.on('error', err => { clearTimeout(timeout); processRegistry.unregisterQueueProcess(item, procKey); reject(err); });
    });

    let updated = false;
    if (item.status === 'cancelled' || !state.downloadQueue.includes(item)) return;

    // Set title if still placeholder
    if (result.title && result.title !== 'NA' && !engine.isGenericVideoTitle(result.title) && (item.displayName === 'Fetching...' || item.autoName)) {
      const filename = engine.formatAutoVideoName(result, item.url) || result.title;
      item.displayName = filename;
      item.name = filename;
      updated = true;
    }

    // Keep the original image URL for X photo posts. The local preview cache
    // alone cannot tell the download engine whether it is a photo or a video
    // poster, so only record it when yt-dlp explicitly reported an image type.
    if (/^(?:jpe?g|png|webp|gif|avif|bmp)$/.test(result.mediaExtension) && result.thumbUrl && engine.isDirectImageUrl(result.thumbUrl)) {
      item.imageUrl = result.thumbUrl;
      updated = true;
    }

    // Set thumbnail
    if (!item.thumbnailPreview && result.thumbUrl && result.thumbUrl.startsWith('http')) {
      const localPath = await proxyThumbnail(result.thumbUrl, item.url);
      if (item.status === 'cancelled' || !state.downloadQueue.includes(item)) return;
      if (localPath && fs.existsSync(localPath)) {
        item.thumbnailPreview = localPath;
        updated = true;
      }
    }

    if (updated) {
      updateQueueUI();
      saveQueue();
    }
  } catch (error) {
    if (!skipCookies && shouldRetryMetadataWithoutCookies(error)) {
      eagle.log.warn('Queue metadata cookie extraction failed; retrying public metadata without cookies');
      return fetchQueueItemThumbnail(item, true);
    }
    try {
      if (item.status === 'cancelled' || !state.downloadQueue.includes(item)) return;
      const fallback = await fetchOEmbedPreviewMetadata(item.url);
      let updated = false;
      if (fallback && fallback.title && fallback.title !== 'Unknown' && !engine.isGenericVideoTitle(fallback.title)
          && (item.displayName === 'Fetching...' || item.autoName)) {
        item.displayName = fallback.title;
        item.name = fallback.title;
        updated = true;
      }
      if (fallback && fallback.thumbnail && !item.thumbnailPreview) {
        let localPath = '';
        if (fallback.thumbnail.startsWith('http')) {
          try { localPath = await proxyThumbnail(fallback.thumbnail, item.url) || ''; } catch {}
        }
        if (item.status === 'cancelled' || !state.downloadQueue.includes(item)) return;
        item.thumbnailPreview = localPath || fallback.thumbnail;
        updated = true;
      }
      if (updated) {
        updateQueueUI();
        saveQueue();
        return;
      }
    } catch {}
  }

  // HTML scrape fallback — for sites yt-dlp can't extract (these use the direct/page-scrape download path)
  if (!item.thumbnailPreview) {
    try {
      if (item.status === 'cancelled' || !state.downloadQueue.includes(item)) return;
      const html = await engine.fetchPageHtml(item.url);
      if (item.status === 'cancelled' || !state.downloadQueue.includes(item)) return;
      const thumbUrl = extractThumbnailFromHtml(html);
      if (thumbUrl && thumbUrl.startsWith('http')) {
        const localPath = await proxyThumbnail(thumbUrl, item.url);
        if (item.status === 'cancelled' || !state.downloadQueue.includes(item)) return;
        if (localPath && fs.existsSync(localPath)) {
          item.thumbnailPreview = localPath;
          updateQueueUI();
          saveQueue();
        }
      }
    } catch {}
  }
}

let queuePumpTimer = null;
const runningDownloads = new WeakMap();

function hasReadyPendingDownload() {
  const now = Date.now();
  return state.downloadQueue.some(item => item.status === 'pending' && (!item.retryAfterMs || item.retryAfterMs <= now));
}

function getNextPendingRetryDelayMs() {
  const now = Date.now();
  const retryTimes = state.downloadQueue
    .filter(item => item.status === 'pending' && item.retryAfterMs && item.retryAfterMs > now)
    .map(item => item.retryAfterMs);
  if (retryTimes.length === 0) return null;
  return Math.max(0, Math.min(...retryTimes) - now);
}

function scheduleQueuePump(delay = 0) {
  if (queuePumpTimer) clearTimeout(queuePumpTimer);
  queuePumpTimer = setTimeout(() => {
    queuePumpTimer = null;
    pumpQueue();
  }, delay);
}

function isYouTubeQueueUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    return host === 'youtube.com'
      || host === 'youtu.be'
      || host === 'music.youtube.com'
      || host.endsWith('.youtube.com');
  } catch {
    return false;
  }
}

function isYouTubeLoginErrorText(text) {
  const lower = String(text || '').toLowerCase();
  return lower.includes('youtube cookies expired')
    || lower.includes('youtube bot check requires cookies')
    || lower.includes('youtube rejected the configured cookies')
    || lower.includes('youtube rejected')
    || lower.includes('youtube needs login')
    || (lower.includes('youtube') && lower.includes('sign in'))
    || (lower.includes('sign in to confirm') && lower.includes('not a bot'));
}

function isYouTubeLoginFailure(item) {
  if (!item || !isYouTubeQueueUrl(item.url)) return false;
  const text = [
    item.error,
    item.fixSuggestion,
    item.statusText
  ].filter(Boolean).join(' ');
  return isYouTubeLoginErrorText(text);
}

function shouldAutoStartLoginCapture(item) {
  if (!item || item.autoLoginCaptureStarted || item.captureInProgress) return false;
  return isYouTubeLoginFailure(item);
}

function maybeAutoStartLoginCapture(item) {
  if (!shouldAutoStartLoginCapture(item)) return false;
  item.autoLoginCaptureStarted = true;
  item.statusText = 'Opening YouTube login...';
  updateQueueUI();
  showStatus('Opening YouTube login window...', 'info');
  setTimeout(() => {
    startLoginCapture(String(item.id)).catch(e => {
      eagle.log.warn('Auto login capture failed: ' + (e && e.message ? e.message : String(e)));
    });
  }, 250);
  return true;
}

function pumpQueue() {
  const maxConcurrent = settings.maxConcurrentDownloads || 3;
  let guard = 0;
  while (getActiveDownloadCount() < maxConcurrent && hasReadyPendingDownload() && guard < maxConcurrent) {
    guard++;
    processNextDownload();
  }
}

async function processNextDownload() {
  const maxConcurrent = settings.maxConcurrentDownloads || 3;
  const activeCount = getActiveDownloadCount();
  if (activeCount >= maxConcurrent) return;

  const now = Date.now();
  const nextItem = state.downloadQueue.find(item => item.status === 'pending' && (!item.retryAfterMs || item.retryAfterMs <= now));
  if (!nextItem) {
    const retryDelay = getNextPendingRetryDelayMs();
    if (retryDelay !== null) scheduleQueuePump(retryDelay);
    const currentActive = getActiveDownloadCount();
    updateIndicator(currentActive > 0 ? t('Downloading {count}', { count: currentActive }) : 'Ready', currentActive > 0 ? 'info' : 'success');
    return;
  }

  eagle.log.info('Starting download: ' + nextItem.url);

  const tempFiles = [];
  nextItem.tempFiles = tempFiles;
  nextItem.status = 'downloading';
  const startedAtMs = Date.now();
  nextItem.startedAt = new Date(startedAtMs).toISOString();
  nextItem.startedAtMs = startedAtMs;
  nextItem.timeToStartMs = nextItem.queuedAtMs ? startedAtMs - nextItem.queuedAtMs : null;
  updateWakeLock();
  nextItem.progress = 0;
  nextItem.statusText = 'Preparing...';
  nextItem.retryAfterMs = null;
  updateQueueUI();
  showStatus('Download started', 'info');
  updateIndicator(t('Downloading {count}', { count: getActiveDownloadCount() }), 'info');

  // Only notify with a real name, not placeholder text
  if (nextItem.displayName && nextItem.displayName !== 'Fetching...' && nextItem.displayName !== 'NA') {
    queueNotification('Download Started', nextItem.displayName);
  }

  let retryAfterCancellation = false;
  runningDownloads.set(nextItem, false);
  try {
    await engine.downloadVideo(nextItem);
    if (nextItem.status === 'cancelled') throw new Error('cancelled');
    eagle.log.info('Download completed: ' + nextItem.displayName);
    nextItem.status = 'completed';
    nextItem.progress = 100;
    nextItem.downloadSpeed = null;

    // Add to download history
    addToHistory(nextItem);
    saveQueue(); // persist immediately so crash won't desync

    networkDownloadSuccess();
    showStatus('Added to Eagle!', 'success');
    queueNotification('Complete', nextItem.displayName);
  } catch (err) {
    if (nextItem.status === 'cancelled' || err.message === 'cancelled') {
      // The cancelled run still owns its files until it exits.
    } else if (err.message === 'stalled' && (nextItem.stallCount || 0) < 3) {
      // Auto-requeue stalled downloads (up to 3 times)
      nextItem.stallCount = (nextItem.stallCount || 0) + 1;
      nextItem.status = 'pending';
      nextItem.progress = 0;
      nextItem.downloadSpeed = null;
      eagle.log.warn(`Download stalled (attempt ${nextItem.stallCount}/3), re-queuing: ${nextItem.displayName}`);
      updateQueueUI();
      processRegistry.unregisterQueueProcess(nextItem, nextItem.id);
      scheduleQueuePump(300);
      return;
    } else {
      const errLower = (err.message || '').toLowerCase();

      // Rate limit (429) — auto-requeue with longer backoff
      const RATE_LIMIT_PATTERNS = ['rate limit', '429', 'too many'];
      const RATE_LIMIT_DELAYS = [30000, 60000, 120000];
      const isRateLimited = RATE_LIMIT_PATTERNS.some(p => errLower.includes(p));
      if (isRateLimited && (nextItem.rateLimitRetryCount || 0) < 3) {
        nextItem.rateLimitRetryCount = (nextItem.rateLimitRetryCount || 0) + 1;
        const delay = RATE_LIMIT_DELAYS[nextItem.rateLimitRetryCount - 1];
        nextItem.status = 'pending';
        nextItem.retryAfterMs = Date.now() + delay;
        nextItem.progress = 0;
        nextItem.downloadSpeed = null;
        eagle.log.warn(`Rate limited (attempt ${nextItem.rateLimitRetryCount}/3), re-queuing in ${delay / 1000}s: ${nextItem.displayName}`);
        nextItem.statusText = `Rate limited, retrying in ${delay / 1000}s...`;
        updateQueueUI();
        processRegistry.unregisterQueueProcess(nextItem, nextItem.id);
        const countdownStart = Date.now();
        const countdownInterval = setInterval(() => {
          if (nextItem.status === 'cancelled') { clearInterval(countdownInterval); return; }
          const remaining = Math.max(0, Math.ceil((delay - (Date.now() - countdownStart)) / 1000));
          if (remaining <= 0) { clearInterval(countdownInterval); return; }
          nextItem.statusText = `Rate limited, retrying in ${remaining}s...`;
          updateQueueUI();
        }, 1000);
        setTimeout(() => { clearInterval(countdownInterval); nextItem.statusText = null; nextItem.retryAfterMs = null; scheduleQueuePump(); }, delay);
        return;
      }

      // Transient network errors — auto-requeue with short backoff
      const TRANSIENT_ERRORS = ['econnreset', 'etimedout', 'enotfound', 'socket hang up',
        'connection dropped', 'econnrefused', 'network error', 'connection timed out'];
      const NETWORK_RETRY_DELAYS = [5000, 15000, 30000];
      const isTransient = TRANSIENT_ERRORS.some(p => errLower.includes(p));
      if (isTransient) networkDownloadFailed();
      if (isTransient && (nextItem.networkRetryCount || 0) < 3) {
        nextItem.networkRetryCount = (nextItem.networkRetryCount || 0) + 1;
        const delay = NETWORK_RETRY_DELAYS[nextItem.networkRetryCount - 1];
        nextItem.status = 'pending';
        nextItem.retryAfterMs = Date.now() + delay;
        nextItem.progress = 0;
        nextItem.downloadSpeed = null;
        nextItem.statusText = `Network error, retrying in ${delay / 1000}s (${nextItem.networkRetryCount}/3)...`;
        eagle.log.warn(`Transient error (attempt ${nextItem.networkRetryCount}/3), re-queuing in ${delay}ms: ${nextItem.displayName}`);
        updateQueueUI();
        processRegistry.unregisterQueueProcess(nextItem, nextItem.id);
        setTimeout(() => { nextItem.statusText = null; nextItem.retryAfterMs = null; scheduleQueuePump(); }, delay);
        return;
      }

      eagle.log.error('Download failed: ' + nextItem.url);
      eagle.log.error('Error: ' + (err.message || 'No message'));
      maybeRunFailureTriggeredYtDlpUpdateCheck(err, nextItem.url);
      nextItem.downloadSpeed = null;
      nextItem.status = 'error';
      const errorAnalysis = err.message === 'stalled' ? null : engine.analyzeError(err, nextItem.url);
      if (err.message === 'stalled') {
        nextItem.error = 'Stalled 3 times. Check your network connection or try a different quality.';
        nextItem.fixSuggestion = 'Try a lower quality or retry later.';
      } else {
        nextItem.error = errorAnalysis.message;
        nextItem.fixSuggestion = errorAnalysis.fix;
      }

      // Check if error suggests adding cookies for this domain
      nextItem.cookieDomain = errorAnalysis ? (errorAnalysis.cookieDomain || null) : engine.getErrorCookieDomain(nextItem.error, nextItem.url);
      // Also flag cookie hint from site profile or encrypted HLS detection
      if (!nextItem.cookieDomain && nextItem._needsCookieHint) {
        try { nextItem.cookieDomain = new URL(nextItem.url).hostname.replace(/^www\./, ''); } catch {}
      }
      if (isYouTubeLoginFailure(nextItem)) {
        nextItem.cookieDomain = null;
        nextItem.statusText = 'Sign in to YouTube, then click Done.';
      }

      // Add failed download to history with error and fix suggestion
      addToHistory(nextItem, true, nextItem.error);
      saveQueue(); // persist immediately so crash won't desync

      const fixSuggestion = nextItem.fixSuggestion || engine.getFixSuggestion(nextItem.error, nextItem.url);
      showStatus(`Failed: ${nextItem.error}. ${fixSuggestion}`, 'error');
      queueNotification('Failed', nextItem.displayName);
      maybeAutoStartLoginCapture(nextItem);
    }
  } finally {
    retryAfterCancellation = runningDownloads.get(nextItem);
    runningDownloads.delete(nextItem);
    // Give Eagle time to copy the import before removing this attempt's files.
    setTimeout(() => cleanupTempFiles(tempFiles), 2500);
  }

  processRegistry.unregisterQueueProcess(nextItem, nextItem.id);
  if (retryAfterCancellation && nextItem.status === 'cancelled') retryDownload(nextItem.id);
  updateQueueUI();
  updateWakeLock();
  const finalActive = getActiveDownloadCount();
  updateIndicator(finalActive > 0 ? t('Downloading {count}', { count: finalActive }) : 'Ready', finalActive > 0 ? 'info' : 'success');

  scheduleQueuePump(300);
}

function updateQueueUI() {
  const queueList = document.getElementById('queueList');
  const queueCount = document.getElementById('queueCount');
  const queueSection = document.getElementById('queueSection');
  const queueEmptyBranding = document.getElementById('queueEmptyBranding');

  const activeCount = state.downloadQueue.filter(i => i.status === 'pending' || i.status === 'downloading').length;
  queueCount.textContent = activeCount;

  // Always show queue section, toggle branding based on empty state
  queueSection.classList.add('show');

  if (state.downloadQueue.length === 0) {
    queueList.innerHTML = '';
    if (queueEmptyBranding) {
      queueEmptyBranding.classList.add('show');
    }
    return;
  }

  if (queueEmptyBranding) {
    queueEmptyBranding.classList.remove('show');
  }

  let html = '';
  state.downloadQueue.forEach(item => {
    const statusClass = escapeAttr(item.status);
    const itemIdJs = escapeJsSingleQuotedString(item.id);
    const cookieDomainJs = escapeJsSingleQuotedString(item.cookieDomain || '');
    const needsYouTubeLogin = isYouTubeLoginFailure(item);
    const queueItemClasses = ['queue-item', statusClass];
    if (needsYouTubeLogin) queueItemClasses.push('youtube-login-required');
    if (item.captureInProgress) queueItemClasses.push('login-capture-active');
    let icon = '\u23f8';
    let statusText = 'Pending';

    if (item.status === 'downloading') {
      icon = '\u2b07';
      statusText = item.progress > 0 ? `${item.progress}%` : (item.statusText || 'Starting...');
    } else if (item.status === 'completed') {
      icon = '\u2713';
      statusText = 'Done';
    } else if (item.status === 'interrupted') {
      icon = '\u23f8';
      statusText = 'Interrupted';
    } else if (item.status === 'error' || item.status === 'cancelled') {
      icon = '\u2715';
      if (item.captureInProgress) {
        statusText = item.statusText || 'Log in, then click Done';
      } else if (needsYouTubeLogin) {
        statusText = item.statusText || 'Sign in to YouTube, then click Done';
      } else if (item.cookieDomain) {
        statusText = t('{error} — try cookies', { error: t(item.error || 'Failed') });
      } else {
        statusText = item.error || 'Failed';
      }
    }

    const name = item.displayName || item.name;
    const displayName = item.autoName && name === 'Fetching...' ? t(name) : name;
    const shortName = displayName.length > 40 ? displayName.substring(0, 40) + '...' : displayName;

    // Get thumbnail URL (preview or custom thumbnail) - show for ALL states except error/cancelled
    const thumbnailUrl = item.thumbnailPreview || item.thumbnailUrl || null;
    const showThumbnail = thumbnailUrl && item.status !== 'error' && item.status !== 'cancelled' && item.status !== 'interrupted';
    const itemNsfw = settings.nsfwBlur && isNsfwItem(item);
    const blurClass = itemNsfw ? ' nsfw-blur' : '';
    const blurClick = itemNsfw ? ` onclick="toggleNsfwReveal(this)"` : '';
    const copyLinkButton = `<button class="queue-action copy-link" onclick="copyQueueUrl('${itemIdJs}')" title="${escapeAttr(t('Copy link'))}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></button>`;
    const retryButton = `<button class="queue-action retry" onclick="retryDownload('${itemIdJs}')" title="${escapeAttr(t('Retry'))}">\u21bb</button>`;
    const removeButton = `<button class="queue-action remove" onclick="removeFromQueue('${itemIdJs}')" title="${escapeAttr(t('Remove'))}">\u2715</button>`;
    let queueActionsHtml = '';
    if (item.captureInProgress) {
      queueActionsHtml = `<button class="queue-action login-done-btn" onclick="confirmLoginCapture('${itemIdJs}')" title="${escapeAttr(t('Click after YouTube shows your signed-in account'))}">${escapeHtml(t('Done'))}</button>`;
    } else if (item.status === 'downloading' || item.status === 'pending') {
      queueActionsHtml = `<button class="queue-action cancel" onclick="cancelDownload('${itemIdJs}')" title="${escapeAttr(t('Cancel'))}">\u2715</button>`;
    } else if (item.status === 'interrupted') {
      queueActionsHtml = retryButton + removeButton;
    } else if (item.status === 'error' || item.status === 'cancelled') {
      if (needsYouTubeLogin) {
        queueActionsHtml = `<button class="queue-action login-session-btn youtube-login-btn" onclick="startLoginCapture('${itemIdJs}')" title="${escapeAttr(t('Open YouTube login window'))}">${escapeHtml(t('Sign in'))}</button>` + copyLinkButton + retryButton + removeButton;
      } else {
        queueActionsHtml = `${item.cookieDomain ? `<button class="queue-action add-cookies" onclick="addCookiesAndRetry('${itemIdJs}', '${cookieDomainJs}')" title="${escapeAttr(t('Add {domain} to cookies & retry', { domain: item.cookieDomain }))}">C</button>` : ''}<button class="queue-action login-session-btn" onclick="startLoginCapture('${itemIdJs}')" title="${escapeAttr(t('Open login browser for this site'))}">L</button>` + copyLinkButton + retryButton + removeButton;
      }
    } else {
      queueActionsHtml = `<button class="queue-action" onclick="removeFromQueue('${itemIdJs}')" title="${escapeAttr(t('Remove'))}">\u2715</button>`;
    }

    html += `
      <div class="${queueItemClasses.join(' ')}" title="${escapeAttr(displayName)}"${blurClick}>
        ${showThumbnail ? `<img class="queue-thumbnail${blurClass}" src="${escapeAttr(thumbnailUrl)}" alt="${escapeAttr(displayName)}" onerror="onThumbnailError(this)">` : ''}
        <div class="queue-icon">${icon}</div>
        <div class="queue-info">
          ${item.status === 'downloading' && item.downloadSpeed ? `<span class="queue-speed">${escapeHtml(item.downloadSpeed)}</span>` : ''}
          <div class="queue-name${blurClass}">${escapeHtml(shortName)}${item.aiTitleCleaned || item.aiRenamed || item.aiTags || item.aiAnnotated ? '<span class="ai-badge" title="AI enhanced">AI</span>' : ''}</div>
          <div class="queue-status">
            <span class="queue-status-dot"></span>
            <span class="queue-status-text">${escapeHtml(t(statusText))}</span>
          </div>
        </div>
        <div class="queue-progress">
          <div class="queue-progress-fill" style="width: ${item.status === 'downloading' ? item.progress : (item.status === 'completed' ? 100 : 0)}%"></div>
        </div>
        <div class="queue-actions">
          ${queueActionsHtml}
        </div>
        ${buildSortControlsHtml(item)}
      </div>
    `;
  });

  queueList.innerHTML = html;

  // Queue renders can be frequent; save through a debounced atomic writer.
  scheduleQueueSave();
  scheduleNsfwScan();
}

function getQueueSortDecision(item) {
  if (!item) return null;
  if (item.sortDecision) {
    return smartSortView.buildSortDecision(Object.assign({}, item.sortDecision, {
      folderId: item.folderIds && item.folderIds[0] ? item.folderIds[0] : item.sortDecision.folderId,
      folderPath: item.sortDecision.folderPath || item.sortFolderName || ''
    }));
  }
  if (item.sortAutoApplied && (item.folderIds && item.folderIds[0] || item.sortFolderName)) {
    return buildSortDecisionFromFolder(item.folderIds && item.folderIds[0], item.sortFolderName || '', item.sortAutoSource === 'rule' ? 'rule' : 'auto', {
      source: item.sortAutoSource || 'suggestion',
      confidence: item.sortAutoConfidence || 0,
      reason: item.sortAutoReason || ''
    });
  }
  if (item.sortConfirmed && (item.folderIds && item.folderIds[0] || item.sortFolderName)) {
    return buildSortDecisionFromFolder(item.folderIds && item.folderIds[0], item.sortFolderName || '', 'manual', {
      source: 'user',
      edited: true
    });
  }
  if (item.sortSuggestions && item.sortSuggestions.length) {
    return buildSortDecisionFromSuggestion(item.sortSuggestions[0], 'suggested', item.sortSuggestions[0].aiGenerated ? 'gemini' : 'local');
  }
  if ((item.folderIds && item.folderIds[0]) || item.sortFolderName) {
    return buildSortDecisionFromFolder(item.folderIds && item.folderIds[0], item.sortFolderName || '', 'folder', {
      source: 'download'
    });
  }
  if (item.url && downloadHistory && downloadHistory.length) {
    var historyItem = downloadHistory.find(function(existing) {
      return historyDedupe.isSameHistoryUrl(existing && existing.url, item.url);
    });
    var historyDecision = smartSortView.getHistorySortDecision(historyItem);
    if (historyDecision) return historyDecision;
  }
  return null;
}

function buildSmartSortIconSvg(kind) {
  if (kind === 'auto') {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.75A2.75 2.75 0 0 1 5.75 4h4.35c.74 0 1.45.3 1.97.82l1.11 1.11c.25.25.6.39.95.39h4.12A2.75 2.75 0 0 1 21 9.07v8.18A2.75 2.75 0 0 1 18.25 20H5.75A2.75 2.75 0 0 1 3 17.25V6.75z" fill="currentColor"/><path d="m9.25 13.1 1.85 1.85 3.85-4.1" fill="none" stroke="rgba(255,255,255,.95)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.75A2.75 2.75 0 0 1 5.75 4h4.35c.74 0 1.45.3 1.97.82l1.11 1.11c.25.25.6.39.95.39h4.12A2.75 2.75 0 0 1 21 9.07v8.18A2.75 2.75 0 0 1 18.25 20H5.75A2.75 2.75 0 0 1 3 17.25V6.75z" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M15.5 10.5 16.1 9l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6zM9 13.5l.4-1 .4 1 1 .4-1 .4-.4 1-.4-1-1-.4 1-.4z" fill="currentColor"/></svg>';
}

function buildSortControlsHtml(item) {
  if (!settings.smartSort) return '';
  var itemIdJs = escapeJsSingleQuotedString(item.id);
  var decision = getQueueSortDecision(item);
  var hasSortedFolder = !!(decision && (decision.folderId || decision.folderPath || decision.folderName) && decision.mode !== 'suggested');
  var hasSuggestions = !!(item.sortSuggestions && item.sortSuggestions.length > 0);
  if (!hasSortedFolder && !hasSuggestions) return '';

  var html = '<div class="smart-sort-icons">';
  if (hasSortedFolder) {
    var compact = smartSortView.compactBreadcrumb(decision.folderPath || decision.folderName || '', { segmentMax: 14 });
    var label = compact.display || decision.folderName || 'Sorted';
    var full = compact.full || label;
    html += '<button type="button" class="smart-sort-icon smart-sort-icon-auto" onclick="event.stopPropagation(); openSmartSortReview(\'' + itemIdJs + '\', \'sorted\')" title="' + escapeAttr('Sorted to: ' + full) + '" aria-label="Smart Sort destination">' +
      buildSmartSortIconSvg('auto') +
      '<span class="smart-sort-tip">' + escapeHtml(label) + '</span>' +
      '</button>';
  }
  if (hasSuggestions) {
    var top = smartSortView.normalizeSuggestion(item.sortSuggestions[0]);
    var topLabel = top.compactPath || top.folderName || 'Review';
    html += '<button type="button" class="smart-sort-icon smart-sort-icon-suggest" onclick="event.stopPropagation(); openSmartSortReview(\'' + itemIdJs + '\', \'suggestions\')" title="' + escapeAttr('Review Smart Sort suggestions: ' + topLabel) + '" aria-label="Smart Sort suggestions">' +
      buildSmartSortIconSvg('suggest') +
      '<span class="smart-sort-tip">' + escapeHtml(topLabel) + '</span>' +
      '</button>';
  }
  html += '</div>';
  return html;
}

function buildSortChipsHtml(item) {
  if (!settings.smartSort) return '';
  const isTerminal = item.status === 'completed' || item.status === 'error' || item.status === 'cancelled';
  const itemIdJs = escapeJsSingleQuotedString(item.id);

  // Auto-applied rule or high-confidence suggestion.
  const autoFolderName = item.sortRule ? item.sortRule.folderName : item.sortFolderName;
  if (item.sortAutoApplied && autoFolderName) {
    const confidence = item.sortAutoSource === 'suggestion' && item.sortAutoConfidence
      ? ' <small>' + item.sortAutoConfidence + '%</small>'
      : '';
    const title = item.sortAutoSource === 'suggestion'
      ? (item.sortAutoReason || 'Auto-applied smart sort suggestion')
      : 'Auto-applied trusted smart sort rule';
    if (isTerminal) {
      return '<div class="sort-chips sort-auto">' +
        '<span class="sort-chip sort-chip-auto sort-chip-passive" title="' + escapeAttr(title) + '">' +
        escapeHtml(autoFolderName) + confidence +
        '</span>' +
        '</div>';
    }
    return '<div class="sort-chips sort-auto">' +
      '<span class="sort-chip sort-chip-auto" onclick="event.stopPropagation(); openSortPicker(\'' + itemIdJs + '\')" title="Click to change">' +
      escapeHtml(autoFolderName) + confidence +
      '</span>' +
      '<span class="sort-chip sort-chip-clear" onclick="event.stopPropagation(); clearSortSelection(\'' + itemIdJs + '\')" title="Remove folder">\u00d7</span>' +
      '</div>';
  }

  if (isTerminal) return '';

  // Suggestions available
  if (item.sortSuggestions && item.sortSuggestions.length > 0) {
    let html = '<div class="sort-chips">';
    item.sortSuggestions.forEach(function(s) {
      const active = item.folderIds && item.folderIds[0] === s.folderId ? ' sort-chip-active' : '';
      const newBadge = s.isNew ? '+ ' : '';
      const aiTag = s.aiGenerated ? ' sort-chip-ai' : '';
      const plannedPath = s.proposedFolderPath || (s.folderPathPlan && s.folderPathPlan.length ? s.folderPathPlan.join(' / ') : '');
      const fullPath = s.folderPath || plannedPath || (s.parentFolderPath ? s.parentFolderPath + ' / ' + s.folderName : '');
      const name = (plannedPath || s.folderName).length > 22 ? (plannedPath || s.folderName).slice(0, 20) + '\u2026' : (plannedPath || s.folderName);
      const chipTitle = [fullPath, s.reason || '', s.isNew ? 'Click to edit before creating' : ''].filter(Boolean).join(' - ');
      const handler = s.isNew ? 'openSortPlanEditor' : 'applySortSuggestion';
      html += '<span class="sort-chip' + active + aiTag + '" ' +
        'onclick="event.stopPropagation(); ' + handler + '(decodeURIComponent(\'' + encodeURIComponent(String(item.id)) + '\'), decodeURIComponent(\'' + encodeURIComponent(String(s.folderId || '')) + '\'), decodeURIComponent(\'' + encodeURIComponent(String(s.folderName || '')) + '\'), ' + !!s.isNew + ')" ' +
        'title="' + escapeAttr(chipTitle) + '">' +
        newBadge + escapeHtml(name) +
        ' <small>' + s.confidence + '%</small></span>';
    });
    html += '<span class="sort-chip sort-chip-other" onclick="event.stopPropagation(); openSortPicker(\'' + itemIdJs + '\')">\u2026</span>';
    if (item.folderIds && item.folderIds.length > 0) {
      html += '<span class="sort-chip sort-chip-clear" onclick="event.stopPropagation(); clearSortSelection(\'' + itemIdJs + '\')" title="Remove folder">\u00d7</span>';
    }
    html += '</div>';
    return html;
  }

  return '';
}

function findFolderByPath(folderPath) {
  if (!folderPath || !folders || !folders.length) return null;
  var target = String(folderPath).replace(/\\/g, '/').replace(/\s*>\s*/g, '/').replace(/\s*\/\s*/g, ' / ').replace(/\s+/g, ' ').trim().toLowerCase();
  var byId = {};
  folders.forEach(function(folder) { if (folder && folder.id) byId[folder.id] = folder; });

  function buildPath(folder, seen) {
    if (!folder) return '';
    var name = folder.name || '';
    var parentId = folder.parent || folder.parentId;
    if (!parentId || !byId[parentId] || seen[parentId]) return name;
    seen[parentId] = true;
    var parentPath = buildPath(byId[parentId], seen);
    return parentPath ? parentPath + ' / ' + name : name;
  }

  return folders.find(function(folder) {
    return buildPath(folder, {}).replace(/\\/g, '/').replace(/\s*>\s*/g, '/').replace(/\s*\/\s*/g, ' / ').replace(/\s+/g, ' ').trim().toLowerCase() === target;
  }) || null;
}

function cleanFolderSegment(value) {
  return String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function getSuggestionPathSegments(suggestion, fallbackName) {
  var raw = [];
  if (suggestion && Array.isArray(suggestion.folderPathPlan)) {
    raw = suggestion.folderPathPlan.slice();
  }
  if (!raw.length && suggestion) {
    var pathText = suggestion.proposedFolderPath || suggestion.newFolderPath || suggestion.folderPath || '';
    raw = String(pathText || '').replace(/\\/g, '/').replace(/\s*>\s*/g, '/').split('/');
  }
  if (!raw.length && suggestion && suggestion.parentFolderPath) {
    raw = String(suggestion.parentFolderPath).replace(/\\/g, '/').replace(/\s*>\s*/g, '/').split('/');
    raw.push(suggestion.folderName || fallbackName || '');
  }
  if (!raw.length && fallbackName) raw = [fallbackName];
  return raw.map(cleanFolderSegment).filter(Boolean).slice(0, 8);
}

function ensureSortPlanModal() {
  var existing = document.getElementById('sortPlanModal');
  if (existing) return existing;
  var modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.id = 'sortPlanModal';
  modal.innerHTML = '' +
    '<div class="modal-content sort-plan-modal">' +
      '<div class="modal-header">' +
        '<h3>Folder Plan</h3>' +
      '</div>' +
      '<div class="modal-body">' +
        '<div class="sort-plan-item-name" id="sortPlanItemName"></div>' +
        '<div class="sort-plan-segments" id="sortPlanSegments"></div>' +
        '<button type="button" class="sort-plan-add-btn" id="sortPlanAddBtn">Add Subfolder</button>' +
        '<div class="sort-plan-reason" id="sortPlanReason"></div>' +
      '</div>' +
      '<div class="modal-actions">' +
        '<button type="button" class="modal-btn secondary" id="sortPlanCancelBtn">Cancel</button>' +
        '<button type="button" class="modal-btn primary" id="sortPlanApplyBtn">Create & Use</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(modal);
  modal.addEventListener('click', function(e) {
    if (e.target === modal) closeSortPlanEditor();
  });
  document.getElementById('sortPlanCancelBtn').addEventListener('click', closeSortPlanEditor);
  document.getElementById('sortPlanAddBtn').addEventListener('click', addSortPlanSegment);
  document.getElementById('sortPlanApplyBtn').addEventListener('click', applyEditedSortPlan);
  return modal;
}

function renderSortPlanEditor() {
  var modal = document.getElementById('sortPlanModal');
  var plan = state._sortPlanEditor;
  if (!modal || !plan) return;
  var title = document.getElementById('sortPlanItemName');
  if (title) title.textContent = plan.itemName || '';
  var reason = document.getElementById('sortPlanReason');
  if (reason) reason.textContent = plan.reason || '';
  var segmentsEl = document.getElementById('sortPlanSegments');
  if (!segmentsEl) return;
  segmentsEl.innerHTML = plan.segments.map(function(segment, index) {
    return '<div class="sort-plan-row">' +
      '<span class="sort-plan-depth">' + (index + 1) + '</span>' +
      '<input class="sort-plan-input" value="' + escapeHtml(segment) + '" oninput="updateSortPlanSegment(' + index + ', this.value)" placeholder="Folder name">' +
      '<button type="button" class="sort-plan-remove" onclick="removeSortPlanSegment(' + index + ')" title="Remove">×</button>' +
      '</div>';
  }).join('');
}

window.openSortPlanEditor = function(itemId, folderId, folderName, isNew) {
  var item = state.downloadQueue.find(function(i) { return String(i.id) === String(itemId); });
  if (!item) return;
  var suggestion = item.sortSuggestions && item.sortSuggestions.find(function(x) {
    return x.folderName === folderName && (String(x.folderId || '') === String(folderId || '') || !!x.isNew === !!isNew);
  });
  if (!suggestion || !isNew) {
    window.applySortSuggestion(itemId, folderId, folderName, isNew);
    return;
  }
  var segments = getSuggestionPathSegments(suggestion, folderName);
  state._sortPlanEditor = {
    itemId: itemId,
    suggestion: suggestion,
    itemName: item.name || item.displayName || '',
    reason: suggestion.reason || '',
    segments: segments.length ? segments : [folderName]
  };
  ensureSortPlanModal().classList.add('show');
  registerModalOpen('sortPlan');
  renderSortPlanEditor();
};

function closeSortPlanEditor() {
  var modal = document.getElementById('sortPlanModal');
  if (modal) modal.classList.remove('show');
  state._sortPlanEditor = null;
  registerModalClose('sortPlan');
}

window.updateSortPlanSegment = function(index, value) {
  if (!state._sortPlanEditor) return;
  state._sortPlanEditor.segments[index] = cleanFolderSegment(value);
};

window.removeSortPlanSegment = function(index) {
  if (!state._sortPlanEditor) return;
  state._sortPlanEditor.segments.splice(index, 1);
  if (!state._sortPlanEditor.segments.length) state._sortPlanEditor.segments.push('');
  renderSortPlanEditor();
};

function addSortPlanSegment() {
  if (!state._sortPlanEditor) return;
  state._sortPlanEditor.segments.push('');
  renderSortPlanEditor();
}

async function createFolderPlan(segments) {
  var cleanSegments = segments.map(cleanFolderSegment).filter(Boolean);
  if (!cleanSegments.length) throw new Error('No folder names');
  var parentId = null;
  var createdOrFound = null;
  var startIndex = 0;

  for (var i = cleanSegments.length; i > 0; i--) {
    var existing = findFolderByPath(cleanSegments.slice(0, i).join(' / '));
    if (existing) {
      parentId = existing.id;
      createdOrFound = existing;
      startIndex = i;
      break;
    }
  }

  for (var j = startIndex; j < cleanSegments.length; j++) {
    var options = { name: cleanSegments[j] };
    if (parentId) options.parent = parentId;
    createdOrFound = await eagle.folder.create(options);
    parentId = createdOrFound.id;
  }

  return {
    folder: createdOrFound,
    path: cleanSegments.join(' / ')
  };
}

async function applyEditedSortPlan() {
  var plan = state._sortPlanEditor;
  if (!plan) return;
  var item = state.downloadQueue.find(function(i) { return String(i.id) === String(plan.itemId); });
  if (!item) return;
  var button = document.getElementById('sortPlanApplyBtn');
  if (button) { button.disabled = true; button.textContent = 'Creating...'; }
  try {
    var result = await createFolderPlan(plan.segments);
    var decision = buildSortDecisionFromFolder(result.folder.id, result.folder.name || result.path, 'created', {
      folderPath: result.path,
      source: plan.suggestion && plan.suggestion.aiGenerated ? 'gemini' : 'user',
      confidence: plan.suggestion ? plan.suggestion.confidence : 0,
      reason: plan.suggestion ? plan.suggestion.reason : '',
      isNew: true,
      edited: true
    });
    applySortDecisionToQueueItem(item, decision);
    item.sortConfirmed = true;
    if (plan.suggestion) {
      plan.suggestion.folderId = result.folder.id;
      plan.suggestion.folderPath = result.path;
      plan.suggestion.proposedFolderPath = result.path;
      plan.suggestion.folderPathPlan = plan.segments.map(cleanFolderSegment).filter(Boolean);
      plan.suggestion.folderName = result.folder.name || plan.suggestion.folderName;
      plan.suggestion.isNew = false;
    }
    await loadFolders();
    syncHistorySortDecisionForQueueItem(item);
    saveQueue();
    closeSortPlanEditor();
    updateQueueUI();
    showStatus('Created folder plan: ' + result.path, 'success');
  } catch (e) {
    showStatus('Failed to create folder plan', 'error');
  } finally {
    if (button) { button.disabled = false; button.textContent = 'Create & Use'; }
  }
}

window.applySortSuggestion = function(itemId, folderId, folderName, isNew) {
  const item = state.downloadQueue.find(function(i) { return String(i.id) === String(itemId); });
  if (!item) return;
  const suggestion = item.sortSuggestions && item.sortSuggestions.find(function(x) {
    return x.folderName === folderName && (String(x.folderId || '') === String(folderId || '') || !!x.isNew === !!isNew);
  });

  if (isNew && folderName) {
    window.openSortPlanEditor(itemId, folderId, folderName, isNew);
    return;
  }

  if (folderId) {
    var decision = suggestion
      ? buildSortDecisionFromSuggestion(suggestion, 'manual', suggestion.aiGenerated ? 'gemini' : 'user')
      : buildSortDecisionFromFolder(folderId, folderName, 'manual', { source: 'user', edited: true });
    decision.folderId = folderId;
    applySortDecisionToQueueItem(item, decision);
    item.sortConfirmed = true;
    item.sortAutoApplied = false;
    syncHistorySortDecisionForQueueItem(item);
    saveQueue();
    updateQueueUI();
  }
};

async function clearSortSelectionForItem(item) {
  if (!item) return;
  item.folderIds = [];
  item.sortFolderName = null;
  item.sortAutoApplied = false;
  item.sortConfirmed = false;
  item.sortSuggested = item.sortSuggestions && item.sortSuggestions.length > 0;
  item.sortDecision = item.sortSuggested ? buildSortDecisionFromSuggestion(item.sortSuggestions[0], 'suggested', item.sortSuggestions[0].aiGenerated ? 'gemini' : 'local') : null;
  if (item.eagleItemId) await moveEagleItemToSmartSortFolder(item, null);
  syncHistorySortDecisionForQueueItem(item);
  saveQueue();
  updateQueueUI();
  showStatus('Smart Sort folder cleared', 'success');
}

window.clearSortSelection = function(itemId) {
  const item = state.downloadQueue.find(function(i) { return String(i.id) === String(itemId); });
  if (!item) return;
  clearSortSelectionForItem(item);
};

window.openSortPicker = function(itemId) {
  if (settings.smartSort && typeof window.openSmartSortReview === 'function') {
    window.openSmartSortReview(itemId, 'manual');
    return;
  }
  // Set target so folder selection applies to this queue item
  state._sortPickerTargetId = parseFloat(itemId);
  const display = document.getElementById('folderDisplay');
  if (display) display.click();
};

function ensureSmartSortReviewModal() {
  var existing = document.getElementById('smartSortReviewModal');
  if (existing) return existing;
  var modal = document.createElement('div');
  modal.className = 'modal-overlay smart-sort-review-overlay';
  modal.id = 'smartSortReviewModal';
  modal.innerHTML = '' +
    '<div class="modal-content smart-sort-review-modal">' +
      '<div class="modal-header smart-sort-review-header">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6.75A2.75 2.75 0 0 1 5.75 4h4.35c.74 0 1.45.3 1.97.82l1.11 1.11c.25.25.6.39.95.39h4.12A2.75 2.75 0 0 1 21 9.07v8.18A2.75 2.75 0 0 1 18.25 20H5.75A2.75 2.75 0 0 1 3 17.25V6.75z"/></svg>' +
        '<div class="smart-sort-review-title"><h3>Smart Sort</h3><div id="smartSortReviewItemName"></div></div>' +
        '<button type="button" class="smart-sort-review-close" id="smartSortReviewCloseBtn" aria-label="Close">&times;</button>' +
      '</div>' +
      '<div class="modal-body smart-sort-review-body">' +
        '<div class="smart-sort-review-current" id="smartSortReviewCurrent"></div>' +
        '<div class="smart-sort-review-section">' +
          '<div class="smart-sort-review-section-title">Suggestions</div>' +
          '<div class="smart-sort-review-suggestions" id="smartSortReviewSuggestions"></div>' +
        '</div>' +
        '<div class="smart-sort-review-section">' +
          '<div class="smart-sort-review-section-title">Folder Path</div>' +
          '<div class="smart-sort-review-segments" id="smartSortReviewSegments"></div>' +
          '<button type="button" class="smart-sort-review-add" id="smartSortReviewAddSegmentBtn">Add Folder</button>' +
        '</div>' +
        '<div class="smart-sort-review-section">' +
          '<div class="smart-sort-review-section-title">Best Match Folders</div>' +
          '<input type="text" class="smart-sort-review-search" id="smartSortReviewFolderSearch" placeholder="Search existing folders..." autocomplete="off">' +
          '<div class="smart-sort-review-folder-results" id="smartSortReviewFolderResults"></div>' +
        '</div>' +
        '<div class="smart-sort-review-reason" id="smartSortReviewReason"></div>' +
      '</div>' +
      '<div class="modal-actions smart-sort-review-actions">' +
        '<button type="button" class="modal-btn secondary" id="smartSortReviewClearBtn">Clear</button>' +
        '<button type="button" class="modal-btn secondary" id="smartSortReviewRuleBtn">Always Sort Similar</button>' +
        '<span class="modal-actions-spacer"></span>' +
        '<button type="button" class="modal-btn secondary" id="smartSortReviewCancelBtn">Cancel</button>' +
        '<button type="button" class="modal-btn primary" id="smartSortReviewSaveBtn">Save</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(modal);
  modal.addEventListener('click', function(e) {
    if (e.target === modal) closeSmartSortReview();
  });
  document.getElementById('smartSortReviewCloseBtn').addEventListener('click', closeSmartSortReview);
  document.getElementById('smartSortReviewCancelBtn').addEventListener('click', closeSmartSortReview);
  document.getElementById('smartSortReviewAddSegmentBtn').addEventListener('click', smartSortReviewAddSegment);
  document.getElementById('smartSortReviewSaveBtn').addEventListener('click', applySmartSortReview);
  document.getElementById('smartSortReviewClearBtn').addEventListener('click', clearSmartSortReviewSelection);
  document.getElementById('smartSortReviewRuleBtn').addEventListener('click', createSmartSortReviewRule);
  document.getElementById('smartSortReviewFolderSearch').addEventListener('input', function() {
    if (!state._smartSortReview) return;
    state._smartSortReview.folderQuery = this.value || '';
    renderSmartSortReviewFolderResults();
  });
  updateDialogAccessibilityState(modal);
  return modal;
}

function getSmartSortReviewItem() {
  var review = state._smartSortReview;
  if (!review) return null;
  return state.downloadQueue.find(function(item) { return String(item.id) === String(review.itemId); }) || null;
}

function closeSmartSortReview() {
  var modal = document.getElementById('smartSortReviewModal');
  if (modal) {
    modal.classList.remove('show');
    updateDialogAccessibilityState(modal);
  }
  state._smartSortReview = null;
  registerModalClose('smartSortReview');
}

window.openSmartSortReview = function(itemId, view) {
  var item = state.downloadQueue.find(function(entry) { return String(entry.id) === String(itemId); });
  if (!item) return;
  var decision = getQueueSortDecision(item);
  var suggestion = null;
  var selectedSuggestionIndex = -1;
  if (view === 'suggestions' && item.sortSuggestions && item.sortSuggestions.length) {
    suggestion = item.sortSuggestions[0];
    selectedSuggestionIndex = 0;
    decision = buildSortDecisionFromSuggestion(suggestion, 'suggested', suggestion.aiGenerated ? 'gemini' : 'local');
  }
  var segments = decision && decision.pathSegments && decision.pathSegments.length
    ? decision.pathSegments.slice()
    : smartSortView.splitFolderPath(item.sortFolderName || '');
  if (!segments.length && item.sortSuggestions && item.sortSuggestions.length) {
    suggestion = item.sortSuggestions[0];
    selectedSuggestionIndex = 0;
    segments = smartSortView.normalizeSuggestion(suggestion).pathSegments;
  }
  if (!segments.length) segments = [''];

  state._smartSortReview = {
    itemId: itemId,
    selectedSuggestionIndex: selectedSuggestionIndex,
    suggestion: suggestion,
    segments: segments,
    folderId: decision && decision.folderId ? decision.folderId : (item.folderIds && item.folderIds[0] ? item.folderIds[0] : null),
    mode: decision && decision.mode ? decision.mode : 'manual',
    isNew: decision && decision.isNew === true,
    folderQuery: ''
  };
  syncSmartSortReviewEditedPath();
  var modal = ensureSmartSortReviewModal();
  renderSmartSortReview();
  modal.classList.add('show');
  updateDialogAccessibilityState(modal);
  registerModalOpen('smartSortReview');
};

function syncSmartSortReviewEditedPath() {
  var review = state._smartSortReview;
  if (!review) return;
  review.segments = (review.segments || []).map(cleanFolderSegment).filter(function(segment, index, arr) {
    return segment || arr.length === 1;
  });
  var pathText = review.segments.filter(Boolean).join(' / ');
  var existing = findFolderByPath(pathText);
  if (existing) {
    review.folderId = existing.id;
    review.isNew = false;
  } else {
    review.folderId = null;
    review.isNew = !!pathText;
  }
}

function renderSmartSortReview() {
  var review = state._smartSortReview;
  var item = getSmartSortReviewItem();
  if (!review || !item) return;
  var nameEl = document.getElementById('smartSortReviewItemName');
  if (nameEl) nameEl.textContent = item.displayName || item.name || '';

  var compact = smartSortView.compactBreadcrumb(review.segments, { segmentMax: 18 });
  var current = document.getElementById('smartSortReviewCurrent');
  if (current) {
    current.innerHTML = '<span class="smart-sort-review-current-label">' + (review.isNew ? 'New folder' : 'Current folder') + '</span>' +
      '<span class="smart-sort-review-current-path" title="' + escapeAttr(compact.full) + '">' + escapeHtml(compact.display || 'No folder') + '</span>';
  }

  var suggestionsEl = document.getElementById('smartSortReviewSuggestions');
  if (suggestionsEl) {
    var suggestions = item.sortSuggestions || [];
    if (!suggestions.length) {
      suggestionsEl.innerHTML = '<div class="smart-sort-review-empty">No suggestions for this item yet.</div>';
    } else {
      suggestionsEl.innerHTML = suggestions.map(function(suggestion, index) {
        var normalized = smartSortView.normalizeSuggestion(suggestion);
        var selected = review.selectedSuggestionIndex === index ? ' selected' : '';
        var newClass = normalized.isNew ? ' is-new' : '';
        var aiClass = normalized.aiGenerated ? ' is-ai' : '';
        return '<button type="button" class="smart-sort-suggestion' + selected + newClass + aiClass + '" onclick="smartSortReviewSelectSuggestion(' + index + ')">' +
          '<span class="smart-sort-suggestion-main">' +
            '<span class="smart-sort-suggestion-path" title="' + escapeAttr(normalized.folderPath) + '">' + escapeHtml(normalized.compactPath || normalized.folderName) + '</span>' +
            '<span class="smart-sort-suggestion-meta">' + (normalized.confidence || 0) + '%</span>' +
          '</span>' +
          '<span class="smart-sort-suggestion-reason">' + escapeHtml((normalized.isNew ? 'New folder - ' : '') + (normalized.reason || 'Smart Sort match')) + '</span>' +
        '</button>';
      }).join('');
    }
  }

  renderSmartSortReviewSegments();
  renderSmartSortReviewFolderResults();
  var reason = document.getElementById('smartSortReviewReason');
  if (reason) {
    var activeSuggestion = review.suggestion ? smartSortView.normalizeSuggestion(review.suggestion) : null;
    reason.textContent = activeSuggestion && activeSuggestion.reason ? activeSuggestion.reason : '';
  }
}

function renderSmartSortReviewSegments() {
  var review = state._smartSortReview;
  var segmentsEl = document.getElementById('smartSortReviewSegments');
  if (!review || !segmentsEl) return;
  var segments = review.segments && review.segments.length ? review.segments : [''];
  segmentsEl.innerHTML = segments.map(function(segment, index) {
    var prefix = segments.slice(0, index + 1).filter(Boolean).join(' / ');
    var isNew = prefix && !findFolderByPath(prefix);
    return '<div class="smart-sort-segment-row' + (isNew ? ' is-new' : '') + '">' +
      '<span class="smart-sort-segment-index">' + (index + 1) + '</span>' +
      '<input type="text" class="smart-sort-segment-input" value="' + escapeAttr(segment) + '" oninput="smartSortReviewUpdateSegment(' + index + ', this.value)" placeholder="Folder name">' +
      '<button type="button" class="smart-sort-segment-remove" onclick="smartSortReviewRemoveSegment(' + index + ')" title="Remove">&times;</button>' +
    '</div>';
  }).join('');
}

function getSmartSortFolderMatches(query) {
  var q = String(query || '').trim().toLowerCase();
  var list = (folders || []).filter(function(folder) { return folder && folder.id; }).map(function(folder) {
    var fullPath = getFolderPathById(folder.id) || folder.name || '';
    var lower = fullPath.toLowerCase();
    var score = q ? (lower === q ? 0 : lower.indexOf(q)) : 0;
    return { folder: folder, fullPath: fullPath, score: score };
  });
  if (q) list = list.filter(function(entry) { return entry.score >= 0; });
  list.sort(function(a, b) {
    if (a.score !== b.score) return a.score - b.score;
    return a.fullPath.localeCompare(b.fullPath);
  });
  return list.slice(0, 8);
}

function renderSmartSortReviewFolderResults() {
  var review = state._smartSortReview;
  var resultsEl = document.getElementById('smartSortReviewFolderResults');
  var searchEl = document.getElementById('smartSortReviewFolderSearch');
  if (!review || !resultsEl) return;
  if (searchEl && searchEl.value !== review.folderQuery) searchEl.value = review.folderQuery || '';
  var matches = getSmartSortFolderMatches(review.folderQuery);
  if (!matches.length) {
    resultsEl.innerHTML = '<div class="smart-sort-review-empty">No matching folders.</div>';
    return;
  }
  resultsEl.innerHTML = matches.map(function(entry) {
    var compact = smartSortView.compactBreadcrumb(entry.fullPath, { segmentMax: 16 });
    var active = review.folderId && String(review.folderId) === String(entry.folder.id) ? ' selected' : '';
    return '<button type="button" class="smart-sort-folder-result' + active + '" onclick="smartSortReviewSelectFolder(\'' + escapeJsSingleQuotedString(entry.folder.id) + '\')">' +
      '<span title="' + escapeAttr(entry.fullPath) + '">' + escapeHtml(compact.display) + '</span>' +
    '</button>';
  }).join('');
}

window.smartSortReviewSelectSuggestion = function(index) {
  var review = state._smartSortReview;
  var item = getSmartSortReviewItem();
  if (!review || !item || !item.sortSuggestions || !item.sortSuggestions[index]) return;
  var suggestion = item.sortSuggestions[index];
  var normalized = smartSortView.normalizeSuggestion(suggestion);
  review.selectedSuggestionIndex = index;
  review.suggestion = suggestion;
  review.segments = normalized.pathSegments.length ? normalized.pathSegments.slice() : [normalized.folderName || ''];
  review.folderId = normalized.folderId || null;
  review.isNew = normalized.isNew;
  review.mode = normalized.isNew ? 'created' : 'manual';
  syncSmartSortReviewEditedPath();
  renderSmartSortReview();
};

window.smartSortReviewSelectFolder = function(folderId) {
  var review = state._smartSortReview;
  var folder = getFolderById(folderId);
  if (!review || !folder) return;
  review.selectedSuggestionIndex = -1;
  review.suggestion = null;
  review.folderId = folder.id;
  review.segments = smartSortView.splitFolderPath(getFolderPathById(folder.id) || folder.name || '');
  review.isNew = false;
  review.mode = 'manual';
  renderSmartSortReview();
};

window.smartSortReviewUpdateSegment = function(index, value) {
  var review = state._smartSortReview;
  if (!review) return;
  review.segments[index] = cleanFolderSegment(value);
  review.selectedSuggestionIndex = -1;
  syncSmartSortReviewEditedPath();
  renderSmartSortReviewSegments();
  renderSmartSortReviewFolderResults();
  var current = document.getElementById('smartSortReviewCurrent');
  if (current) {
    var compact = smartSortView.compactBreadcrumb(review.segments, { segmentMax: 18 });
    current.innerHTML = '<span class="smart-sort-review-current-label">' + (review.isNew ? 'New folder' : 'Current folder') + '</span>' +
      '<span class="smart-sort-review-current-path" title="' + escapeAttr(compact.full) + '">' + escapeHtml(compact.display || 'No folder') + '</span>';
  }
};

window.smartSortReviewRemoveSegment = function(index) {
  var review = state._smartSortReview;
  if (!review) return;
  review.segments.splice(index, 1);
  if (!review.segments.length) review.segments.push('');
  review.selectedSuggestionIndex = -1;
  syncSmartSortReviewEditedPath();
  renderSmartSortReview();
};

function smartSortReviewAddSegment() {
  var review = state._smartSortReview;
  if (!review) return;
  review.segments.push('');
  review.selectedSuggestionIndex = -1;
  syncSmartSortReviewEditedPath();
  renderSmartSortReview();
}

async function moveEagleItemToSmartSortFolder(queueItem, folderId) {
  if (!queueItem || !queueItem.eagleItemId || typeof eagle === 'undefined' || !eagle.item) return false;
  try {
    var eagleItem = await eagle.item.getById(queueItem.eagleItemId);
    if (!eagleItem) return false;
    try { eagleItem.folders = folderId ? [folderId] : []; } catch (e) {}
    try { eagleItem.folderIds = folderId ? [folderId] : []; } catch (e) {}
    if (typeof eagleItem.setDirty === 'function') eagleItem.setDirty();
    if (typeof eagleItem.save === 'function') await eagleItem.save();
    return true;
  } catch (e) {
    showStatus('Saved locally, but Eagle item move failed', 'error');
    return false;
  }
}

function syncHistorySortDecisionForQueueItem(item) {
  if (!item || !item.url) return;
  var historyItem = downloadHistory.find(function(existing) {
    return historyDedupe.isSameHistoryUrl(existing && existing.url, item.url);
  });
  if (!historyItem || historyItem.failed) return;
  historyItem.folderId = item.folderIds && item.folderIds[0] ? item.folderIds[0] : null;
  historyItem.folder = item.sortFolderName || null;
  historyItem.sortDecision = buildHistorySortDecision(item, historyItem, false);
  saveHistory();
  updateHistoryUI();
  renderSmartSortHistory();
}

async function applySmartSortReview() {
  var review = state._smartSortReview;
  var item = getSmartSortReviewItem();
  if (!review || !item) return;
  syncSmartSortReviewEditedPath();
  var segments = (review.segments || []).map(cleanFolderSegment).filter(Boolean);
  if (!segments.length) {
    showStatus('Add a folder path first', 'error');
    return;
  }

  var saveBtn = document.getElementById('smartSortReviewSaveBtn');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = review.folderId ? 'Saving...' : 'Creating...'; }
  try {
    var folderId = review.folderId;
    var folderPath = segments.join(' / ');
    var isNew = false;
    if (!folderId) {
      var created = await createFolderPlan(segments);
      folderId = created.folder.id;
      folderPath = created.path;
      isNew = true;
      await loadFolders();
    }
    var folder = getFolderById(folderId);
    var suggestion = review.suggestion ? smartSortView.normalizeSuggestion(review.suggestion) : null;
    var decision = buildSortDecisionFromFolder(folderId, folder ? folder.name : segments[segments.length - 1], isNew ? 'created' : 'manual', {
      folderPath: folderPath,
      source: suggestion && suggestion.aiGenerated ? 'gemini' : 'user',
      confidence: suggestion ? suggestion.confidence : 0,
      reason: suggestion ? suggestion.reason : '',
      isNew: isNew,
      edited: true
    });
    applySortDecisionToQueueItem(item, decision);
    item.sortConfirmed = true;
    item.sortAutoApplied = false;
    if (item.eagleItemId) await moveEagleItemToSmartSortFolder(item, folderId);
    syncHistorySortDecisionForQueueItem(item);
    saveQueue();
    updateQueueUI();
    closeSmartSortReview();
    showStatus((isNew ? 'Created and sorted to ' : 'Sorted to ') + folderPath, 'success');
  } catch (e) {
    showStatus('Smart Sort save failed', 'error');
  } finally {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; }
  }
}

async function clearSmartSortReviewSelection() {
  var item = getSmartSortReviewItem();
  if (!item) return;
  await clearSortSelectionForItem(item);
  closeSmartSortReview();
}

function createSmartSortReviewRule() {
  var review = state._smartSortReview;
  var item = getSmartSortReviewItem();
  if (!review || !item || !review.folderId) {
    showStatus('Save to an existing folder before creating a rule', 'error');
    return;
  }
  var folderPath = review.segments.filter(Boolean).join(' / ');
  var rule = smartSort.createRuleFromItem ? smartSort.createRuleFromItem(item, review.folderId, folderPath || getFolderPathById(review.folderId)) : null;
  if (!rule) {
    showStatus('No strong signal found for a rule yet', 'info');
    return;
  }
  renderSortRules();
  showStatus('Sort rule created', 'success');
}

function showTrustPrompt(prompt) {
  showConfirmation(
    'Smart Sort Rule',
    prompt.description,
    'Based on ' + (settings.smartSortThreshold || 5) + ' consistent sort decisions',
    function() { smartSort.createRule(prompt); smartSort.save(); renderSortRules(); showStatus('Sort rule created', 'success'); }
  );
}

// Unified reorg action handler — reads from stored suggestions by index
async function applyReorgAction(btn, index) {
  var s = window._reorgSuggestions && window._reorgSuggestions[index];
  if (!s) return;
  btn.disabled = true;
  btn.textContent = 'Applying...';

  try {
    if (s.action === 'create') {
      var result = await eagle.folder.create({ name: s.name });
      if (result && result.id) {
        await loadFolders();
        btn.textContent = 'Done';
        showStatus('Created folder: ' + s.name, 'success');
      } else {
        btn.textContent = 'Failed'; btn.disabled = false;
      }
    } else if (s.action === 'merge') {
      // Find or create the target folder
      var targetFolder = folders.find(function(f) { return (f.name || '').toLowerCase() === s.into.toLowerCase(); });
      if (!targetFolder) {
        var created = await eagle.folder.create({ name: s.into });
        if (!created || !created.id) { btn.textContent = 'Failed'; btn.disabled = false; return; }
        targetFolder = { id: created.id, name: s.into };
        await loadFolders();
      }

      // Create trust rules from each source folder's dominant signal
      var rulesCreated = 0;
      s.from.forEach(function(fromName) {
        var srcFolder = folders.find(function(f) { return (f.name || '').toLowerCase() === fromName.toLowerCase(); });
        if (!srcFolder) return;
        var profile = smartSort.getProfile(srcFolder.id);
        if (!profile) return;

        var topUploader = Object.entries(profile.uploaders || {}).sort(function(a, b) { return b[1] - a[1]; })[0];
        var topDomain = Object.entries(profile.domains || {}).sort(function(a, b) { return b[1] - a[1]; })[0];
        var signal = null;
        if (topUploader && topUploader[1] >= 2) signal = 'uploader:' + topUploader[0];
        else if (topDomain && topDomain[1] >= 2) signal = 'domain:' + topDomain[0];

        if (signal) {
          smartSort.createRule({ signal: signal, description: 'Reorg: ' + fromName + ' \u2192 ' + s.into, folderId: targetFolder.id, folderName: s.into });
          rulesCreated++;
        }
      });
      smartSort.save();
      btn.textContent = rulesCreated + ' rule' + (rulesCreated !== 1 ? 's' : '');
      showStatus(rulesCreated + ' rule' + (rulesCreated !== 1 ? 's' : '') + ' created for merge', 'success');
    } else if (s.action === 'rename') {
      var folder = folders.find(function(f) { return (f.name || '').toLowerCase() === s.from.toLowerCase(); });
      if (!folder) { btn.textContent = 'Not found'; return; }

      await eagle.folder.update(folder.id, { name: s.to });
      var profile = smartSort.getProfile(folder.id);
      if (profile) profile.name = s.to;
      smartSort.getRules().forEach(function(r) {
        if (r.folderId === folder.id) r.folderName = s.to;
      });
      smartSort.save();
      await loadFolders();
      btn.textContent = 'Done';
      showStatus('Renamed: ' + s.from + ' \u2192 ' + s.to, 'success');
    }
  } catch (e) {
    btn.textContent = 'Failed'; btn.disabled = false;
    showStatus('Action failed', 'error');
  }
}

window.applyReorgAction = applyReorgAction;

function updateAiStatusDot(hasKey) {
  var dot = document.getElementById('aiStatusDot');
  if (!dot) return;
  if (hasKey) {
    dot.classList.add('connected');
    dot.title = t('Gemini API keys configured');
  } else {
    dot.classList.remove('connected');
    dot.title = t('No Gemini API key configured');
  }
}

function syncSmartSortGeminiGate() {
  var hasKey = aiSort.isKeyConfigured ? aiSort.isKeyConfigured() : !!(settings.geminiApiKey);
  var st = document.getElementById('smartSortToggle');
  var gateDesc = document.getElementById('smartSortGateDesc');
  if (st) {
    st.disabled = !hasKey;
    if (!hasKey) st.checked = false;
  }
  if (gateDesc) {
    gateDesc.textContent = t(hasKey
      ? 'Suggests and learns which folder to put each download in, based on channel, site, and content patterns'
      : 'Requires a Gemini API key — set one above.');
  }
  updateAiStatusDot(hasKey);
}

function formatGeminiKeyMeta(key) {
  var parts = [];
  parts.push(key.calls + ' calls');
  parts.push(key.success + ' ok');
  parts.push(key.fail + ' fail');
  if (key.quotaHits) parts.push(key.quotaHits + ' quota');
  if (key.blocked && key.blockedUntil) {
    try {
      parts.push('blocked until ' + new Date(key.blockedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    } catch (e) {
      parts.push('quota blocked');
    }
  } else if (key.lastError) {
    parts.push(key.lastError);
  }
  return parts.join(' · ');
}

function renderGeminiKeyManager() {
  if (aiSort.normalizeGeminiApiKeySettings) aiSort.normalizeGeminiApiKeySettings(settings);
  var summary = aiSort.getGeminiKeySummary ? aiSort.getGeminiKeySummary() : { total: settings.geminiApiKey ? 1 : 0, available: settings.geminiApiKey ? 1 : 0, quotaBlocked: 0, totalCalls: 0, keys: [] };
  var counter = document.getElementById('geminiKeyCounter');
  if (counter) {
    var keyWord = summary.total === 1 ? 'key' : 'keys';
    counter.textContent = summary.total + ' ' + keyWord + ' · ' + summary.available + ' available · ' + summary.quotaBlocked + ' quota-hit · ' + summary.totalCalls + ' calls';
  }

  var list = document.getElementById('geminiKeyList');
  if (list) {
    if (!summary.keys || !summary.keys.length) {
      list.innerHTML = '<div class="setting-description" style="text-align:right;font-style:italic">No keys added yet.</div>';
    } else {
      list.innerHTML = summary.keys.map(function(key) {
        var pills = '';
        if (key.active) pills += '<span class="gemini-key-pill active">Active</span>';
        if (key.blocked) pills += '<span class="gemini-key-pill blocked">Quota</span>';
        return '<div class="gemini-key-row" data-key-id="' + escapeHtml(key.id) + '">' +
          '<div class="gemini-key-main">' +
            '<div class="gemini-key-name"><span>' + escapeHtml(key.masked) + '</span>' + pills + '</div>' +
            '<div class="gemini-key-meta" title="' + escapeHtml(formatGeminiKeyMeta(key)) + '">' + escapeHtml(formatGeminiKeyMeta(key)) + '</div>' +
          '</div>' +
          '<button type="button" class="gemini-key-remove" data-key-id="' + escapeHtml(key.id) + '" title="Remove key">×</button>' +
        '</div>';
      }).join('');
    }
  }
  var resetBtn = document.getElementById('resetGeminiKeyLimitsBtn');
  if (resetBtn) resetBtn.style.display = summary.total ? '' : 'none';
  syncSmartSortGeminiGate();
}

function addPendingGeminiKeys(showEmptyMessage) {
  var input = document.getElementById('geminiApiKeyInput');
  var raw = input ? input.value.trim() : '';
  if (!raw) {
    if (showEmptyMessage) showStatus('Paste a Gemini key first', 'error');
    return 0;
  }
  var added = aiSort.addGeminiApiKeys ? aiSort.addGeminiApiKeys(raw) : 0;
  if (input) input.value = '';
  renderGeminiKeyManager();
  saveSettings();
  showStatus(added ? ('Added ' + added + ' Gemini key' + (added === 1 ? '' : 's')) : 'Gemini key already exists', added ? 'success' : 'info');
  return added;
}

function updateGeminiModelDesc(model) {
  var desc = document.getElementById('geminiModelDesc');
  if (!desc) return;
  var cfg = aiSort.getModelConfig ? aiSort.getModelConfig(model) : null;
  if (cfg && cfg.description) {
    desc.textContent = t(cfg.description);
    return;
  }
  var descriptions = {
    'gemini-2.0-flash': 'Fast, free, great for most tasks',
    'gemini-2.5-flash-lite': 'Highest free-tier rate limit — best for heavy use',
    'gemini-2.5-flash': 'Smarter than 2.0, still free (limited)',
    'gemini-3-flash-preview': 'Latest model — preview, may change',
    'gemini-2.5-pro': 'Highest quality, very limited free tier'
  };
  desc.textContent = t(descriptions[model] || '');
}

function renderSortRules() {
  var container = document.getElementById('sortRulesList');
  if (!container) return;
  var rules = smartSort.getRules ? smartSort.getRules() : [];
  if (!rules || rules.length === 0) {
    container.innerHTML = '<div class="setting-description" style="font-style:italic">' + escapeHtml(t('No rules yet — sort a few downloads consistently and rules will appear here.')) + '</div>';
    return;
  }
  var html = '<div class="sort-rules-chips">';
  rules.forEach(function(rule) {
    var label = (rule.description || rule.signal || 'Unknown rule')
      .replace(/\?$/, '')
      .replace(/^Always sort\s+/, '');
    html += '<span class="sort-rule-chip">';
    html += '<span class="sort-rule-chip-label" title="' + escapeHtml(label) + '">' + escapeHtml(label) + '</span>';
    html += '<button class="sort-rule-chip-del" onclick="deleteSortRule(' + JSON.stringify(rule.id) + ')" title="Delete rule">×</button>';
    html += '</span>';
  });
  html += '</div>';
  container.innerHTML = html;
}

window.deleteSortRule = function(ruleId) {
  smartSort.deleteRule(ruleId);
  smartSort.save();
  renderSortRules();
  showStatus('Rule deleted', 'success');
};

// ── AI Dashboard ──

var AI_FEATURE_LABELS = {
  sort: 'Folder Sort',
  tags: 'Auto-Tags',
  titleCleanup: 'Title Cleanup',
  annotation: 'Annotation',
  smartRename: 'Smart Rename',
  reorg: 'Batch Reorg'
};

function openAiDashboard() {
  renderAiDashboard();
  var modal = document.getElementById('aiDashboardModal');
  if (modal) {
    registerModalOpen('aiDashboard');
    modal.classList.add('show');
  }
}

function closeAiDashboard() {
  var modal = document.getElementById('aiDashboardModal');
  if (modal) {
    modal.classList.remove('show');
    registerModalClose('aiDashboard');
  }
}

function renderAiDashboard() {
  var stats = aiSort.getStats();
  var log = aiSort.getLog();

  // Stats cards
  var statsEl = document.getElementById('aiDashStats');
  if (statsEl) {
    var totalCalls = 0, totalSuccess = 0, totalFail = 0, totalMs = 0;
    var structuredCalls = 0;
    Object.keys(stats).forEach(function(k) {
      totalCalls += stats[k].calls;
      totalSuccess += stats[k].success;
      totalFail += stats[k].fail;
      totalMs += stats[k].totalMs;
      structuredCalls += stats[k].structured || 0;
    });
    var modelCfg = aiSort.getModelConfig ? aiSort.getModelConfig(settings.geminiModel) : null;
    var keySummary = aiSort.getGeminiKeySummary ? aiSort.getGeminiKeySummary() : null;

    var html = '<div class="ai-dash-summary">';
    html += '<div class="ai-dash-stat"><span class="ai-dash-stat-val">' + totalCalls + '</span><span class="ai-dash-stat-label">Total Calls</span></div>';
    html += '<div class="ai-dash-stat"><span class="ai-dash-stat-val ai-dash-success">' + totalSuccess + '</span><span class="ai-dash-stat-label">Success</span></div>';
    html += '<div class="ai-dash-stat"><span class="ai-dash-stat-val ai-dash-fail">' + totalFail + '</span><span class="ai-dash-stat-label">Failed</span></div>';
    html += '<div class="ai-dash-stat"><span class="ai-dash-stat-val">' + (totalCalls > 0 ? Math.round(totalMs / totalCalls) : 0) + 'ms</span><span class="ai-dash-stat-label">Avg Time</span></div>';
    html += '</div>';
    html += '<div class="ai-dash-model-row">';
    html += '<span>' + escapeHtml(modelCfg ? modelCfg.label : settings.geminiModel || 'Gemini') + '</span>';
    html += '<span>' + structuredCalls + ' structured' + (keySummary ? ' · ' + keySummary.available + '/' + keySummary.total + ' keys' : '') + '</span>';
    html += '</div>';

    // Per-feature breakdown
    html += '<div class="ai-dash-features">';
    Object.keys(stats).forEach(function(k) {
      var s = stats[k];
      if (s.calls === 0) return;
      var rate = Math.round(s.success / s.calls * 100);
      var avg = Math.round(s.totalMs / s.calls);
      html += '<div class="ai-dash-feature">';
      html += '<span class="ai-dash-feature-name">' + (AI_FEATURE_LABELS[k] || k) + '</span>';
      html += '<span class="ai-dash-feature-bar"><span class="ai-dash-feature-fill' + (rate < 50 ? ' ai-dash-fill-warn' : '') + '" style="width:' + rate + '%"></span></span>';
      html += '<span class="ai-dash-feature-stats">' + s.success + '/' + s.calls + ' &middot; ' + avg + 'ms</span>';
      html += '</div>';
    });
    html += '</div>';

    statsEl.innerHTML = html;
  }

  // Activity log
  var logEl = document.getElementById('aiDashLog');
  if (logEl) {
    if (!log.length) {
      logEl.innerHTML = '<div class="ai-dash-empty">No AI activity yet. Enable AI features and download a video.</div>';
      return;
    }

    var html = '';
    log.forEach(function(entry) {
      var timeStr = '';
      try { var d = new Date(entry.time); timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); } catch (e) { timeStr = ''; }
      var statusClass = entry.success ? 'ai-log-ok' : 'ai-log-err';
      var statusIcon = entry.success ? '\u2713' : '\u2717';

      html += '<div class="ai-log-entry ' + statusClass + '">';
      html += '<div class="ai-log-row1">';
      html += '<span class="ai-log-icon">' + statusIcon + '</span>';
      html += '<span class="ai-log-feature">' + (AI_FEATURE_LABELS[entry.feature] || entry.feature) + '</span>';
      html += '<span class="ai-log-time">' + timeStr + '</span>';
      html += '<span class="ai-log-ms">' + (entry.durationMs || 0) + 'ms</span>';
      html += '</div>';
      html += '<div class="ai-log-row2">';
      html += '<span class="ai-log-input" title="' + escapeHtml(entry.input) + '">' + escapeHtml(entry.input) + '</span>';
      if (entry.model || entry.structuredOutput) {
        var keyText = entry.apiKeyMasked ? ' · ' + entry.apiKeyMasked : '';
        html += '<span class="ai-log-model">' + escapeHtml(entry.model || '') + keyText + (entry.structuredOutput ? ' JSON' : '') + '</span>';
      }
      html += '</div>';
      if (entry.success && entry.result && entry.result !== 'null') {
        html += '<div class="ai-log-row3 ai-log-result">' + escapeHtml(entry.result) + '</div>';
      }
      if (entry.error) {
        html += '<div class="ai-log-row3 ai-log-error">' + escapeHtml(entry.error) + '</div>';
      }
      html += '</div>';
    });
    logEl.innerHTML = html;
  }
}

// Lightweight progress update - only updates progress bar without re-rendering
function updateProgressOnly(itemId, progress) {
  const queueItems = document.querySelectorAll('.queue-item');
  const item = state.downloadQueue.find(i => i.id === itemId);
  if (!item) return;
  if (progress > 0 && !item.firstProgressAt) {
    const now = Date.now();
    item.firstProgressAt = new Date(now).toISOString();
    item.firstProgressAtMs = now;
    item.timeToFirstProgressMs = item.startedAtMs ? now - item.startedAtMs : null;
  }

  const index = state.downloadQueue.indexOf(item);
  if (index >= 0 && queueItems[index]) {
    const el = queueItems[index];
    const progressFill = el.querySelector('.queue-progress-fill');
    const statusText = el.querySelector('.queue-status-text');
    if (progressFill) {
      progressFill.style.width = progress + '%';
    }
    if (statusText && item.status === 'downloading') {
      statusText.textContent = progress > 0 ? progress + '%' : t(item.statusText || 'Starting...');
    }
    // Update speed badge in-place (avoids full re-render)
    if (item.status === 'downloading') {
      let speedEl = el.querySelector('.queue-speed');
      if (item.downloadSpeed) {
        if (!speedEl) {
          speedEl = document.createElement('span');
          speedEl.className = 'queue-speed';
          const nameEl = el.querySelector('.queue-name');
          if (nameEl) nameEl.insertAdjacentElement('beforebegin', speedEl);
        }
        speedEl.textContent = item.downloadSpeed;
      } else if (speedEl) {
        speedEl.remove();
      }
    }
  }
}

function queueNotification(title, body) {
  if (!settings.notifications) return;
  pendingNotifications.push({ title, body });
  processNotificationQueue();
}

function processNotificationQueue() {
  if (!pendingNotifications.length) return;

  const now = Date.now();
  if (now - lastNotificationTime < NOTIFICATION_DELAY) {
    setTimeout(processNotificationQueue, NOTIFICATION_DELAY - (now - lastNotificationTime));
    return;
  }

  const n = pendingNotifications.shift();
  lastNotificationTime = now;
  eagle.notification.show({ title: t(n.title), body: n.body, mute: false, duration: 3000 }).catch(() => {});

  if (pendingNotifications.length) setTimeout(processNotificationQueue, NOTIFICATION_DELAY);
}

function cancelDownload(itemId, force = false) {
  const item = state.downloadQueue.find(i => i.id === parseFloat(itemId));
  if (!item) return;

  if (item.status === 'downloading') {
    if (!force) {
      showCancelConfirmDialog(item, itemId);
      return;
    }
    processRegistry.killQueueItemProcesses(item, killProcess);
    item.status = 'cancelled';
    item.error = 'Cancelled';
    scheduleQueuePump(100);
  } else if (item.status === 'pending') {
    item.status = 'cancelled';
    item.error = 'Cancelled';
  }

  updateQueueUI();
}

function showCancelConfirmDialog(item, itemId) {
  const existing = document.getElementById('cancelConfirmOverlay');
  if (existing) existing.remove();

  const displayName = item.displayName || item.name || 'this download';
  const safeName = escapeHtml(displayName.length > 60 ? displayName.substring(0, 60) + '...' : displayName);

  const overlay = document.createElement('div');
  overlay.id = 'cancelConfirmOverlay';
  overlay.className = 'modal-overlay show';
  overlay.innerHTML = `
    <div class="modal-content cancel-confirm-modal">
      <div class="modal-header">
        <h3>${escapeHtml(t('Cancel this download?'))}</h3>
      </div>
      <div class="modal-body">
        <p class="cancel-confirm-name">"${safeName}"</p>
        <p class="cancel-confirm-sub">${escapeHtml(t('This will stop the download and delete any partial files.'))}</p>
      </div>
      <div class="modal-actions">
        <button type="button" class="modal-btn secondary" id="cancelConfirmKeep">${escapeHtml(t('Keep Downloading'))}</button>
        <button type="button" class="modal-btn warning" id="cancelConfirmStop">${escapeHtml(t('Cancel Download'))}</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  document.getElementById('cancelConfirmKeep').addEventListener('click', () => {
    overlay.remove();
  });

  document.getElementById('cancelConfirmStop').addEventListener('click', () => {
    overlay.remove();
    cancelDownload(itemId, true);
  });

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove();
  });
}

function retryDownload(itemId) {
  const item = state.downloadQueue.find(i => i.id === parseFloat(itemId));
  if (!item || !['error', 'cancelled', 'interrupted'].includes(item.status)) return;
  if (runningDownloads.has(item)) {
    runningDownloads.set(item, true);
    return;
  }

  item.status = 'pending';
  item.progress = 0;
  item.error = null;
  item.cookieDomain = null;
  item.tempFiles = [];
  item.stallCount = 0;
  item.networkRetryCount = 0;
  item.rateLimitRetryCount = 0;
  item.downloadSpeed = null;
  item.retryAfterMs = null;
  item.statusText = null;
  item.captureInProgress = false;
  item.autoLoginCaptureStarted = false;
  item.downloadContext = engine.createDownloadContext();

  saveQueue();
  updateQueueUI();
  scheduleQueuePump();
}

function addCookiesAndRetry(itemId, domain) {
  // Enable cookies if not already configured
  if (settings.cookieMethod !== 'browser') {
    settings.cookieMethod = 'browser';
    // Auto-pick a browser if none selected
    if (!settings.cookieBrowser) {
      const defs = getBrowserDefinitions();
      const preferred = ['chrome', 'edge', 'brave', 'opera', 'vivaldi', 'firefox'];
      for (const id of preferred) {
        const def = defs.find(b => b.id === id);
        if (def && def.paths.some(p => { try { return fs.existsSync(p); } catch { return false; } })) {
          settings.cookieBrowser = id;
          break;
        }
      }
    }
    const methodSel = document.getElementById('cookieMethodSelect');
    if (methodSel) methodSel.value = 'browser';
  }

  // Add domain to custom cookie sites if not already there
  if (!settings.customCookieSites) settings.customCookieSites = [];
  if (!settings.customCookieSites.includes(domain)) {
    settings.customCookieSites.push(domain);
  }
  saveSettings();

  // Update cookie UI if visible
  if (settings.cookieBrowser) updateCookieSites(settings.cookieBrowser);

  showStatus(`Added ${domain} to cookie sites. Retrying...`, 'success');

  // Retry the download
  retryDownload(itemId);
}

window._captureFlags = window._captureFlags || {};

function confirmLoginCapture(itemId) {
  window._captureFlags[String(itemId)] = 'force';
}

async function startLoginCapture(itemId) {
  const item = state.downloadQueue.find(i => String(i.id) === String(itemId));
  if (!item) return;
  item.captureInProgress = true;
  item.statusText = isYouTubeQueueUrl(item.url)
    ? 'Opening YouTube login...'
    : 'Opening login browser...';
  const flagKey = String(itemId);
  delete window._captureFlags[flagKey];
  updateQueueUI();
  updateIndicator('Opening login browser...', 'info');
  try {
    const result = await engine.captureSessionForDomain(item.url, (msg) => {
      item.statusText = msg;
      updateIndicator(msg, 'info');
      updateQueueUI();
    }, () => window._captureFlags[flagKey] === 'force');
    item.captureInProgress = false;
    delete window._captureFlags[flagKey];
    if (result) {
      showStatus('Session saved — retrying', 'success');
      item.status = 'error'; // ensure retryDownload's guard passes
      retryDownload(itemId);
    } else {
      item.status = 'error';
      item.error = 'Login capture cancelled or timed out';
      item.statusText = null;
      updateQueueUI();
    }
  } catch (e) {
    item.captureInProgress = false;
    delete window._captureFlags[flagKey];
    item.status = 'error';
    item.error = 'Login capture failed: ' + (e.message || String(e));
    item.statusText = null;
    updateQueueUI();
  }
}

function removeFromQueue(itemId) {
  const filtered = state.downloadQueue.filter(i => i.id !== parseFloat(itemId));
  state.downloadQueue.length = 0;
  state.downloadQueue.push(...filtered);
  saveQueue();
  updateQueueUI();
}

function clearCompleted() {
  const filtered = state.downloadQueue.filter(i => i.status === 'downloading' || i.status === 'pending');
  state.downloadQueue.length = 0;
  state.downloadQueue.push(...filtered);
  saveQueue();
  updateQueueUI();
}

window.cancelDownload = cancelDownload;
window.retryDownload = retryDownload;
window.addCookiesAndRetry = addCookiesAndRetry;
window.startLoginCapture = startLoginCapture;
window.confirmLoginCapture = confirmLoginCapture;
window.removeFromQueue = removeFromQueue;
window.copyQueueUrl = function(itemId) {
  const item = state.downloadQueue.find(i => String(i.id) === String(itemId));
  if (item && item.url) {
    eagle.clipboard.writeText(item.url);
    showStatus('Link copied', 'success');
  }
};
window.onThumbnailError = function(img) {
  // Retry once after a short delay (file may still be writing)
  const retries = parseInt(img.dataset.retries || '0');
  if (retries < 2) {
    img.dataset.retries = retries + 1;
    const origSrc = img.getAttribute('src');
    img.removeAttribute('src');
    setTimeout(() => {
      if (origSrc && fs.existsSync(origSrc)) {
        img.src = origSrc + '?t=' + Date.now();
      } else {
        img.style.display = 'none';
      }
    }, retries === 0 ? 500 : 2000);
    return;
  }
  // After retries exhausted, give up on this render but keep the data for next updateQueueUI
  img.removeAttribute('src');
  img.style.display = 'none';
};

function updateIndicator(message, type = 'success') {
  try {
    const el = document.getElementById('notifier');
    if (el) {
      el.textContent = t(message);
      el.className = `notifier ${type}`;
    }
  } catch (e) {
    // eagle.log.warn('updateIndicator failed:', e.message);
  }
}

function normalizeStatusType(type) {
  return ['success', 'info', 'warning', 'error'].includes(type) ? type : 'info';
}

function toFriendlyStatusMessage(message, type) {
  const raw = String(message ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';

  let normalized = raw.replace(/^Failed:\s*/i, '');
  const lower = normalized.toLowerCase();

  if (type === 'error' || type === 'warning') {
    // Skip download-oriented rewrites for bot sync messages
    var isBotSync = /^(discord|telegram)\b/i.test(lower);
    if (!isBotSync && /(youtube cookies expired|youtube rejected the configured cookies)/i.test(lower)) {
      return 'YouTube needs login. Click Sign in on the row, finish YouTube login, then click Done.';
    }
    if (!isBotSync && /(http 403|forbidden|access forbidden)/i.test(lower)) {
      return 'Access blocked by source (403). Enable browser cookies in Settings > Authentication.';
    }
    if (!isBotSync && /(http 429|too many requests|rate limited)/i.test(lower)) {
      return 'Rate limited by source. Wait a few minutes, then retry.';
    }
    if (!isBotSync && /(private|sign in|login required|age-restricted|members-only)/i.test(lower)) {
      return 'This video needs authentication. Enable browser cookies in Settings > Authentication.';
    }
    if (!isBotSync && /(timed out|timeout|enotfound|getaddrinfo|econnreset|econnrefused|network error|socket)/i.test(lower)) {
      return 'Network issue while downloading. Check connection and retry.';
    }
    if (/(yt-dlp not installed|yt-dlp error|spawn|could not find yt-dlp)/i.test(lower)) {
      return 'yt-dlp is missing or outdated. The plugin checks updates automatically; use Auto-Install if setup is missing.';
    }
    if (/(ffmpeg)/i.test(lower)) {
      return 'FFmpeg issue detected. Reinstall dependencies in Settings > Maintenance.';
    }
    if (/(unsupported|not supported)/i.test(lower)) {
      return 'This URL is not supported yet. Try the direct video page URL.';
    }
    if (/(stalled 3 times|download stalled)/i.test(lower)) {
      return 'Download stalled repeatedly. Try a lower quality or retry later.';
    }
  }

  return normalized;
}

function truncateStatusMessage(message, maxLen) {
  if (!message || message.length <= maxLen) return message;
  return message.slice(0, Math.max(0, maxLen - 3)).trimEnd() + '...';
}

function showStatus(message, type = 'info') {
  try {
    const el = document.getElementById('status');
    if (!el) return;

    const safeType = normalizeStatusType(type);
    const friendlyMessage = t(toFriendlyStatusMessage(message, safeType));
    const maxLen = safeType === 'error' ? 210 : 170;
    const finalMessage = truncateStatusMessage(friendlyMessage, maxLen);
    if (!finalMessage) return;

    const now = Date.now();
    const messageKey = `${safeType}:${finalMessage}`;

    // Batch rapid-fire messages of same type: show "message (×N)" instead of spamming
    if (messageKey === lastStatusKey && (now - lastStatusAt) < STATUS_BATCH_WINDOW_MS) {
      statusBatchCount++;
      if (statusBatchCount <= 2) return; // suppress 2nd message, batch from 3rd
      if (statusBatchTimer) clearTimeout(statusBatchTimer);
      statusBatchTimer = setTimeout(() => {
        el.textContent = statusBatchBase + ' (\u00d7' + statusBatchCount + ')';
        el.className = `status ${safeType} show`;
      }, 100);
      lastStatusAt = now;
      return;
    }

    // Exact dedup within short window
    if (messageKey === lastStatusKey && (now - lastStatusAt) < STATUS_DEDUPE_WINDOW_MS) {
      return;
    }
    lastStatusKey = messageKey;
    lastStatusAt = now;
    statusBatchCount = 1;
    statusBatchBase = finalMessage;
    if (statusBatchTimer) clearTimeout(statusBatchTimer);

    if (statusHideTimer) clearTimeout(statusHideTimer);

    el.textContent = finalMessage;
    el.className = `status ${safeType} show`;
    el.setAttribute('aria-live', safeType === 'error' ? 'assertive' : 'polite');

    const duration = STATUS_DURATION_MS[safeType] || STATUS_DURATION_MS.info;
    statusHideTimer = setTimeout(() => {
      el.classList.remove('show');
    }, duration);
  } catch (e) {
    // eagle.log.warn('showStatus failed:', e.message);
  }
}

// Minimum window sizes for modals (max 700x700 per manifest)
const MODAL_MIN_SIZES = {
  help: { width: 450, height: 550 },
  install: { width: 500, height: 600 },
  legal: { width: 650, height: 700 }
};

// ---- Network status indicator ----
let networkOnline = navigator.onLine;
let networkLastCheck = 0;
let networkConsecutiveFails = 0;

function updateNetworkDot(online) {
  networkOnline = online;
  const dot = document.getElementById('networkDot');
  if (!dot) return;
  if (online) {
    dot.className = 'network-dot online';
    dot.title = 'Network: online';
    networkConsecutiveFails = 0;
  } else {
    dot.className = 'network-dot offline';
    dot.title = 'Network: offline';
  }
}

function networkDownloadFailed() {
  networkConsecutiveFails++;
  if (networkConsecutiveFails >= 3) updateNetworkDot(false);
}

function networkDownloadSuccess() {
  if (!networkOnline || networkConsecutiveFails > 0) updateNetworkDot(true);
}

// Listen for browser online/offline events
window.addEventListener('online', () => updateNetworkDot(true));
window.addEventListener('offline', () => updateNetworkDot(false));

function getConfiguredMainMinSize() {
  const fallback = { width: 200, height: 450 };
  try {
    const manifestPath = path.join(__dirname, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return fallback;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return {
      width: Number(manifest?.main?.minWidth) || fallback.width,
      height: Number(manifest?.main?.minHeight) || fallback.height
    };
  } catch (e) {
    return fallback;
  }
}

// Track open modals for proper stacking and scroll lock
let openModals = [];

// Store original window size per modal type (for proper nested modal handling)
let modalWindowSizes = {};

// Add body scroll lock
function lockBodyScroll() {
  document.body.classList.add('modal-open');
}

// Remove body scroll lock (only if no modals open)
function unlockBodyScroll() {
  if (openModals.length === 0) {
    document.body.classList.remove('modal-open');
  }
}

// Register modal as open
function registerModalOpen(modalName) {
  if (!openModals.includes(modalName)) {
    openModals.push(modalName);
  }
  lockBodyScroll();
}

// Register modal as closed
function registerModalClose(modalName) {
  const index = openModals.indexOf(modalName);
  if (index > -1) {
    openModals.splice(index, 1);
  }
  unlockBodyScroll();
}

// Store original window size to restore later (legacy support)
let originalWindowSize = null;

// Store original min size to restore when install modal closes
let originalMinSize = null;

// Lock window minimum size for install modal
async function lockMinSizeForInstall() {
  try {
    if (eagle.window && eagle.window.setMinimumSize) {
      // Store current min size from manifest so we can restore accurately.
      originalMinSize = getConfiguredMainMinSize();
      // Set temporary minimum size for install modal
      await eagle.window.setMinimumSize(350, 500);
    }
  } catch (e) {
    // API might not be available
  }
}

// Restore original minimum size
async function unlockMinSize() {
  try {
    if (eagle.window && eagle.window.setMinimumSize && originalMinSize) {
      await eagle.window.setMinimumSize(originalMinSize.width, originalMinSize.height);
      originalMinSize = null;
    }
  } catch (e) {
    // API might not be available
  }
}

// Expand window if needed for modal, returns true if expanded
async function expandWindowForModal(modalType) {
  const minSize = MODAL_MIN_SIZES[modalType];
  if (!minSize) return false;

  try {
    const currentSize = eagle.window.getSize();

    // Store size before this modal opens (for proper nested restoration)
    if (!modalWindowSizes[modalType]) {
      modalWindowSizes[modalType] = { width: currentSize.width, height: currentSize.height };
    }

    // Also keep legacy originalWindowSize for first modal only
    if (!originalWindowSize) {
      originalWindowSize = { width: currentSize.width, height: currentSize.height };
    }

    const needsExpand = currentSize.width < minSize.width || currentSize.height < minSize.height;
    if (needsExpand) {
      const newWidth = Math.max(currentSize.width, minSize.width);
      const newHeight = Math.max(currentSize.height, minSize.height);

      // Set the new size
      eagle.window.setSize(newWidth, newHeight);

      // Center window after resize for better UX
      try {
        eagle.window.center();
      } catch (e) {}

      eagle.log.info(`Window expanded to ${newWidth}x${newHeight} for ${modalType} modal`);
      return true;
    }
  } catch (e) {
    eagle.log.warn('Could not expand window:', e.message);
  }
  return false;
}

// Restore window to original size (only when all modals closed)
function restoreWindowSize(modalType) {
  // Remove size tracking for this modal
  if (modalType && modalWindowSizes[modalType]) {
    delete modalWindowSizes[modalType];
  }

  // Only restore if no other modals are open that needed expansion
  const hasOtherModals = Object.keys(modalWindowSizes).length > 0;

  if (!hasOtherModals && originalWindowSize) {
    try {
      eagle.window.setSize(originalWindowSize.width, originalWindowSize.height);
      eagle.window.center();
    } catch (e) {}
    originalWindowSize = null;
  }
}

// Show help tutorial modal (with optional auto-show for first run)
function showHelpTutorial(isFirstRun = false) {
  expandWindowForModal('help');
  registerModalOpen('help');

  const modal = document.getElementById('helpModal');
  modal.classList.add('show');

  const closeHelp = () => {
    modal.classList.remove('show');
    registerModalClose('help');
    restoreWindowSize('help');

    if (isFirstRun) {
      settings.tutorialShown = true;
      saveSettings();
    }
  };

  // Setup close handlers
  const closeBtn = document.getElementById('closeHelpBtn');
  const gotItBtn = document.getElementById('helpGotItBtn');

  const handleClose = () => {
    closeHelp();
    closeBtn.removeEventListener('click', handleClose);
    gotItBtn.removeEventListener('click', handleClose);
  };

  closeBtn.addEventListener('click', handleClose);
  gotItBtn.addEventListener('click', handleClose);

  // Close on overlay click
  modal.onclick = (e) => {
    if (e.target === modal) {
      handleClose();
    }
  };
}

function showConfirmation(title, message, detail, onConfirm) {
  const modal = document.getElementById('confirmationModal');
  const titleEl = document.getElementById('confirmationTitle');
  const messageEl = document.getElementById('confirmationMessage');
  const detailEl = document.getElementById('confirmationDetail');
  const cancelBtn = document.getElementById('confirmationCancelBtn');
  const confirmBtn = document.getElementById('confirmationConfirmBtn');

  titleEl.textContent = t(title);
  messageEl.textContent = t(message);
  detailEl.textContent = t(detail || '');
  cancelBtn.textContent = t('Cancel');
  confirmBtn.textContent = t('Confirm');
  detailEl.style.display = detail ? 'block' : 'none';

  registerModalOpen('confirmation');
  modal.classList.add('show');

  const closeModal = () => {
    modal.classList.remove('show');
    registerModalClose('confirmation');
    cancelBtn.removeEventListener('click', handleCancel);
    confirmBtn.removeEventListener('click', handleConfirm);
  };

  const handleCancel = () => {
    closeModal();
  };

  const handleConfirm = () => {
    closeModal();
    if (onConfirm) onConfirm();
  };

  cancelBtn.addEventListener('click', handleCancel);
  confirmBtn.addEventListener('click', handleConfirm);
}

function showDuplicateConfirmation(duplicate) {
  return new Promise(resolve => {
    const name = duplicate.name || t('Unknown');
    const source = duplicate.fromHistory ? 'download history' : 'Eagle library';
    let resolved = false;

    showConfirmation(
      'Duplicate Detected',
      t('This video already exists in your {source}:', { source: t(source) }),
      '"' + name + '"',
      () => { if (!resolved) { resolved = true; resolve(true); } }
    );

    // Override cancel to resolve false + customize button labels
    const cancelBtn = document.getElementById('confirmationCancelBtn');
    const confirmBtn = document.getElementById('confirmationConfirmBtn');
    cancelBtn.textContent = t('Skip');
    confirmBtn.textContent = t('Download Anyway');

    const handleSkip = () => {
      if (!resolved) { resolved = true; resolve(false); }
      // Restore default labels for other confirmations
      cancelBtn.textContent = t('Cancel');
      confirmBtn.textContent = t('Confirm');
    };
    cancelBtn.addEventListener('click', handleSkip, { once: true });

    // Also restore labels on confirm path
    confirmBtn.addEventListener('click', () => {
      cancelBtn.textContent = t('Cancel');
      confirmBtn.textContent = t('Confirm');
    }, { once: true });
  });
}

async function showLegalDisclaimer() {
  expandWindowForModal('legal');
  registerModalOpen('legal');

  const modal = document.getElementById('legalModal');
  const acceptBtn = document.getElementById('legalAcceptBtn');
  const declineBtn = document.getElementById('legalDeclineBtn');

  modal.classList.add('show');

  const handleAccept = async () => {
    modal.classList.remove('show');
    registerModalClose('legal');
    restoreWindowSize('legal');
    settings.legalAccepted = true;
    saveSettings();

    // Reset container scroll to top
    const container = document.querySelector('.container');
    if (container) {
      container.scrollTop = 0;
    }

    // Continue plugin initialization
    await initializePlugin();

    // Show tutorial on first run (after legal accept and plugin init)
    if (!settings.tutorialShown) {
      setTimeout(() => {
        showHelpTutorial(true);
      }, 300);
    }

    acceptBtn.removeEventListener('click', handleAccept);
    declineBtn.removeEventListener('click', handleDecline);
  };

  const handleDecline = async () => {
    modal.classList.remove('show');
    registerModalClose('legal');
    restoreWindowSize('legal');
    try { if (typeof eagle.window.hide === 'function') await eagle.window.hide(); } catch (e) {}
    window.close(); // Close plugin if user declines
    acceptBtn.removeEventListener('click', handleAccept);
    declineBtn.removeEventListener('click', handleDecline);
  };

  acceptBtn.addEventListener('click', handleAccept);
  declineBtn.addEventListener('click', handleDecline);
}

function readManifestForSelfCheck() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'));
  } catch (e) {
    return null;
  }
}

function countQueueByStatus() {
  const counts = {};
  state.downloadQueue.forEach((item) => {
    const key = item && item.status ? item.status : 'unknown';
    counts[key] = (counts[key] || 0) + 1;
  });
  return counts;
}

function previewTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('preview timeout after ' + timeoutMs + 'ms')), timeoutMs);
    Promise.resolve(promise)
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

window.runPreviewTimingSelfCheck = async function runPreviewTimingSelfCheck(url, options) {
  const opts = options || {};
  const timeoutMs = Number(opts.timeoutMs || 60000);
  const input = document.getElementById('videoUrl');
  const preview = document.getElementById('thumbnailPreview');
  const nameInput = document.getElementById('videoName');
  const startedAt = Date.now();

  if (!preview) return { ok: false, error: 'thumbnailPreview missing' };
  if (!url || !isValidUrl(url)) return { ok: false, error: 'invalid URL', url };

  const previous = {
    inputValue: input ? input.value : '',
    namePlaceholder: nameInput ? nameInput.placeholder : '',
    className: preview.className,
    innerHTML: preview.innerHTML,
    title: preview.dataset.title || '',
    thumbnail: preview.dataset.thumbnail || '',
    rawThumbnail: preview.dataset.rawThumbnail || ''
  };

  try {
    if (input) {
      input.value = url;
      validateUrl(url);
    }
    preview.dataset.title = '';
    preview.dataset.thumbnail = '';
    preview.dataset.rawThumbnail = '';
    preview.innerHTML = '';
    preview.classList.remove('show');

    const title = await previewTimeout(fetchThumbnailPreview(url), timeoutMs);
    const result = {
      ok: false,
      url,
      ms: Date.now() - startedAt,
      title: preview.dataset.title || title || '',
      thumbnail: preview.dataset.thumbnail || '',
      rawThumbnail: preview.dataset.rawThumbnail || '',
      pendingPreviews: state.pendingPreviews.size
    };
    const hasTitle = !!result.title && result.title !== 'Unknown';
    const hasThumbnail = !!result.thumbnail || opts.thumbnailRequired === false;
    result.ok = hasTitle && hasThumbnail;
    if (!result.ok) {
      result.error = !hasTitle ? 'missing title' : 'missing thumbnail';
    }
    return result;
  } catch (error) {
    return {
      ok: false,
      url,
      ms: Date.now() - startedAt,
      error: error && error.message ? error.message : String(error),
      title: preview.dataset.title || '',
      thumbnail: preview.dataset.thumbnail || '',
      rawThumbnail: preview.dataset.rawThumbnail || ''
    };
  } finally {
    if (opts.restore !== false) {
      if (input) {
        input.value = previous.inputValue;
        validateUrl(previous.inputValue || '');
      }
      if (nameInput) nameInput.placeholder = previous.namePlaceholder;
      preview.className = previous.className;
      preview.innerHTML = previous.innerHTML;
      preview.dataset.title = previous.title;
      preview.dataset.thumbnail = previous.thumbnail;
      preview.dataset.rawThumbnail = previous.rawThumbnail;
    }
  }
};

window.runThumbnailFetchSelfCheck = async function runThumbnailFetchSelfCheck(url, options) {
  const opts = options || {};
  const startedAt = Date.now();
  const calls = [];
  const fakeItem = {
    id: 'thumbnail-fetch-self-check',
    name: 'Thumbnail Fetch Self Check',
    url,
    thumbnail: null,
    setCustomThumbnail: async (thumbPath) => {
      let size = 0;
      let exists = false;
      try {
        exists = fs.existsSync(thumbPath);
        size = exists ? fs.statSync(thumbPath).size : 0;
      } catch {}
      calls.push({
        fileName: path.basename(thumbPath || ''),
        exists,
        size
      });
      if (opts.rejectSetCustomThumbnail) throw new Error('forced setCustomThumbnail failure');
    }
  };

  try {
    await fetchOneThumbnail(fakeItem);
  } catch (error) {
    return {
      ok: false,
      url,
      error: error && error.message ? error.message : String(error),
      setCustomThumbnailCalls: calls.length,
      calls,
      ms: Date.now() - startedAt
    };
  }

  const lastCall = calls[calls.length - 1] || {};
  return {
    ok: calls.length === 1 && lastCall.exists === true && Number(lastCall.size || 0) > 500,
    url,
    thumbnailBytes: Number(lastCall.size || 0),
    setCustomThumbnailCalls: calls.length,
    calls,
    ms: Date.now() - startedAt
  };
};

window.rebuildSmartSortLibraryIndex = function rebuildSmartSortLibraryIndexForTests(options) {
  return rebuildActiveSmartSortLibraryIndex(Object.assign({ background: false, silent: true }, options || {}));
};

window.runSmartSortProbe = async function runSmartSortProbe(items, options) {
  const opts = options || {};
  if (opts.rebuildIndex) {
    await rebuildActiveSmartSortLibraryIndex({ background: false, silent: true });
  }
  const inputItems = Array.isArray(items) ? items : [items];
  const flatFolders = buildSmartFolderContext('flat');
  const treeContext = buildSmartFolderContext('tree');
  const results = [];
  for (const raw of inputItems) {
    const item = Object.assign({}, raw || {});
    const expectedFolderPath = item.expectedFolderPath || '';
    delete item.expectedFolderPath;
    if (!item.meta) item.meta = {};
    if (!item.meta.domain && item.url) {
      try { item.meta.domain = new URL(item.url).hostname.replace(/^www\./, '').toLowerCase(); } catch (e) {}
    }
    const result = await smartSort.suggest(item, flatFolders, treeContext);
    results.push({
      name: item.name || item.displayName || '',
      url: item.url || '',
      expectedFolderPath: expectedFolderPath,
      suggestions: result && result.suggestions || [],
      rule: result && result.rule || null
    });
  }
  return {
    libraryPath: getActiveLibraryPath(),
    index: {
      source: activeSmartSortIndex.source || '',
      itemCount: activeSmartSortIndex.itemCount || 0,
      folderCount: activeSmartSortIndex.flatFolders ? activeSmartSortIndex.flatFolders.length : 0,
      profileCount: activeSmartSortIndex.profiles ? Object.keys(activeSmartSortIndex.profiles).length : 0,
      warnings: activeSmartSortIndex.warnings || []
    },
    results: results
  };
};

window.runDashboardSelfCheck = function runDashboardSelfCheck() {
  const requiredIds = [
    'loadingScreen',
    'downloadForm',
    'videoUrl',
    'downloadBtn',
    'thumbnailPreview',
    'queueList',
    'queueCount',
    'topHelpBtn',
    'settingsBtn',
    'historyBtn',
    'smartSortHistoryBtn',
    'smartSortHistoryModal',
    'smartSortHistoryList',
    'helpModal',
    'helpGotItBtn',
    'ytDlpWarning'
  ];
  const missing = requiredIds.filter((id) => !document.getElementById(id));
  const manifest = readManifestForSelfCheck();
  const manifestVersion = manifest && manifest.version ? String(manifest.version) : null;
  const pluginVersion = String(PLUGIN_VERSION || '').replace(/^v/i, '');
  const versionAligned = !manifestVersion || manifestVersion === pluginVersion;
  const loading = document.getElementById('loadingScreen');
  const loadingVisible = !!loading && !loading.classList.contains('hidden') && getComputedStyle(loading).display !== 'none';
  const queueCounts = countQueueByStatus();
  const warnings = [];

  if (!state.ytDlpPath) warnings.push('yt-dlp not resolved');
  if (!state.resolvedFfmpegPath) warnings.push('FFmpeg not resolved');
  if (!state.resolvedDenoPath) warnings.push('Deno not resolved');
  if (loadingVisible) warnings.push('loading screen visible');
  const sanitizerCanary = {
    attrEscapesQuotes: escapeAttr('"x\'y`').includes('&quot;') && escapeAttr('"x\'y`').includes('&#39;'),
    duplicateWarningUsesText: true
  };
  const dialogChecks = getDialogOverlays().map((modal) => ({
    id: modal.id || null,
    role: modal.getAttribute('role'),
    ariaModal: modal.getAttribute('aria-modal'),
    tabIndex: modal.getAttribute('tabindex')
  }));

  return {
    ok: missing.length === 0 && versionAligned && sanitizerCanary.attrEscapesQuotes,
    missing,
    warnings,
    readyState: document.readyState,
    title: document.title,
    version: {
      plugin: PLUGIN_VERSION,
      manifest: manifestVersion,
      aligned: versionAligned
    },
    dependencies: {
      ytdlp: !!state.ytDlpPath,
      ffmpeg: !!state.resolvedFfmpegPath,
      deno: !!state.resolvedDenoPath
    },
    settings: {
      schemaVersion: settings.schemaVersion || null,
      clipboardListener: !!settings.clipboardListener,
      autoDownload: !!settings.autoDownload,
      duplicateDetection: true,
      playlistDetection: true,
      headlessExtraction: true,
      sourceHealthCheck: true,
      sourceCheckOnStartup: true,
      botSyncPollIntervalSeconds: BOT_SYNC_POLL_INTERVAL_SECONDS,
      botSyncEnabled: !!settings.botSyncEnabled,
      smartSort: !!settings.smartSort,
      smartSortAutoSuggest: settings.smartSortAutoSuggest !== false,
      smartSortThreshold: settings.smartSortThreshold || 5,
      smartSortRules: smartSort.getRules ? smartSort.getRules().length : 0,
      geminiConfigured: aiSort.isKeyConfigured ? aiSort.isKeyConfigured() : !!settings.geminiApiKey
    },
    smartSortIndex: {
      libraryPath: getActiveLibraryPath(),
      source: activeSmartSortIndex.source || '',
      itemCount: activeSmartSortIndex.itemCount || 0,
      folderCount: activeSmartSortIndex.flatFolders ? activeSmartSortIndex.flatFolders.length : 0,
      profileCount: activeSmartSortIndex.profiles ? Object.keys(activeSmartSortIndex.profiles).length : 0
    },
    queue: {
      total: state.downloadQueue.length,
      byStatus: queueCounts,
      activeProcesses: state.activeProcesses.size,
      pendingPreviews: state.pendingPreviews.size
    },
    sanitizer: sanitizerCanary,
    dialogs: dialogChecks
  };
};

window.runBotSelfCheck = function runBotSelfCheck() {
  const enabled = !!settings.botSyncEnabled;
  const discordConfigured = !!settings.discordBotToken && !!(settings.discordChannelId || settings.discordUserId);
  const telegramConfigured = !!settings.telegramBotToken;
  const warnings = [];

  if (enabled && !discordConfigured && !telegramConfigured) {
    warnings.push('bot sync enabled but no Discord or Telegram bot is configured');
  }

  let connection = null;
  let stats = null;
  let errors = [];
  let pendingCount = null;
  let polling = null;

  try { connection = botSync.getConnectionState ? botSync.getConnectionState() : null; } catch (_) {}
  try { stats = botSync.getSyncStats ? botSync.getSyncStats() : null; } catch (_) {}
  try { errors = botSync.getErrorLog ? botSync.getErrorLog().slice(0, 10) : []; } catch (_) {}
  try { pendingCount = botSync.getPendingCount ? botSync.getPendingCount() : null; } catch (_) {}
  try { polling = botSync.isPolling ? botSync.isPolling() : null; } catch (_) {}

  return {
    ok: !enabled || discordConfigured || telegramConfigured,
    enabled,
    configured: {
      discord: discordConfigured,
      telegram: telegramConfigured
    },
    polling,
    pollIntervalSeconds: BOT_SYNC_POLL_INTERVAL_SECONDS,
    pendingCount,
    connection,
    stats,
    recentErrors: errors,
    warnings
  };
};
