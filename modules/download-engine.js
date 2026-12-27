const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');

const state = require('./state');
const headless = require('./headless-extractor');
const siteProfiles = require('./site-profiles');
const siteResolver = require('./site-resolver');
const cookieSourceResolver = require('./cookie-source-resolver');
const commandUtils = require('./command-utils');
const processRegistry = require('./process-registry');
const xMediaResolver = require('./x-media-resolver');

let callbacks = {};

const HTTP_TIMEOUT = 120000; // 2 minutes socket timeout for direct HTTP downloads
const DOWNLOAD_INACTIVITY_TIMEOUT = 300000; // 5 minutes of no progress before timing out yt-dlp
const MAX_HTTP_REDIRECTS = 8;
const TITLE_FALLBACK_NOTICE_COOLDOWN_MS = 15000;
const PRE_IMPORT_METADATA_WAIT_MS = 12000;
let lastTitleFallbackNoticeAt = 0;

function isQueueItemCancelled(queueItem) {
  return queueItem && queueItem.status === 'cancelled';
}

function throwIfCancelled(queueItem) {
  if (isQueueItemCancelled(queueItem)) throw new Error('cancelled');
}

function cleanupOwnedTempFile(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (e) {
    try { eagle.log.warn('Could not remove temp file ' + path.basename(filePath) + ': ' + e.message); } catch {}
  }
}

function redactSensitiveUrl(url) {
  try {
    const parsed = new URL(url);
    const sensitive = /^(token|auth|sig|signature|expires|expire|key|policy|credential|x-amz-|x-goog-|hdnts|hdntl)/i;
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (sensitive.test(key)) parsed.searchParams.set(key, '[redacted]');
    }
    return parsed.toString();
  } catch {
    return String(url || '').replace(/([?&](?:token|auth|sig|signature|key)=)[^&\s]+/ig, '$1[redacted]');
  }
}

// Stable hash of a URL for resumable temp filenames
function urlHash(url) {
  return crypto.createHash('md5').update(url).digest('hex').slice(0, 12);
}

// Build shared yt-dlp args used by both primary download and HLS fallback
function buildBaseYtDlpArgs(outputFile, options) {
  const opts = options || {};
  const args = [
    '--no-playlist',
    '--no-mtime',
    '--newline',
    '--progress',
    '--no-colors',
    '--encoding', 'utf-8',
    '-o', outputFile,
    '--extractor-retries', '3',
    '--file-access-retries', '3',
    '--fragment-retries', '10',
    '--retries', '10',
    '--retry-sleep', 'fragment:exp=1:8',
    '--user-agent', state.USER_AGENT,
    '--extractor-args', 'generic:impersonate',
    '--continue'
  ];
  if (opts.formatString) args.push('-f', opts.formatString);
  if (opts.useImpersonate) args.push('--impersonate', 'chrome');
  if (!opts.skipCookies) {
    if (Array.isArray(opts.cookieArgs) && opts.cookieArgs.length > 0) args.push(...opts.cookieArgs);
    else if (opts.cookiesPath) args.push('--cookies', opts.cookiesPath);
    else addCookieArgs(args);
  }
  if (opts.ffmpegPath) args.push('--ffmpeg-location', opts.ffmpegPath);
  if (opts.referer) args.push('--referer', opts.referer);
  if (opts.socketTimeout) args.push('--socket-timeout', String(opts.socketTimeout));
  if (state.settings.proxyUrl) args.push('--proxy', state.settings.proxyUrl);
  addJsRuntimeArgs(args);
  return args;
}

function getPrimarySessionDomain(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'youtu.be' || host.endsWith('.youtube.com') || host === 'youtube.com' || host === 'music.youtube.com') {
      return 'youtube.com';
    }
    return host;
  } catch {
    return '';
  }
}

function getSessionDomainsForUrl(url) {
  const primary = getPrimarySessionDomain(url);
  if (!primary) return [];
  if (primary === 'youtube.com') return ['youtube.com', 'youtu.be', 'google.com'];
  return [primary];
}

function normalizeSessionCaptureUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      if (id) return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
    }
  } catch {}
  return url;
}

function hasSavedSessionForUrl(url) {
  const pluginRoot = path.join(__dirname, '..');
  const sessionStore = require('./session-store');
  return getSessionDomainsForUrl(url).some(domain => {
    try { return sessionStore.hasSession(domain, pluginRoot); } catch { return false; }
  });
}

function hasConfiguredCookieSource(url) {
  return (state.settings.cookieMethod === 'browser' && state.settings.cookieBrowser)
    || (state.settings.cookieMethod === 'file' && state.settings.cookiesPath)
    || (url && hasSavedSessionForUrl(url));
}

function shouldPreferNoCookiesFirst(url) {
  if (!hasConfiguredCookieSource(url)) return false;
  try {
    const host = new URL(url).hostname;
    return host.includes('youtube.com') || host.includes('youtu.be') || host.includes('music.youtube.com');
  } catch {
    return false;
  }
}

function shouldUseImpersonateFirst(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return host === 'pornhub.com' || host.endsWith('.pornhub.com');
  } catch {
    return false;
  }
}

function looksLikeCookieRecoverableAuthError(output) {
  const lower = String(output || '').toLowerCase();
  return lower.includes('sign in')
    || lower.includes('login')
    || lower.includes('authentication')
    || lower.includes('cookies')
    || lower.includes('confirm your age')
    || lower.includes('private video')
    || lower.includes('members-only');
}

function isYouTubeDomain(domain) {
  const normalized = String(domain || '').replace(/^www\./, '').toLowerCase();
  return normalized === 'youtube.com'
    || normalized === 'youtu.be'
    || normalized === 'music.youtube.com'
    || normalized.endsWith('.youtube.com');
}

function shouldSkipFallbackAfterYtDlpError(err, url) {
  const message = String((err && err.message) || err || '').toLowerCase();
  const domain = getPrimarySessionDomain(url);
  if (domain !== 'youtube.com') return false;
  return message.includes('youtube rejected the configured cookies')
    || message.includes('youtube cookies expired')
    || (message.includes('sign in to confirm') && message.includes('not a bot'))
    || message.includes('login required')
    || message.includes('enable browser cookies')
    || message.includes('deno is required for youtube');
}

// Build yt-dlp format string from quality setting and bitrate cap
function buildFormatString(quality, isAudioOnly) {
  if (isAudioOnly) return 'bestaudio/best';
  const maxBr = state.settings.maxBitrateMbps || 0;
  const maxBrKbps = maxBr * 1000;
  if (maxBr > 0) {
    if (quality === '1080p') return `bestvideo[height<=1080][tbr<=${maxBrKbps}]+bestaudio/bestvideo[height<=1080]+bestaudio/best[height<=1080]`;
    if (quality === '720p') return `bestvideo[height<=720][tbr<=${maxBrKbps}]+bestaudio/bestvideo[height<=720]+bestaudio/best[height<=720]`;
    if (quality === '480p') return `bestvideo[height<=480][tbr<=${maxBrKbps}]+bestaudio/bestvideo[height<=480]+bestaudio/best[height<=480]`;
    return `bestvideo[tbr<=${maxBrKbps}]+bestaudio/bestvideo+bestaudio/b[format_id~=high]/best`;
  }
  if (quality === '1080p') return 'bestvideo[height<=1080]+bestaudio/best[height<=1080]';
  if (quality === '720p') return 'bestvideo[height<=720]+bestaudio/best[height<=720]';
  if (quality === '480p') return 'bestvideo[height<=480]+bestaudio/best[height<=480]';
  return 'bestvideo+bestaudio/b[format_id~=high]/best';
}

// Track what retry strategies have been attempted per download
function createDownloadContext() {
  return {
    attempts: 0,
    triedGeneric: false,
    triedImpersonate: false,
    triedNoCookies: false,
    triedPageScrape: false,
    triedHeadless: false,
    triedQualityDowngrade: false,
    triedArchive: false,
    lastError: null,
    triedUrls: []
  };
}

// Unescape JS/JSON string escapes and HTML entities commonly found in scraped video URLs
function unescapeVideoUrl(url) {
  if (!url) return url;
  return url
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, '/')
    .replace(/\\\\/g, '/')
    .replace(/&amp;/g, '&');
}

function stripHtmlText(value) {
  return String(value || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/gi, '"').replace(/&#34;/g, '"')
    .replace(/&amp;/gi, '&').replace(/&#38;/g, '&')
    .replace(/&apos;/gi, "'").replace(/&#39;/g, "'").replace(/&#x27;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectPageAccessBlock(html, url) {
  if (!html) return null;
  const text = stripHtmlText(html).toLowerCase();
  let domain = 'This page';
  try { domain = new URL(url).hostname.replace(/^www\./, ''); } catch {}

  if (/turnstile|captcha|verify you are human|cloudflare/i.test(text)) {
    return {
      type: 'captcha',
      message: domain + ' is showing a bot/captcha challenge before the video.',
      fix: 'Open a saved login/session for this site or retry later.'
    };
  }

  if (/patrons?\s+only|subscribers?\s+only|members?\s+only|premium\s+only/i.test(text)) {
    return {
      type: 'auth',
      message: domain + ' requires login or paid access for this video.',
      fix: 'Capture/login with an account that can view the video, then retry.'
    };
  }

  if (/to watch[^.]{0,80}log\s*in|for video playback[^.]{0,80}log\s*in|please\s+log\s*in|login required/i.test(text)) {
    return {
      type: 'auth',
      message: domain + ' requires login to watch this video.',
      fix: 'Capture/login with an account that can view the video, then retry.'
    };
  }

  return null;
}

function createPageAccessBlockError(block) {
  const err = new Error(block.message);
  err.code = 'PAGE_ACCESS_BLOCK';
  err.accessBlock = block;
  return err;
}

function getPageFallbackUrls(url) {
  const urls = [url];
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '');
    if (host === '24av.net' && /\/v\/[^/?#]+/i.test(parsed.pathname)) {
      const alt = new URL(parsed.toString());
      alt.protocol = 'https:';
      alt.hostname = 'javxx.com';
      const altUrl = alt.toString();
      if (!urls.includes(altUrl)) urls.push(altUrl);
    }
  } catch {}
  return urls;
}

// Permanent content failures that should NOT count against a download method's profile
const PERMANENT_PATTERNS = ['unavailable', 'removed', 'deleted', 'private',
  'geo', 'copyright', 'drm', 'does not exist', 'not started', 'premiere'];

function isPermanentFailure(msg) {
  const lower = (msg || '').toLowerCase();
  return PERMANENT_PATTERNS.some(p => lower.includes(p));
}

function notifyTitleFallback() {
  if (!callbacks.showStatus) return;
  const now = Date.now();
  if ((now - lastTitleFallbackNoticeAt) < TITLE_FALLBACK_NOTICE_COOLDOWN_MS) return;
  lastTitleFallbackNoticeAt = now;
  callbacks.showStatus('Could not read title metadata; using URL-based name.', 'warning');
}

function init(cb) {
  callbacks = cb;
  headless.init({
    killProcess: cb.killProcess,
    getBrowserDefinitions: cb.getBrowserDefinitions
  });
}

function isPreImportMetadataEnabled() {
  const s = state.settings || {};
  return !!(callbacks && callbacks.onMetadataReady && (
    s.smartSort || s.aiAutoTags || s.aiTitleCleanup || s.aiAnnotation || s.aiSmartRename
  ));
}

function waitForPromise(promise, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true, value: null });
    }, timeoutMs);
    Promise.resolve(promise).then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ timedOut: false, value });
    }).catch((error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ timedOut: false, error });
    });
  });
}

async function runMetadataReady(queueItem, opts) {
  if (!queueItem || !isPreImportMetadataEnabled()) return false;
  if (queueItem._metadataReadyDone) return true;

  if (!queueItem._metadataReadyPromise) {
    queueItem._metadataReadyPromise = Promise.resolve()
      .then(() => callbacks.onMetadataReady(queueItem))
      .then(() => {
        queueItem._metadataReadyDone = true;
        return true;
      })
      .catch((err) => {
        try { eagle.log.warn('Pre-import metadata step failed: ' + ((err && err.message) || String(err))); } catch {}
        return false;
      });
  }

  const waited = await waitForPromise(queueItem._metadataReadyPromise, (opts && opts.timeoutMs) || PRE_IMPORT_METADATA_WAIT_MS);
  if (waited.timedOut) {
    try { eagle.log.warn('Pre-import metadata step timed out; importing with current folder/tags'); } catch {}
    return false;
  }
  return waited.value === true;
}

async function waitForPreImportMetadata(queueItem, opts) {
  if (!queueItem || !isPreImportMetadataEnabled()) return false;
  if (queueItem._metadataReadyDone) return true;

  const timeoutMs = (opts && opts.timeoutMs) || PRE_IMPORT_METADATA_WAIT_MS;
  if (queueItem._titlePromise && !queueItem._metadataReadyPromise) {
    const titleWait = await waitForPromise(queueItem._titlePromise, timeoutMs);
    if (titleWait.timedOut) {
      try { eagle.log.warn('Title metadata still pending; running smart sort with current metadata'); } catch {}
    }
  }

  if (queueItem._metadataReadyDone) return true;
  return runMetadataReady(queueItem, { timeoutMs });
}

