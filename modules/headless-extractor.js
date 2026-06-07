// Headless browser fallback for JS-rendered video sites.
// Launches user's Chromium browser headlessly via CDP (Chrome DevTools Protocol)
// to intercept video network requests from pages that render via JavaScript.
// Uses Node.js net/http for WebSocket (renderer WebSocket is CSP-blocked to localhost).
// Follows iframe embed players to find actual video URLs.

const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const state = require('./state');
const processRegistry = require('./process-registry');

let callbacks = {};

const DEFAULT_TIMEOUT = 35000;
const NETWORK_IDLE_WAIT = 4000;
const CDP_STARTUP_TIMEOUT = 10000;
const MAX_VALIDATION_REDIRECTS = 8;
const CHROMIUM_BROWSER_IDS = ['chrome', 'edge', 'brave', 'opera', 'vivaldi'];
const AD_VIDEO_HOSTS = ['vidwestxyz.com'];

// Video file extensions in network URLs
const VIDEO_EXT_RE = /\.(m3u8|mpd|mp4|webm|mkv|mov)(\?|$)/i;
// Video MIME types in response headers
const VIDEO_MIME_RE = /^(video\/|application\/(x-mpegurl|vnd\.apple\.mpegurl|dash\+xml))/i;
// Broader: URLs with video-related path segments (catches extensionless CDN URLs)
// Requires path segment AND a video-ish query/extension to reduce false positives
const VIDEO_PATH_RE = /\/(hls|dash|stream|playlist|master)\b[^?]*\.(m3u8|mpd|ts|mp4)(\?|$)/i;
// Noise filter
const NOISE_RE = /\.(js|css|png|jpe?g|gif|svg|ico|woff2?|ttf|eot)(\?|$)|google-analytics|doubleclick|googlesyndication|facebook\.com\/tr|adserver|trafficjunky|evtubescms/i;

const HEADLESS_UA = state.USER_AGENT;

function cleanupStaleHeadlessTemp() {
  try {
    const tempRoot = os.tmpdir();
    const cutoff = Date.now() - 10 * 60 * 1000;
    fs.readdirSync(tempRoot, { withFileTypes: true }).forEach((entry) => {
      const isHeadlessDir = entry.isDirectory() && /^(eagle_cdp_|eagle_login_)/.test(entry.name);
      const isCookieExport = entry.isFile() && /^eagle_cookies_headless.*\.txt$/i.test(entry.name);
      if (!isHeadlessDir && !isCookieExport) return;
      const fullPath = path.join(tempRoot, entry.name);
      let mtime = 0;
      try { mtime = fs.statSync(fullPath).mtimeMs; } catch {}
      if (mtime && mtime > cutoff) return;
      if (entry.isDirectory()) silentRmDir(fullPath, 2);
      else cleanupTempFile(fullPath);
    });
  } catch {}
}

function cleanupTempFile(filePath) {
  try { if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}
}

function init(cb) {
  callbacks = cb;
  cleanupStaleHeadlessTemp();
}

function getDefaultBrowserDefinitions() {
  return [
    { id: 'chrome', paths: [
      path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
    ]},
    { id: 'edge', paths: [
      path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    ]},
    { id: 'brave', paths: [
      path.join(process.env.PROGRAMFILES || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
    ]},
    { id: 'opera', paths: [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Opera', 'opera.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Opera GX', 'opera.exe'),
      path.join(process.env.APPDATA || '', 'Opera Software', 'Opera Stable', 'opera.exe'),
      path.join(process.env.APPDATA || '', 'Opera Software', 'Opera GX Stable', 'opera.exe')
    ]},
    { id: 'vivaldi', paths: [
      path.join(process.env.LOCALAPPDATA || '', 'Vivaldi', 'Application', 'vivaldi.exe'),
      path.join(process.env.PROGRAMFILES || '', 'Vivaldi', 'Application', 'vivaldi.exe')
    ]}
  ];
}

// ── Utilities ──────────────────────────────────────────────────────

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function findBrowserForHeadless() {
  const candidates = findBrowsersForHeadless();
  return candidates.length > 0 ? candidates[0].path : null;
}

function findBrowsersForHeadless() {
  const callbackDefs = callbacks.getBrowserDefinitions ? callbacks.getBrowserDefinitions() : null;
  const defs = Array.isArray(callbackDefs) && callbackDefs.length > 0 ? callbackDefs : getDefaultBrowserDefinitions();
  const preferred = state.settings.cookieBrowser;
  const findExe = (id) => {
    const def = defs.find(b => b.id === id);
    if (!def) return null;
    return def.paths.find(p => { try { return fs.existsSync(p); } catch { return false; } }) || null;
  };

  const order = [];
  if (preferred && CHROMIUM_BROWSER_IDS.includes(preferred) && preferred !== 'opera') {
    order.push(preferred);
  }
  // Opera GX is useful for cookies, but several adult sites return fake 404/Not found
  // in Opera headless while Chrome headless can load and expose the media stream.
  order.push('chrome', 'edge', 'brave');
  if (preferred === 'opera') order.push('opera');
  order.push('vivaldi');

  const seen = new Set();
  const candidates = [];
  for (const id of order) {
    if (seen.has(id)) continue;
    seen.add(id);
    const exe = findExe(id);
    if (exe) candidates.push({ id, path: exe });
  }

  for (const id of CHROMIUM_BROWSER_IDS) {
    if (seen.has(id)) continue;
    seen.add(id);
    const exe = findExe(id);
    if (exe) candidates.push({ id, path: exe });
  }
  return candidates;
}

function waitForCdpUrl(proc, timeoutMs) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Browser did not expose CDP endpoint')), timeoutMs);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    proc.on('close', () => { clearTimeout(timer); reject(new Error('Browser exited before CDP ready')); });
  });
}

function scoreVideoUrl(url) {
  const lower = url.toLowerCase();
  if (lower.includes('master.m3u8') || lower.includes('playlist.m3u8')) return 100;
  if (lower.includes('.m3u8')) return 80;
  if (lower.includes('.mpd')) return 75;
  if (lower.includes('.mp4')) return 60;
  if (lower.includes('.webm')) return 50;
  if (lower.includes('.mkv')) return 40;
  if (lower.includes('.mov')) return 30;
  if (lower.includes('.ts')) return 5;
  return 10;
}

function sourcePriority(source) {
  if (!source) return 0;
  if (source.startsWith('network-')) return 40;
  if (source === 'dom-hls') return 35;
  if (source === 'dom-video') return 20;
  if (source.startsWith('probe-')) return 15;
  return 5;
}

function isVideoUrl(url) {
  if (NOISE_RE.test(url)) return false;
  if (isPreviewVideoUrl(url)) return false;
  if (isLikelyAdVideoUrl(url)) return false;
  return VIDEO_EXT_RE.test(url) || VIDEO_PATH_RE.test(url);
}

function isLikelyAdVideoUrl(url) {
  const value = String(url || '').toLowerCase();
  if (!value) return false;
  try {
    const host = new URL(value).hostname.replace(/^www\./, '');
    if (AD_VIDEO_HOSTS.some((rootHost) => host === rootHost || host.endsWith('.' + rootHost))) return true;
  } catch {}
  return /(?:^|[\/_.-])(ads?|advert|advertisement|banner|preroll|pre-roll|vast|vpaid)(?:[\/_.-]|\?|$)/i.test(value);
}

function isPreviewVideoUrl(url) {
  const value = String(url || '').toLowerCase();
  return /(?:^|[\/_.-])(preview|trailer|sample|teaser)(?:[\/_.-]|\?|$)/i.test(value)
    || /(?:^|[\/_.-])thumb(?:nail)?(?:[\/_.-]|\?|$)/i.test(value);
}

function silentRmDir(dirPath, attempts) {
  const remaining = attempts == null ? 4 : attempts;
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
    if (!fs.existsSync(dirPath)) return;
  } catch {}
  if (remaining > 0) setTimeout(() => silentRmDir(dirPath, remaining - 1), 750);
}

// Pre-create first-run markers so browser skips setup wizards
function prepTempProfile(tempDir) {
  fs.mkdirSync(tempDir, { recursive: true });
  // Chrome/Edge/Opera all check for "First Run" file
  try { fs.writeFileSync(path.join(tempDir, 'First Run'), ''); } catch {}
  // Opera GX also checks "Local State" for first-run flags
  try {
    fs.writeFileSync(path.join(tempDir, 'Local State'), JSON.stringify({
      browser: { has_seen_welcome_page: true },
      gx_setup: { complete: true }
    }));
  } catch {}
}