function buildYtDlpEnv() {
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

function addJsRuntimeArgs(args) {
  if (state.resolvedDenoPath) {
    args.push('--js-runtimes', 'deno');
    args.push('--js-runtimes', 'node');
  }
}

// Pre-copy browser cookie DB so yt-dlp can read it while the browser is running.
// yt-dlp's own copy fails on Windows when the DB is locked by the browser process,
// but Node.js fs.copyFileSync can read it fine (shared read access).
const cookieCopyCache = new Map();
const COOKIE_COPY_MAX_AGE = 5 * 60 * 1000; // refresh copy every 5 min

function getBrowserCookiePaths(browserId) {
  const appData = process.env.APPDATA || '';
  const localAppData = process.env.LOCALAPPDATA || '';
  const configs = {
    opera: {
      roots: [
        path.join(appData, 'Opera Software', 'Opera GX Stable'),
        path.join(appData, 'Opera Software', 'Opera Stable')
      ],
      cookieRel: path.join('Default', 'Network', 'Cookies'),
      localStateRel: 'Local State'
    },
    chrome: {
      roots: [path.join(localAppData, 'Google', 'Chrome', 'User Data')],
      cookieRel: path.join('Default', 'Network', 'Cookies'),
      localStateRel: 'Local State'
    },
    edge: {
      roots: [path.join(localAppData, 'Microsoft', 'Edge', 'User Data')],
      cookieRel: path.join('Default', 'Network', 'Cookies'),
      localStateRel: 'Local State'
    },
    brave: {
      roots: [path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data')],
      cookieRel: path.join('Default', 'Network', 'Cookies'),
      localStateRel: 'Local State'
    }
  };
  return configs[browserId] || null;
}

function ensureCookieCopy(browserId) {
  // Return cached copy if fresh enough
  const cacheKey = String(browserId || '').toLowerCase();
  const cached = cookieCopyCache.get(cacheKey);
  if (cached && (Date.now() - cached.time) < COOKIE_COPY_MAX_AGE) {
    const cachedCookies = path.join(cached.dir, 'Cookies');
    if (fs.existsSync(cachedCookies)) return cached.dir;
    cookieCopyCache.delete(cacheKey); // cache file missing — force refresh
  }

  const config = getBrowserCookiePaths(browserId);
  if (!config) return null;

  // Find the first existing root
  let rootDir = null;
  for (const r of config.roots) {
    if (fs.existsSync(r)) { rootDir = r; break; }
  }
  if (!rootDir) return null;

  const cookieSrc = path.join(rootDir, config.cookieRel);
  if (!fs.existsSync(cookieSrc)) return null;

  try {
    const tmpDir = path.join(state.tempDir || os.tmpdir(), 'vdl_cookie_copy_' + cacheKey);
    fs.mkdirSync(tmpDir, { recursive: true });

    // Copy main cookie DB (required)
    // Try Node.js first; if the DB is locked by the running browser, fall back to
    // PowerShell's Copy-Item which uses permissive Windows file-sharing flags.
    const cookieDest = path.join(tmpDir, 'Cookies');
    try {
      fs.copyFileSync(cookieSrc, cookieDest);
    } catch (copyErr) {
      eagle.log.warn('Cookie DB direct copy failed (' + (copyErr.message || String(copyErr)) + '), trying PowerShell fallback...');
      commandUtils.copyFileViaPowerShell(cookieSrc, cookieDest, { timeout: 8000 });
      eagle.log.info('Cookie DB copied via PowerShell fallback');
    }

    // Copy WAL/journal files — non-fatal if locked by running browser
    for (const ext of ['-journal', '-wal', '-shm']) {
      const src = cookieSrc + ext;
      if (!fs.existsSync(src)) continue;
      try {
        fs.copyFileSync(src, path.join(tmpDir, 'Cookies' + ext));
      } catch (walErr) {
        eagle.log.warn('Cookie WAL copy skipped (' + ext + '): ' + (walErr.message || String(walErr)));
      }
    }

    // Copy Local State (contains decryption key)
    const localStateSrc = path.join(rootDir, config.localStateRel);
    if (fs.existsSync(localStateSrc)) {
      fs.copyFileSync(localStateSrc, path.join(tmpDir, 'Local State'));
    }

    cookieCopyCache.set(cacheKey, { dir: tmpDir, time: Date.now() });
    return tmpDir;
  } catch (e) {
    eagle.log.warn('Cookie DB pre-copy failed: ' + (e.message || String(e)));
    return null;
  }
}

function escapeNetscapeCookieValue(value) {
  return String(value == null ? '' : value).replace(/[\r\n\t]/g, ' ');
}

function writeSessionCookiesTxt(sessionData, filePath) {
  if (!sessionData || !Array.isArray(sessionData.cookies) || sessionData.cookies.length === 0) {
    return false;
  }
  const lines = [
    '# Netscape HTTP Cookie File',
    '# Generated from Video Downloader captured session'
  ];
  sessionData.cookies.forEach(cookie => {
    if (!cookie || !cookie.name || !cookie.domain) return;
    const domain = String(cookie.domain);
    const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const cookiePath = cookie.path || '/';
    const secure = cookie.secure ? 'TRUE' : 'FALSE';
    const expires = Number(cookie.expires || cookie.expirationDate || 0);
    const expiryText = Number.isFinite(expires) && expires > 0 ? String(Math.floor(expires)) : '0';
    lines.push([
      domain,
      includeSubdomains,
      cookiePath,
      secure,
      expiryText,
      escapeNetscapeCookieValue(cookie.name),
      escapeNetscapeCookieValue(cookie.value)
    ].join('\t'));
  });
  if (lines.length <= 2) return false;
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
  return true;
}

function createSavedSessionCookiesFile(url, queueItem) {
  const sessionStore = require('./session-store');
  const pluginRoot = path.join(__dirname, '..');
  let session = null;
  for (const domain of getSessionDomainsForUrl(url)) {
    session = sessionStore.loadSession(domain, pluginRoot);
    if (session && Array.isArray(session.cookies) && session.cookies.length > 0) break;
  }
  if (!session || !Array.isArray(session.cookies) || session.cookies.length === 0) return null;
  if (getPrimarySessionDomain(url) === 'youtube.com' && !session.cookies.some(headless.isYouTubeAuthCookie)) {
    eagle.log.warn('Saved YouTube session has no auth cookies; ignoring captured visitor-only session');
    return null;
  }

  const tmpRoot = state.tempDir || os.tmpdir();
  const filePath = path.join(tmpRoot, `eagle_session_cookies_${urlHash(url)}_${Date.now()}.txt`);
  if (!writeSessionCookiesTxt(session, filePath)) return null;
  if (queueItem && Array.isArray(queueItem.tempFiles)) queueItem.tempFiles.push(filePath);
  return filePath;
}

function getBrowserCookieArg(browserId) {
  return cookieSourceResolver.getBrowserCookieArg(browserId);
}

function addCookieArgs(args) {
  if (state.settings.cookieMethod === 'browser' && state.settings.cookieBrowser) {
    const browserId = state.settings.cookieBrowser;
    const copyDir = browserId === 'opera' ? ensureCookieCopy(browserId) : null;
    const cookieArg = cookieSourceResolver.resolveBrowserCookieArgForExport(browserId, copyDir);
    if (cookieArg) {
      args.push('--cookies-from-browser', cookieArg);
    }
  } else if (state.settings.cookieMethod === 'file' && state.settings.cookiesPath && fs.existsSync(state.settings.cookiesPath)) {
    args.push('--cookies', state.settings.cookiesPath);
  }
}

// Quick ffprobe duration (seconds) — returns 0 on failure
function probeDuration(filePath, ffmpegPath) {
  return probeVideoInfo(filePath, ffmpegPath).then(info => info.duration);
}

// Probe duration + resolution — returns { duration, width, height }
function probeVideoInfo(filePath, ffmpegPath) {
  const empty = { duration: 0, width: 0, height: 0 };
  if (!ffmpegPath) return Promise.resolve(empty);
  const ffprobePath = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
  if (!fs.existsSync(ffprobePath)) return Promise.resolve(empty);
  return new Promise(resolve => {
    let settled = false;
    const settle = (val) => { if (!settled) { settled = true; resolve(val); } };
    const proc = spawn(ffprobePath, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:format=duration',
      '-of', 'json', filePath
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.on('data', d => { out += d; });
    proc.on('close', () => {
      try {
        const json = JSON.parse(out);
        const stream = (json.streams && json.streams[0]) || {};
        const fmt = json.format || {};
        settle({
          duration: parseFloat(fmt.duration) || 0,
          width: parseInt(stream.width) || 0,
          height: parseInt(stream.height) || 0
        });
      } catch { settle(empty); }
    });
    proc.on('error', () => settle(empty));
    setTimeout(() => { try { proc.kill(); } catch {} settle(empty); }, 5000);
  });
}

// Read image dimensions from PNG/JPEG file header — no library needed
function readImageDimensions(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, buf, 0, 65536, 0);
    fs.closeSync(fd);
    // PNG: 8-byte sig, IHDR chunk at offset 8 (len+type+w+h), width at 16, height at 20
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    // JPEG: FF D8, scan for SOF0/SOF1/SOF2 marker
    if (buf[0] === 0xFF && buf[1] === 0xD8) {
      let i = 2;
      while (i < bytesRead - 9) {
        if (buf[i] !== 0xFF) break;
        const marker = buf[i + 1];
        if ((marker >= 0xC0 && marker <= 0xC3) || marker === 0xC5 || marker === 0xC6 || marker === 0xC7) {
          return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
        }
        const segLen = buf.readUInt16BE(i + 2);
        i += 2 + segLen;
      }
    }
    return null;
  } catch { return null; }
}

// Extract frame at ~10% into video using ffmpeg
async function extractFrameAt10Percent(videoPath, ffmpegPath) {
  if (!ffmpegPath || !fs.existsSync(videoPath)) return null;
  try {
    const info = await probeVideoInfo(videoPath, ffmpegPath);
    if (!info.duration || info.duration < 1) return null;
    const seekSecs = Math.max(1, info.duration * 0.1).toFixed(2);
    const outPath = path.join(os.tmpdir(), 'eagle_frame_' + Date.now() + '.jpg');
    await new Promise((resolve, reject) => {
      const proc = spawn(ffmpegPath, [
        '-ss', seekSecs, '-i', videoPath,
        '-frames:v', '1', '-vf', 'scale=-2:720', '-q:v', '3', '-y', outPath
      ], { windowsHide: true });
      let done = false;
      const finish = (ok) => { if (!done) { done = true; ok ? resolve() : reject(new Error('ffmpeg frame failed')); } };
      proc.on('close', code => finish(code === 0));
      proc.on('error', () => finish(false));
      setTimeout(() => { try { proc.kill(); } catch {} finish(false); }, 15000);
    });
    return fs.existsSync(outPath) ? outPath : null;
  } catch { return null; }
}

// Check if two aspect ratios match within 15% relative tolerance
function ratiosMatch(r1, r2) {
  if (!r1 || !r2) return true; // can't determine — assume ok
  return Math.abs(r1 - r2) / Math.max(r1, r2) <= 0.15;
}

// Resolve FFmpeg through Eagle, plugin-wide shared-bin, legacy local files, then PATH.
async function resolveFfmpegPath() {
  try {
    const ffmpeg = eagle.extraModule && eagle.extraModule.ffmpeg;
    if (ffmpeg && await ffmpeg.isInstalled()) {
      const paths = await ffmpeg.getPaths();
      state.resolvedFfmpegPath = paths.ffmpeg;
      return paths.ffmpeg;
    }
  } catch {}
  const ffmpegExe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [state.resolvedFfmpegPath];
  try {
    const userData = await eagle.app.getPath('userData');
    candidates.push(path.join(userData, 'shared-bin', ffmpegExe));
  } catch {}
  candidates.push(path.join(__dirname, '..', ffmpegExe), path.join(__dirname, '..', 'Bin', ffmpegExe));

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

// Extract a readable title from URL path slug (e.g. /video/fischl-x-slime-hmv_668bf319... → "Fischl X Slime Hmv")
function extractTitleFromUrl(url) {
  try {
    const urlObj = new URL(url);
    const host = urlObj.hostname.replace(/^www\./, '');
    const segments = urlObj.pathname.split('/').filter(Boolean);

    // Instagram: /reel/CODE or /p/CODE or /USERNAME/reel/CODE
    if (host === 'instagram.com') {
      const code = segments.find((_, i) => (segments[i - 1] === 'reel' || segments[i - 1] === 'p'));
      const user = segments.find(s => s !== 'reel' && s !== 'p' && s !== code);
      return user ? `Instagram - ${user}` : `Instagram_${code || Date.now().toString(36)}`;
    }

    // Twitter/X: /USERNAME/status/ID
    if (host === 'twitter.com' || host === 'x.com') {
      const user = segments[0];
      return user && user !== 'status' ? `X - ${user}` : `X_${Date.now().toString(36)}`;
    }

    // TikTok: /@USERNAME/video/ID
    if (host.includes('tiktok.com')) {
      const user = segments.find(s => s.startsWith('@'));
      return user ? `TikTok - ${user.slice(1)}` : `TikTok_${Date.now().toString(36)}`;
    }

    // Generic: last meaningful path segment
    const slug = segments[segments.length - 1] || '';
    const cleaned = slug
      .replace(/_[a-f0-9]{20,}$/i, '')  // strip trailing hash IDs
      .replace(/^\d+-/, '');              // strip leading numeric IDs (e.g. "55162-")
    const title = cleaned
      .replace(/[-_]+/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase())
      .trim();
    return title || `Video_${Date.now().toString(36)}`;
  } catch {
    return `Video_${Date.now().toString(36)}`;
  }
}

// Clean yt-dlp / page titles: strip site name suffixes, trailing counters, junk
function cleanVideoTitle(title) {
  if (!title) return title;
  return title
    // Decode HTML entities from og:title / page scrape (yt-dlp JSON is already decoded)
    .replace(/&quot;/gi, '"').replace(/&#34;/g, '"')
    .replace(/&amp;/gi, '&').replace(/&#38;/g, '&')
    .replace(/&apos;/gi, "'").replace(/&#39;/g, "'").replace(/&#x27;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\.(mp4|webm|mkv|mov|avi|flv|mp3|m4a|wav|ogg|aac)$/i, '')
    .replace(/\[[^\]]*(hd|uhd|4k|8k|2160p|1440p|1080p|720p|480p|60fps|120fps|official|download)[^\]]*\]/gi, ' ')
    .replace(/\([^)]*(official|audio|video|lyrics?|hd|uhd|4k|8k|2160p|1440p|1080p|720p|480p|60fps|120fps|remaster|download)[^)]*\)/gi, ' ')
    // Strip " - SiteName.com" or " | SiteName" suffix (common in page <title> tags)
    .replace(/\s*[-|–—]\s*[A-Za-z0-9]+\.(com|net|org|io|tv|xxx|tube)(\/\S*)?\s*$/i, '')
    // Strip trailing " (N)" duplicate counters from previous queue persistence
    .replace(/\s*\(\d+\)\s*$/, '')
    .replace(/\s*[-|]\s*[A-Za-z0-9]+\.(com|net|org|io|tv|xxx|tube)(\/\S*)?\s*$/i, '')
    // Strip common junk suffixes (Watch, Free, Online, HD, Full, etc.)
    .replace(/\s*[-|–—]\s*(Watch|Free|Online|HD|Full|Download|Streaming|Video).*$/i, '')
    // Clean up double commas and trailing commas
    .replace(/,\s*,/g, ',').replace(/,\s*$/, '')
    .replace(/\b(official music video|official video|official audio|lyric video|lyrics|full video|60fps|120fps|2160p|1440p|1080p|720p|480p|4k|8k|uhd|hd)\b/gi, ' ')
    .replace(/\s+@[\w.]+/g, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s*[|]\s*/g, ' ')
    .replace(/[_]+/g, ' ')
    .replace(/\.{2,}\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGenericVideoTitle(title) {
  const cleaned = cleanVideoTitle(title || '');
  const lower = String(cleaned || '').toLowerCase();
  if (!lower) return true;
  return /^(video|photo|reel|post|clip)( by (instagram|tiktok|twitter|x|reddit|pinterest|facebook|youtube))?$/.test(lower)
    || /^(instagram|tiktok|twitter|x|reddit|pinterest|facebook|youtube)( video| reel| post| clip)?$/.test(lower)
    || /^(untitled|view video|watch video|video)$/.test(lower);
}

function titleFromDescription(description) {
  const text = String(description || '').replace(/\r/g, '\n').trim();
  if (!text || /^(na|null)$/i.test(text)) return '';

  const lines = text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/^[ \t]*(?:[@#][\w.]+\s*)+$/gm, ' ')
    .replace(/\b(?:reel|music|audio|video|photo) by\s+@?[\w.]+.*$/gim, ' ')
    .split(/\n+/)
    .map(line => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    let candidate = line;
    const quoted = candidate.match(/^[\s"'`\u201c\u201d\u2018\u2019]+([^"'`\u201c\u201d\u2018\u2019]{2,120})["'`\u201c\u201d\u2018\u2019]+/);
    if (quoted) candidate = quoted[1];

    candidate = candidate
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/(?:^|\s)[@#][\w.]+/g, ' ')
      .replace(/\b(?:reel|music|audio|video|photo) by\b.*$/i, ' ')
      .trim();

    if (candidate.length > 120) {
      const sentence = candidate.match(/^(.{20,120}?)(?:[.!?]\s|$)/);
      candidate = sentence ? sentence[1] : candidate.slice(0, 120);
    }

    const cleaned = cleanVideoTitle(candidate)
      .replace(/^[\s"'`\u201c\u201d\u2018\u2019]+|[\s"'`\u201c\u201d\u2018\u2019]+$/g, '')
      .trim();
    if (cleaned && cleaned.length >= 3 && !isGenericVideoTitle(cleaned)) return cleaned;
  }

  return '';
}

function selectBestVideoTitle(meta, fallback) {
  const data = meta || {};
  const explicitClean = cleanVideoTitle(data.cleanTitle || '');
  if (explicitClean && !isGenericVideoTitle(explicitClean)) return explicitClean;

  const primary = cleanVideoTitle(data.title || data.fulltitle || fallback || '');
  if (primary && !isGenericVideoTitle(primary)) return primary;

  const captionTitle = titleFromDescription(data.description);
  if (captionTitle) return captionTitle;

  const fullTitle = cleanVideoTitle(data.fulltitle || '');
  if (fullTitle && !isGenericVideoTitle(fullTitle)) return fullTitle;

  const uploader = cleanVideoTitle(data.uploader || data.channel || data.creator || '');
  if (uploader && !/^(instagram|tiktok|twitter|x|reddit|pinterest|facebook|youtube)$/i.test(uploader)
    && !isGenericVideoTitle(uploader)) {
    return uploader;
  }

  const stableId = cleanVideoTitle(data.display_id || data.id || fallback || '');
  if (stableId && !isGenericVideoTitle(stableId)) return stableId;

  return primary || stableId || '';
}

// X posts are much easier to find later when their author information is part
// of the Eagle item name. Keep this deliberately scoped to X/Twitter: other
// sites retain their existing title-only naming convention.
function formatAutoVideoName(meta, sourceUrl) {
  const data = meta || {};
  const title = selectBestVideoTitle(data);
  if (!title) return '';

  const extractor = String(data.extractorKey || data.extractor_key || data.extractor || '').toLowerCase();
  const webpageUrl = String(data.webpageUrl || data.webpage_url || data.originalUrl || data.original_url || sourceUrl || '');
  const isXPost = /(^|[^a-z])(twitter|x)([^a-z]|$)/.test(extractor) || /https?:\/\/(?:www\.)?(?:x|twitter)\.com\//i.test(webpageUrl);
  if (!isXPost) return title;

  const displayName = String(data.uploader || data.channel || data.creator || '').trim();
  const rawHandle = String(data.uploaderId || data.uploader_id || data.channelId || data.channel_id || '').trim();
  const handle = rawHandle.replace(/^@+/, '');
  if (!displayName || !handle) return title;

  return 'x_' + displayName + '_(@' + handle + ') - ' + title;
}

// ============================================================================
// UNIFIED ERROR ANALYSIS
// Returns both user-friendly message and fix suggestion for any error
// ============================================================================
function analyzeError(err, url) {
  if (!err) return { message: 'Unknown error', fix: 'Try downloading again.' };

  const sourceMessage = (err.message || String(err) || '').trim();
  const msg = sourceMessage.toLowerCase();
  const authFix = 'Enable browser cookies or a login session in Settings > Authentication and retry.';
  const youtubeCookieRefreshFix = 'Click Sign in on this row, finish YouTube login, then click Done. The plugin will save fresh cookies and retry.';

  // Check if cookies are configured for this domain
  let domain = '';
  let hasCookies = false;
  if (url) {
    try { domain = new URL(url).hostname.replace(/^www\./, ''); } catch {}
    if (domain && state.settings.cookieMethod === 'browser' && state.settings.cookieBrowser) {
      // Browser cookies are available for all sites
      hasCookies = true;
    } else if (domain && state.settings.cookieMethod === 'file' && state.settings.cookiesPath) {
      const customs = state.settings.customCookieSites || [];
      hasCookies = customs.some(s => domain === s || domain.endsWith('.' + s) || s.endsWith('.' + domain));
    }
  }
  const networkFix = 'Check your network connection and retry.';
  const youtubeDomain = isYouTubeDomain(domain);

  if (youtubeDomain && (
    msg.includes('provided youtube account cookies are no longer valid')
    || msg.includes('youtube account cookies are no longer valid')
    || msg.includes('youtube cookies are no longer valid')
    || msg.includes('youtube rejected the configured cookies')
    || (hasCookies && msg.includes('sign in to confirm') && msg.includes('not a bot'))
  )) {
    return { message: 'YouTube cookies expired', fix: youtubeCookieRefreshFix };
  }

  if (youtubeDomain && !hasCookies && msg.includes('sign in to confirm') && msg.includes('not a bot')) {
    return {
      message: 'YouTube bot check requires cookies',
      fix: authFix,
      cookieDomain: domain
    };
  }

  if (msg.includes('enotfound') || msg.includes('getaddrinfo')) {
    return { message: 'Network error', fix: networkFix };
  }
  if (msg.includes('etimedout') || (msg.includes('timeout') && !msg.includes('stalled'))) {
    return { message: 'Connection timed out', fix: 'Check your network, lower quality, and retry.' };
  }
  if (msg.includes('stalled') || msg.includes('no progress')) {
    return { message: 'Download stalled', fix: 'Try a lower quality or retry later.' };
  }
  if (msg.includes('econnrefused') || msg.includes('econnreset') || msg.includes('socket hang up')) {
    return { message: 'Connection dropped', fix: networkFix };
  }

  if (msg.includes('http 403') || msg.includes('forbidden')) {
    if (domain && !hasCookies) {
      return { message: 'Access forbidden', fix: 'Requires login.', cookieDomain: domain };
    }
    return { message: 'Access forbidden', fix: authFix };
  }
  if (msg.includes('http 404')) {
    return { message: 'Video not found', fix: 'The source URL no longer exists or is unavailable.' };
  }
  if (msg.includes('http 429') || msg.includes('too many')) {
    return { message: 'Rate limited', fix: 'Wait 10-15 minutes and retry.' };
  }
  if (msg.includes('http 5')) {
    return { message: 'Source server error', fix: 'Retry in a few minutes.' };
  }

  if (msg.includes('instagram') && (msg.includes('empty media') || msg.includes('api is blocking'))) {
    return { message: 'Instagram blocked extraction', fix: 'Update yt-dlp in Settings > Maintenance and retry.' };
  }
  if (msg.includes('no video could be found in this tweet') || msg.includes('no video found in this tweet') ||
      (msg.includes('[twitter]') && msg.includes('no video'))) {
    return { message: 'No video found in post', fix: 'Check which media the original X post contains.' };
  }

  // "Not found" patterns — must come BEFORE auth checks so dead pages don't get cookie suggestions
  if (msg.includes('no downloadable video found') || msg.includes('downloaded file not found')) {
    if (domain && !hasCookies) {
      return { message: 'No downloadable video', fix: 'Site may need cookies.', cookieDomain: domain };
    }
    return { message: 'No downloadable video', fix: 'Use the direct page URL, not an embed or preview link.' };
  }
  if (msg.includes('geo') || msg.includes('country') || msg.includes('not available in')) {
    return { message: 'Geo-restricted video', fix: 'This video is blocked in your region.' };
  }
  if (
    msg.includes('page not found') || msg.includes('does not exist') || msg.includes('been deleted') ||
    msg.includes('been removed') || msg.includes('no longer available') || msg.includes('was removed')
  ) {
    return { message: 'Video not found', fix: 'This video has been removed or the link is invalid.' };
  }
  if (msg.includes('unavailable') || msg.includes('not available') || msg.includes('removed') || msg.includes('deleted')) {
    return { message: 'Video unavailable', fix: 'The source has removed or blocked this video.' };
  }

  // Auth patterns — only suggest cookies when the video actually exists but needs login
  if (msg.includes('private')) {
    if (domain && !hasCookies) {
      return { message: 'Private video', fix: 'Requires login.', cookieDomain: domain };
    }
    return { message: 'Private video', fix: 'This video is private or restricted to specific accounts.' };
  }
  if (
    msg.includes('sign in') || msg.includes('log in') || msg.includes('login required') ||
    msg.includes('inappropriate') || msg.includes('certain audiences') || msg.includes('age') ||
    msg.includes('members') || msg.includes('subscriber') ||
    (isXPostUrl(url) && msg.includes('not authorized to view this protected tweet'))
  ) {
    if (domain && !hasCookies) {
      return { message: 'Authentication required', fix: 'Requires login.', cookieDomain: domain };
    }
    return { message: 'Authentication required', fix: authFix };
  }
  if (msg.includes('copyright')) {
    return { message: 'Copyright blocked', fix: 'Find an alternative source URL and retry.' };
  }
  if (msg.includes('live') && msg.includes('not')) {
    return { message: 'Live stream unavailable', fix: 'Wait for the stream VOD, then retry.' };
  }

  if (msg.includes('not supported by yt-dlp') || msg.includes('unsupported') || msg.includes('no suitable') || msg.includes('not supported')) {
    const domainMatch = sourceMessage.match(/^(\S+)\s+is not supported/i);
    const errDomain = domainMatch ? domainMatch[1] : (domain || 'This site');
    if (domain && !hasCookies) {
      return { message: `${errDomain} not supported`, fix: 'May work with cookies.', cookieDomain: domain };
    }
    return { message: `${errDomain} not supported`, fix: 'Try a direct video page link from a supported site.' };
  }
  if (msg.includes('no video formats') || msg.includes('no formats')) {
    if (domain && !hasCookies) {
      return { message: 'No downloadable formats', fix: 'May need cookies for access.', cookieDomain: domain };
    }
    return { message: 'No downloadable formats', fix: 'This source may require authentication or use protected formats.' };
  }
  if (msg.includes('yt-dlp') || msg.includes('spawn')) {
    return { message: 'yt-dlp error', fix: 'Update dependencies in Settings > Maintenance and retry.' };
  }
  if (msg.includes('ffmpeg')) {
    return { message: 'FFmpeg error', fix: 'Reinstall or update FFmpeg in Settings > Maintenance.' };
  }

  if (msg.includes('enoent') || msg.includes('file not found')) {
    return { message: 'File not found', fix: 'The temporary file is missing. Retry the download.' };
  }
  if (msg.includes('eacces') || msg.includes('permission')) {
    return { message: 'Permission denied', fix: 'Check write permissions for the temp folder.' };
  }
  if (msg.includes('enospc') || msg.includes('disk full')) {
    return { message: 'Disk full', fix: 'Free up disk space and retry.' };
  }
  if (msg.includes('empty')) {
    return { message: 'Empty output file', fix: 'Retry the download with a different quality.' };
  }

  // SSL/TLS errors
  if (msg.includes('ssl') || msg.includes('tls') || msg.includes('cert') || msg.includes('unable to get local issuer')) {
    return { message: 'SSL/TLS error', fix: 'Certificate issue with the server. Try updating yt-dlp or check your system clock.' };
  }
  // Broken pipe / write errors
  if (msg.includes('epipe') || msg.includes('broken pipe')) {
    return { message: 'Connection broken', fix: 'Server closed the connection. Try a lower quality or retry.' };
  }
  // Merge/mux errors
  if (msg.includes('merge') || msg.includes('muxing') || (msg.includes('error') && msg.includes('output'))) {
    return { message: 'Merge failed', fix: 'FFmpeg couldn\'t merge audio+video. Try a different format or reinstall FFmpeg.' };
  }
  // Fragment download errors
  if (msg.includes('fragment') || msg.includes('giving up after')) {
    return { message: 'Fragment download failed', fix: 'Partial download issue. Try a lower quality or non-DASH format.' };
  }
  // Playlist-specific
  if (msg.includes('playlist') && (msg.includes('private') || msg.includes('unavailable'))) {
    return { message: 'Playlist unavailable', fix: 'The playlist is private or has been removed.' };
  }
  // JSON parse errors (corrupt yt-dlp output)
  if (msg.includes('json') && (msg.includes('parse') || msg.includes('unexpected token'))) {
    return { message: 'Corrupt response', fix: 'yt-dlp output was malformed. Update yt-dlp and retry.' };
  }
  // Process killed / OOM
  if (msg.includes('killed') || msg.includes('sigterm') || msg.includes('sigkill')) {
    return { message: 'Process killed', fix: 'Download was terminated. System may be low on memory.' };
  }

  // Fallback: check site profile for cookie benefit hint
  if (!hasCookies && domain && siteProfiles.needsCookies(url)) {
    const display = sourceMessage || 'Download failed';
    return {
      message: display.length > 60 ? display.substring(0, 57) + '...' : display,
      fix: 'This site works better with cookies. Enable in Settings > Authentication.',
      cookieDomain: domain
    };
  }

  const display = sourceMessage || 'Download failed';
  return {
    message: display.length > 60 ? display.substring(0, 57) + '...' : display,
    fix: 'Retry the download. If it repeats, update dependencies and verify the URL.'
  };
}

// Backward compatibility: keep old function signatures as wrappers
function getDetailedErrorMessage(err, url) {
  return analyzeError(err, url).message;
}

function getFixSuggestion(errorMessage, url) {
  return analyzeError({ message: errorMessage }, url).fix;
}

function getErrorCookieDomain(errorMessage, url) {
  return analyzeError({ message: errorMessage }, url).cookieDomain || null;
}

async function downloadVideo(queueItem) {
  throwIfCancelled(queueItem);
  if (isDirectImageUrl(queueItem.url)) {
    await downloadDirectImage(queueItem);
    return;
  }
  if (isXPostUrl(queueItem.url)) {
    try {
      const xPost = await xMediaResolver.resolveXPost(queueItem.url, {
        includeThirdParty: false,
        timeoutMs: 15000,
        userAgent: state.USER_AGENT
      });
      queueItem._xPostMedia = xPost;
      if (xPost.images.length && !xPost.videos.length) {
        // X photos have no yt-dlp video title. Apply the image-only naming
        // rule, but never overwrite a name explicitly entered by the user.
        if (!queueItem.name || queueItem.name === 'Fetching...' || queueItem.name === 'NA' || queueItem.autoName) {
          const filename = formatXImageName(xPost);
          if (filename) {
            queueItem.name = filename;
            queueItem.displayName = filename;
            queueItem.autoName = false;
          }
        }
        queueItem.imageUrl = xPost.images[0].url;
        await downloadDirectImage(queueItem, queueItem.imageUrl, queueItem.url);
        return;
      }
    } catch (err) {
      // The public embed endpoint is an optional image-only fast path. Keep
      // the normal yt-dlp chain for unavailable/private posts and videos.
      eagle.log.info('X photo metadata lookup unavailable: ' + err.message);
    }
  }
  if (isDirectVideoUrl(queueItem.url)) {
    await downloadDirectVideo(queueItem);
    return;
  }

  let siteResolution = null;
  try {
    siteResolution = await siteResolver.resolveSite(queueItem.url, {
      siteProfiles,
      userAgent: state.USER_AGENT,
      proxyUrl: state.settings.proxyUrl || null,
      hasCookieContext: hasConfiguredCookieSource(queueItem.url)
    });
    queueItem.siteResolution = siteResolution;
    if (siteProfiles.recordResolution) siteProfiles.recordResolution(queueItem.url, siteResolution);
    eagle.log.info('Site resolver: ' + siteResolution.type + ' -> ' + siteResolution.route + ' (' + siteResolution.reason + ')');
  } catch (resolverErr) {
    eagle.log.warn('Site resolver failed, using profile fallback: ' + resolverErr.message);
  }

  // Resolver/profile: skip yt-dlp entirely for domains that consistently need page-scrape/headless.
  const recommendation = siteResolution && siteResolution.route !== 'direct'
    ? siteResolution.route
    : siteProfiles.getRecommendation(queueItem.url);
  const resolverContextDiffers = !!state.settings.proxyUrl || hasConfiguredCookieSource(queueItem.url);
  const canSkipYtDlpForRecommendation = !resolverContextDiffers
    || !siteResolution
    || siteResolution.source === 'site-profile'
    || Number(siteResolution.confidence || 0) >= 0.85;
  throwIfCancelled(queueItem);
  if ((recommendation === 'page-scrape' || recommendation === 'headless') && canSkipYtDlpForRecommendation) {
    queueItem._preferredFallbackMethod = recommendation;
    eagle.log.info('Site resolver recommends ' + recommendation + ', skipping yt-dlp');
    try {
      const success = await tryPageFallback(queueItem);
      if (success) return;
    } catch (e) {
      if (e.code === 'PAGE_ACCESS_BLOCK' || e.accessBlock) throw e;
      eagle.log.warn('Profile-recommended fallback failed, running full chain: ' + e.message);
    }
  } else if (recommendation === 'page-scrape' || recommendation === 'headless') {
    queueItem._preferredFallbackMethod = recommendation;
    eagle.log.info('Site resolver recommends ' + recommendation + ', but auth/proxy context differs; trying yt-dlp first');
  }

  // Per-site cookie hint: profile says cookies helped on this domain but user hasn't configured them
  if (state.settings.cookieMethod === 'none' && siteProfiles.needsCookies(queueItem.url)) {
    eagle.log.info('Site profile: cookies improve success on this domain');
    queueItem._needsCookieHint = true;
  }

  // Site profile: pre-set yt-dlp method flags for domains that need generic/impersonate
  if (recommendation === 'ytdlp-generic' || recommendation === 'ytdlp-impersonate') {
    const dlCtx = queueItem.downloadContext || createDownloadContext();
    if (recommendation === 'ytdlp-generic') dlCtx.triedGeneric = true;
    if (recommendation === 'ytdlp-impersonate') dlCtx.triedImpersonate = true;
    queueItem.downloadContext = dlCtx;
    eagle.log.info('Site profile pre-setting ' + recommendation + ' for download');
  }

  if (!state.ytDlpPath && !await callbacks.checkYtDlp()) throw new Error('yt-dlp not installed');
  try {
    await downloadWithYtDlp(queueItem);
  } catch (err) {
    throwIfCancelled(queueItem);
    if (isXPostUrl(queueItem.url)) {
      let xPost = err.xPhotos || queueItem._xPostMedia;
      if (!xPost || (!xPost.videos.length && !xPost.images.length)) {
        if (callbacks.updateDownloadStatus) callbacks.updateDownloadStatus(queueItem.id, 'Trying X media fallback...');
        xPost = await xMediaResolver.resolveXPost(queueItem.url, {
          includeThirdParty: true,
          timeoutMs: 20000,
          userAgent: state.USER_AGENT
        });
        queueItem._xPostMedia = xPost;
      }

      if (xPost && xPost.videos && xPost.videos.length) {
        const video = xPost.videos[0];
        eagle.log.info('X media fallback resolved video through ' + (xPost.source || 'alternate metadata'));
        const fallbackResult = await tryFallbackDownload(queueItem, {
          videoUrl: video.url,
          isHls: /\.m3u8(?:$|[?#])/i.test(video.url),
          title: xPost.content || queueItem.name || '',
          uploader: xPost.displayName || '',
          uploaderId: xPost.account || '',
          extractorKey: 'Twitter',
          webpageUrl: queueItem.url,
          thumbnail: video.thumbnailUrl || xPost.thumbnail || '',
          referer: queueItem.url,
          _fromXFallback: true
        }, 'x.com');
        if (fallbackResult === 'done') {
          siteProfiles.recordOutcome(queueItem.url, 'x-media-fallback', true);
          return;
        }
        eagle.log.warn('X media fallback video download returned: ' + fallbackResult);
      }

      if (xPost && xPost.images && xPost.images.length) {
        const imageUrl = xPost.images[0].url;
        if (!queueItem.name || queueItem.name === 'Fetching...' || queueItem.name === 'NA' || queueItem.autoName) {
          const filename = formatXImageName(xPost);
          if (filename) {
            queueItem.name = filename;
            queueItem.displayName = filename;
            queueItem.autoName = false;
          }
        }
        queueItem.imageUrl = imageUrl;
        eagle.log.info('X media fallback resolved image through ' + (xPost.source || 'alternate metadata'));
        await downloadDirectImage(queueItem, imageUrl, queueItem.url);
        siteProfiles.recordOutcome(queueItem.url, 'x-media-fallback', true);
        return;
      }
    }

    // X photo posts expose their original pbs.twimg.com image in metadata but
    // do not have a video format for yt-dlp to download. Only take this route
    // when that metadata explicitly identified image media: a generic post
    // thumbnail could otherwise be a video poster.
    if (isXPostUrl(queueItem.url) && isDirectImageUrl(queueItem.imageUrl)) {
      eagle.log.info('Downloading image media from X post directly');
      await downloadDirectImage(queueItem, queueItem.imageUrl, queueItem.url);
      return;
    }
    // Try page-scrape/headless fallback for any yt-dlp failure that isn't permanent or a rate-limit.
    // Blacklist approach: permanent failures (DRM, removed, geo) and rate-limits can't be fixed by
    // trying a different extraction method. Everything else — unsupported sites, 403s, piracy blocks,
    // new error messages from future sites — should always get a headless attempt.
    const msg = (err.message || '').toLowerCase();
    const isRateLimit = msg.includes('429') || msg.includes('rate limit') || msg.includes('too many request');
    const skipFallback = shouldSkipFallbackAfterYtDlpError(err, queueItem.url);
    if (skipFallback) {
      eagle.log.info('Skipping page-scrape/headless fallback for YouTube auth failure: ' + err.message);
    }
    if (!skipFallback && !isPermanentFailure(err.message) && !isRateLimit) {
      eagle.log.info('yt-dlp failed, trying page-scrape/headless fallback: ' + err.message);
      try {
        const success = await tryPageFallback(queueItem);
        if (success) return;
      } catch (ogErr) {
        eagle.log.warn('Page-scrape fallback failed: ' + ogErr.message);
        if (ogErr.code === 'PAGE_ACCESS_BLOCK' || ogErr.accessBlock) {
          throw ogErr;
        }
        // If page-scrape found a video URL but download failed, show that error (not the original "not supported")
        if (ogErr.message && ogErr.message.includes('HLS download failed')) {
          throw ogErr;
        }
      }
    }
    // Record method failure for non-permanent errors (video removed, DRM etc. aren't method failures)
    if (!isPermanentFailure(err.message)) {
      const dlCtx = queueItem.downloadContext;
      const failMethod = dlCtx && dlCtx.triedHeadless ? 'headless'
                       : dlCtx && dlCtx.triedPageScrape ? 'page-scrape'
                       : dlCtx && dlCtx.triedImpersonate ? 'ytdlp-impersonate'
                       : dlCtx && dlCtx.triedGeneric ? 'ytdlp-generic'
                       : 'ytdlp';
      siteProfiles.recordOutcome(queueItem.url, failMethod, false);
    }
    // Archive.org fallback for permanently dead sources
    if (isPermanentFailure(err.message) && !(queueItem.downloadContext && queueItem.downloadContext.triedArchive)) {
      if (!queueItem.downloadContext) queueItem.downloadContext = createDownloadContext();
      queueItem.downloadContext.triedArchive = true;
      try {
        const monitor = require('./source-monitor');
        const wb = await monitor.checkWayback(queueItem.url);
        if (wb.available && wb.url) {
          eagle.log.info('Trying Archive.org: ' + wb.url);
          if (callbacks.showStatus) callbacks.showStatus('Trying archived version...', 'info');
          const archiveCtx = createDownloadContext();
          archiveCtx.triedArchive = true;
          const savedUrl = queueItem.url;
          queueItem.url = wb.url;
          queueItem.downloadContext = archiveCtx;
          try {
            await downloadWithYtDlp(queueItem);
            queueItem.url = savedUrl;
            queueItem._archivedFrom = wb.url;
            return;
          } catch (ae) {
            queueItem.url = savedUrl;
            eagle.log.warn('Archive download failed: ' + ae.message);
          }
        }
      } catch (e) { eagle.log.warn('Wayback check failed: ' + e.message); }
    }
    throw err;
  }
}

function isDirectVideoUrl(url) {
  const exts = ['.mp4', '.webm', '.mov', '.avi', '.mkv', '.flv', '.wmv', '.m4v', '.gif', '.mp3', '.m4a', '.wav', '.ogg'];
  try {
    return exts.some(ext => new URL(url).pathname.toLowerCase().endsWith(ext));
  } catch {
    return false;
  }
}

async function downloadDirectVideo(queueItem) {
  throwIfCancelled(queueItem);
  const tempDir = await eagle.app.getPath('temp');
  const fileHash = urlHash(queueItem.url);

  // If title fetch is still running, wait up to 8s
  if (queueItem._titlePromise && (!queueItem.name || queueItem.name === 'Fetching...' || queueItem.name === 'NA')) {
    await Promise.race([
      queueItem._titlePromise,
      new Promise(r => setTimeout(r, 8000))
    ]);
  }

  const urlPath = new URL(queueItem.url).pathname;
  const ext = path.extname(urlPath);
  let filename = queueItem.name;
  if (!filename || filename === 'Fetching...' || filename === 'NA') {
    try {
      filename = decodeURIComponent(path.basename(urlPath, ext));
    } catch {
      filename = `video_${fileHash}`;
    }
  } else {
    filename = filename.replace(/\.(mp4|webm|mkv|mov|avi|flv|mp3|m4a|wav|ogg|aac)$/i, '');
  }

  filename = filename.trim();
  queueItem.displayName = filename;
  callbacks.updateQueueUI();

  const videoFilePath = path.join(tempDir, `eagle_video_${fileHash}${ext || '.mp4'}`);
  queueItem.tempFiles.push(videoFilePath);

  await downloadFile(queueItem.url, videoFilePath, (progress, speed) => {
    if (isQueueItemCancelled(queueItem)) return;
    queueItem.progress = Math.round(progress * 90);
    if (speed) queueItem.downloadSpeed = speed;
    callbacks.updateProgressOnly(queueItem.id, queueItem.progress);
  }, { queueItem });

  throwIfCancelled(queueItem);
  if (!fs.existsSync(videoFilePath) || fs.statSync(videoFilePath).size === 0) {
    throw new Error('Download failed');
  }
  const directValidation = validateDownloadedFile(videoFilePath);
  if (!directValidation.valid) {
    eagle.log.warn('Direct download validation failed: ' + directValidation.reason);
    throw new Error(directValidation.reason);
  }

  queueItem.progress = 95;
  callbacks.updateProgressOnly(queueItem.id, queueItem.progress);

  try { queueItem.fileSize = fs.statSync(videoFilePath).size; } catch {}
  throwIfCancelled(queueItem);
  const directItemId = await addQueueItemToEagle(queueItem, videoFilePath, filename, queueItem.url, queueItem.annotation, bestThumbnail(queueItem), true);
  queueItem.eagleItemId = directItemId;
  siteProfiles.recordOutcome(queueItem.url, 'direct-http', true);
}

// ============================================================================
// HELPER: Find downloaded files from yt-dlp
// Returns { videoPath, thumbPath } or throws error if video not found
// ============================================================================
function findDownloadedFiles(tempDir, hash, prefix = 'eagle_ytdlp_') {
  const pattern = `${prefix}${hash}`;
  const allMatching = fs.readdirSync(tempDir).filter(f => f.startsWith(pattern));

  // Find video file (exclude thumbnails and subtitle files)
  const videoFiles = allMatching.filter(f =>
    !f.match(/\.(jpg|webp|png|srt|vtt|ass|lrc)$/)
  ).sort((a, b) => {
    const aPart = /\.part$/i.test(a);
    const bPart = /\.part$/i.test(b);
    if (aPart !== bPart) return aPart ? 1 : -1;
    return a.localeCompare(b);
  });

  if (!videoFiles.length) {
    eagle.log.error('No video file found after download');
    throw new Error('No downloadable video found — the URL may be an embed, GIF preview, or unsupported format');
  }

  const videoPath = path.join(tempDir, videoFiles[0]);

  // Validate video file
  if (!fs.existsSync(videoPath)) {
    eagle.log.error('Video file does not exist: ' + videoPath);
    throw new Error('Video file does not exist');
  }

  const fileStats = fs.statSync(videoPath);

  if (fileStats.size === 0) {
    eagle.log.error('Video file is empty');
    throw new Error('Downloaded file is empty');
  }

  // Find thumbnail file (optional)
  let thumbPath = null;
  const thumbFiles = allMatching.filter(f => f.match(/\.(jpg|webp|png)$/));
  if (thumbFiles.length) {
    thumbPath = path.join(tempDir, thumbFiles[0]);
  }

  // Find subtitle files (for cleanup tracking)
  const subtitleFiles = allMatching
    .filter(f => f.match(/\.(srt|vtt|ass|lrc)$/))
    .map(f => path.join(tempDir, f));

  return { videoPath, thumbPath, subtitleFiles };
}

function prepareImportableVideoPath(videoPath) {
  const result = { videoPath, extraTempFiles: [] };
  if (!videoPath || !/\.part$/i.test(videoPath)) return result;

  const recoveredPath = videoPath.replace(/\.part$/i, '');
  const recoveredExt = path.extname(recoveredPath).toLowerCase();
  const allowedExts = ['.mp4', '.webm', '.mkv', '.mov', '.avi', '.flv', '.m4a', '.mp3', '.wav', '.ogg', '.aac'];
  if (!allowedExts.includes(recoveredExt)) {
    throw new Error('Cannot recover partial download with unsupported extension: ' + recoveredExt);
  }

  const partSize = fs.statSync(videoPath).size;
  const partMtime = fs.statSync(videoPath).mtimeMs;
  let shouldCopy = true;
  if (fs.existsSync(recoveredPath)) {
    try {
      const recoveredStats = fs.statSync(recoveredPath);
      shouldCopy = recoveredStats.size !== partSize || recoveredStats.mtimeMs < partMtime;
    } catch {}
  }

  if (shouldCopy) {
    fs.copyFileSync(videoPath, recoveredPath);
    if (typeof eagle !== 'undefined' && eagle.log && eagle.log.info) {
      eagle.log.info('Recovered partial download for import: ' + recoveredPath);
    }
  }

  result.videoPath = recoveredPath;
  result.extraTempFiles.push(videoPath);
  return result;
}

// Validate downloaded file before Eagle import — catches HTML error pages, JSON errors, tiny stubs
function validateDownloadedFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const isAudio = ['.mp3', '.m4a', '.wav', '.ogg', '.aac'].includes(ext);
    const minSize = isAudio ? 5000 : 10000;

    if (stat.size < minSize) {
      return { valid: false, reason: 'File too small (' + stat.size + ' bytes) — likely an error page' };
    }

    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);

    // HTML error page (CDN 403/404 saved as video file)
    const firstChar = buf[0];
    if (firstChar === 0x3C || (firstChar === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF && buf[3] === 0x3C)) {
      return { valid: false, reason: 'File is an HTML error page, not a video' };
    }
    if (firstChar === 0x7B) {
      return { valid: false, reason: 'File is a JSON error response, not a video' };
    }

    const imageChecks = [
      { offset: 0, bytes: [0xFF, 0xD8, 0xFF], name: 'JPEG image' },
      { offset: 0, bytes: [0x89, 0x50, 0x4E, 0x47], name: 'PNG image' },
      { offset: 0, bytes: [0x47, 0x49, 0x46], name: 'GIF image' },
      { offset: 8, bytes: [0x57, 0x45, 0x42, 0x50], name: 'WebP image' }
    ];
    for (const check of imageChecks) {
      let match = true;
      for (let i = 0; i < check.bytes.length; i++) {
        if (buf[check.offset + i] !== check.bytes[i]) { match = false; break; }
      }
      if (match) return { valid: false, reason: 'File is a ' + check.name + ', not a video' };
    }

    // Known valid signatures
    const magicChecks = [
      { offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] },   // ftyp (MP4/M4A/MOV)
      { offset: 0, bytes: [0x1A, 0x45, 0xDF, 0xA3] },   // EBML (WebM/MKV)
      { offset: 0, bytes: [0x52, 0x49, 0x46, 0x46] },   // RIFF (AVI/WAV)
      { offset: 0, bytes: [0x46, 0x4C, 0x56] },         // FLV
      { offset: 0, bytes: [0x49, 0x44, 0x33] },         // ID3 (MP3)
      { offset: 0, bytes: [0x4F, 0x67, 0x67, 0x53] },   // OggS
    ];
    for (const check of magicChecks) {
      let match = true;
      for (let i = 0; i < check.bytes.length; i++) {
        if (buf[check.offset + i] !== check.bytes[i]) { match = false; break; }
      }
      if (match) return { valid: true };
    }
    // MP3 sync bytes (no ID3 tag)
    if (buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0) return { valid: true };

    // Unknown format but passed HTML/JSON/size checks — allow it
    return { valid: true };
  } catch (e) {
    return { valid: false, reason: 'File validation error: ' + e.message };
  }
}

async function validateDownloadedVideoFile(filePath, ffmpegPath, options = {}) {
  const basic = validateDownloadedFile(filePath);
  if (!basic.valid) return basic;

  if (!ffmpegPath) return basic;
  const info = await probeVideoInfo(filePath, ffmpegPath);
  if (!info.duration && !info.width && !info.height) {
    if (options.requireProbe) {
      return { valid: false, reason: 'Recovered partial file is not a readable video yet' };
    }
    return basic;
  }

  // Do not reject a playable file solely because it is short, small, or low
  // resolution. Legitimate X/Twitter clips commonly fit all of those
  // heuristics (for example, a 5-second 240p post). Preview/ad filtering must
  // happen while selecting media URLs, where the URL and page context are
  // available; doing it here turns valid downloads into false failures and
  // misleading cookie hints.
  return basic;
}

function isDirectImageUrl(url) {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.toLowerCase();
    if (/\.(?:jpe?g|png|webp|gif|avif|bmp)$/i.test(pathname)) return true;

    // X image CDN URLs intentionally omit the extension and use `format`.
    const host = parsed.hostname.toLowerCase();
    const format = String(parsed.searchParams.get('format') || '').toLowerCase();
    return (host === 'pbs.twimg.com' || host.endsWith('.twimg.com'))
      && /\/media\//i.test(pathname)
      && /^(?:jpe?g|png|webp|gif|avif)$/.test(format);
  } catch {
    return false;
  }
}

function isXPostUrl(url) {
  return xMediaResolver.isXPostUrl(url);
}

function getXPostSyndicationUrl(url) {
  return xMediaResolver.getXPostSyndicationUrl(url);
}

function formatXImageTime(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return String(date.getFullYear()) + pad(date.getMonth() + 1) + pad(date.getDate()) + pad(date.getHours()) + pad(date.getMinutes());
}

function formatXImageName(post) {
  const data = post || {};
  const name = String(data.displayName || data.author || '').trim();
  const account = String(data.account || '').replace(/^@+/, '').trim();
  const content = String(data.content || '').replace(/https:\/\/t\.co\/\S+/g, '').replace(/\s+/g, ' ').trim();
  const time = formatXImageTime(data.createdAt);
  if (!name || !account || !content || !time) return '';
  return 'x_' + name + '_(@' + account + ')_' + content + '_' + time;
}

function getOriginalXImageUrl(value) {
  return xMediaResolver.getOriginalXImageUrl(value);
}

function getDirectImageExtension(url) {
  try {
    const parsed = new URL(url);
    const fromPath = path.extname(parsed.pathname).toLowerCase();
    if (/^\.(?:jpe?g|png|webp|gif|avif|bmp)$/.test(fromPath)) return fromPath === '.jpeg' ? '.jpg' : fromPath;
    const format = String(parsed.searchParams.get('format') || '').toLowerCase();
    if (/^(?:jpe?g|png|webp|gif|avif|bmp)$/.test(format)) return format === 'jpeg' ? '.jpg' : '.' + format;
  } catch {}
  return '.jpg';
}

function validateDownloadedImageFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < 128) return { valid: false, reason: 'Image file is too small (' + stat.size + ' bytes)' };
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
    const isGif = buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46;
    const isWebp = buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50;
    if (isJpeg || isPng || isGif || isWebp) return { valid: true };
    if (buf[0] === 0x3C || buf[0] === 0x7B) return { valid: false, reason: 'Image URL returned an error page, not an image' };
    return { valid: true };
  } catch (err) {
    return { valid: false, reason: 'Image validation error: ' + err.message };
  }
}

async function downloadImageFile(url, filePath, progressCallback, options = {}) {
  const candidates = [url];
  if (xMediaResolver.isTrustedXImageUrl(url)) {
    const image = new URL(url);
    if (/^\/media\/[\w-]+(?:\.\w+)?$/.test(image.pathname)) {
      const format = getDirectImageExtension(url).slice(1);
      const mediaPath = image.pathname.replace(/\.\w+$/, '');
      const original = image.origin + mediaPath + '?format=' + format + '&name=orig';
      const large = image.origin + mediaPath + '?format=' + format + '&name=large';
      for (const candidate of [original, large]) {
        if (candidate !== url) candidates.push(candidate);
      }
    }
  }

  for (const [index, candidate] of candidates.entries()) {
    try {
      await downloadFile(candidate, filePath, progressCallback, options);
    } catch (err) {
      if (index === candidates.length - 1 || !/^HTTP 5\d\d$/.test(err.message)) throw err;
      continue;
    }
    throwIfCancelled(options.queueItem);
    const validation = validateDownloadedImageFile(filePath);
    if (!validation.valid) throw new Error(validation.reason);
    return candidate;
  }
}

async function downloadDirectImage(queueItem, imageUrl, sourceUrl) {
  throwIfCancelled(queueItem);
  const downloadUrl = imageUrl || queueItem.url;
  const tempDir = await eagle.app.getPath('temp');
  const fileHash = urlHash(downloadUrl);

  let filename = queueItem.name;
  if (!filename || filename === 'Fetching...' || filename === 'NA') {
    filename = '';
    try {
      const urlFilename = decodeURIComponent(path.basename(new URL(downloadUrl).pathname));
      filename = urlFilename.replace(/\.(?:jpe?g|png|webp|gif|avif|bmp)$/i, '');
    } catch {}
  }
  filename = String(filename || '').replace(/[<>:"/\\|?*]/g, '').trim() || ('image_' + fileHash);
  queueItem.displayName = filename;
  callbacks.updateQueueUI();

  const imageFilePath = path.join(tempDir, `eagle_image_${fileHash}${getDirectImageExtension(downloadUrl)}`);
  queueItem.tempFiles.push(imageFilePath);
  await downloadImageFile(downloadUrl, imageFilePath, (progress, speed) => {
    if (isQueueItemCancelled(queueItem)) return;
    queueItem.progress = Math.round(progress * 95);
    if (speed) queueItem.downloadSpeed = speed;
    callbacks.updateProgressOnly(queueItem.id, queueItem.progress);
  }, { queueItem });

  throwIfCancelled(queueItem);
  try { queueItem.fileSize = fs.statSync(imageFilePath).size; } catch {}
  queueItem.progress = 97;
  callbacks.updateProgressOnly(queueItem.id, 97);
  const itemId = await addQueueItemToEagle(queueItem, imageFilePath, filename, sourceUrl || queueItem.url, queueItem.annotation, null, false);
  queueItem.eagleItemId = itemId;
  siteProfiles.recordOutcome(queueItem.url, 'direct-image', true);
}

async function downloadWithYtDlp(queueItem) {
  let videoUrl = queueItem.url;

  try {
    const urlObj = new URL(videoUrl);
    ['list', 'start_radio', 'si'].forEach(p => urlObj.searchParams.delete(p));
    videoUrl = urlObj.toString();
  } catch(e) {}

  const tempDir = await eagle.app.getPath('temp');
  const fileHash = urlHash(videoUrl);
  const isAudioOnly = queueItem.format === 'mp3';
  const outputFile = path.join(tempDir, `eagle_ytdlp_${fileHash}.%(ext)s`);

  const ffmpegPath = await resolveFfmpegPath();
  const savedSessionCookiesPath = createSavedSessionCookiesFile(videoUrl, queueItem);
  if (savedSessionCookiesPath) {
    eagle.log.info('Using captured login session cookies for ' + getPrimarySessionDomain(videoUrl));
  }

  let formatString = buildFormatString(queueItem.quality, isAudioOnly);

  // Deno is required for YouTube JS extractors — block only YouTube URLs if missing
  if (!state.resolvedDenoPath) {
    try {
      const urlObj = new URL(videoUrl);
      const host = urlObj.hostname;
      const isYouTube = host.includes('youtube.com') || host.includes('youtu.be') || host.includes('music.youtube.com');
      if (isYouTube) {
        throw new Error('Deno is required for YouTube downloads. Install it from the dependency wizard (Settings > Install Dependencies).');
      }
    } catch(e) {
      if (e.message && e.message.includes('Deno is required')) throw e;
      // URL parse failed — not YouTube, proceed
    }
  }

  // Extract domain for error messages and speed strategy
  let siteDomain = '';
  let isYouTubeSite = false;
  try {
    const h = new URL(videoUrl).hostname;
    siteDomain = h.replace(/^www\./, '');
    isYouTubeSite = h.includes('youtube.com') || h.includes('youtu.be') || h.includes('music.youtube.com');
  } catch {}

  return new Promise((resolve, reject) => {
    let inactivityTimeout = null;
    let lastActivityTime = Date.now();
    const dlCtx = queueItem.downloadContext || createDownloadContext();
    queueItem.downloadContext = dlCtx;
    dlCtx.attempts++;
    let triedGenericExtractor = dlCtx.triedGeneric;
    let skipCookies = dlCtx.triedNoCookies || (shouldPreferNoCookiesFirst(videoUrl) && !dlCtx.triedCookiesAfterNoCookie);
    if (skipCookies && shouldPreferNoCookiesFirst(videoUrl) && !dlCtx.triedNoCookies) {
      dlCtx.triedNoCookies = true;
      eagle.log.info('YouTube public fast path: trying without browser cookies first');
    }
    let useImpersonate = dlCtx.triedImpersonate || shouldUseImpersonateFirst(videoUrl);
    if (useImpersonate && !dlCtx.triedImpersonate && shouldUseImpersonateFirst(videoUrl)) {
      dlCtx.triedImpersonate = true;
      eagle.log.info('Site fast path: using browser impersonation on first attempt for ' + siteDomain);
    }

    // Reset inactivity timeout whenever there's activity
    function resetInactivityTimeout() {
      lastActivityTime = Date.now();
      if (inactivityTimeout) clearTimeout(inactivityTimeout);
      inactivityTimeout = setTimeout(() => {
        const inactiveSeconds = Math.round((Date.now() - lastActivityTime) / 1000);
        eagle.log.error('Download timed out after ' + inactiveSeconds + 's of no progress');
        const proc = state.activeProcesses.get(queueItem.id);
        if (proc) {
          // Delete from map FIRST (before kill) to prevent double-kill race
          processRegistry.unregisterQueueProcess(queueItem, queueItem.id);
          callbacks.killProcess(proc);
        }
        // Reject with specific 'stalled' marker for auto-requeue logic
        reject(new Error('stalled'));
      }, DOWNLOAD_INACTIVITY_TIMEOUT);
    }

    // Start the initial timeout
    resetInactivityTimeout();

    // Start download immediately; fetch title concurrently
    if (callbacks.updateDownloadStatus) callbacks.updateDownloadStatus(queueItem.id, 'Starting...');
    startDownload();
    queueItem._titlePromise = fetchVideoTitle(videoUrl, queueItem).then(() => {
      if (queueItem.status !== 'cancelled') callbacks.updateQueueUI();
    }).catch((e) => {
      eagle.log.warn('Title fetch failed, using fallback name:', e && e.message);
    });

    // Clean title fetching - retry once, then fallback
    async function fetchVideoTitle(url, item) {
      // Skip if we already have a valid title from preview or user input
      if (item.name && item.name !== 'Fetching...' && item.name !== 'NA' && item.name.length > 0 && !isGenericVideoTitle(item.name) && !isPreImportMetadataEnabled()) {
        eagle.log.info('Using existing title: ' + item.name);
        item.displayName = item.name;
        return;
      }

      eagle.log.info('Fetching video title for: ' + url);

      const maxAttempts = 2;
      let lastError = null;
      let skipCookiesFetch = false;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const title = await new Promise((resolve, reject) => {
            // Build args array for spawn (more reliable than exec for paths with spaces)
            const args = [
              '--no-playlist',
              '--playlist-items', '1',
              '--dump-single-json',
              '--skip-download',
              '--no-check-formats',
              '--encoding', 'utf-8',
              '--no-colors',
              '--no-warnings',
              '--socket-timeout', '10',
              '--extractor-retries', '1',
              '--retries', '1',
              '--user-agent', state.USER_AGENT,
              '--extractor-args', 'generic:impersonate',
              '--impersonate', 'chrome'
            ];

            // Add cookies if enabled (skip if DB was locked)
            if (!skipCookiesFetch) addCookieArgs(args);

            addJsRuntimeArgs(args);

            args.push(url);

            const decoder = new StringDecoder('utf8');
            const stderrDecoder = new StringDecoder('utf8');
            let stdout = '';
            let stderr = '';

            const proc = spawn(state.ytDlpPath, args, {
              windowsHide: true,
              env: buildYtDlpEnv()
            });

            const procKey = `title-${item.id}-${Date.now()}`;
            processRegistry.registerQueueProcess(item, procKey, proc);

            const timeout = setTimeout(() => {
              processRegistry.unregisterQueueProcess(item, procKey);
              callbacks.killProcess(proc);
              reject(new Error('Title fetch timeout'));
            }, 30000);

            proc.stdout.on('data', (data) => { stdout += decoder.write(data); });
            proc.stderr.on('data', (data) => { stderr += stderrDecoder.write(data); });

            proc.on('close', (code) => {
              clearTimeout(timeout);
              processRegistry.unregisterQueueProcess(item, procKey);
              stdout += decoder.end();
              stderr += stderrDecoder.end();
              if (item.status === 'cancelled') return reject(new Error('Cancelled'));

              const stdoutLines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
              const stderrLines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
              const firstLine = stdoutLines[0] || '';
              const stderrTail = (stderrLines[stderrLines.length - 1] || '').slice(0, 240);

              if (code !== 0) {
                const reason = stderrTail || `yt-dlp exited with code ${code}`;
                reject(new Error(reason));
                return;
              }

              let extractedTitle = '';

              const parseJsonMetadata = (text) => {
                if (!text) return null;
                try {
                  const json = JSON.parse(text);
                  const title = selectBestVideoTitle(json);
                  if (!title) return null;

                  // Extract metadata for Eagle tags
                  const meta = { title };
                  if (json?.uploader) meta.uploader = json.uploader.toString().trim();
                  if (json?.uploader_id) meta.uploaderId = json.uploader_id.toString().trim();
                  if (json?.channel) meta.channel = json.channel.toString().trim();
                  if (json?.channel_id) meta.channelId = json.channel_id.toString().trim();
                  if (json?.extractor_key) meta.extractorKey = json.extractor_key.toString().trim();
                  else if (json?.extractor) meta.extractor = json.extractor.toString().trim();
                  if (json?.webpage_url) meta.webpageUrl = json.webpage_url.toString().trim();
                  else if (json?.original_url) meta.originalUrl = json.original_url.toString().trim();
                  if (json?.tags && Array.isArray(json.tags)) {
                    meta.tags = json.tags.filter(t => typeof t === 'string' && t.length > 0 && t.length < 60).slice(0, 30);
                  }
                  if (json?.categories && Array.isArray(json.categories)) {
                    meta.categories = json.categories.filter(t => typeof t === 'string' && t.length > 0).slice(0, 10);
                  }
                  if (json?.description) meta.description = json.description.toString().trim();
                  // Rich metadata for history cards
                  if (json?.duration) meta.duration = Math.round(Number(json.duration)) || null;
                  if (json?.view_count != null) meta.viewCount = Number(json.view_count) || null;
                  if (json?.like_count != null) meta.likeCount = Number(json.like_count) || null;
                  if (json?.upload_date) meta.uploadDate = json.upload_date.toString();
                  if (json?.width) meta.width = Number(json.width) || null;
                  if (json?.height) meta.height = Number(json.height) || null;
                  if (json?.fps) meta.fps = Math.round(Number(json.fps)) || null;
                  if (json?.vcodec && json.vcodec !== 'none') meta.vcodec = json.vcodec.toString();
                  if (json?.acodec && json.acodec !== 'none') meta.acodec = json.acodec.toString();
                  if (json?.is_live) meta.isLive = true;
                  if (json?.age_limit) meta.ageLimit = Number(json.age_limit) || 0;
                  if (json?.subtitles) meta.subtitleLangs = Object.keys(json.subtitles).slice(0, 20);
                  if (json?.webpage_url_domain) meta.domain = json.webpage_url_domain.toString();
                  else if (json?.extractor_key) meta.domain = json.extractor_key.toString();
                  return meta;
                } catch {
                  return null;
                }
              };

              let meta = parseJsonMetadata(stdout.trim());
              if (!meta) {
                for (const line of stdoutLines) {
                  meta = parseJsonMetadata(line);
                  if (meta) break;
                }
              }

              if (meta) {
                resolve(meta);
              } else if (firstLine && firstLine !== 'NA' && firstLine !== 'null') {
                resolve({ title: firstLine });
              } else {
                reject(new Error(stderrTail || 'Invalid or empty title metadata'));
              }
            });

            proc.on('error', (err) => {
              clearTimeout(timeout);
              processRegistry.unregisterQueueProcess(item, procKey);
              reject(err);
            });
          });

          // Success — title is now a metadata object { title, uploader, tags, categories, ... }
          const meta = title;
          if (item.status === 'cancelled') return;
          const filename = formatAutoVideoName(meta, url) || selectBestVideoTitle(meta) || cleanVideoTitle(meta.title) || meta.title;
          item.displayName = filename;
          item.name = filename;
          item.autoName = false;
          if (meta.uploader) item.metaUploader = meta.uploader;
          if (meta.channel) item.metaChannel = meta.channel;
          if (meta.tags) item.metaTags = meta.tags;
          if (meta.categories) item.metaCategories = meta.categories;
          if (meta.description) item.metaDescription = meta.description;
          // Build consolidated rich metadata for history cards
          item.richMeta = {};
          const richFields = ['duration','viewCount','likeCount','uploadDate','width','height',
                               'fps','vcodec','acodec','isLive','ageLimit','subtitleLangs','domain'];
          richFields.forEach(f => { if (meta[f] != null) item.richMeta[f] = meta[f]; });
          eagle.log.info('Got video metadata: ' + meta.title + (meta.uploader ? ' by ' + meta.uploader : ''));
          await runMetadataReady(item, { timeoutMs: PRE_IMPORT_METADATA_WAIT_MS });
          callbacks.updateQueueUI();
          return;
        } catch (err) {
          const message = err && err.message ? err.message : String(err);
          lastError = new Error(message);
          eagle.log.warn(`Title fetch attempt ${attempt}/${maxAttempts} failed: ${message}`);

          // Don't retry for permanent failures
          if (message.includes('Unsupported URL') || message.includes('not supported')
            || message.includes('No video could be found')) break;

          // Cookie DB locked — skip cookies on next attempt
          if (message.includes('Could not copy') && message.includes('cookie database')) {
            skipCookiesFetch = true;
          }

          if (attempt < maxAttempts) {
            await new Promise(resolve => setTimeout(resolve, attempt * 500));
          }
        }
      }

      const finalMessage = lastError?.message || 'Unknown title fetch error';
      eagle.log.warn('Title fetch failed after retries: ' + finalMessage);

      // Fallback: extract title from URL slug
      if (item.status === 'cancelled') return;
      const fallbackName = extractTitleFromUrl(url);
      item.displayName = fallbackName;
      item.name = fallbackName;
      item.autoName = true;
      callbacks.updateQueueUI();
      // X has a dedicated media fallback that can still recover the real
      // title after yt-dlp metadata fails. Avoid a premature warning.
      if (!isXPostUrl(url)) notifyTitleFallback();

      // Title will be replaced by page-scrape fallback if available
    }

    // Generate a clean fallback name from URL
    function generateFallbackName(url) {
      try {
        const urlObj = new URL(url);
        const host = urlObj.hostname.replace('www.', '');

        // Try to extract video ID from common patterns
        if (host.includes('youtube') || host.includes('youtu.be')) {
          const videoId = urlObj.searchParams.get('v') || urlObj.pathname.split('/').pop();
          if (videoId && videoId.length === 11) {
            return `YouTube_${videoId}`;
          }
        }

        if (host.includes('vimeo')) {
          const videoId = urlObj.pathname.split('/').filter(Boolean).pop();
          if (videoId && /^\d+$/.test(videoId)) {
            return `Vimeo_${videoId}`;
          }
        }

        // Generic: use hostname + timestamp
        const shortHost = host.split('.')[0];
        return `${shortHost}_${Date.now().toString(36)}`;
      } catch {
        return `Video_${Date.now().toString(36)}`;
      }
    }

    function startDownload() {
      if (isQueueItemCancelled(queueItem)) return reject(new Error('cancelled'));
      const args = buildBaseYtDlpArgs(outputFile, {
        formatString,
        useImpersonate,
        skipCookies,
        cookieArgs: dlCtx.resolvedCookieArgs,
        cookiesPath: savedSessionCookiesPath,
        ffmpegPath,
        socketTimeout: isYouTubeSite ? 30 : 120
      });

      // Primary download needs single-item playlist mode
      args.push('--playlist-items', '1');

      // Speed strategy: YouTube throttles single connections — use parallel fragments with large chunks.
      // Other sites get simple reliable downloads — multi-connection can trigger CDN rate limits.
      if (!isAudioOnly) {
        if (isYouTubeSite) {
          args.push('--throttled-rate', '1M');
          args.push('--concurrent-fragments', String(callbacks.getConcurrentFragments()));
          args.push('--http-chunk-size', '50M');
        } else {
          args.push('--concurrent-fragments', '2');
        }
      }

      // Add format-specific args
      if (isAudioOnly) {
        args.push('-x', '--audio-format', 'mp3');
      } else {
        args.push('--merge-output-format', 'mp4');
      }

      // Generic extractor fallback for unsupported sites
      if (triedGenericExtractor) {
        args.push('--force-generic-extractor');
      }

      // SponsorBlock: remove sponsor segments from YouTube videos
      if (state.settings.sponsorBlock && isYouTubeSite) {
        args.push('--sponsorblock-remove', 'all');
      }

      // Subtitles: download subs alongside video
      if (state.settings.downloadSubtitles) {
        args.push('--write-subs', '--write-auto-subs', '--sub-lang', 'en');
      }

      // Add thumbnail and URL (URL always last)
      args.push('--write-thumbnail', videoUrl);

      eagle.log.info('Starting yt-dlp with ' + args.length + ' args for: ' + videoUrl);

      const ytdlp = spawn(state.ytDlpPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildYtDlpEnv()
      });
      processRegistry.registerQueueProcess(queueItem, queueItem.id, ytdlp);

      // Use StringDecoder to properly handle UTF-8 characters split across chunks
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let allOutput = '';

      let seenDownloadProgress = false;

      const processOutput = (output) => {
        allOutput += output;

        // Reset inactivity timeout on any output (shows yt-dlp is working)
        resetInactivityTimeout();

        // Show extraction phase status before download starts
        if (!seenDownloadProgress) {
          const extractMatch = output.match(/\[(\w+)\]\s+Extracting/i);
          if (extractMatch && callbacks.updateDownloadStatus) {
            callbacks.updateDownloadStatus(queueItem.id, 'Extracting...');
          }
          // Also catch "Downloading webpage/player" pre-download phases
          if (output.match(/\[\w+\]\s+Downloading\s+(webpage|player|api)/i) && callbacks.updateDownloadStatus) {
            callbacks.updateDownloadStatus(queueItem.id, 'Fetching info...');
          }
        }

        // Parse download progress - yt-dlp format: [download]  45.2% of 123.45MiB at 1.23MiB/s ETA 00:12
        const progressMatch = output.match(/\[download\]\s+(\d+\.?\d*)%(?:.*?at\s+(~?[\d.]+\s*\S+\/s))?/);
        if (progressMatch) {
          seenDownloadProgress = true;
          const percent = parseFloat(progressMatch[1]);
          if (!isNaN(percent) && percent >= 0 && percent <= 100) {
            // Use full range 0-100 for download, reserve last 5% for post-processing
            const newProgress = Math.min(95, Math.round(percent * 0.95));
            const currentProgress = queueItem.progress || 0;
            // Only update if progress increases - prevents backward jumps when
            // yt-dlp downloads multiple streams (video then audio) and resets percentage
            if (newProgress >= currentProgress) {
              queueItem.progress = newProgress;
              if (progressMatch[2]) queueItem.downloadSpeed = progressMatch[2];
              callbacks.updateProgressOnly(queueItem.id, queueItem.progress);
            }
          }
        }

        // Check for post-processing stages
        if (output.includes('[Merger]') || output.includes('[ExtractAudio]') || output.includes('[ffmpeg]')) {
          queueItem.progress = 96;
          if (callbacks.updateDownloadStatus) callbacks.updateDownloadStatus(queueItem.id, 'Processing...');
          callbacks.updateProgressOnly(queueItem.id, queueItem.progress);
        }
      };

      ytdlp.stdout.on('data', (data) => processOutput(stdoutDecoder.write(data)));
      ytdlp.stderr.on('data', (data) => processOutput(stderrDecoder.write(data)));

      ytdlp.on('error', (err) => {
        if (inactivityTimeout) clearTimeout(inactivityTimeout);
        processRegistry.unregisterQueueProcess(queueItem, queueItem.id);
        reject(new Error(`yt-dlp error: ${err.message}`));
      });

      ytdlp.on('close', async (code) => {
        if (inactivityTimeout) clearTimeout(inactivityTimeout);
        processRegistry.unregisterQueueProcess(queueItem, queueItem.id);

        // Flush any remaining bytes from decoders
        allOutput += stdoutDecoder.end();
        allOutput += stderrDecoder.end();

        if (queueItem.status === 'cancelled') return reject(new Error('cancelled'));

        if (code !== 0) {
          eagle.log.error('yt-dlp failed with code: ' + code);
          // Log output for debugging
          eagle.log.error('yt-dlp output (last 2000 chars): ' + allOutput.slice(-2000));

          if (code === null || queueItem.status === 'cancelled') return reject(new Error('cancelled'));

          // Check if file was downloaded despite non-zero exit (post-processing failure)
          try {
            const { videoPath: rescuePath, subtitleFiles: rescueSubs } = findDownloadedFiles(tempDir, fileHash);
            if (rescuePath && fs.existsSync(rescuePath) && fs.statSync(rescuePath).size > 0) {
              const rescuePrepared = prepareImportableVideoPath(rescuePath);
              const rescueImportPath = rescuePrepared.videoPath;
              eagle.log.warn('yt-dlp exited with code ' + code + ' but file exists (' + fs.statSync(rescuePath).size + ' bytes) — treating as success');
              // Jump to the success path
              queueItem.progress = 90;
              callbacks.updateQueueUI();
              queueItem.tempFiles.push(rescuePath);
              if (rescueImportPath !== rescuePath) queueItem.tempFiles.push(rescueImportPath);
              rescuePrepared.extraTempFiles.forEach(f => {
                if (!queueItem.tempFiles.includes(f)) queueItem.tempFiles.push(f);
              });
              if (rescueSubs) rescueSubs.forEach(f => queueItem.tempFiles.push(f));

              let filename = queueItem.displayName || queueItem.name || '';
              if (!filename || filename === 'Fetching...' || filename === 'NA') {
                filename = path.basename(rescueImportPath, path.extname(rescueImportPath)).replace(/^eagle_(ytdlp|hls|og|video)_[a-f0-9]+/, 'video');
              }
              filename = filename.replace(/\.(mp4|webm|mkv|mov|avi|flv|mp3|m4a|wav|ogg|aac)$/i, '').replace(/[<>:"/\\|?*]/g, '').substring(0, 200).trim() || `Video_${fileHash}`;
              const rescueValidation = await validateDownloadedVideoFile(rescueImportPath, ffmpegPath, { requireProbe: rescueImportPath !== rescuePath });
              if (!rescueValidation.valid) {
                eagle.log.warn('yt-dlp rescue validation failed: ' + rescueValidation.reason);
                return reject(new Error(rescueValidation.reason));
              }
              if (queueItem.status === 'cancelled') return reject(new Error('cancelled'));
              try { queueItem.fileSize = fs.statSync(rescueImportPath).size; } catch {}
              const itemId = await addQueueItemToEagle(queueItem, rescueImportPath, filename, queueItem.url, queueItem.annotation, bestThumbnail(queueItem), true);
              if (queueItem.status === 'cancelled') return reject(new Error('cancelled'));
              queueItem.eagleItemId = itemId;
              siteProfiles.recordOutcome(videoUrl, 'ytdlp-rescue', true);
              return resolve();
            }
          } catch {}

          const lower = allOutput.toLowerCase();

          if (skipCookies && isYouTubeSite && !savedSessionCookiesPath && !dlCtx.triedAutoCookieResolve && looksLikeCookieRecoverableAuthError(allOutput)) {
            dlCtx.triedAutoCookieResolve = true;
            const detectedCookieSource = await cookieSourceResolver.resolveCookieSourceForUrl(videoUrl, {
              settings: state.settings,
              ytDlpPath: state.ytDlpPath,
              tempDir,
              timeoutMs: 7000,
              ensureCookieCopy,
              log: eagle.log
            });
            if (detectedCookieSource && Array.isArray(detectedCookieSource.args)) {
              dlCtx.resolvedCookieArgs = detectedCookieSource.args;
              dlCtx.resolvedCookieSource = detectedCookieSource.browserId;
              if (detectedCookieSource.tempFile) {
                if (!Array.isArray(queueItem.tempFiles)) queueItem.tempFiles = [];
                if (!queueItem.tempFiles.includes(detectedCookieSource.tempFile)) {
                  queueItem.tempFiles.push(detectedCookieSource.tempFile);
                }
              }
              eagle.log.warn('No-cookie YouTube download needs auth, retrying with detected ' + detectedCookieSource.browserName + ' cookies');
              skipCookies = false;
              dlCtx.triedCookiesAfterNoCookie = true;
              queueItem.progress = 0;
              callbacks.updateProgressOnly(queueItem.id, 0);
              return startDownload();
            }
          }

          if (skipCookies && hasConfiguredCookieSource(videoUrl) && !dlCtx.triedCookiesAfterNoCookie && looksLikeCookieRecoverableAuthError(allOutput)) {
            eagle.log.warn('No-cookie download needs auth, retrying with configured cookies');
            skipCookies = false;
            dlCtx.triedCookiesAfterNoCookie = true;
            queueItem.progress = 0;
            callbacks.updateProgressOnly(queueItem.id, 0);
            return startDownload();
          }

          // Cookie DB locked (browser running) — retry without cookies
          if (!skipCookies && lower.includes('could not copy') && lower.includes('cookie database')) {
            eagle.log.warn('Cookie DB locked, retrying without cookies');
            skipCookies = true;
            dlCtx.triedNoCookies = true;
            queueItem.progress = 0;
            callbacks.updateProgressOnly(queueItem.id, 0);
            return startDownload();
          }

          // Check for specific error patterns
          if (lower.includes('[instagram]') && lower.includes('empty media response')) {
            return reject(new Error('Instagram API is blocking yt-dlp — this is a known yt-dlp bug. Try updating yt-dlp or use a different tool'));
          }
          if (lower.includes('[twitter]') && lower.includes('no video could be found')) {
            const error = new Error('No video could be found in this tweet');
            const cookieArgs = ['--cookies', '--cookies-from-browser'].flatMap(flag => {
              const index = args.indexOf(flag);
              return index === -1 ? [] : args.slice(index, index + 2);
            });
            const photos = await xMediaResolver.resolveAuthenticatedXPhotos(videoUrl, {
              ytDlpPath: state.ytDlpPath,
              cookieArgs,
              userAgent: state.USER_AGENT,
              proxyUrl: state.settings.proxyUrl,
              queueItem
            });
            if (photos.images.length) error.xPhotos = photos;
            return reject(error);
          }
          if (lower.includes('[youtube]') && (
            lower.includes('provided youtube account cookies are no longer valid')
            || (lower.includes('sign in to confirm') && lower.includes('not a bot') && hasConfiguredCookieSource(videoUrl))
          )) {
            return reject(new Error('YouTube rejected the configured cookies - refresh your browser login cookies'));
          }
          // "unavailable" + "sign in" = dead video prompting login, not actual auth need
          if (lower.includes('unavailable') || lower.includes('not available') || lower.includes('does not exist') ||
              lower.includes('been removed') || lower.includes('been deleted') || lower.includes('page not found') ||
              lower.includes('no longer available')) {
            return reject(new Error('Video unavailable'));
          }
          if (lower.includes('private')) return reject(new Error('Video is private - requires sign-in'));
          if (lower.includes('inappropriate') || lower.includes('certain audiences')) return reject(new Error('Age/content restricted - enable browser cookies in Settings'));
          if (lower.includes('login required') || lower.includes('log in') || lower.includes('sign in')) return reject(new Error('Login required - enable browser cookies in Settings'));
          if (lower.includes('unsupported')) {
            // Only retry with --force-generic-extractor if yt-dlp didn't already try it
            const alreadyTriedGeneric = lower.includes('falling back on generic') || lower.includes('forcing generic');
            if (!triedGenericExtractor && !alreadyTriedGeneric) {
              eagle.log.info(`Site not recognized, retrying with generic extractor: ${siteDomain}`);
              triedGenericExtractor = true;
              dlCtx.triedGeneric = true;
              queueItem.progress = 0;
              callbacks.updateProgressOnly(queueItem.id, 0);
              return startDownload();
            }
            return reject(new Error(`${siteDomain || 'This site'} is not supported by yt-dlp`));
          }
          if (lower.includes('no video formats') || lower.includes('requested format not available')) {
            if (!dlCtx.triedQualityDowngrade && queueItem.quality && queueItem.quality !== 'best') {
              eagle.log.info('Format not available at ' + queueItem.quality + ', retrying with best quality');
              dlCtx.triedQualityDowngrade = true;
              queueItem.progress = 0;
              callbacks.updateProgressOnly(queueItem.id, 0);
              formatString = buildFormatString('best', isAudioOnly);
              return startDownload();
            }
            return reject(new Error('No video formats available (may be DRM protected)'));
          }
          if (lower.includes('403') || lower.includes('forbidden')) {
            // Retry with --impersonate chrome for Cloudflare-protected CDNs
            if (!useImpersonate) {
              eagle.log.info('Got 403, retrying with --impersonate chrome');
              useImpersonate = true;
              dlCtx.triedImpersonate = true;
              queueItem.progress = 0;
              callbacks.updateProgressOnly(queueItem.id, 0);
              return startDownload();
            }
            return reject(new Error('Access forbidden (403) - try enabling browser cookies'));
          }
          if (lower.includes('age') && lower.includes('restrict')) return reject(new Error('Age-restricted video - enable browser cookies in Settings'));
          if (lower.includes('geo') && lower.includes('block')) return reject(new Error('Video is geo-blocked in your region'));
          if (lower.includes('copyright')) return reject(new Error('Video blocked due to copyright'));
          if (lower.includes('members only') || lower.includes('member')) return reject(new Error('Members-only content - requires subscription'));
          if (lower.includes('live') && lower.includes('not started')) return reject(new Error('Live stream has not started yet'));
          if (lower.includes('premieres')) return reject(new Error('Video premiere has not started yet'));

          // Try to extract ERROR message from yt-dlp output
          const errorMatch = allOutput.match(/ERROR[:\s]+(.+?)[\n\r]/i);
          if (errorMatch) {
            const errorMsg = errorMatch[1].trim().substring(0, 200); // Limit length
            eagle.log.error('Extracted error: ' + errorMsg);
            return reject(new Error(errorMsg));
          }

          // Check for WARNING that might explain the issue
          const warningMatch = allOutput.match(/WARNING[:\s]+\[youtube\][^\n]*no supported javascript runtime[^\n]*/i);
          if (warningMatch) {
            eagle.log.warn('JS runtime warning detected but download should still work via HLS');
          }

          return reject(new Error('yt-dlp failed with code ' + code + ' - check Eagle console for details'));
        }

        queueItem.progress = 90;
        callbacks.updateQueueUI();

        try {
          // Find downloaded video and thumbnail files
          const { videoPath: videoFilePath, thumbPath, subtitleFiles } = findDownloadedFiles(tempDir, fileHash);
          const ytdlpPrepared = prepareImportableVideoPath(videoFilePath);
          const importFilePath = ytdlpPrepared.videoPath;
          queueItem.tempFiles.push(videoFilePath);
          if (importFilePath !== videoFilePath) queueItem.tempFiles.push(importFilePath);
          ytdlpPrepared.extraTempFiles.forEach(f => {
            if (!queueItem.tempFiles.includes(f)) queueItem.tempFiles.push(f);
          });
          if (thumbPath) queueItem.tempFiles.push(thumbPath);
          if (subtitleFiles) subtitleFiles.forEach(f => queueItem.tempFiles.push(f));

          // If title fetch is still running, wait up to 8s for it
          if (queueItem._titlePromise && (!queueItem.name || queueItem.name === 'Fetching...' || queueItem.name === 'NA')) {
            eagle.log.info('Download finished before title — waiting for title fetch...');
            await Promise.race([
              queueItem._titlePromise,
              new Promise(r => setTimeout(r, 8000))
            ]);
          }

          let filename = queueItem.name;

          if (!filename || filename === 'Fetching...' || filename === 'NA') {
            if (queueItem.displayName && queueItem.displayName !== 'Fetching...' && queueItem.displayName !== 'NA') {
              filename = queueItem.displayName;
            } else {
              filename = path.basename(importFilePath, path.extname(importFilePath));
              filename = filename.replace(/^eagle_(ytdlp|hls|og|video)_[a-f0-9]+/, 'video');
            }
          }
          filename = filename.replace(/\.(mp4|webm|mkv|mov|avi|flv|mp3|m4a|wav|ogg|aac)$/i, '').replace(/[<>:"/\\|?*]/g, '').substring(0, 200).trim();

          // Final fallback if filename is still problematic
          if (!filename || filename === 'video') {
            filename = `Video_${fileHash}`;
            // eagle.log.warn('Using hash fallback filename:', filename);

            // Notify about fallback
            try {
              await eagle.notification.show({
                title: '⚠️ Using Fallback Name',
                body: `Could not get video title. Saved as "${filename}"`,
                mute: false,
                duration: 4000
              });
            } catch(e) {}
          }

          // eagle.log.info('Final filename:', filename);

          queueItem.displayName = filename;

          // Update thumbnail in queue if downloaded
          if (thumbPath && !queueItem.thumbnailPreview) {
            queueItem.thumbnailPreview = `file:///${thumbPath.replace(/\\/g, '/')}`;
          }

          callbacks.updateQueueUI();

          // CRITICAL: Check if cancelled before adding to Eagle
          if (queueItem.status === 'cancelled') {
            // eagle.log.info('Download was cancelled, skipping Eagle import');
            callbacks.cleanupTempFiles(queueItem.tempFiles);
            return reject(new Error('cancelled'));
          }

          const ytdlpValidation = await validateDownloadedVideoFile(importFilePath, ffmpegPath, { requireProbe: importFilePath !== videoFilePath });
          if (!ytdlpValidation.valid) {
            eagle.log.warn('yt-dlp download validation failed: ' + ytdlpValidation.reason);
            return reject(new Error(ytdlpValidation.reason));
          }
          if (queueItem.status === 'cancelled') return reject(new Error('cancelled'));
          try { queueItem.fileSize = fs.statSync(importFilePath).size; } catch {}
          const ytdlpItemId = await addQueueItemToEagle(queueItem, importFilePath, filename, videoUrl, queueItem.annotation, bestThumbnail(queueItem, thumbPath), !thumbPath);
          queueItem.eagleItemId = ytdlpItemId;
          const winMethod = dlCtx.triedImpersonate ? 'ytdlp-impersonate'
                          : dlCtx.triedGeneric ? 'ytdlp-generic' : 'ytdlp';
          siteProfiles.recordOutcome(videoUrl, winMethod, true,
            { cookies: !skipCookies && (state.settings.cookieMethod !== 'none' || !!savedSessionCookiesPath || !!dlCtx.resolvedCookieArgs) });
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    }
  });
}

async function addQueueItemToEagle(queueItem, videoFilePath, filename, sourceUrl, annotation, thumbnailPathOrUrl, isFallback) {
  await waitForPreImportMetadata(queueItem, { timeoutMs: PRE_IMPORT_METADATA_WAIT_MS });
  throwIfCancelled(queueItem);
  const mergedTags = [...(queueItem.tags || []), ...buildAutoTags(queueItem)];
  return addToEagle(
    videoFilePath,
    filename,
    sourceUrl || queueItem.url,
    queueItem.folderIds,
    mergedTags,
    annotation == null ? queueItem.annotation : annotation,
    thumbnailPathOrUrl,
    isFallback
  );
}

// Build auto-tags from extracted metadata (yt-dlp JSON, page scrape, headless CDP)
// Pick best thumbnail: local proxy file > yt-dlp thumb > raw URL
function bestThumbnail(queueItem, fallback) {
  // Local proxy file from proxyThumbnail() — most reliable
  if (queueItem.thumbnailPreview && !queueItem.thumbnailPreview.startsWith('http') && fs.existsSync(queueItem.thumbnailPreview)) {
    return queueItem.thumbnailPreview;
  }
  // file:// protocol path (strip prefix)
  if (queueItem.thumbnailPreview && queueItem.thumbnailPreview.startsWith('file:///')) {
    const localPath = queueItem.thumbnailPreview.replace('file:///', '').replace(/\//g, path.sep);
    if (fs.existsSync(localPath)) return localPath;
  }
  return fallback || queueItem.thumbnailUrl || null;
}

function buildAutoTags(queueItem) {
  if (state.settings.autoTag === false) return [];
  const auto = [];
  const seen = new Set((queueItem.tags || []).map(t => t.toLowerCase()));
  function add(tag) {
    const key = tag.toLowerCase();
    if (key.length < 2 || seen.has(key)) return;
    seen.add(key);
    auto.push(tag);
  }
  // Actors/performers
  if (queueItem.metaActors) queueItem.metaActors.forEach(a => add(a));
  // Studio/channel
  if (queueItem.metaStudio) add(queueItem.metaStudio);
  // Uploader/channel from yt-dlp
  if (queueItem.metaUploader) add(queueItem.metaUploader);
  if (queueItem.metaChannel && queueItem.metaChannel !== queueItem.metaUploader) add(queueItem.metaChannel);
  // yt-dlp tags (limited to 30)
  if (queueItem.metaTags) queueItem.metaTags.forEach(t => add(t));
  // yt-dlp categories
  if (queueItem.metaCategories) queueItem.metaCategories.forEach(c => add(c));
  // Page-scraped tags (from static HTML or headless)
  if (queueItem.metaPageTags) queueItem.metaPageTags.forEach(t => add(t));
  return auto;
}

async function addToEagle(videoFilePath, filename, sourceUrl, folderIds, tags, annotation, thumbnailPathOrUrl, isFallback) {
  // eagle.log.info('Adding to Eagle: ' + filename);
  // eagle.log.info('File:', videoFilePath);
  // eagle.log.info('Folder IDs:', JSON.stringify(folderIds));
  // eagle.log.info('Tags:', JSON.stringify(tags));

  // Validate folder IDs
  if (folderIds && folderIds.length > 0) {
    // eagle.log.info('Validating folder ID:', folderIds[0]);
    try {
      await eagle.folder.getById(folderIds[0]);
      // eagle.log.info('Folder exists:', folder ? folder.name : 'NOT FOUND');
    } catch (e) {
      // eagle.log.error('Folder validation error:', e.message);
    }
  }

  const addOptions = {
    name: filename,
    website: sourceUrl,
    tags: tags || [],
    folders: folderIds || [],
    annotation: annotation || ''
  };

  // eagle.log.info('addFromPath options:', JSON.stringify(addOptions));

  const itemId = await eagle.item.addFromPath(videoFilePath, addOptions);
  await ensureEagleItemName(itemId, filename);

  // eagle.log.info('Successfully added to Eagle, item ID:', itemId);

  // Verify the item was added to the folder
  if (folderIds && folderIds.length > 0) {
    try {
      await eagle.item.getById(itemId);
      // eagle.log.info('Item folders after add:', JSON.stringify(item.folders));
    } catch (e) {
      // eagle.log.error('Could not verify item folders:', e.message);
    }
  }

  if (thumbnailPathOrUrl) {
    try {
      let thumbPath = thumbnailPathOrUrl;
      let thumbIsTemp = false;

      if (!fs.existsSync(thumbnailPathOrUrl) && callbacks.isValidUrl(thumbnailPathOrUrl)) {
        const tempDir = await eagle.app.getPath('temp');
        thumbPath = path.join(tempDir, `eagle_thumb_${Date.now()}.jpg`);
        await downloadFile(thumbnailPathOrUrl, thumbPath);
        thumbIsTemp = true;
      }

      // Fallback thumbnail: validate aspect ratio against video — fix logos/banners
      if (isFallback && fs.existsSync(thumbPath) && fs.existsSync(videoFilePath)) {
        const ffmpegPath = await resolveFfmpegPath();
        if (ffmpegPath) {
          const videoInfo = await probeVideoInfo(videoFilePath, ffmpegPath);
          if (videoInfo.width && videoInfo.height) {
            const thumbDims = readImageDimensions(thumbPath);
            const videoRatio = videoInfo.width / videoInfo.height;
            const thumbRatio = thumbDims ? (thumbDims.w / thumbDims.h) : null;
            if (!ratiosMatch(thumbRatio, videoRatio)) {
              eagle.log.info('Thumbnail ratio mismatch (thumb=' + (thumbRatio && thumbRatio.toFixed(2)) + ' video=' + videoRatio.toFixed(2) + ') — extracting frame at 10%');
              const frameThumb = await extractFrameAt10Percent(videoFilePath, ffmpegPath);
              if (frameThumb) {
                if (thumbIsTemp) try { fs.unlinkSync(thumbPath); } catch {}
                thumbPath = frameThumb;
                thumbIsTemp = true;
              }
            }
          }
        }
      }

      if (fs.existsSync(thumbPath)) {
        const item = await eagle.item.getById(itemId);
        item?.setCustomThumbnail && await item.setCustomThumbnail(thumbPath);
        if (thumbIsTemp) try { fs.unlinkSync(thumbPath); } catch(e) {}
      }
    } catch(e) {
      eagle.log.warn('Thumbnail set failed: ' + e.message);
    }
  }

  return itemId;
}

async function ensureEagleItemName(itemId, filename) {
  if (!itemId || !filename) return null;
  try {
    const item = await eagle.item.getById(itemId);
    if (!item || item.name === filename) return item ? item.name : null;
    item.name = filename;
    if (typeof item.setDirty === 'function') item.setDirty();
    if (typeof item.save === 'function') await item.save();
    return item.name;
  } catch (err) {
    eagle.log.warn('Could not verify Eagle item name: ' + err.message);
    return null;
  }
}

// ============================================================================
// OG META FALLBACK: Extract video URL from page's Open Graph meta tags
// Works for sites that embed <meta property="og:video:secure_url"> etc.
// ============================================================================
function fetchPageHtml(url, timeoutMs) {
  timeoutMs = timeoutMs || 30000;
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const protocol = urlObj.protocol === 'https:' ? https : http;
    const request = protocol.get({
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname + urlObj.search,
      timeout: timeoutMs,
      headers: {
        'User-Agent': state.USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml'
      }
    }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const redirect = response.headers.location;
        if (!redirect) return reject(new Error('Redirect failed'));
        return fetchPageHtml(redirect.startsWith('http') ? redirect : new URL(redirect, url).toString(), timeoutMs).then(resolve).catch(reject);
      }
      if (response.statusCode !== 200) return reject(new Error(`HTTP ${response.statusCode}`));
      let html = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { html += chunk; });
      response.on('end', () => resolve(html));
    });
    request.on('timeout', () => { request.destroy(); reject(new Error('Timeout')); });
    request.on('error', reject);
  });
}

function extractVideoFromPage(html) {
  const result = { videoUrl: null, title: null, thumbnail: null, isHls: false, iframeSrc: null };

  // 1. Extract all <meta> tags
  const metaRegex = /<meta\s+[^>]*(?:property|name)=["']([^"']+)["'][^>]*content=["']([^"']*?)["'][^>]*>/gi;
  const metaRegex2 = /<meta\s+[^>]*content=["']([^"']*?)["'][^>]*(?:property|name)=["']([^"']+)["'][^>]*>/gi;
  const metas = {};
  let match;
  while ((match = metaRegex.exec(html)) !== null) metas[match[1].toLowerCase()] = match[2];
  while ((match = metaRegex2.exec(html)) !== null) metas[match[2].toLowerCase()] = match[1];

  result.title = metas['og:title'] || metas['twitter:title'] || null;
  result.thumbnail = metas['og:image'] || metas['twitter:image'] || null;
  const h1Match = html.match(/<h1[^>]*>([\s\S]{2,500}?)<\/h1>/i);
  const h1Title = h1Match ? stripHtmlText(h1Match[1]) : '';
  if (h1Title && (!result.title || isGenericVideoTitle(result.title))) {
    result.title = h1Title;
  }

  // 2. Try OG video meta tags first
  const ogVideo = metas['og:video:secure_url'] || metas['og:video:url'] || metas['og:video'] || null;
  if (ogVideo && !ogVideo.includes('/embed')) {
    result.videoUrl = ogVideo;
    result.isHls = ogVideo.includes('.m3u8');
    return result;
  }

  // 3. <video><source src="..."> tags
  const sourceMatch = html.match(/<source\s+[^>]*src=["']([^"']+\.(mp4|webm|m3u8|mpd)[^"']*?)["']/i);
  if (sourceMatch) {
    result.videoUrl = unescapeVideoUrl(sourceMatch[1]);
    result.isHls = result.videoUrl.includes('.m3u8') || result.videoUrl.includes('.mpd');
    return result;
  }

  // 4. JS player config patterns: source/file/videoUrl/url in script blocks
  const jsPatterns = [
    /["']?(?:source|file|video_?url|videoSrc|src|stream_?url)["']?\s*[:=]\s*["'](https?:\/\/[^"']+?\.(?:m3u8|mp4|webm|mpd)(?:[^"']*)?)["']/i,
    /["']?(?:hls|dash|mp4)["']?\s*[:=]\s*["'](https?:\/\/[^"']+?\.(?:m3u8|mp4|webm|mpd)(?:[^"']*)?)["']/i,
    /(?:setVideoHLS|loadVideo|playVideo)\s*\(\s*["'](https?:\/\/[^"']+?\.(?:m3u8|mp4|webm|mpd)(?:[^"']*)?)["']/i,
  ];
  for (const pattern of jsPatterns) {
    const jsMatch = html.match(pattern);
    if (jsMatch) {
      result.videoUrl = unescapeVideoUrl(jsMatch[1]);
      result.isHls = result.videoUrl.includes('.m3u8');
      return result;
    }
  }

  // 4b. Additional player config patterns (data attributes, sources arrays, JWPlayer setup)
  const extraPatterns = [
    /data-(?:video-)?src=["'](https?:\/\/[^"']+?\.(?:m3u8|mp4|webm|mpd)(?:[^"']*)?)["']/i,
    /sources\s*:\s*\[\s*\{\s*(?:src|file)\s*:\s*["'](https?:\/\/[^"']+?\.(?:m3u8|mp4|webm|mpd)(?:[^"']*)?)["']/i,
    /setup\(\s*\{[\s\S]{0,300}?file\s*:\s*["'](https?:\/\/[^"']+?\.(?:m3u8|mp4|webm|mpd)(?:[^"']*)?)["']/i,
  ];
  for (const pattern of extraPatterns) {
    const extraMatch = html.match(pattern);
    if (extraMatch) {
      result.videoUrl = unescapeVideoUrl(extraMatch[1]);
      result.isHls = /\.(m3u8|mpd)/i.test(result.videoUrl);
      return result;
    }
  }

  // 4c. Broad scan for escaped JS URLs such as https:\/\/cdn...\/video.mp4.
  // Many adult/video players keep the real media URL only in inline JS.
  const escapedMediaMatch = html.match(/https?:\\?\/\\?\/[^"'\s<>]+?\.(?:m3u8|mpd|mp4|webm)(?:[^"'\s<>]*)?/i);
  if (escapedMediaMatch) {
    result.videoUrl = unescapeVideoUrl(escapedMediaMatch[0]);
    result.isHls = /\.(m3u8|mpd)/i.test(result.videoUrl);
    return result;
  }

  // 5. Scan page source for HLS master playlist URLs (m3u8)
  const m3u8Match = html.match(/https?:\\?\/\\?\/[^"'\s<>]+?master\.m3u8/i)
    || html.match(/https?:\\?\/\\?\/[^"'\s<>]+?\.m3u8/i);
  if (m3u8Match) {
    result.videoUrl = unescapeVideoUrl(m3u8Match[0]);
    result.isHls = true;
    return result;
  }

  // 5b. Scan for DASH manifest URLs (.mpd)
  const mpdMatch = html.match(/https?:\\?\/\\?\/[^"'\s<>]+?\.mpd(?:\?[^"'\s<>]*)?/i);
  if (mpdMatch) {
    result.videoUrl = unescapeVideoUrl(mpdMatch[0]);
    result.isHls = true; // yt-dlp handles DASH natively via same path
    return result;
  }

  // 6. Scan for direct video file URLs. Do not treat GIF previews as videos.
  const directMatch = html.match(/https?:\\?\/\\?\/[^"'\s<>]+?\.(mp4|webm)(?:\?[^"'\s<>]*)?/i);
  if (directMatch && !directMatch[0].includes('.m3u8') && !directMatch[0].includes('/embed')) {
    result.videoUrl = unescapeVideoUrl(directMatch[0]);
    return result;
  }

  // 7. Extract iframe src for follow-up fetch (player embeds)
  const iframeMatch = html.match(/<iframe\s+[^>]*src=["'](https?:\/\/[^"']+?)["'][^>]*>/i);
  if (iframeMatch && !iframeMatch[1].includes('google') && !iframeMatch[1].includes('facebook')
      && !iframeMatch[1].includes('twitter') && !iframeMatch[1].includes('ads')) {
    result.iframeSrc = unescapeVideoUrl(iframeMatch[1]);
  }

  return result.iframeSrc ? result : null;
}

// Extract metadata (tags, actors, studio) from page HTML
function extractPageMetadata(html) {
  const meta = {};
  if (!html) return meta;

  // 1. Keywords meta tag
  const kwMatch = html.match(/<meta\s+[^>]*name=["']keywords["'][^>]*content=["']([^"']+)["']/i)
    || html.match(/<meta\s+[^>]*content=["']([^"']+)["'][^>]*name=["']keywords["']/i);
  if (kwMatch) {
    const kw = kwMatch[1].split(/,\s*/).map(s => s.trim()).filter(s => s.length > 1 && s.length < 60);
    if (kw.length > 0) meta.keywords = kw.slice(0, 30);
  }

  // 2. JSON-LD structured data
  const ldMatch = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
  if (ldMatch) {
    try {
      const ld = JSON.parse(ldMatch[1]);
      const obj = Array.isArray(ld) ? ld[0] : ld;
      if (obj.name && !meta.title) meta.title = obj.name;
      if (obj.actor) {
        const actors = Array.isArray(obj.actor) ? obj.actor : [obj.actor];
        meta.actors = actors.map(a => typeof a === 'string' ? a : (a.name || '')).filter(Boolean).slice(0, 20);
      }
      if (obj.creator) meta.studio = typeof obj.creator === 'string' ? obj.creator : (obj.creator.name || '');
      if (obj.productionCompany) meta.studio = typeof obj.productionCompany === 'string' ? obj.productionCompany : (obj.productionCompany.name || '');
      if (obj.keywords) {
        const kw = typeof obj.keywords === 'string' ? obj.keywords.split(/,\s*/) : (Array.isArray(obj.keywords) ? obj.keywords : []);
        if (kw.length > 0 && !meta.keywords) meta.keywords = kw.map(s => s.trim()).filter(s => s.length > 1).slice(0, 30);
      }
    } catch {}
  }

  // 3. Common HTML patterns for tag/genre/actor links
  // Matches: <a href="...tag/xxx">Tag Name</a> or <a class="tag" ...>Name</a>
  const tagLinkRe = /<a\s+[^>]*(?:href=["'][^"']*\/(?:tag|genre|category|label|studio|actress|actor|model|pornstar|performer)\/[^"']*["']|class=["'][^"']*\btag\b[^"']*["'])[^>]*>([^<]{2,50})<\/a>/gi;
  const tagLinks = [];
  let tagMatch;
  while ((tagMatch = tagLinkRe.exec(html)) !== null && tagLinks.length < 40) {
    const text = tagMatch[1].replace(/&amp;/g, '&').replace(/&#\d+;/g, '').trim();
    if (text && !tagLinks.includes(text)) tagLinks.push(text);
  }
  if (tagLinks.length > 0) meta.pageTags = tagLinks;

  // 4. Common info-row patterns: "Studio: Name" or "Actress: Name"
  const infoPatterns = [
    { key: 'studio', re: /(?:studio|maker|label|producer|channel)\s*[:：]\s*(?:<[^>]*>)?\s*([^<\n]{2,60})/i },
    { key: 'actors', re: /(?:actress|actor|model|performer|pornstar|cast|starring|出演)\s*[:：]\s*((?:<a[^>]*>[^<]+<\/a>[,\s]*)+|[^<\n]{2,200})/i }
  ];
  for (const { key, re } of infoPatterns) {
    if (meta[key]) continue;
    const m = html.match(re);
    if (m) {
      let value = m[1];
      // Strip HTML tags, extract text
      value = value.replace(/<[^>]+>/g, ', ').replace(/,\s*,/g, ',').replace(/^[,\s]+|[,\s]+$/g, '');
      if (key === 'actors') {
        meta.actors = value.split(/[,、]\s*/).map(s => s.trim()).filter(s => s.length > 1).slice(0, 20);
      } else {
        meta[key] = value.trim();
      }
    }
  }

  return meta;
}

async function scrapeVideoCandidate(pageUrl) {
  let html = null;
  try {
    html = await fetchPageHtml(pageUrl);
  } catch (fetchErr) {
    return { pageUrl, html: null, found: null, pageMeta: {}, accessBlock: null, error: fetchErr };
  }

  let found = extractVideoFromPage(html);
  const pageMeta = extractPageMetadata(html);
  const accessBlock = detectPageAccessBlock(html, pageUrl);

  // Ensure referer is set for static-scraped video URLs
  if (found && found.videoUrl && !found.referer) found.referer = pageUrl;

  // Follow iframe embed if main page had no video but found a player iframe (up to 2 levels)
  if (found && !found.videoUrl && found.iframeSrc) {
    const parentIframeSrc = found.iframeSrc;
    eagle.log.info('Following iframe: ' + parentIframeSrc);
    try {
      const iframeHtml = await fetchPageHtml(parentIframeSrc);
      const iframeResult = extractVideoFromPage(iframeHtml);
      if (iframeResult && iframeResult.videoUrl) {
        iframeResult.title = iframeResult.title || found.title;
        iframeResult.thumbnail = iframeResult.thumbnail || found.thumbnail;
        iframeResult.referer = parentIframeSrc;
        found = iframeResult;
      } else if (iframeResult && !iframeResult.videoUrl && iframeResult.iframeSrc) {
        // Level 2: follow one more nested iframe
        eagle.log.info('Following nested iframe (level 2): ' + iframeResult.iframeSrc);
        try {
          const level2Html = await fetchPageHtml(iframeResult.iframeSrc);
          const level2Result = extractVideoFromPage(level2Html);
          if (level2Result && level2Result.videoUrl) {
            level2Result.title = level2Result.title || iframeResult.title || found.title;
            level2Result.thumbnail = level2Result.thumbnail || iframeResult.thumbnail || found.thumbnail;
            level2Result.referer = iframeResult.iframeSrc;
            found = level2Result;
          }
        } catch (e2) { eagle.log.info('Nested iframe fetch failed: ' + e2.message); }
      }
    } catch (e) {
      eagle.log.info('Iframe fetch failed: ' + e.message);
    }
  }

  return { pageUrl, html, found, pageMeta, accessBlock, error: null };
}

async function tryHeadlessForPageUrls(queueItem, domain, pageUrls, seedFound) {
  let found = seedFound || null;
  for (const pageUrl of pageUrls) {
    throwIfCancelled(queueItem);
    found = await tryHeadlessExtraction(queueItem, domain, found, pageUrl);
    if (found && found.videoUrl) return found;
  }
  return found;
}

async function tryPageFallback(queueItem) {
  throwIfCancelled(queueItem);
  const dlCtx = queueItem.downloadContext || createDownloadContext();
  queueItem.downloadContext = dlCtx;
  let domain = '';
  try { domain = new URL(queueItem.url).hostname.replace(/^www\./, ''); } catch {}
  const preferHeadless = queueItem._preferredFallbackMethod === 'headless';
  eagle.log.info(`Trying page-scrape/headless fallback for: ${domain}`);

  const pageUrls = getPageFallbackUrls(queueItem.url);
  let found = null;
  let accessBlock = null;

  if (preferHeadless) {
    eagle.log.info('Resolver prefers headless; trying browser extraction before static scrape');
    found = await tryHeadlessForPageUrls(queueItem, domain, pageUrls, null);
    if (found && found.videoUrl) {
      const headlessResult = await tryFallbackDownload(queueItem, found, domain);
      if (headlessResult === 'done') {
        siteProfiles.recordOutcome(queueItem.url, 'headless', true);
        return true;
      }
      siteProfiles.recordOutcome(queueItem.url, 'headless', false);
      found = null;
    }
  }

  dlCtx.triedPageScrape = true;
  for (const pageUrl of pageUrls) {
    throwIfCancelled(queueItem);
    if (pageUrl !== queueItem.url) eagle.log.info('Trying alternate page URL: ' + pageUrl);
    const scrape = await scrapeVideoCandidate(pageUrl);
    if (scrape.error) {
      eagle.log.info('Page-scrape fetch failed (' + scrape.error.message + '), falling through to headless');
      continue;
    }
    if (scrape.accessBlock && !accessBlock) accessBlock = scrape.accessBlock;

    // Extract page metadata (tags, actors, studio) regardless of video URL success
    const pageMeta = scrape.pageMeta || {};
    if (pageMeta.actors && pageMeta.actors.length > 0) queueItem.metaActors = pageMeta.actors;
    if (pageMeta.studio) queueItem.metaStudio = pageMeta.studio;
    if (pageMeta.pageTags && pageMeta.pageTags.length > 0) queueItem.metaPageTags = pageMeta.pageTags;
    if (pageMeta.keywords && pageMeta.keywords.length > 0 && !queueItem.metaPageTags) queueItem.metaPageTags = pageMeta.keywords;

    if (scrape.found && scrape.found.videoUrl) {
      found = scrape.found;
      break;
    }
  }

  if (!found || !found.videoUrl) {
    eagle.log.info('Page-scrape fallback: no video URL found in static HTML');
    if (!preferHeadless) found = await tryHeadlessForPageUrls(queueItem, domain, pageUrls, found);
    if (!found || !found.videoUrl) {
      siteProfiles.recordOutcome(queueItem.url, 'page-scrape', false);
      if (accessBlock) throw createPageAccessBlockError(accessBlock);
      return false;
    }
  }

  // Try downloading with the scraped/headless URL
  const fallbackMethod = found._fromHeadless ? 'headless' : 'page-scrape';
  const downloadResult = await tryFallbackDownload(queueItem, found, domain);
  if (downloadResult === 'done') {
    siteProfiles.recordOutcome(queueItem.url, fallbackMethod, true);
    return true;
  }

  // Download failed (likely 403 on expired signed URL) — try headless for a fresh URL
  if (downloadResult === '403' && !found._fromHeadless) {
    eagle.log.info('Scraped video URL got 403, trying headless for fresh URL');
    const headlessFound = await tryHeadlessExtraction(queueItem, domain, found);
    if (headlessFound && headlessFound.videoUrl && headlessFound.videoUrl !== found.videoUrl) {
      const retryResult = await tryFallbackDownload(queueItem, headlessFound, domain);
      if (retryResult === 'done') {
        siteProfiles.recordOutcome(queueItem.url, 'headless', true);
        return true;
      }
      siteProfiles.recordOutcome(queueItem.url, 'headless', false);
    }
  }

  siteProfiles.recordOutcome(queueItem.url, fallbackMethod, false);
  return false;
}

// Headless browser extraction — returns updated `found` or original
async function tryHeadlessExtraction(queueItem, domain, found, pageUrlOverride) {
  const dlCtx = queueItem.downloadContext || createDownloadContext();
  dlCtx.triedHeadless = true;
  throwIfCancelled(queueItem);
  const pageUrl = pageUrlOverride || queueItem.url;
  const browserCandidates = headless.findBrowsersForHeadless ? headless.findBrowsersForHeadless() : [];
  if (browserCandidates.length === 0) {
    eagle.log.info('No Chromium browser found for headless extraction');
    return found;
  }
  eagle.log.info('Trying headless browser extraction for: ' + domain);
  queueItem.progress = 5;
  callbacks.updateProgressOnly(queueItem.id, 5);
  // Forward user's browser cookies to headless profile
  let cookieProfileDir = null;
  let cookiesTxtPath = null;
  let ownedCookiesTxtPath = null;
  if (state.settings.cookieMethod === 'browser' && state.settings.cookieBrowser) {
    cookieProfileDir = ensureCookieCopy(state.settings.cookieBrowser);
    if (!cookieProfileDir && state.ytDlpPath) {
      // DB copy failed (file locked by running browser) — export via yt-dlp instead.
      // yt-dlp's Python SQLite handles Windows file-locking where Node.js cannot.
      const exportPath = require('path').join(require('os').tmpdir(), 'eagle_cookies_headless_' + (queueItem.id || Date.now()) + '_' + Date.now() + '.txt');
      const exported = await new Promise((resolve) => {
        const proc = spawn(state.ytDlpPath, [
          '--cookies-from-browser', getBrowserCookieArg(state.settings.cookieBrowser),
          '--cookies', exportPath,
          '--skip-download', 'https://www.youtube.com/'
        ], { windowsHide: true });
        let done = false;
        const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
        proc.on('close', () => finish(require('fs').existsSync(exportPath)));
        proc.on('error', () => finish(false));
        setTimeout(() => { if (!done) { try { proc.kill(); } catch {} finish(false); } }, 12000);
      });
      if (exported) {
        cookiesTxtPath = exportPath;
        ownedCookiesTxtPath = exportPath;
        eagle.log.info('Headless: using yt-dlp cookie export (DB was locked)');
      }
    }
  } else if (state.settings.cookieMethod === 'file' && state.settings.cookiesPath) {
    cookiesTxtPath = state.settings.cookiesPath;
  }
  const sessionStore = require('./session-store');
  const pluginRoot = path.join(__dirname, '..');
  const savedSession = sessionStore.loadSession(domain, pluginRoot);
  if (savedSession) eagle.log.info('Headless: found saved session for ' + domain);
  try {
    for (const candidate of browserCandidates) {
      throwIfCancelled(queueItem);
      try {
        eagle.log.info('Headless: trying ' + candidate.id + ' browser');
        const extracted = await headless.extractVideoHeadless(pageUrl, candidate.path, undefined, cookieProfileDir, cookiesTxtPath, savedSession, { queueItem });
        throwIfCancelled(queueItem);
        if (extracted && extracted.videoUrl) {
          eagle.log.info('Headless extraction found ' + (extracted.isHls ? 'HLS' : 'direct') + ': ' + redactSensitiveUrl(extracted.videoUrl));
          found = {
            videoUrl: extracted.videoUrl,
            isHls: extracted.isHls,
            title: extracted.title || (found && found.title) || null,
            thumbnail: extracted.thumbnail || (found && found.thumbnail) || null,
            referer: extracted.referer || pageUrl,
            headers: extracted.headers || null,
            needsAuth: extracted.needsAuth || false,
            _fromHeadless: true
          };
          if (extracted.actors && extracted.actors.length > 0 && !queueItem.metaActors) queueItem.metaActors = extracted.actors;
          if (extracted.studio && !queueItem.metaStudio) queueItem.metaStudio = extracted.studio;
          if (extracted.pageTags && extracted.pageTags.length > 0 && !queueItem.metaPageTags) queueItem.metaPageTags = extracted.pageTags;
          break;
        }
        eagle.log.info('Headless: ' + candidate.id + ' found no media, trying next browser');
      } catch (headlessErr) {
        if (headlessErr && headlessErr.message === 'cancelled') throw headlessErr;
        eagle.log.warn('Headless extraction failed in ' + candidate.id + ': ' + headlessErr.message);
      }
    }
  } finally {
    cleanupOwnedTempFile(ownedCookiesTxtPath);
  }
  return found;
}

// Download a video URL found by page-scrape or headless — returns 'done', '403', or 'error'
async function tryFallbackDownload(queueItem, found, domain) {
  throwIfCancelled(queueItem);
  eagle.log.info(`Fallback download: ${found.isHls ? 'HLS' : 'direct'} video: ${redactSensitiveUrl(found.videoUrl)}`);

  // Update queue item metadata
  const currentCleanName = cleanVideoTitle(queueItem.name || '');
  const looksLikeExtractorId = /^[a-z]{2,8}[-_]\d{2,8}$/i.test(currentCleanName)
    || /^\d{3,}$/.test(currentCleanName);
  const isAutoName = !queueItem.name || queueItem.name === 'Fetching...' || queueItem.name === 'NA'
    || queueItem.autoName
    || isGenericVideoTitle(currentCleanName)
    || looksLikeExtractorId
    || /^[a-z]+_[a-z0-9]{6,10}$/i.test(queueItem.name);
  if (found.title && isAutoName) {
    let cleanTitle = selectBestVideoTitle(found, found.title);
    if (cleanTitle) {
      const filename = formatAutoVideoName(found, queueItem.url) || cleanTitle;
      queueItem.name = filename;
      queueItem.displayName = filename;
      queueItem.autoName = false;
    }
  }
  if (found.thumbnail && !queueItem.thumbnailPreview) {
    if (found.thumbnail.startsWith('http') && callbacks.proxyThumbnail) {
      try {
        const local = await callbacks.proxyThumbnail(found.thumbnail, queueItem.url);
        if (local) found.thumbnail = local;
      } catch {}
    }
    queueItem.thumbnailPreview = found.thumbnail;
  }
  callbacks.updateQueueUI();

  // Forward captured headers from headless extraction for CDN auth replay
  if (found.headers && Object.keys(found.headers).length > 0) {
    queueItem._capturedHeaders = found.headers;
  }

  // Encrypted HLS: warn if stream needs auth but cookies aren't configured
  if (found.needsAuth && state.settings.cookieMethod === 'none') {
    eagle.log.warn('Encrypted HLS stream detected but no cookies configured — key fetch may fail');
    queueItem._needsCookieHint = true;
  }

  try {
    if (found.isHls) {
      eagle.log.info('Routing HLS stream through yt-dlp: ' + redactSensitiveUrl(found.videoUrl));
      if (found.referer) eagle.log.info('Using iframe referer: ' + found.referer);
      queueItem.progress = 5;
      callbacks.updateProgressOnly(queueItem.id, 5);
      try {
        await downloadHlsWithYtDlp(queueItem, found.videoUrl, found.thumbnail, found.referer);
        throwIfCancelled(queueItem);
      } catch (hlsErr) {
        // If cookies caused the failure, retry without them — CDN streams rarely need browser cookies
        const hlsMsg = (hlsErr.message || '').toLowerCase();
        if (hlsMsg.includes('cookie') || hlsMsg.includes('cookie database')) {
          eagle.log.info('HLS failed due to cookie DB issue, retrying without cookies');
          queueItem.progress = 5;
          callbacks.updateProgressOnly(queueItem.id, 5);
          await downloadHlsWithYtDlp(queueItem, found.videoUrl, found.thumbnail, found.referer, true);
          throwIfCancelled(queueItem);
        } else {
          throw hlsErr;
        }
      }
      return 'done';
    }

    // Direct video file — try raw HTTP first, fall back to yt-dlp
    const tempDir = await eagle.app.getPath('temp');
    const ogHash = urlHash(found.videoUrl);
    let fileExt = '.mp4';
    try { fileExt = path.extname(new URL(found.videoUrl).pathname) || '.mp4'; } catch {}
    const videoFilePath = path.join(tempDir, `eagle_og_${ogHash}${fileExt}`);
    queueItem.tempFiles.push(videoFilePath);

    queueItem.progress = 5;
    callbacks.updateProgressOnly(queueItem.id, 5);

    let directSuccess = false;
    try {
      await downloadFileWithReferer(found.videoUrl, videoFilePath, found.referer || queueItem.url, (progress, speed) => {
        if (isQueueItemCancelled(queueItem)) return;
        queueItem.progress = Math.round(progress * 90);
        if (speed) queueItem.downloadSpeed = speed;
        callbacks.updateProgressOnly(queueItem.id, queueItem.progress);
      }, { queueItem });
      directSuccess = fs.existsSync(videoFilePath) && fs.statSync(videoFilePath).size > 0;
    } catch (httpErr) {
      eagle.log.info('Direct HTTP failed (' + httpErr.message + '), routing through yt-dlp');
      if (httpErr.message && httpErr.message.includes('403')) {
        try { fs.unlinkSync(videoFilePath); } catch(e) {}
        return '403';
      }
    }

    if (directSuccess) {
      const ffmpegPath = await resolveFfmpegPath();
      const fbValidation = await validateDownloadedVideoFile(videoFilePath, ffmpegPath);
      if (!fbValidation.valid) {
        eagle.log.warn('Fallback direct download validation failed: ' + fbValidation.reason);
        directSuccess = false;
        try { fs.unlinkSync(videoFilePath); } catch(e) {}
        throw new Error(fbValidation.reason);
      }
    }
    if (directSuccess) {
      throwIfCancelled(queueItem);
      queueItem.progress = 95;
      callbacks.updateProgressOnly(queueItem.id, 95);
      try { queueItem.fileSize = fs.statSync(videoFilePath).size; } catch {}
      const filename = (queueItem.displayName || queueItem.name || `video_${ogHash}`)
        .replace(/\.(mp4|webm|mkv|avi|gif|mp3|m4a)$/i, '').trim();
      throwIfCancelled(queueItem);
      const ogItemId = await addQueueItemToEagle(queueItem, videoFilePath, filename, queueItem.url, queueItem.annotation, bestThumbnail(queueItem, found.thumbnail), true);
      queueItem.eagleItemId = ogItemId;
      return 'done';
    }

    // Route through yt-dlp for cookie/auth support
    try { fs.unlinkSync(videoFilePath); } catch(e) {}
    eagle.log.info('Routing direct URL through yt-dlp: ' + redactSensitiveUrl(found.videoUrl));
    await downloadHlsWithYtDlp(queueItem, found.videoUrl, found.thumbnail, found.referer);
    throwIfCancelled(queueItem);
    return 'done';
  } catch (dlErr) {
    const msg = (dlErr.message || '').toLowerCase();
    if (msg === 'cancelled') throw dlErr;
    eagle.log.warn('Fallback download failed: ' + dlErr.message);
    if (msg.includes('403') || msg.includes('forbidden')) return '403';
    return 'error';
  }
}

async function downloadHlsWithYtDlp(queueItem, m3u8Url, thumbnailUrl, refererOverride, skipCookies = false) {
  throwIfCancelled(queueItem);
  const tempDir = await eagle.app.getPath('temp');
  const fileHash = urlHash(m3u8Url);
  const outputFile = path.join(tempDir, `eagle_hls_${fileHash}.%(ext)s`);

  const isAudioOnly = queueItem.format === 'mp3';
  const formatString = buildFormatString(queueItem.quality, isAudioOnly);

  // Detect if URL is a direct file (gif, mp4) vs stream (m3u8)
  const isDirectFile = /\.(gif|mp4|webm|mkv|mov)(\?|$)/i.test(m3u8Url);

  // Get ffmpeg path
  const ffmpegPath = await resolveFfmpegPath();

  const args = buildBaseYtDlpArgs(outputFile, {
    formatString: isDirectFile ? null : formatString,
    useImpersonate: true,
    skipCookies,
    ffmpegPath,
    referer: refererOverride || queueItem.url,
    socketTimeout: 120
  });

  // HLS fallback is never YouTube — keep conservative for CDN reliability
  args.push('--concurrent-fragments', '2');

  // Add Origin header for iframe-sourced streams (CDNs often check it)
  if (refererOverride) {
    try {
      args.push('--add-headers', 'Origin:' + new URL(refererOverride).origin);
    } catch {}
  }

  // Replay captured auth/token headers from headless network interception
  if (queueItem._capturedHeaders) {
    for (const [key, value] of Object.entries(queueItem._capturedHeaders)) {
      if (key.toLowerCase() !== 'origin') args.push('--add-headers', key + ':' + value);
    }
  }

  if (!isDirectFile) {
    args.push('--hls-prefer-native');
    // Some HLS CDNs hide transport stream segments behind image-like
    // extensions. Native HLS handles that, but if yt-dlp falls back to ffmpeg
    // these input options keep the stream readable.
    args.push(
      '--downloader-args',
      'ffmpeg_i1:-allowed_extensions ALL -allowed_segment_extensions ALL -extension_picky 0'
    );
    if (isAudioOnly) {
      args.push('-x', '--audio-format', 'mp3');
    } else {
      args.push('--merge-output-format', 'mp4');
    }
  }

  args.push(m3u8Url);

  eagle.log.info('Starting yt-dlp HLS download with ' + args.length + ' args');

  return new Promise((resolve, reject) => {
    let settled = false;
    let inactivityTimeout = null;
    let ytdlp = null;
    const rejectOnce = (err) => {
      if (settled) return;
      settled = true;
      if (inactivityTimeout) clearTimeout(inactivityTimeout);
      processRegistry.unregisterQueueProcess(queueItem, queueItem.id);
      reject(err);
    };
    const resolveOnce = () => {
      if (settled) return;
      settled = true;
      if (inactivityTimeout) clearTimeout(inactivityTimeout);
      processRegistry.unregisterQueueProcess(queueItem, queueItem.id);
      resolve();
    };
    const resetInactivityTimeout = () => {
      if (inactivityTimeout) clearTimeout(inactivityTimeout);
      inactivityTimeout = setTimeout(() => {
        eagle.log.error('HLS download timed out after no progress');
        if (ytdlp) callbacks.killProcess(ytdlp);
        rejectOnce(new Error('stalled'));
      }, DOWNLOAD_INACTIVITY_TIMEOUT);
    };

    ytdlp = spawn(state.ytDlpPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildYtDlpEnv()
    });
    processRegistry.registerQueueProcess(queueItem, queueItem.id, ytdlp);
    resetInactivityTimeout();

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let allStderr = '';

    const processOutput = (output) => {
      resetInactivityTimeout();
      if (queueItem.status === 'cancelled') {
        if (ytdlp) callbacks.killProcess(ytdlp);
        rejectOnce(new Error('cancelled'));
        return;
      }
      const progressMatch = output.match(/\[download\]\s+(\d+\.?\d*)%/);
      if (progressMatch) {
        const percent = parseFloat(progressMatch[1]);
        if (!isNaN(percent) && percent >= 0 && percent <= 100) {
          const newProgress = Math.min(95, Math.round(percent * 0.90) + 5);
          if (newProgress >= (queueItem.progress || 0)) {
            queueItem.progress = newProgress;
            callbacks.updateProgressOnly(queueItem.id, queueItem.progress);
          }
        }
      }
      if (output.includes('[Merger]') || output.includes('[ffmpeg]')) {
        queueItem.progress = 96;
        callbacks.updateProgressOnly(queueItem.id, 96);
      }
    };

    ytdlp.stdout.on('data', (data) => processOutput(stdoutDecoder.write(data)));
    ytdlp.stderr.on('data', (data) => {
      const chunk = stderrDecoder.write(data);
      allStderr += chunk;
      processOutput(chunk);
    });

    ytdlp.on('error', (err) => {
      rejectOnce(new Error(`yt-dlp HLS error: ${err.message}`));
    });

    ytdlp.on('close', async (code) => {
      if (inactivityTimeout) clearTimeout(inactivityTimeout);
      stdoutDecoder.end();
      allStderr += stderrDecoder.end();
      if (queueItem.status === 'cancelled') return rejectOnce(new Error('cancelled'));

      // Check if file exists even on non-zero exit (post-processing can fail after download completes)
      let found;
      try {
        found = findDownloadedFiles(tempDir, fileHash, 'eagle_hls_');
      } catch {}

      if (code !== 0 && (!found || !found.videoPath)) {
        const tail = allStderr.trim().split(/\r?\n/).slice(-3).join(' | ');
        eagle.log.warn('yt-dlp HLS stderr: ' + (tail || '(empty)'));
        return rejectOnce(new Error('HLS download failed: ' + (tail || 'yt-dlp code ' + code)));
      }

      if (code !== 0 && found && found.videoPath) {
        eagle.log.warn('yt-dlp exited with code ' + code + ' but file exists — treating as success');
      }

      try {
        const { videoPath, thumbPath, subtitleFiles: hlsSubs } = found || findDownloadedFiles(tempDir, fileHash, 'eagle_hls_');
        const hlsPrepared = prepareImportableVideoPath(videoPath);
        const hlsVideoPath = hlsPrepared.videoPath;
        queueItem.tempFiles.push(videoPath);
        if (hlsVideoPath !== videoPath) queueItem.tempFiles.push(hlsVideoPath);
        hlsPrepared.extraTempFiles.forEach(f => {
          if (!queueItem.tempFiles.includes(f)) queueItem.tempFiles.push(f);
        });
        if (thumbPath) queueItem.tempFiles.push(thumbPath);
        if (hlsSubs) hlsSubs.forEach(f => queueItem.tempFiles.push(f));

        queueItem.progress = 97;
        callbacks.updateProgressOnly(queueItem.id, 97);

        const hlsValidation = await validateDownloadedVideoFile(hlsVideoPath, ffmpegPath, { requireProbe: hlsVideoPath !== videoPath });
        if (!hlsValidation.valid) {
          eagle.log.warn('HLS download validation failed: ' + hlsValidation.reason);
          return rejectOnce(new Error(hlsValidation.reason));
        }
        if (queueItem.status === 'cancelled') return rejectOnce(new Error('cancelled'));
        try { queueItem.fileSize = fs.statSync(hlsVideoPath).size; } catch {}
        const filename = (queueItem.displayName || queueItem.name || `video_${fileHash}`)
          .replace(/\.(mp4|webm|mkv|mov|avi|flv|mp3|m4a|wav|ogg|aac)$/i, '').trim();
        const hlsItemId = await addQueueItemToEagle(queueItem, hlsVideoPath, filename, queueItem.url, queueItem.annotation, bestThumbnail(queueItem, thumbnailUrl), true);
        queueItem.eagleItemId = hlsItemId;
        resolveOnce();
      } catch (err) {
        rejectOnce(err);
      }
    });
  });
}

function formatDownloadSpeed(bytesPerSec) {
  if (bytesPerSec >= 1048576) return (bytesPerSec / 1048576).toFixed(1) + ' MB/s';
  if (bytesPerSec >= 1024) return Math.round(bytesPerSec / 1024) + ' KB/s';
  return bytesPerSec + ' B/s';
}

function downloadFileWithReferer(url, destPath, referer, progressCallback, options = {}) {
  return new Promise((resolve, reject) => {
    const redirectCount = options.redirectCount || 0;
    if (redirectCount > MAX_HTTP_REDIRECTS) return reject(new Error('Too many redirects'));
    if (isQueueItemCancelled(options.queueItem)) return reject(new Error('cancelled'));

    const urlObj = new URL(url);
    const protocol = urlObj.protocol === 'https:' ? https : http;
    const refererObj = referer ? new URL(referer) : urlObj;
    let settled = false;
    let request = null;
    let file = null;

    const cleanup = () => {
      if (cancelTimer) clearInterval(cancelTimer);
    };
    const rejectOnce = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (file) {
        try { file.close(); } catch {}
      }
      try { fs.unlinkSync(destPath); } catch(e) {}
      reject(err);
    };
    const resolveOnce = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const cancelTimer = setInterval(() => {
      if (!isQueueItemCancelled(options.queueItem)) return;
      try { if (request) request.destroy(new Error('cancelled')); } catch {}
      rejectOnce(new Error('cancelled'));
    }, 500);

    request = protocol.get({
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname + urlObj.search,
      timeout: HTTP_TIMEOUT,
      headers: {
        'User-Agent': state.USER_AGENT,
        'Accept': '*/*',
        'Referer': referer,
        'Origin': `${refererObj.protocol}//${refererObj.host}`,
        'Sec-Fetch-Dest': 'video',
        'Sec-Fetch-Mode': 'no-cors',
        'Sec-Fetch-Site': 'cross-site'
      }
    }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const redirect = response.headers.location;
        if (!redirect) return rejectOnce(new Error('Redirect failed'));
        cleanup();
        return downloadFileWithReferer(redirect.startsWith('http') ? redirect : new URL(redirect, url).toString(), destPath, referer, progressCallback, {
          ...options,
          redirectCount: redirectCount + 1
        }).then(resolveOnce).catch(rejectOnce);
      }
      if (response.statusCode !== 200) return rejectOnce(new Error(`HTTP ${response.statusCode}`));

      file = fs.createWriteStream(destPath);
      const total = parseInt(response.headers['content-length'], 10) || 0;
      let downloaded = 0;
      let lastProgressUpdate = Date.now();
      let lastSpeedBytes = 0;

      response.on('data', (chunk) => {
        downloaded += chunk.length;
        const now = Date.now();
        if (progressCallback && total > 0 && (now - lastProgressUpdate >= 100)) {
          const elapsed = now - lastProgressUpdate;
          const speed = elapsed > 0 ? formatDownloadSpeed((downloaded - lastSpeedBytes) / elapsed * 1000) : null;
          lastSpeedBytes = downloaded;
          lastProgressUpdate = now;
          try { progressCallback(downloaded / total, speed); } catch {}
        }
      });

      response.pipe(file);
      file.on('finish', () => {
        if (isQueueItemCancelled(options.queueItem)) return rejectOnce(new Error('cancelled'));
        if (progressCallback && total > 0) {
          try { progressCallback(1, null); } catch {}
        }
        file.close(resolveOnce);
      });
      file.on('error', (err) => rejectOnce(err));
    });
    request.on('timeout', () => { request.destroy(); rejectOnce(new Error('Timeout')); });
    request.on('error', (err) => rejectOnce(err && err.message === 'cancelled' ? new Error('cancelled') : err));
  });
}

function downloadFile(url, destPath, progressCallback, options = {}) {
  return new Promise((resolve, reject) => {
    const redirectCount = options.redirectCount || 0;
    if (redirectCount > MAX_HTTP_REDIRECTS) return reject(new Error('Too many redirects'));
    if (isQueueItemCancelled(options.queueItem)) return reject(new Error('cancelled'));

    const urlObj = new URL(url);
    const protocol = urlObj.protocol === 'https:' ? https : http;
    let settled = false;
    let request = null;
    let file = null;

    const cleanup = () => {
      if (cancelTimer) clearInterval(cancelTimer);
    };
    const rejectOnce = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (file) {
        try { file.close(); } catch {}
      }
      try { fs.unlinkSync(destPath); } catch(e) {}
      reject(err);
    };
    const resolveOnce = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const cancelTimer = setInterval(() => {
      if (!isQueueItemCancelled(options.queueItem)) return;
      try { if (request) request.destroy(new Error('cancelled')); } catch {}
      rejectOnce(new Error('cancelled'));
    }, 500);

    request = protocol.get({
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname + urlObj.search,
      timeout: HTTP_TIMEOUT,
      headers: { 'User-Agent': state.USER_AGENT, 'Accept': '*/*' }
    }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const redirect = response.headers.location;
        if (!redirect) return rejectOnce(new Error('Redirect failed'));
        cleanup();
        return downloadFile(redirect.startsWith('http') ? redirect : new URL(redirect, url).toString(), destPath, progressCallback, {
          ...options,
          redirectCount: redirectCount + 1
        }).then(resolveOnce).catch(rejectOnce);
      }

      if (response.statusCode !== 200) {
        response.resume();
        return rejectOnce(new Error(`HTTP ${response.statusCode}`));
      }

      file = fs.createWriteStream(destPath);
      const total = parseInt(response.headers['content-length'], 10) || 0;
      let downloaded = 0;
      let lastProgressUpdate = 0;
      let lastSpeedBytes = 0;

      response.on('data', (chunk) => {
        downloaded += chunk.length;
        // Throttle progress updates to max 10/second (100ms minimum interval)
        const now = Date.now();
        if (progressCallback && total > 0 && (now - lastProgressUpdate >= 100)) {
          const elapsed = now - lastProgressUpdate;
          const speed = elapsed > 0 ? formatDownloadSpeed((downloaded - lastSpeedBytes) / elapsed * 1000) : null;
          lastSpeedBytes = downloaded;
          lastProgressUpdate = now;
          try { progressCallback(downloaded / total, speed); } catch {}
        }
      });

      response.pipe(file);
      file.on('finish', () => {
        if (isQueueItemCancelled(options.queueItem)) return rejectOnce(new Error('cancelled'));
        // Send final 100% progress update
        if (progressCallback && total > 0) {
          try { progressCallback(1, null); } catch {}
        }
        file.close(resolveOnce);
      });
      file.on('error', (err) => rejectOnce(err));
    });

    request.on('timeout', () => { request.destroy(); rejectOnce(new Error('Timeout')); });
    request.on('error', (err) => rejectOnce(err && err.message === 'cancelled' ? new Error('cancelled') : err));
  });
}

// ============================================================================
// RE-ENCODE: Compress video via FFmpeg and replace in Eagle
// ============================================================================
async function reencodeVideo(eagleItemId, targetResolution, quality, progressCallback) {
  const item = await eagle.item.getById(eagleItemId);
  if (!item || !item.filePath) throw new Error('Eagle item not found');

  const srcPath = item.filePath;
  if (!fs.existsSync(srcPath)) throw new Error('Source file not found');
  const oldSize = fs.statSync(srcPath).size;

  // Get FFmpeg path
  const ffmpegPath = await resolveFfmpegPath();
  if (!ffmpegPath) throw new Error('FFmpeg not installed');

  // Build scale filter based on target resolution
  const scaleMap = { '1080p': 1080, '720p': 720, '480p': 480 };
  const targetHeight = scaleMap[targetResolution] || 720;

  const tempDir = await eagle.app.getPath('temp');
  const outputPath = path.join(tempDir, `eagle_reencode_${Date.now()}.mp4`);

  return new Promise((resolve, reject) => {
    // Get source duration first for progress calculation
    const probe = spawn(ffmpegPath, ['-i', srcPath, '-hide_banner'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let probeOutput = '';
    probe.stderr.on('data', d => { probeOutput += d.toString(); });
    probe.on('close', () => {
      // Parse duration from "Duration: HH:MM:SS.ms"
      const durMatch = probeOutput.match(/Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/);
      const totalSeconds = durMatch
        ? parseInt(durMatch[1]) * 3600 + parseInt(durMatch[2]) * 60 + parseInt(durMatch[3])
        : 0;

      // Quality presets: CRF value (lower = better quality, bigger file)
      const crfMap = { quality: '18', balanced: '23', small: '28' };
      const crf = crfMap[quality] || '23';

      const args = [
        '-i', srcPath,
        '-map', '0:v:0', '-map', '0:a?',
        '-vf', `scale=-2:min(${targetHeight}\\,ih)`,
        '-c:v', 'libx264',
        '-crf', crf,
        '-preset', 'medium',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-movflags', '+faststart',
        '-y',
        outputPath
      ];

      const ffmpeg = spawn(ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      const procKey = `reencode-${eagleItemId}`;
      state.activeProcesses.set(procKey, ffmpeg);

      const decoder = new StringDecoder('utf8');
      let stderrLog = '';
      ffmpeg.stderr.on('data', (data) => {
        const text = decoder.write(data);
        stderrLog += text;
        // Keep only last 2KB to avoid memory bloat
        if (stderrLog.length > 2048) stderrLog = stderrLog.slice(-2048);
        // Parse progress from "time=HH:MM:SS.ms"
        if (progressCallback && totalSeconds > 0) {
          const timeMatch = text.match(/time=(\d+):(\d+):(\d+)\.(\d+)/);
          if (timeMatch) {
            const currentSeconds = parseInt(timeMatch[1]) * 3600 + parseInt(timeMatch[2]) * 60 + parseInt(timeMatch[3]);
            progressCallback(Math.min(99, Math.round((currentSeconds / totalSeconds) * 100)));
          }
        }
      });

      ffmpeg.on('error', (err) => {
        state.activeProcesses.delete(procKey);
        try { fs.unlinkSync(outputPath); } catch {}
        reject(new Error('FFmpeg error: ' + err.message));
      });

      ffmpeg.on('close', async (code) => {
        state.activeProcesses.delete(procKey);
        decoder.end();

        if (code !== 0) {
          try { fs.unlinkSync(outputPath); } catch {}
          const lastLines = stderrLog.trim().split('\n').slice(-5).join('\n');
          return reject(new Error('FFmpeg failed (code ' + code + '):\n' + lastLines));
        }

        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
          try { fs.unlinkSync(outputPath); } catch {}
          return reject(new Error('Re-encoded file is empty'));
        }

        const newSize = fs.statSync(outputPath).size;

        try {
          await item.replaceFile(outputPath);
          await item.refreshThumbnail();
          // Cleanup temp after Eagle copies
          setTimeout(() => { try { fs.unlinkSync(outputPath); } catch {} }, 3000);
          resolve({ oldSize, newSize, savings: oldSize - newSize });
        } catch (err) {
          try { fs.unlinkSync(outputPath); } catch {}
          reject(err);
        }
      });
    });
  });
}

async function captureSessionForDomain(url, onStatusUpdate, checkForce) {
  const browserPath = headless.findBrowserForHeadless();
  if (!browserPath) throw new Error('No Chromium browser found for session capture');
  const pluginRoot = path.join(__dirname, '..');
  const sessionStore = require('./session-store');
  const targetDomain = getPrimarySessionDomain(url);
  const captureUrl = normalizeSessionCaptureUrl(url);
  const result = await headless.captureLoginSession(captureUrl, browserPath, {
    timeoutMs: 5 * 60 * 1000,
    onStatusUpdate: onStatusUpdate || function() {},
    checkForce: checkForce || null,
    targetDomain,
    sessionDomains: getSessionDomainsForUrl(url)
  });
  if (result) {
    sessionStore.saveSession(result.domain || targetDomain, result, pluginRoot);
    eagle.log.info('Session saved for ' + (result.domain || targetDomain));
  }
  return result;
}

module.exports = {
  init,
  downloadVideo,
  addToEagle,
  downloadFile,
  analyzeError,
  getDetailedErrorMessage,
  getFixSuggestion,
  getErrorCookieDomain,
  cleanVideoTitle,
  isGenericVideoTitle,
  titleFromDescription,
  selectBestVideoTitle,
  formatAutoVideoName,
  shouldPreferNoCookiesFirst,
  shouldSkipFallbackAfterYtDlpError,
  shouldUseImpersonateFirst,
  looksLikeCookieRecoverableAuthError,
  detectPageAccessBlock,
  getPageFallbackUrls,
  findDownloadedFiles,
  prepareImportableVideoPath,
  isDirectVideoUrl,
  isDirectImageUrl,
  getDirectImageExtension,
  downloadImageFile,
  getXPostSyndicationUrl,
  formatXImageName,
  getOriginalXImageUrl,
  reencodeVideo,
  ensureCookieCopy,
  probeDuration,
  probeVideoInfo,
  fetchPageHtml,
  extractVideoFromPage,
  extractPageMetadata,
  createDownloadContext,
  validateDownloadedFile,
  captureSessionForDomain,
  getPrimarySessionDomain,
  getSessionDomainsForUrl,
  writeSessionCookiesTxt,
  runMetadataReady,
  waitForPreImportMetadata,
};