// Validate a candidate video URL via HEAD request (confirms it's actually video)
function validateVideoUrl(url, timeoutMs, redirectCount) {
  timeoutMs = timeoutMs || 5000;
  redirectCount = redirectCount || 0;
  return new Promise((resolve) => {
    try {
      if (redirectCount > MAX_VALIDATION_REDIRECTS) { resolve('redirect-loop'); return; }
      const mod = url.startsWith('https') ? https : http;
      const req = mod.request(url, { method: 'HEAD', timeout: timeoutMs, headers: { 'User-Agent': HEADLESS_UA } }, (resp) => {
        const ct = (resp.headers['content-type'] || '').toLowerCase();
        const cl = parseInt(resp.headers['content-length'] || '0');
        const status = resp.statusCode;

        // Follow redirects
        if (status >= 300 && status < 400 && resp.headers.location) {
          const nextUrl = resp.headers.location.startsWith('http') ? resp.headers.location : new URL(resp.headers.location, url).toString();
          resolve(validateVideoUrl(nextUrl, timeoutMs, redirectCount + 1));
          return;
        }

        // Definite video
        if (VIDEO_MIME_RE.test(ct) || /mpegurl|x-mpegurl/i.test(ct)) {
          resolve('video');
          return;
        }
        // m3u8 often served as application/octet-stream or text/plain — trust the extension
        if (/\.m3u8/i.test(url)) { resolve('video'); return; }
        // mp4 with video mime or large octet-stream
        if (/\.mp4/i.test(url) && (ct.startsWith('video/') || (ct.includes('octet-stream') && cl > 100000))) {
          resolve('video');
          return;
        }
        // HTML page = definite false positive
        if (ct.includes('text/html')) { resolve('html'); return; }
        // Small text/json = likely not video
        if ((ct.includes('text/') || ct.includes('json')) && cl < 50000) { resolve('text'); return; }
        // Unknown but large = probably ok
        if (cl > 100000 || status === 200) { resolve('unknown-ok'); return; }
        resolve('unknown');
      });
      req.on('error', () => resolve('error'));
      req.on('timeout', () => { req.destroy(); resolve('timeout'); });
      req.end();
    } catch { resolve('error'); }
  });
}

// ── Node.js WebSocket Client (bypasses renderer CSP) ───────────────

function connectWs(wsUrl, timeoutMs) {
  timeoutMs = timeoutMs || 5000;
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString('base64');

    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      headers: {
        'Connection': 'Upgrade',
        'Upgrade': 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13'
      }
    });

    const timer = setTimeout(() => { req.destroy(); reject(new Error('WS connect timeout')); }, timeoutMs);

    req.on('upgrade', (_res, socket) => {
      clearTimeout(timer);

      const conn = {
        _socket: socket,
        _buf: Buffer.alloc(0),
        onmessage: null,

        send(data) {
          const payload = Buffer.from(data, 'utf8');
          const mask = crypto.randomBytes(4);
          let header;
          if (payload.length < 126) {
            header = Buffer.alloc(6);
            header[0] = 0x81;
            header[1] = 0x80 | payload.length;
            mask.copy(header, 2);
          } else if (payload.length < 65536) {
            header = Buffer.alloc(8);
            header[0] = 0x81;
            header[1] = 0x80 | 126;
            header.writeUInt16BE(payload.length, 2);
            mask.copy(header, 4);
          } else {
            header = Buffer.alloc(14);
            header[0] = 0x81;
            header[1] = 0x80 | 127;
            header.writeUInt32BE(0, 2);
            header.writeUInt32BE(payload.length, 6);
            mask.copy(header, 10);
          }
          const masked = Buffer.alloc(payload.length);
          for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
          socket.write(Buffer.concat([header, masked]));
        },

        close() {
          try {
            const mask = crypto.randomBytes(4);
            const frame = Buffer.alloc(6);
            frame[0] = 0x88;
            frame[1] = 0x80;
            mask.copy(frame, 2);
            socket.write(frame);
          } catch {}
          try { socket.destroy(); } catch {}
        }
      };

      socket.on('data', (chunk) => {
        conn._buf = Buffer.concat([conn._buf, chunk]);
        while (conn._buf.length >= 2) {
          const opcode = conn._buf[0] & 0x0f;
          const isMasked = (conn._buf[1] & 0x80) !== 0;
          let payloadLen = conn._buf[1] & 0x7f;
          let offset = 2;
          if (payloadLen === 126) {
            if (conn._buf.length < 4) break;
            payloadLen = conn._buf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (conn._buf.length < 10) break;
            payloadLen = conn._buf.readUInt32BE(6);
            offset = 10;
          }
          if (isMasked) offset += 4;
          if (conn._buf.length < offset + payloadLen) break;
          let payload = conn._buf.slice(offset, offset + payloadLen);
          if (isMasked) {
            const maskKey = conn._buf.slice(offset - 4, offset);
            payload = Buffer.from(payload);
            for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
          }
          conn._buf = conn._buf.slice(offset + payloadLen);
          if (opcode === 1 && conn.onmessage) conn.onmessage({ data: payload.toString('utf8') });
          if (opcode === 8) { try { socket.destroy(); } catch {} return; }
        }
      });

      socket.on('error', () => {});
      socket.on('close', () => {});
      resolve(conn);
    });

    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.end();
  });
}

// connectWs with retries and delay between attempts
async function connectWsRetry(wsUrl, maxRetries, delayMs) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      if (i > 0) await new Promise(r => setTimeout(r, delayMs));
      return await connectWs(wsUrl, 5000);
    } catch (err) {
      if (i === maxRetries - 1) throw err;
    }
  }
}

// ── CDP Helpers ────────────────────────────────────────────────────

// Fetch all targets from /json
function getAllTargets(port) {
  return new Promise((resolve) => {
    http.get('http://127.0.0.1:' + port + '/json', (resp) => {
      let data = '';
      resp.on('data', chunk => { data += chunk; });
      resp.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve([]); }
      });
    }).on('error', () => resolve([]));
  });
}

// Find a specific target by ID (with retries)
function getPageTargetWsUrl(port, targetId, maxRetries) {
  maxRetries = maxRetries || 10;
  return new Promise(async (resolve) => {
    for (let i = 0; i < maxRetries; i++) {
      const targets = await getAllTargets(port);
      const match = targets.find(t => t.id === targetId);
      if (match && match.webSocketDebuggerUrl) return resolve(match.webSocketDebuggerUrl);
      await new Promise(r => setTimeout(r, 300));
    }
    resolve(null);
  });
}

// Find an iframe target by URL pattern (e.g., domain match)
async function findIframeTarget(port, urlPattern, maxRetries) {
  maxRetries = maxRetries || 8;
  for (let i = 0; i < maxRetries; i++) {
    const targets = await getAllTargets(port);
    const match = targets.find(t =>
      (t.type === 'iframe' || t.type === 'other') &&
      t.url && urlPattern.test(t.url) &&
      t.webSocketDebuggerUrl
    );
    if (match) return match;
    await new Promise(r => setTimeout(r, 500));
  }
  return null;
}

// ── Page Monitoring (shared between main page and iframe follow) ──

function createPageMonitor(pageWs) {
  const ctx = {
    cmdId: 0,
    pending: new Map(),
    collectedUrls: [],
    totalRequests: 0,
    loadFired: false,
    pageTitle: '',
    thumbnail: '',
    pageTags: [],
    actors: [],
    studio: '',
    sourceUrl: '',  // URL where video was actually found (iframe URL if in iframe)
    blobDetected: false,
    // Track request IDs for potential response body inspection
    requestMap: new Map()  // requestId → url
  };

  function sendCdp(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++ctx.cmdId;
      const timer = setTimeout(() => { ctx.pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 10000);
      ctx.pending.set(id, { resolve, reject, timer });
      pageWs.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  pageWs.onmessage = (event) => {
    const msg = JSON.parse(event.data);

    if (msg.id && ctx.pending.has(msg.id)) {
      const { resolve, timer } = ctx.pending.get(msg.id);
      ctx.pending.delete(msg.id);
      clearTimeout(timer);
      resolve(msg.result || {});
      return;
    }

    if (msg.method === 'Network.requestWillBeSent') {
      ctx.totalRequests++;
      const reqUrl = msg.params.request && msg.params.request.url;
      if (!reqUrl) return;
      // Track non-noise requests for later response body inspection
      if (!NOISE_RE.test(reqUrl) && reqUrl.startsWith('http')) {
        ctx.requestMap.set(msg.params.requestId, reqUrl);
      }
      if (isVideoUrl(reqUrl)) {
        // Capture auth/token headers for CDN replay
        const reqHeaders = (msg.params.request && msg.params.request.headers) || {};
        const captured = {};
        ['authorization','x-token','x-auth','cookie','x-requested-with'].forEach(function(k) {
          for (const [hk, hv] of Object.entries(reqHeaders)) {
            if (hk.toLowerCase() === k) captured[hk] = hv;
          }
        });
        ctx.collectedUrls.push({ url: reqUrl, source: 'network-request', headers: captured });
      }
    }

    if (msg.method === 'Network.responseReceived') {
      const resp = msg.params.response;
      if (resp && resp.url && !NOISE_RE.test(resp.url)) {
        const mime = resp.mimeType || '';
        const ct = (resp.headers && (resp.headers['content-type'] || resp.headers['Content-Type'])) || '';
        const alreadyCollected = ctx.collectedUrls.some(c => c.url === resp.url);

        // Direct video MIME match
        if (!alreadyCollected && (VIDEO_MIME_RE.test(mime) || VIDEO_MIME_RE.test(ct))) {
          ctx.collectedUrls.push({ url: resp.url, source: 'network-mime', headers: {} });
        }
        // Large octet-stream: only if URL also hints at video content
        // (avoids WASM, fonts, zips, large JSON, etc.)
        else if (!alreadyCollected && /octet-stream/i.test(mime + ct)) {
          const cl = parseInt((resp.headers && (resp.headers['content-length'] || resp.headers['Content-Length'])) || '0');
          const looksVideoish = /\.(mp4|webm|mkv|mov|ts|m4s)(\?|$)/i.test(resp.url) ||
            /\/(video|media|chunk|segment|frag)/i.test(resp.url);
          if (cl > 500000 && looksVideoish) {
            ctx.collectedUrls.push({ url: resp.url, source: 'network-large', headers: {} });
          }
        }
      }
    }

    if (msg.method === 'Page.loadEventFired') {
      ctx.loadFired = true;
    }
  };

  return { ctx, sendCdp };
}

// Wait for page load event or timeout
async function waitForLoad(ctx, deadlineMs) {
  await new Promise((resolve) => {
    const check = setInterval(() => {
      if (ctx.loadFired || Date.now() > deadlineMs) { clearInterval(check); resolve(); }
    }, 200);
  });
}

// Deep DOM query: video elements, player globals, performance entries, iframes
async function queryDom(ctx, sendCdp) {
  try {
    const domResult = await sendCdp('Runtime.evaluate', {
      expression: `(function(){
        var r = { src: '', title: document.title || '', iframes: [], hlsUrl: '', candidates: [], thumbnail: '', ogTitle: '', h1Title: '', pageTags: [], actors: [], studio: '' };

        // 0. Meta tags (og:image for thumbnail, og:title for better title, keywords)
        var ogImg = document.querySelector('meta[property="og:image"]');
        if (ogImg && ogImg.content) r.thumbnail = ogImg.content;
        if (!r.thumbnail) {
          var twImg = document.querySelector('meta[name="twitter:image"]');
          if (twImg && twImg.content) r.thumbnail = twImg.content;
        }
        var ogTitle = document.querySelector('meta[property="og:title"]');
        if (ogTitle && ogTitle.content) r.ogTitle = ogTitle.content;
        var h1 = document.querySelector('h1');
        if (h1 && h1.textContent) r.h1Title = h1.textContent.trim();
        var kwMeta = document.querySelector('meta[name="keywords"]');
        if (kwMeta && kwMeta.content) {
          r.pageTags = kwMeta.content.split(',').map(function(s){ return s.trim(); }).filter(function(s){ return s.length > 1 && s.length < 60; }).slice(0, 30);
        }

        // 0b. Tag/genre/actor links (common patterns on video sites)
        var tagSelectors = 'a[href*="/tag/"], a[href*="/genre/"], a[href*="/category/"], a[href*="/label/"], a.tag, a.tag-link';
        var tagEls = document.querySelectorAll(tagSelectors);
        if (tagEls.length > 0 && r.pageTags.length === 0) {
          var seen = {};
          for (var ti = 0; ti < tagEls.length && r.pageTags.length < 30; ti++) {
            var tt = (tagEls[ti].textContent || '').trim();
            if (tt.length > 1 && tt.length < 60 && !seen[tt]) { seen[tt] = 1; r.pageTags.push(tt); }
          }
        }
        var actorSelectors = 'a[href*="/actress/"], a[href*="/actor/"], a[href*="/model/"], a[href*="/pornstar/"], a[href*="/performer/"]';
        var actorEls = document.querySelectorAll(actorSelectors);
        for (var ai = 0; ai < actorEls.length && r.actors.length < 20; ai++) {
          var at = (actorEls[ai].textContent || '').trim();
          if (at.length > 1) r.actors.push(at);
        }
        var studioSelectors = 'a[href*="/studio/"], a[href*="/maker/"], a[href*="/channel/"], a[href*="/producer/"]';
        var studioEl = document.querySelector(studioSelectors);
        if (studioEl) r.studio = (studioEl.textContent || '').trim();

        // 1. Video element src + poster
        var v = document.querySelector('video');
        if (v) {
          var s = v.src || v.currentSrc || '';
          if (!s) { var se = v.querySelector('source'); if (se) s = se.src || ''; }
          if (s && s.startsWith('http')) r.src = s;
          if (s && s.startsWith('blob:')) r.blobDetected = true;
          if (!r.thumbnail && v.poster && v.poster.startsWith('http')) r.thumbnail = v.poster;
        }

        // 2. HLS.js / player global detection (most embed players expose these)
        var playerNames = ['hls', 'player', 'videoPlayer', 'hlsPlayer', 'p', 'jwplayer', '_player'];
        for (var n = 0; n < playerNames.length; n++) {
          try {
            var obj = window[playerNames[n]];
            if (!obj) continue;
            // HLS.js instance: has .url property with the m3u8 URL
            if (obj.url && /https?:/.test(obj.url)) { r.hlsUrl = obj.url; break; }
            // Nested: player.hls.url
            if (obj.hls && obj.hls.url) { r.hlsUrl = obj.hls.url; break; }
            // JWPlayer: jwplayer().getPlaylistItem().file
            if (typeof obj === 'function') {
              try { var pi = obj(); if (pi && pi.getPlaylistItem) { var it = pi.getPlaylistItem(); if (it && it.file) { r.hlsUrl = it.file; break; } } } catch(e){}
            }
          } catch(e){}
        }

        // 3. Scan for Hls instances on any window property (catches non-standard names)
        if (!r.hlsUrl) {
          try {
            var keys = Object.keys(window);
            for (var k = 0; k < keys.length && k < 200; k++) {
              try {
                var val = window[keys[k]];
                if (val && typeof val === 'object' && val.constructor && val.constructor.name === 'Hls' && val.url) {
                  r.hlsUrl = val.url;
                  break;
                }
              } catch(e){}
            }
          } catch(e){}
        }

        // 3b. VideoJS: videojs('id').src() or player.cache_.src
        if (!r.hlsUrl) {
          try {
            if (typeof videojs === 'function') {
              var vjsPlayers = videojs.getPlayers ? videojs.getPlayers() : {};
              var vjsIds = Object.keys(vjsPlayers);
              for (var vi = 0; vi < vjsIds.length; vi++) {
                var vp = vjsPlayers[vjsIds[vi]];
                if (!vp) continue;
                var vsrc = (vp.cache_ && vp.cache_.src) || (typeof vp.currentSrc === 'function' ? vp.currentSrc() : '');
                if (vsrc && /https?:/.test(vsrc)) { r.hlsUrl = vsrc; break; }
              }
            }
          } catch(e){}
        }
        // 3c. Flowplayer: flowplayer().video.url or .src
        if (!r.hlsUrl) {
          try {
            if (typeof flowplayer === 'function') {
              var fp = flowplayer();
              if (fp && fp.video) { var fu = fp.video.url || fp.video.src; if (fu && /https?:/.test(fu)) r.hlsUrl = fu; }
            }
          } catch(e){}
        }
        // 3d. Clappr: Clappr player container src
        if (!r.hlsUrl) {
          try {
            var keys2 = Object.keys(window);
            for (var ck = 0; ck < keys2.length && ck < 200; ck++) {
              try {
                var cv = window[keys2[ck]];
                if (cv && cv.core && cv.core.activeContainer && typeof cv.core.activeContainer.name === 'string') {
                  var cs = cv.core.options && cv.core.options.source; if (cs && /https?:/.test(cs)) { r.hlsUrl = cs; break; }
                }
              } catch(e){}
            }
          } catch(e){}
        }
        // 3e. Shaka Player: shakaPlayer.getAssetUri()
        if (!r.hlsUrl) {
          try {
            var keys3 = Object.keys(window);
            for (var sk = 0; sk < keys3.length && sk < 200; sk++) {
              try {
                var sv = window[keys3[sk]];
                if (sv && typeof sv.getAssetUri === 'function') {
                  var su = sv.getAssetUri(); if (su && /https?:/.test(su)) { r.hlsUrl = su; break; }
                }
              } catch(e){}
            }
          } catch(e){}
        }
        // 3f. Dash.js: dashjs MediaPlayer getSource()
        if (!r.hlsUrl) {
          try {
            var keys4 = Object.keys(window);
            for (var dk = 0; dk < keys4.length && dk < 200; dk++) {
              try {
                var dv = window[keys4[dk]];
                if (dv && typeof dv.getSource === 'function' && typeof dv.getActiveStream === 'function') {
                  var ds = dv.getSource(); if (ds && /https?:/.test(ds)) { r.hlsUrl = ds; break; }
                }
              } catch(e){}
            }
          } catch(e){}
        }

        // 4. Performance entries: find m3u8 URLs or large non-static resources
        try {
          var entries = performance.getEntriesByType('resource');
          var noiseRe = /\\.(js|css|png|jpe?g|gif|svg|ico|woff2?|ttf|eot)(\\?|$)/i;
          for (var i = 0; i < entries.length; i++) {
            var eurl = entries[i].name;
            if (!eurl || !eurl.startsWith('http')) continue;
            // Direct m3u8/mp4 match in performance entries
            if (/\\.m3u8(\\?|$)/i.test(eurl)) { r.hlsUrl = r.hlsUrl || eurl; }
            if (/\\.(mp4|webm)(\\?|$)/i.test(eurl) && !r.src) { r.src = eurl; }
            // Collect large non-noise resources as candidates
            if (!noiseRe.test(eurl) && entries[i].transferSize > 5000) {
              r.candidates.push(eurl.substring(0, 200) + '|' + entries[i].transferSize + '|' + entries[i].initiatorType);
            }
          }
        } catch(e){}

        // 5. Inline script scan for video URLs
        if (!r.src && !r.hlsUrl) {
          var scripts = document.querySelectorAll('script:not([src])');
          for (var j = 0; j < scripts.length; j++) {
            var text = (scripts[j].textContent || '').split('\\\\/').join('/');
            var m = text.match(/["'](https?:\\/\\/[^"'\\\\s]+\\.(?:m3u8|mp4|webm|mpd)[^"'\\\\s]*)/i);
            if (m) { r.src = m[1]; break; }
          }
        }

        // 6. Iframes
        var frames = document.querySelectorAll('iframe');
        for (var fi = 0; fi < frames.length; fi++) {
          var fsrc = frames[fi].src || frames[fi].dataset.src || '';
          if (fsrc && fsrc.startsWith('http')) r.iframes.push(fsrc);
        }

        return JSON.stringify(r);
      })()`
    });
    if (domResult && domResult.result && domResult.result.value) {
      const parsed = JSON.parse(domResult.result.value);
      let bestTitle = parsed.ogTitle || ctx.pageTitle || parsed.title || '';
      const headingTitle = parsed.h1Title || '';
      // Clean up messy document.title patterns: site name suffixes, junk words, counters
      bestTitle = bestTitle
        .replace(/&quot;/gi, '"').replace(/&#34;/g, '"')
        .replace(/&amp;/gi, '&').replace(/&#38;/g, '&')
        .replace(/&apos;/gi, "'").replace(/&#39;/g, "'").replace(/&#x27;/gi, "'")
        .replace(/\s*[-|–—]\s*[A-Za-z0-9]+\.(com|net|org|io|tv|xxx|tube)(\/\S*)?\s*$/i, '')
        .replace(/\s*\(\d+\)\s*$/, '')
        .replace(/\s*[-|–—]\s*(Watch|Free|Online|HD|Full|Download|Streaming|Video).*$/i, '')
        .replace(/,\s*,/g, ',')
        .replace(/,\s*$/, '')
        .trim();
      const cleanedHeading = headingTitle
        .replace(/&quot;/gi, '"').replace(/&#34;/g, '"')
        .replace(/&amp;/gi, '&').replace(/&#38;/g, '&')
        .replace(/&apos;/gi, "'").replace(/&#39;/g, "'").replace(/&#x27;/gi, "'")
        .replace(/\s+/g, ' ')
        .trim();
      if (cleanedHeading && (/^(javxx|video|watch video)$/i.test(bestTitle) || bestTitle.length < 8)) {
        bestTitle = cleanedHeading;
      }
      ctx.pageTitle = bestTitle;
      if (parsed.thumbnail) ctx.thumbnail = parsed.thumbnail;
      if (parsed.pageTags && parsed.pageTags.length > 0) ctx.pageTags = parsed.pageTags;
      if (parsed.actors && parsed.actors.length > 0) ctx.actors = parsed.actors;
      if (parsed.studio) ctx.studio = parsed.studio;
      if (parsed.blobDetected) ctx.blobDetected = true;

      // HLS URL from player global (highest priority)
      if (parsed.hlsUrl && parsed.hlsUrl.startsWith('http') && !isLikelyAdVideoUrl(parsed.hlsUrl) && !ctx.collectedUrls.some(c => c.url === parsed.hlsUrl)) {
        ctx.collectedUrls.push({ url: parsed.hlsUrl, source: 'dom-hls' });
      }
      // Direct video src
      if (parsed.src && parsed.src.startsWith('http') && !isLikelyAdVideoUrl(parsed.src) && !ctx.collectedUrls.some(c => c.url === parsed.src)) {
        ctx.collectedUrls.push({ url: parsed.src, source: 'dom-video' });
      }
      // Log performance candidates for debugging if no video found
      if (ctx.collectedUrls.length === 0 && parsed.candidates && parsed.candidates.length > 0) {
        eagle.log.info('Headless candidates: ' + parsed.candidates.slice(0, 5).join(' | '));
      }
      return parsed.iframes || [];
    }
  } catch {}
  return [];
}

// After page load: inspect response bodies of tracked requests for m3u8 manifests
async function probeForM3u8(ctx, sendCdp) {
  if (ctx.collectedUrls.length > 0) return; // already found video URLs
  // Check response bodies of non-noise fetch/XHR requests for m3u8 content
  const candidateIds = [];
  for (const [reqId, url] of ctx.requestMap) {
    // Skip obvious non-video URLs but keep API/data endpoints
    if (/\.(html|htm)(\?|$)/i.test(url)) continue;
    candidateIds.push({ reqId, url });
    if (candidateIds.length >= 15) break; // limit to avoid slowness
  }
  for (const { reqId, url } of candidateIds) {
    try {
      const body = await sendCdp('Network.getResponseBody', { requestId: reqId });
      if (body && body.body) {
        const text = body.body.substring(0, 500);
        // m3u8 manifests always start with #EXTM3U
        if (text.includes('#EXTM3U')) {
          const needsAuth = body.body.includes('#EXT-X-KEY') || body.body.includes('#EXT-X-SESSION-KEY');
          ctx.collectedUrls.push({ url: url, source: 'probe-m3u8', needsAuth });
          return;
        }
        // Check if response body contains m3u8 URLs (mp4 in JSON is often metadata, not a playable link)
        const urlMatch = text.match(/(https?:\/\/[^\s"'\\]+\.m3u8[^\s"'\\]*)/i);
        if (urlMatch) {
          ctx.collectedUrls.push({ url: urlMatch[1], source: 'probe-json' });
          return;
        }
        // JSON API video URL patterns (file/source/url keys pointing to video files)
        const jsonVideoRe = /["'](?:file|source|url|src|stream|video_?url|hls|dash|mp4|sources)["']\s*:\s*["'](https?:\/\/[^\s"'\\]+\.(?:mp4|m3u8|mpd|webm)[^\s"'\\]*)["']/i;
        const jsonMatch = body.body.match(jsonVideoRe);
        if (jsonMatch) {
          ctx.collectedUrls.push({ url: jsonMatch[1].replace(/\\\//g, '/'), source: 'probe-json-api' });
          return;
        }
        const sourcesArrayRe = /["']sources["']\s*:\s*\[\s*\{[^}]*?["'](?:src|file)["']\s*:\s*["'](https?:\/\/[^\s"'\\]+\.(?:mp4|m3u8|mpd|webm)[^\s"'\\]*)["']/i;
        const sourcesMatch = body.body.match(sourcesArrayRe);
        if (sourcesMatch) {
          ctx.collectedUrls.push({ url: sourcesMatch[1].replace(/\\\//g, '/'), source: 'probe-json-api' });
          return;
        }
      }
    } catch {} // getResponseBody can fail for cached/redirected requests
  }
}

// Extended probe: checks more response bodies and detects DASH/JSON patterns
async function probeForM3u8Extended(ctx, sendCdp, limit) {
  const candidateIds = [];
  for (const [reqId, url] of ctx.requestMap) {
    if (/\.(html|htm|js|css|png|jpe?g|gif|svg|ico|woff2?|ttf)(\?|$)/i.test(url)) continue;
    candidateIds.push({ reqId, url });
    if (candidateIds.length >= (limit || 30)) break;
  }
  for (const { reqId, url } of candidateIds) {
    if (ctx.collectedUrls.some(c => c.url === url)) continue;
    try {
      const body = await sendCdp('Network.getResponseBody', { requestId: reqId });
      if (!body || !body.body) continue;
      const text = body.body.substring(0, 1000);
      if (text.includes('#EXTM3U')) {
        const needsAuth = body.body.includes('#EXT-X-KEY') || body.body.includes('#EXT-X-SESSION-KEY');
        ctx.collectedUrls.push({ url: url, source: 'probe-extended-m3u8', needsAuth });
        return;
      }
      if (text.includes('<MPD') || text.includes('<mpd')) {
        ctx.collectedUrls.push({ url: url, source: 'probe-extended-mpd' });
        return;
      }
      const jsonVideoRe = /["'](?:file|source|url|src|stream|video_?url|hls|dash)["']\s*:\s*["'](https?:\/\/[^\s"'\\]+\.(?:mp4|m3u8|mpd|webm)[^\s"'\\]*)["']/i;
      const match = text.match(jsonVideoRe);
      if (match) {
        ctx.collectedUrls.push({ url: match[1].replace(/\\\//g, '/'), source: 'probe-extended-json' });
        return;
      }
    } catch {}
  }
}

// Simulate click-to-play: find and click play buttons, poster overlays, or page center
async function tryClickToPlay(sendCdp) {
  try {
    // First try JS-level clicks on common play button selectors
    const jsClick = await sendCdp('Runtime.evaluate', {
      expression: `(function(){
        var selectors = [
          '.play-button', '.play-btn', '.play', '.btn-play',
          '.vjs-big-play-button', '.plyr__control--overlaid',
          '[class*="play" i]', 'button[aria-label*="play" i]',
          '.poster', '.video-poster', '.player-poster',
          '.overlay', '.video-overlay', '.cover-wrap',
          '.jw-icon-display', '.jw-display-icon-container'
        ];
        for (var i = 0; i < selectors.length; i++) {
          try {
            var el = document.querySelector(selectors[i]);
            if (el && el.offsetWidth > 0) {
              el.click();
              return 'js:' + selectors[i];
            }
          } catch(e){}
        }
        return '';
      })()`
    });
    if (jsClick && jsClick.result && jsClick.result.value) {
      return true;
    }

    // Fallback: CDP-level click at page center (more realistic, bypasses some anti-bot)
    const layout = await sendCdp('Page.getLayoutMetrics');
    const vw = (layout && layout.cssVisualViewport && layout.cssVisualViewport.clientWidth) || 1280;
    const vh = (layout && layout.cssVisualViewport && layout.cssVisualViewport.clientHeight) || 720;
    const cx = Math.floor(vw / 2);
    const cy = Math.floor(vh / 2);

    await sendCdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
    await sendCdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 });
    return true;
  } catch {
    return false;
  }
}

// Dismiss cookie consent banners, age gates, and overlay modals
async function dismissOverlays(sendCdp) {
  try {
    await sendCdp('Runtime.evaluate', {
      expression: `(function(){
        // Click common consent/cookie buttons by selector
        var consentSelectors = [
          '[class*="consent"] button', '[class*="cookie"] button',
          '#onetrust-accept-btn-handler', '.cc-btn.cc-dismiss',
          '[data-testid="accept-cookies"]', '.gdpr-accept',
          '.fc-cta-consent', '.cmp-accept', '#didomi-notice-agree-button',
          '[class*="age-gate"] button', '[class*="age-verify"] button',
          '.modal-close', '[class*="popup"] .close', '.overlay-close'
        ];
        for (var i = 0; i < consentSelectors.length; i++) {
          try {
            var els = document.querySelectorAll(consentSelectors[i]);
            for (var j = 0; j < els.length; j++) {
              if (els[j].offsetWidth > 0) { els[j].click(); }
            }
          } catch(e){}
        }
        // Click buttons by text content
        var acceptTexts = ['accept', 'agree', 'consent', 'enter', 'i am 18', 'i am over 18', '18 years', 'continue', 'got it', 'ok', 'yes'];
        var buttons = document.querySelectorAll('button, a.btn, a.button, [role="button"]');
        for (var b = 0; b < buttons.length; b++) {
          var txt = (buttons[b].textContent || '').trim().toLowerCase();
          if (txt.length > 140) continue;
          for (var t = 0; t < acceptTexts.length; t++) {
            var marker = acceptTexts[t];
            if (txt === marker || txt.indexOf(marker) === 0 || (marker.length > 5 && txt.indexOf(marker) !== -1)) {
              try { buttons[b].click(); } catch(e){}
              break;
            }
          }
        }
      })()`
    });
  } catch {}
}

// ── Main Extraction ────────────────────────────────────────────────

async function extractVideoHeadless(url, browserPath, timeoutMs, cookieProfileDir, cookiesTxtPath, sessionData, options) {
  options = options || {};
  timeoutMs = timeoutMs || DEFAULT_TIMEOUT;
  if (options.queueItem && options.queueItem.status === 'cancelled') throw new Error('cancelled');
  const port = await findFreePort();
  const tempDir = path.join(os.tmpdir(), 'eagle_cdp_' + Date.now());
  prepTempProfile(tempDir);

  // Copy user's browser cookies into the headless profile for authenticated access
  if (cookieProfileDir) {
    try {
      const defaultNetDir = path.join(tempDir, 'Default', 'Network');
      fs.mkdirSync(defaultNetDir, { recursive: true });
      const cookieSrc = path.join(cookieProfileDir, 'Cookies');
      if (fs.existsSync(cookieSrc)) {
        fs.copyFileSync(cookieSrc, path.join(defaultNetDir, 'Cookies'));
        for (const ext of ['-journal', '-wal', '-shm']) {
          const src = cookieSrc + ext;
          if (fs.existsSync(src)) fs.copyFileSync(src, path.join(defaultNetDir, 'Cookies' + ext));
        }
      }
      const localStateSrc = path.join(cookieProfileDir, 'Local State');
      if (fs.existsSync(localStateSrc)) {
        fs.copyFileSync(localStateSrc, path.join(tempDir, 'Local State'));
      }
    } catch (e) {
      eagle.log.warn('Headless cookie copy failed: ' + e.message);
    }
  }

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-component-extensions-with-background-pages',
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-translate',
    '--disable-popup-blocking',
    '--disable-infobars',
    '--disable-features=TranslateUI,BlinkGenPropertyTrees',
    '--disable-blink-features=AutomationControlled',
    '--mute-audio',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + tempDir
  ];
  if (state.settings.proxyUrl) args.push('--proxy-server=' + state.settings.proxyUrl);
  args.push('about:blank');

  const proc = spawn(browserPath, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const procKey = 'headless-' + ((options.queueItem && options.queueItem.id) || Date.now()) + '-' + Date.now();
  if (options.queueItem) processRegistry.registerQueueProcess(options.queueItem, procKey, proc);
  else state.activeProcesses.set(procKey, proc);

  let browserWs = null;
  let pageWs = null;

  try {
    if (options.queueItem && options.queueItem.status === 'cancelled') throw new Error('cancelled');
    const cdpBrowserUrl = await waitForCdpUrl(proc, CDP_STARTUP_TIMEOUT);
    eagle.log.info('Headless CDP ready on port ' + port);

    // Connect to browser-level CDP (retry — WS server may lag behind the URL print)
    browserWs = await connectWsRetry(cdpBrowserUrl, 3, 1000);
    let browserCmdId = 0;
    const browserPending = new Map();

    function sendBrowserCdp(method, params) {
      return new Promise((resolve, reject) => {
        const id = ++browserCmdId;
        const timer = setTimeout(() => { browserPending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 10000);
        browserPending.set(id, { resolve, reject, timer });
        browserWs.send(JSON.stringify({ id, method, params: params || {} }));
      });
    }
    browserWs.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && browserPending.has(msg.id)) {
        const { resolve, timer } = browserPending.get(msg.id);
        browserPending.delete(msg.id);
        clearTimeout(timer);
        resolve(msg.result || {});
      }
    };

    const target = await sendBrowserCdp('Target.createTarget', { url: 'about:blank' });
    if (!target.targetId) throw new Error('Failed to create CDP target');
    const pageWsUrl = await getPageTargetWsUrl(port, target.targetId);
    if (!pageWsUrl) throw new Error('Could not resolve page WebSocket URL');
    try { browserWs.close(); } catch {}
    browserWs = null;

    // Connect to page target
    pageWs = await connectWs(pageWsUrl);
    const { ctx, sendCdp } = createPageMonitor(pageWs);

    // Anti-detection
    await sendCdp('Page.addScriptToEvaluateOnNewDocument', {
      source: [
        'Object.defineProperty(navigator, "webdriver", { get: () => false });',
        'Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });',
        'Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] });',
        'window.chrome = { runtime: {} };'
      ].join('\n')
    });
    await sendCdp('Network.setUserAgentOverride', { userAgent: HEADLESS_UA });
    await sendCdp('Network.enable');
    await sendCdp('Page.enable');

    // Inject cookies from Netscape cookies.txt (fallback when DB copy failed)
    if (cookiesTxtPath && fs.existsSync(cookiesTxtPath)) {
      try {
        const lines = fs.readFileSync(cookiesTxtPath, 'utf8').split('\n');
        let injected = 0;
        for (const line of lines) {
          if (line.startsWith('#') || !line.trim()) continue;
          const parts = line.split('\t');
          if (parts.length < 7) continue;
          const [domain, , cookiePath, secure, expires, name, value] = parts;
          if (!name || !domain) continue;
          const params = { name, value: value || '', domain, path: cookiePath || '/', secure: secure === 'TRUE' };
          const exp = parseInt(expires);
          if (exp > 0) params.expires = exp;
          try { await sendCdp('Network.setCookie', params); injected++; } catch {}
        }
        if (injected > 0) eagle.log.info('Headless: injected ' + injected + ' cookies from txt export');
      } catch (e) {
        eagle.log.warn('Headless cookie injection failed: ' + e.message);
      }
    }

    // Inject saved session cookies (before navigation)
    if (sessionData && (sessionData.cookies || []).length > 0) {
      for (const cookie of sessionData.cookies) {
        try { await sendCdp('Network.setCookie', cookie); } catch {}
      }
      eagle.log.info('Headless: injected ' + sessionData.cookies.length + ' saved session cookies for ' + (sessionData.domain || ''));
    }

    // ── Phase 1: Load main page ──
    await sendCdp('Page.navigate', { url: url });
    const phase1Deadline = Date.now() + Math.floor(timeoutMs * 0.45);
    await waitForLoad(ctx, phase1Deadline);
    if (Date.now() + NETWORK_IDLE_WAIT < phase1Deadline) {
      await new Promise(r => setTimeout(r, NETWORK_IDLE_WAIT));
    }
    // Dismiss cookie consent banners and age gates before DOM queries
    await dismissOverlays(sendCdp);
    await new Promise(r => setTimeout(r, 1000));

    // Inject saved session localStorage (after page load, requires document origin context)
    if (sessionData && sessionData.localStorage && Object.keys(sessionData.localStorage).length > 0) {
      const entries = JSON.stringify(sessionData.localStorage);
      try {
        await sendCdp('Runtime.evaluate', {
          expression: `(function(d){try{Object.keys(d).forEach(function(k){localStorage.setItem(k,d[k]);});}catch(e){}})(${entries})`
        });
        // Reload to let the app pick up the injected auth
        await sendCdp('Page.reload');
        await waitForLoad(ctx, Date.now() + 8000);
        await new Promise(r => setTimeout(r, 1500));
      } catch (e) {
        eagle.log.warn('Headless: localStorage injection failed: ' + e.message);
      }
    }

    const iframes = await queryDom(ctx, sendCdp);

    // Check if we have direct video URLs (from network interception, not iframes)
    const directUrls = ctx.collectedUrls.filter(c => c.source !== 'dom-iframe');
    eagle.log.info('Headless: "' + (ctx.pageTitle || '(no title)').substring(0, 50) + '", ' + ctx.totalRequests + ' req, ' + directUrls.length + ' video, ' + iframes.length + ' iframes');

    // Blob/MSE detection: video element has blob: src, real stream is in network traffic
    if (ctx.blobDetected && directUrls.length === 0) {
      eagle.log.info('Headless: blob: video detected, broadening network scan');
      for (const [reqId, reqUrl] of ctx.requestMap) {
        if (ctx.collectedUrls.some(c => c.url === reqUrl)) continue;
        if (/\.(m3u8|mpd)(\?|$)/i.test(reqUrl)) {
          ctx.collectedUrls.push({ url: reqUrl, source: 'blob-scan' });
        }
      }
      if (ctx.collectedUrls.length === 0) await probeForM3u8Extended(ctx, sendCdp, 30);
    }

    // ── Phase 2: If no direct video URLs, attach to iframe target ──
    // Cross-origin iframes become separate CDP targets. We connect directly
    // to the iframe target (which loaded inside the parent page with proper
    // context/referrer), rather than navigating to the URL directly.
    if (directUrls.length === 0 && iframes.length > 0) {
      const embedUrl = iframes.find(src =>
        /\/(e|embed|player|watch|video)\//i.test(src) ||
        /\.(m3u8|mp4)/i.test(src)
      ) || iframes[0];

      // Extract domain from iframe URL for target matching
      let iframeDomain;
      try { iframeDomain = new URL(embedUrl).hostname.replace('www.', ''); } catch { iframeDomain = ''; }

      eagle.log.info('Headless: looking for iframe target (' + iframeDomain + ')');

      let iframeWs = null;
      try {
        // Find the iframe's CDP target (it loaded naturally inside the parent page)
        const iframeTarget = iframeDomain ? await findIframeTarget(port, new RegExp(iframeDomain.replace('.', '\\.'))) : null;

        if (iframeTarget) {
          eagle.log.info('Headless: attached to iframe target');
          iframeWs = await connectWsRetry(iframeTarget.webSocketDebuggerUrl, 2, 500);
          const iframeMonitor = createPageMonitor(iframeWs);

          // Enable network monitoring (catches future requests like click-triggered video loads)
          await iframeMonitor.sendCdp('Network.enable');
          await iframeMonitor.sendCdp('Page.enable');
          await iframeMonitor.sendCdp('Runtime.enable');

          // Query iframe DOM (player may already be loaded)
          await queryDom(iframeMonitor.ctx, iframeMonitor.sendCdp);

          // If no video yet, scroll to player + click-to-play + progressive wait
          if (iframeMonitor.ctx.collectedUrls.length === 0) {
            // Scroll to video element before clicking
            try {
              await iframeMonitor.sendCdp('Runtime.evaluate', {
                expression: `(function(){ var v = document.querySelector('video'); if(v) v.scrollIntoView({block:'center'}); else window.scrollTo(0, document.body.scrollHeight/3); })()`
              });
            } catch {}
            const clicked = await tryClickToPlay(iframeMonitor.sendCdp);
            if (clicked) {
              eagle.log.info('Headless: clicked play in iframe, waiting...');
              // Progressive scan: 2s → 5s → 8s, stop early if found
              await new Promise(r => setTimeout(r, 2000));
              await queryDom(iframeMonitor.ctx, iframeMonitor.sendCdp);
              if (iframeMonitor.ctx.collectedUrls.length === 0) {
                await new Promise(r => setTimeout(r, 3000));
                await queryDom(iframeMonitor.ctx, iframeMonitor.sendCdp);
              }
              if (iframeMonitor.ctx.collectedUrls.length === 0) {
                await new Promise(r => setTimeout(r, 3000));
                await queryDom(iframeMonitor.ctx, iframeMonitor.sendCdp);
              }
            }
          }

          // Probe response bodies if still nothing
          await probeForM3u8(iframeMonitor.ctx, iframeMonitor.sendCdp);

          // Diagnostic if still nothing
          if (iframeMonitor.ctx.collectedUrls.length === 0) {
            try {
              const dbg = await iframeMonitor.sendCdp('Runtime.evaluate', {
                expression: `(function(){
                  var v = document.querySelector('video');
                  var src = v ? (v.src || v.currentSrc || '(no src)').substring(0,100) : '(no video el)';
                  var urls = performance.getEntriesByType('resource')
                    .map(function(e){ return e.name; })
                    .filter(function(u){ return !/\\.(js|css|png|jpe?g|gif|svg|ico|woff|ttf)/.test(u); })
                    .map(function(u){ try { var p=new URL(u); return p.hostname+p.pathname.substring(0,40); } catch(e){ return u.substring(0,50); } });
                  return JSON.stringify({ video: src, urls: urls.slice(0,8) });
                })()`
              });
              if (dbg && dbg.result && dbg.result.value) {
                const d = JSON.parse(dbg.result.value);
                eagle.log.info('Headless iframe debug: video=' + d.video);
                if (d.urls.length > 0) eagle.log.info('Headless non-static: ' + d.urls.join(' | '));
              }
            } catch {}
          }

          eagle.log.info('Headless iframe: ' + iframeMonitor.ctx.totalRequests + ' req, ' + iframeMonitor.ctx.collectedUrls.length + ' video URLs');

          // Merge iframe results into main context
          if (iframeMonitor.ctx.collectedUrls.length > 0) {
            ctx.collectedUrls.push(...iframeMonitor.ctx.collectedUrls);
          }
          // If video found in iframe, track the iframe URL as the source (for referer)
          if (iframeMonitor.ctx.collectedUrls.length > 0) ctx.sourceUrl = embedUrl;
          // Merge metadata (iframe may have video poster/title/tags)
          if (iframeMonitor.ctx.thumbnail && !ctx.thumbnail) ctx.thumbnail = iframeMonitor.ctx.thumbnail;
          if (iframeMonitor.ctx.pageTitle && !ctx.pageTitle) ctx.pageTitle = iframeMonitor.ctx.pageTitle;
          if (iframeMonitor.ctx.pageTags.length > 0 && ctx.pageTags.length === 0) ctx.pageTags = iframeMonitor.ctx.pageTags;
          if (iframeMonitor.ctx.actors.length > 0 && ctx.actors.length === 0) ctx.actors = iframeMonitor.ctx.actors;
          if (iframeMonitor.ctx.studio && !ctx.studio) ctx.studio = iframeMonitor.ctx.studio;
        } else {
          eagle.log.info('Headless: iframe target not found in CDP targets');
        }
      } catch (iframeErr) {
        eagle.log.info('Headless iframe attach failed: ' + iframeErr.message);
      } finally {
        if (iframeWs) try { iframeWs.close(); } catch {}
      }
    }

    // ── Phase 2b: Main-page click-to-play ──
    // For SPA/SSR players (DataStar, Next.js, etc.) that render the player inline
    // without iframes, the video stream only starts after user interaction.
    const onlyDomVideoCandidates = ctx.collectedUrls.length > 0 && ctx.collectedUrls.every(c => c.source === 'dom-video');
    if (ctx.collectedUrls.length === 0 || onlyDomVideoCandidates) {
      try {
        await sendCdp('Runtime.evaluate', {
          expression: `(function(){ var v = document.querySelector('video'); if(v) v.scrollIntoView({block:'center'}); else window.scrollTo(0, document.body.scrollHeight/3); })()`
        });
      } catch {}
      const clicked = await tryClickToPlay(sendCdp);
      if (clicked) {
        eagle.log.info('Headless: clicked play on main page, waiting...');
        await new Promise(r => setTimeout(r, 2000));
        await queryDom(ctx, sendCdp);
        if (ctx.collectedUrls.length === 0) {
          await new Promise(r => setTimeout(r, 3000));
          await queryDom(ctx, sendCdp);
        }
        if (ctx.collectedUrls.length === 0) {
          await new Promise(r => setTimeout(r, 3000));
          await queryDom(ctx, sendCdp);
        }
        await probeForM3u8(ctx, sendCdp);
      }
    }

    // Service Worker bypass: if no video found and a SW is intercepting requests,
    // unregister it and re-probe — SW may be hiding direct video network requests
    if (ctx.collectedUrls.length === 0) {
      try {
        const swCheck = await sendCdp('Runtime.evaluate', {
          expression: `(function(){
            if (!navigator.serviceWorker) return '0';
            return navigator.serviceWorker.getRegistrations().then(function(regs){
              if (!regs || regs.length === 0) return '0';
              var p = [];
              for (var i = 0; i < regs.length; i++) p.push(regs[i].unregister());
              return Promise.all(p).then(function(){ return String(regs.length); });
            });
          })()`,
          awaitPromise: true
        });
        const unregistered = swCheck && swCheck.result && parseInt(swCheck.result.value) > 0;
        if (unregistered) {
          eagle.log.info('Headless: unregistered ' + swCheck.result.value + ' service worker(s), re-probing');
          await sendCdp('Page.reload');
          await waitForLoad(ctx, Date.now() + 10000);
          await new Promise(r => setTimeout(r, 3000));
          await queryDom(ctx, sendCdp);
          await probeForM3u8(ctx, sendCdp);
        }
      } catch {}
    }

    if (ctx.collectedUrls.length === 0) {
      return null;
    }

    // Deduplicate by URL (same URL may be caught by multiple sources)
    const bestByUrl = new Map();
    for (const candidate of ctx.collectedUrls) {
      const existing = bestByUrl.get(candidate.url);
      if (!existing || sourcePriority(candidate.source) > sourcePriority(existing.source)) {
        bestByUrl.set(candidate.url, candidate);
      }
    }
    ctx.collectedUrls = Array.from(bestByUrl.values()).filter(candidate => !isPreviewVideoUrl(candidate.url) && !isLikelyAdVideoUrl(candidate.url));
    ctx.collectedUrls.sort((a, b) => scoreVideoUrl(b.url) - scoreVideoUrl(a.url));

    // Validate top candidates via HEAD request to reject false positives
    for (const candidate of ctx.collectedUrls.slice(0, 3)) {
      // Trust high-confidence sources — skip HEAD validation to preserve short-lived tokens
      // HEAD wastes 2-5s and some CDNs invalidate tokens or return Cloudflare challenges
      const isNetworkSource = candidate.source && candidate.source.startsWith('network-');
      const hasVideoExt = /\.(mp4|webm|mkv|m3u8|mpd|ts|m4s)(\?|$)/i.test(candidate.url);
      const isTrustedSource = candidate.source === 'dom-hls' || candidate.source === 'dom-video'
        || candidate.source === 'probe-m3u8' || candidate.source === 'probe-json-api'
        || candidate.source === 'blob-scan' || candidate.source === 'probe-extended-m3u8'
        || candidate.source === 'probe-extended-mpd';
      if ((isNetworkSource && hasVideoExt) || isTrustedSource) {
        eagle.log.info('Headless best (trusted ' + candidate.source + '): ' + candidate.url.substring(0, 150));
        return {
          videoUrl: candidate.url,
          isHls: /\.m3u8/i.test(candidate.url),
          title: ctx.pageTitle || null,
          thumbnail: ctx.thumbnail || null,
          referer: ctx.sourceUrl || null,
          headers: candidate.headers || null,
          needsAuth: candidate.needsAuth || false,
          pageTags: ctx.pageTags.length > 0 ? ctx.pageTags : null,
          actors: ctx.actors.length > 0 ? ctx.actors : null,
          studio: ctx.studio || null
        };
      }
      const result = await validateVideoUrl(candidate.url);
      if (result === 'html') {
        eagle.log.info('Headless: rejected (HTML page): ' + candidate.url.substring(0, 100));
        continue;
      }
      if (result === 'text') {
        eagle.log.info('Headless: rejected (text/json): ' + candidate.url.substring(0, 100));
        continue;
      }
      eagle.log.info('Headless best: ' + candidate.source + ' [' + result + '] → ' + candidate.url.substring(0, 150));
      return {
        videoUrl: candidate.url,
        isHls: /\.m3u8/i.test(candidate.url),
        title: ctx.pageTitle || null,
        thumbnail: ctx.thumbnail || null,
        referer: ctx.sourceUrl || null,
        headers: candidate.headers || null,
        needsAuth: candidate.needsAuth || false,
        pageTags: ctx.pageTags.length > 0 ? ctx.pageTags : null,
        actors: ctx.actors.length > 0 ? ctx.actors : null,
        studio: ctx.studio || null
      };
    }

    // All candidates rejected — log and return null
    eagle.log.info('Headless: all ' + ctx.collectedUrls.length + ' candidates rejected by validation');
    return null;

  } catch (err) {
    if (err && err.message === 'cancelled') throw err;
    eagle.log.warn('Headless extraction failed: ' + err.message);
    return null;
  } finally {
    if (pageWs) try { pageWs.close(); } catch {}
    if (browserWs) try { browserWs.close(); } catch {}
    if (options.queueItem) processRegistry.unregisterQueueProcess(options.queueItem, procKey);
    else state.activeProcesses.delete(procKey);
    if (callbacks.killProcess) callbacks.killProcess(proc);
    else if (proc && !proc.killed) {
      try { proc.kill(); } catch {}
    }
    setTimeout(() => silentRmDir(tempDir), 1000);
  }
}

function isYouTubeAuthCookie(cookie) {
  const name = String(cookie && cookie.name || '');
  return /^(SID|HSID|SSID|APISID|SAPISID|LOGIN_INFO|__Secure-(?:1P|3P)?(?:SID|APISID)|__Secure-(?:1P|3P)?SIDTS|__Secure-(?:1P|3P)?SIDCC)$/i.test(name)
    && cookie && cookie.value && String(cookie.value).length > 10;
}

async function captureLoginSession(url, browserPath, options) {
  options = options || {};
  const timeoutMs = options.timeoutMs || 5 * 60 * 1000;
  const onStatus = options.onStatusUpdate || function() {};

  const port = await findFreePort();
  const tempDir = path.join(os.tmpdir(), 'eagle_login_' + Date.now());
  prepTempProfile(tempDir);

  let targetDomain = '';
  try { targetDomain = new URL(url).hostname.replace(/^www\./, ''); } catch {}
  if (options.targetDomain) targetDomain = options.targetDomain;
  const sessionDomains = Array.isArray(options.sessionDomains) && options.sessionDomains.length
    ? options.sessionDomains.map(d => String(d || '').replace(/^www\./, '').replace(/^\./, '').toLowerCase()).filter(Boolean)
    : [targetDomain].filter(Boolean);
  const isYouTubeSession = sessionDomains.includes('youtube.com') || sessionDomains.includes('google.com');
  const cookieMatchesSessionDomain = (cookie) => {
    const cookieDomain = String(cookie && cookie.domain || '').replace(/^\./, '').toLowerCase();
    return sessionDomains.some(domain => cookieDomain === domain || cookieDomain.endsWith('.' + domain));
  };

  const args = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--no-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + tempDir
  ];

  onStatus('Opening login browser...');
  const proc = spawn(browserPath, args, { detached: false });

  let pageWs = null;
  let captured = null;
  let closed = false;

  proc.on('close', () => { closed = true; });

  try {
    const cdpUrl = await waitForCdpUrl(proc, CDP_STARTUP_TIMEOUT);

    // Browser-level CDP connection
    const browserWs = await connectWs(cdpUrl);
    let browserCmdId = 0;
    const browserPending = new Map();
    function sendBrowserCdp(method, params) {
      return new Promise((resolve, reject) => {
        const id = ++browserCmdId;
        const timer = setTimeout(() => { browserPending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 10000);
        browserPending.set(id, { resolve, reject, timer });
        browserWs.send(JSON.stringify({ id, method, params: params || {} }));
      });
    }
    browserWs.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && browserPending.has(msg.id)) {
        const { resolve, timer } = browserPending.get(msg.id);
        browserPending.delete(msg.id);
        clearTimeout(timer);
        resolve(msg.result || {});
      }
    };

    const { targetId } = await sendBrowserCdp('Target.createTarget', { url: 'about:blank' });
    const pageWsUrl = await getPageTargetWsUrl(port, targetId);
    try { browserWs.close(); } catch {}

    pageWs = await connectWs(pageWsUrl);
    const monitor = createPageMonitor(pageWs);
    const sendCdp = monitor.sendCdp;

    await sendCdp('Network.enable');
    await sendCdp('Page.enable');
    await sendCdp('Runtime.enable');
    await sendCdp('Page.navigate', { url });

    onStatus('Waiting for you to log in to ' + targetDomain + '... (click Done ✓ once logged in)');

    const AUTH_LS_KEYS = /^(token|access_token|auth|pocketbase_auth|session|jwt|user_session|_session|pb_)/i;
    const SESSION_COOKIE_RE = /^(session|token|auth|sid|jwt|access|remember|logged)/i;
    const deadline = Date.now() + timeoutMs;
    const checkForce = options.checkForce || null;

    async function doCapture() {
      const lsResult = await sendCdp('Runtime.evaluate', {
        expression: `(function(){var r={};try{for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);r[k]=localStorage.getItem(k);}}catch(e){}return JSON.stringify(r);})()`
      });
      const lsData = lsResult && lsResult.result && lsResult.result.value
        ? JSON.parse(lsResult.result.value) : {};
      const cookieResult = await sendCdp('Network.getAllCookies');
      const allCookies = (cookieResult && cookieResult.cookies) || [];
      const domainCookies = allCookies.filter(cookieMatchesSessionDomain);
      const lsKeys = Object.keys(lsData);
      eagle.log.info('Session capture poll: ls keys=[' + lsKeys.join(',') + '] cookies=' + domainCookies.length + ' allCookies=' + allCookies.length);
      return { lsData, domainCookies, allCookies, lsKeys };
    }

    while (Date.now() < deadline && !closed) {
      await new Promise(r => setTimeout(r, 2000));
      if (closed) break;

      const forced = checkForce && checkForce();
      try {
        const { lsData, domainCookies, allCookies, lsKeys } = await doCapture();

        const hasAuthLs = lsKeys.some(k => AUTH_LS_KEYS.test(k) && lsData[k] && lsData[k].length > 20);
        const hasAuthCookie = isYouTubeSession
          ? domainCookies.some(isYouTubeAuthCookie)
          : domainCookies.some(c => SESSION_COOKIE_RE.test(c.name) && c.value && c.value.length > 10);

        if (hasAuthLs || hasAuthCookie || (forced && !isYouTubeSession)) {
          const reason = forced ? 'manual' : (hasAuthLs ? 'localStorage' : 'cookie');
          eagle.log.info('Session capture: captured for ' + targetDomain + ' reason=' + reason + ' ls_keys=[' + lsKeys.join(',') + '] domain_cookies=' + domainCookies.length + ' all_cookies_seen=' + allCookies.length);
          captured = { cookies: domainCookies, localStorage: lsData, domain: targetDomain };
          onStatus(forced ? 'Session captured manually. Saving...' : 'Login detected! Saving session...');
          break;
        } else if (forced && isYouTubeSession) {
          onStatus('YouTube is not logged in yet. Finish sign-in, then click Done again.');
        }
      } catch (e) {
        eagle.log.warn('Session capture poll error: ' + e.message);
        if (forced) {
          onStatus('Capture error: ' + e.message);
          break;
        }
      }
    }

    // Final capture attempt if not already captured
    if (!captured) {
      try {
        const lsResult = await sendCdp('Runtime.evaluate', {
          expression: `(function(){var r={};try{for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);r[k]=localStorage.getItem(k);}}catch(e){}return JSON.stringify(r);})()`
        });
        const lsData = lsResult && lsResult.result && lsResult.result.value
          ? JSON.parse(lsResult.result.value) : {};
        const cookieResult = await sendCdp('Network.getAllCookies');
        const allCookies = (cookieResult && cookieResult.cookies) || [];
        const domainCookies = allCookies.filter(cookieMatchesSessionDomain);
        const hasAuthCookie = isYouTubeSession
          ? domainCookies.some(isYouTubeAuthCookie)
          : domainCookies.some(c => SESSION_COOKIE_RE.test(c.name) && c.value && c.value.length > 10);
        if (!isYouTubeSession && (Object.keys(lsData).length > 0 || domainCookies.length > 0)) {
          captured = { cookies: domainCookies, localStorage: lsData, domain: targetDomain };
        } else if (isYouTubeSession && hasAuthCookie) {
          captured = { cookies: domainCookies, localStorage: lsData, domain: targetDomain };
        }
      } catch {}
    }

  } catch (e) {
    eagle.log.warn('Session capture error: ' + e.message);
  } finally {
    if (pageWs) try { pageWs.close(); } catch {}
    try { proc.kill(); } catch {}
    try { require('fs').rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }

  return captured;
}

async function injectSavedSession(sendCdp, sessionData, targetDomain) {
  if (!sessionData) return;
  let cookieCount = 0;
  for (const cookie of (sessionData.cookies || [])) {
    try { await sendCdp('Network.setCookie', cookie); cookieCount++; } catch {}
  }
  const ls = sessionData.localStorage || {};
  const lsKeys = Object.keys(ls);
  if (lsKeys.length > 0) {
    const entries = JSON.stringify(ls);
    try {
      await sendCdp('Runtime.evaluate', {
        expression: `(function(d){try{Object.keys(d).forEach(function(k){localStorage.setItem(k,d[k]);});}catch(e){}})(${entries})`
      });
    } catch {}
  }
  if (cookieCount > 0 || lsKeys.length > 0) {
    eagle.log.info('Headless: injected saved session (' + cookieCount + ' cookies, ' + lsKeys.length + ' localStorage keys) for ' + targetDomain);
  }
}

async function getCookiesFromChromiumUserDataDir(browserPath, userDataDir, options) {
  options = options || {};
  const port = await findFreePort();
  const profileDirectory = options.profileDirectory || 'Default';
  const timeoutMs = options.timeoutMs || 12000;
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--no-sandbox',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + userDataDir,
    '--profile-directory=' + profileDirectory,
    'about:blank'
  ];

  const proc = spawn(browserPath, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let browserWs = null;
  let pageWs = null;
  try {
    const cdpUrl = await waitForCdpUrl(proc, Math.min(timeoutMs, CDP_STARTUP_TIMEOUT));
    browserWs = await connectWs(cdpUrl);
    let browserCmdId = 0;
    const browserPending = new Map();
    function sendBrowserCdp(method, params) {
      return new Promise((resolve, reject) => {
        const id = ++browserCmdId;
        const timer = setTimeout(() => {
          browserPending.delete(id);
          reject(new Error('CDP timeout: ' + method));
        }, 5000);
        browserPending.set(id, { resolve, reject, timer });
        browserWs.send(JSON.stringify({ id, method, params: params || {} }));
      });
    }
    browserWs.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && browserPending.has(msg.id)) {
        const pending = browserPending.get(msg.id);
        browserPending.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve(msg.result || {});
      }
    };

    const created = await sendBrowserCdp('Target.createTarget', { url: 'about:blank' });
    const pageWsUrl = created && created.targetId
      ? await getPageTargetWsUrl(port, created.targetId)
      : null;
    if (!pageWsUrl) throw new Error('CDP page target not available');
    try { browserWs.close(); } catch {}
    browserWs = null;

    pageWs = await connectWs(pageWsUrl);
    const monitor = createPageMonitor(pageWs);
    const sendCdp = monitor.sendCdp;
    await sendCdp('Network.enable');
    await sendCdp('Page.enable');
    await sendCdp('Page.navigate', { url: options.url || 'https://www.youtube.com/' });
    await new Promise(r => setTimeout(r, options.settleMs || 1000));
    const cookieResult = await sendCdp('Network.getAllCookies');
    return (cookieResult && cookieResult.cookies) || [];
  } finally {
    if (pageWs) try { pageWs.close(); } catch {}
    if (browserWs) try { browserWs.close(); } catch {}
    if (process.platform === 'win32' && proc.pid) {
      try {
        require('child_process').execFileSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 3000
        });
      } catch {
        try { proc.kill(); } catch {}
      }
    } else {
      try { proc.kill('SIGKILL'); } catch {}
    }
  }
}

module.exports = { init, extractVideoHeadless, findBrowserForHeadless, findBrowsersForHeadless, captureLoginSession, injectSavedSession, getCookiesFromChromiumUserDataDir, isPreviewVideoUrl, isLikelyAdVideoUrl, isYouTubeAuthCookie };
