// Bot Sync — polls Discord and Telegram bot APIs for video URLs
// Periodic auto-polling + manual sync. Shows confirmation modal before batch-queuing.

const { fork } = require('child_process');
const path = require('path');
const state = require('./state');
const networkDiagnostics = require('./network-diagnostics');

const DISCORD_API = 'https://discord.com/api/v10';
const TELEGRAM_API = 'https://api.telegram.org';
const BRIDGE_SCRIPT = path.join(__dirname, 'http-bridge.js');
const URL_REGEX = /https?:\/\/[^\s<>"')\]]+/gi;
const MAX_PAGES = 5; // Discord pagination cap
const MAX_CONCURRENT_BRIDGES = 3;
const DM_RETRY_AFTER_POLLS = 5;
const TRACKING_PARAMS = ['si', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'igshid', 'feature', 'ref', 'ref_src'];

function normalizeUrl(rawUrl) {
  try {
    var u = new URL(rawUrl);
    var host = u.hostname.replace(/^www\./, '').replace(/^m\./, '');
    // YouTube normalization
    if (host === 'youtu.be') {
      var id = u.pathname.slice(1).split(/[/?]/)[0];
      if (id) return 'https://www.youtube.com/watch?v=' + id;
    }
    if (host === 'youtube.com') {
      var v = u.searchParams.get('v');
      if (u.pathname === '/watch' && v) return 'https://www.youtube.com/watch?v=' + v;
      if (u.pathname.startsWith('/shorts/')) return 'https://www.youtube.com/watch?v=' + u.pathname.split('/')[2];
      if (u.pathname.startsWith('/embed/')) return 'https://www.youtube.com/watch?v=' + u.pathname.split('/')[2];
      if (u.pathname.startsWith('/live/')) return 'https://www.youtube.com/watch?v=' + u.pathname.split('/')[2];
    }
    // Strip tracking params
    TRACKING_PARAMS.forEach(function(p) { u.searchParams.delete(p); });
    return u.toString().replace(/\/+$/, '');
  } catch (e) {
    return rawUrl.replace(/\/+$/, '');
  }
}

function extractYoutubeId(url) {
  var m = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/|live\/))([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

let callbacks = {};
let pollTimer = null;
let polling = false;
let discordCursor = null;
let telegramCursor = null;
let discordDmChannels = {}; // cached DM channel IDs: userId -> channelId
let discordDmCursors = {};  // per-user DM cursors: 'dm_userId' -> lastMessageId
let discordDmFailCount = {};  // users that failed DM resolution — retry after DM_RETRY_AFTER_POLLS
let discordChannelFailed = false; // channel poll failed — skip until settings change
let pendingUrls = [];
let discordBotId = null;    // cached bot user ID to skip own messages
let initialized = false;    // skip replies on first poll (backlog)

// ---- Sync log ----
let syncLog = [];            // { url, source, author, timestamp, receivedAt, status }
let syncStats = { totalReceived: 0, totalQueued: 0, totalDismissed: 0, totalDuplicate: 0, discord: 0, telegram: 0, lastSyncAt: null, pollCount: 0 };
const MAX_LOG_ENTRIES = 500;

// ---- Connection state + error log ----
let connectionState = {
  discord: { status: 'unconfigured', botName: null, detail: null, error: null, testedAt: null },
  telegram: { status: 'unconfigured', botName: null, error: null, testedAt: null }
};
let errorLog = [];
const MAX_ERROR_ENTRIES = 50;

function logError(source, message) {
  errorLog.unshift({ source: source, message: message, timestamp: new Date().toISOString() });
  if (errorLog.length > MAX_ERROR_ENTRIES) errorLog.length = MAX_ERROR_ENTRIES;
  if (callbacks.onError) callbacks.onError();
}

const HELP_TEXT = 'Send me video URLs and I\'ll queue them for download in Eagle.\n\nCommands:\n/help - Show this message\n/status - Check sync status\n/ping - Test connection';

function init(cb) { callbacks = cb; }

// ---- HTTP helper ----

let activeBridgeChildren = new Set(); // track forked processes for cleanup on shutdown
let activeBridgeCount = 0;
let bridgeWaitQueue = [];

function _drainBridgeQueue() {
  while (bridgeWaitQueue.length > 0 && activeBridgeCount < MAX_CONCURRENT_BRIDGES) {
    var next = bridgeWaitQueue.shift();
    next.run();
  }
}

// Bridge call — runs HTTP request in a forked Node.js process
// to bypass Eagle/Chromium TLS fingerprint that Cloudflare blocks (40333)
// Concurrency-limited to MAX_CONCURRENT_BRIDGES simultaneous processes
function bridgeCall(method, url, headers, body) {
  if (activeBridgeCount >= MAX_CONCURRENT_BRIDGES) {
    return new Promise(function(resolve, reject) {
      bridgeWaitQueue.push({
        run: function() {
          _execBridge(method, url, headers, body).then(resolve, reject);
        },
        reject: reject
      });
    });
  }
  return _execBridge(method, url, headers, body);
}

function _execBridge(method, url, headers, body) {
  activeBridgeCount++;
  return new Promise(function(resolve, reject) {
    var settled = false;
    var child = fork(BRIDGE_SCRIPT, [method, url, JSON.stringify(headers || {}), body ? JSON.stringify(body) : ''], {
      silent: true
    });
    activeBridgeChildren.add(child);

    function finish() {
      activeBridgeChildren.delete(child);
      activeBridgeCount--;
      _drainBridgeQueue();
    }

    // Manual timeout — fork() doesn't support the timeout option
    var timer = setTimeout(function() {
      if (!settled) {
        settled = true;
        try { child.kill(); } catch (e) {}
        finish();
        reject(new Error('Timeout'));
      }
    }, 20000);

    var stdout = '';
    child.stdout.on('data', function(chunk) { stdout += chunk; });
    child.on('error', function(err) {
      clearTimeout(timer);
      if (!settled) { settled = true; finish(); reject(new Error(err.message || 'Bridge process failed')); }
    });
    child.on('exit', function() {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      finish();
      try {
        var result = JSON.parse(stdout);
        if (!result.ok) return reject(new Error(result.error || 'Bridge error'));
        var status = result.status;
        var text = result.body || '';
        if (status === 429) {
          var parsed = JSON.parse(text);
          return reject(Object.assign(new Error('Rate limited'), { rateLimited: true, retryAfter: parsed.retry_after || 5 }));
        }
        if (status >= 200 && status < 300) {
          return resolve(JSON.parse(text));
        }
        reject(new Error('HTTP ' + status + ': ' + text.slice(0, 200)));
      } catch (e) { reject(e); }
    });
  });
}

function killBridgeChildren() {
  activeBridgeChildren.forEach(function(child) {
    try { child.kill(); } catch (e) {}
  });
  activeBridgeChildren.clear();
  activeBridgeCount = 0;
  bridgeWaitQueue.forEach(function(entry) {
    try { entry.reject(new Error('Bot sync stopped')); } catch (e) {}
  });
  bridgeWaitQueue.length = 0;
}

// Direct fetch — used for Telegram (not blocked by Cloudflare)
async function fetchCall(method, url, headers, body) {
  var controller = new AbortController();
  var timer = setTimeout(function() { controller.abort(); }, 15000);
  try {
    var opts = { method: method, headers: headers || {}, signal: controller.signal };
    if (body) opts.body = JSON.stringify(body);
    var res = await fetch(url, opts);
    clearTimeout(timer);
    var text = await res.text();
    if (res.status === 429) {
      var parsed = JSON.parse(text);
      throw Object.assign(new Error('Rate limited'), { rateLimited: true, retryAfter: parsed.retry_after || 5 });
    }
    if (res.status >= 200 && res.status < 300) return JSON.parse(text);
    throw new Error('HTTP ' + res.status + ': ' + text.slice(0, 200));
  } catch (e) {
    clearTimeout(timer);
    if (e.name === 'AbortError') throw new Error('Timeout');
    throw e;
  }
}

function apiGet(url, headers) {
  if (url.indexOf('discord.com') !== -1) return bridgeCall('GET', url, headers);
  return fetchCall('GET', url, headers);
}

function apiPost(url, headers, body) {
  if (url.indexOf('discord.com') !== -1) return bridgeCall('POST', url, headers, body);
  return fetchCall('POST', url, headers, body);
}

// ---- Bot replies ----

function replyDiscord(token, channelId, text) {
  apiPost(
    DISCORD_API + '/channels/' + channelId + '/messages',
    { 'Authorization': 'Bot ' + token },
    { content: text }
  ).catch(function() {}); // fire-and-forget
}

function replyTelegram(token, chatId, text) {
  apiPost(
    TELEGRAM_API + '/bot' + token + '/sendMessage',
    {},
    { chat_id: chatId, text: text }
  ).catch(function() {}); // fire-and-forget
}

function getStatusText() {
  var pollingStatus = pollTimer ? 'Active' : 'Stopped';
  var lines = [
    'Sync: ' + pollingStatus,
    'Pending: ' + pendingUrls.length,
    'Total received: ' + syncStats.totalReceived,
    'Queued: ' + syncStats.totalQueued,
    'Polls: ' + syncStats.pollCount
  ];
  if (syncStats.lastSyncAt) {
    lines.push('Last sync: ' + syncStats.lastSyncAt.replace('T', ' ').slice(0, 19));
  }
  return lines.join('\n');
}

function handleCommand(cmd) {
  var c = cmd.toLowerCase().trim();
  if (c === '/help' || c === '/start') return HELP_TEXT;
  if (c === '/status') return getStatusText();
  if (c === '/ping') return 'Pong!';
  return null;
}

// ---- URL utilities ----

function cleanUrl(url) {
  return url.replace(/[.,;:!?)>\]]+$/, '').trim();
}

function deduplicateUrls(urls) {
  const seen = new Set();
  return urls.filter(item => {
    const key = normalizeUrl(item.url).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---- Discord ----

async function resolveDmChannel(token, userId) {
  if (discordDmChannels[userId]) return discordDmChannels[userId];
  try {
    const dm = await apiPost(
      DISCORD_API + '/users/@me/channels',
      { 'Authorization': 'Bot ' + token },
      { recipient_id: userId }
    );
    discordDmChannels[userId] = dm.id;
    return dm.id;
  } catch (e) {
    if (e.message && e.message.includes('403')) {
      throw new Error('Can\'t DM user ' + userId + ' — bot and user must share a server, and user must have DMs enabled');
    }
    throw e;
  }
}

function parseUserIds(str) {
  if (!str) return [];
  return str.split(',').map(function(s) { return s.trim(); }).filter(Boolean);
}

async function pollChannel(token, channelId, cursor) {
  const allUrls = [];
  let pages = 0;
  var hadCursor = !!cursor; // track if this is first poll (backlog)

  while (pages < MAX_PAGES) {
    let url = DISCORD_API + '/channels/' + channelId + '/messages?limit=100';
    if (cursor) url += '&after=' + cursor;

    const messages = await apiGet(url, { 'Authorization': 'Bot ' + token });
    if (!Array.isArray(messages) || messages.length === 0) break;

    messages.reverse();
    cursor = messages[messages.length - 1].id;

    for (const msg of messages) {
      // Skip bot's own messages
      if (msg.author && msg.author.id === discordBotId) continue;
      if (!msg.content) continue;

      const found = msg.content.match(URL_REGEX) || [];

      if (found.length > 0) {
        for (const u of found) {
          allUrls.push({
            url: cleanUrl(u),
            source: 'discord',
            author: msg.author ? msg.author.username : 'Unknown',
            timestamp: msg.timestamp
          });
        }
        // Confirm received links (only for new messages, not backlog)
        if (initialized && hadCursor) {
          replyDiscord(token, channelId, 'Got ' + found.length + ' link' + (found.length > 1 ? 's' : '') + '! Queued for sync.');
        }
      } else if (initialized && hadCursor) {
        // No URLs — check for commands or send help
        var cmdReply = handleCommand(msg.content);
        if (cmdReply) {
          replyDiscord(token, channelId, cmdReply);
        } else {
          replyDiscord(token, channelId, 'No links found in that message. Send me video URLs or type /help');
        }
      }
    }

    if (messages.length < 100) break;
    pages++;
  }

  return { urls: allUrls, cursor: cursor };
}

let discordTokenBad = false; // token failed verification — skip all Discord until restart

async function pollDiscord() {
  const token = state.settings.discordBotToken;
  const channelId = (state.settings.discordChannelId || '').trim();
  const userIds = parseUserIds(state.settings.discordUserId);
  if (!token || (!channelId && userIds.length === 0)) return [];
  if (discordTokenBad) return [];

  // Verify token + cache bot user ID (once)
  if (!discordBotId) {
    try {
      const me = await apiGet(DISCORD_API + '/users/@me', { 'Authorization': 'Bot ' + token });
      discordBotId = me.id;
      connectionState.discord.status = 'connected';
      connectionState.discord.botName = me.username;
      connectionState.discord.error = null;
      connectionState.discord.testedAt = new Date().toISOString();
    } catch (e) {
      if (networkDiagnostics.isNetworkError(e.message)) {
        connectionState.discord = { status: 'error', botName: null, detail: null, error: e.message, testedAt: new Date().toISOString() };
        logError('discord', 'Network check failed: ' + (e.message || e));
        return [];
      }
      discordTokenBad = true;
      connectionState.discord = { status: 'error', botName: null, detail: null, error: 'Token invalid or blocked', testedAt: new Date().toISOString() };
      logError('discord', 'Token invalid or blocked: ' + (e.message || e));
      return [];
    }
  }

  const allUrls = [];

  // Channel mode takes priority — poll a single server channel
  if (channelId) {
    if (discordChannelFailed) return [];
    try {
      const result = await pollChannel(token, channelId, discordCursor);
      if (result.cursor) discordCursor = result.cursor;
      connectionState.discord.detail = '#' + channelId;
      return result.urls;
    } catch (e) {
      if (!networkDiagnostics.isNetworkError(e.message)) discordChannelFailed = true;
      connectionState.discord = { status: 'error', botName: connectionState.discord.botName, detail: '#' + channelId, error: e.message, testedAt: new Date().toISOString() };
      logError('discord', 'Channel ' + channelId + ': ' + e.message);
      return [];
    }
  }

  // DM mode — poll each user's DM channel
  for (const uid of userIds) {
    var failCount = discordDmFailCount[uid] || 0;
    if (failCount > 0 && failCount < DM_RETRY_AFTER_POLLS) {
      discordDmFailCount[uid] = failCount + 1;
      continue; // skip until retry threshold
    }
    try {
      const dmChannelId = await resolveDmChannel(token, uid);
      const cursorKey = 'dm_' + uid;
      const userCursor = discordDmCursors[cursorKey] || null;
      const result = await pollChannel(token, dmChannelId, userCursor);
      if (result.cursor) discordDmCursors[cursorKey] = result.cursor;
      allUrls.push.apply(allUrls, result.urls);
      delete discordDmFailCount[uid]; // success — clear retry counter
    } catch (e) {
      discordDmFailCount[uid] = 1; // start retry countdown
      logError('discord', 'DM user ' + uid + ': ' + e.message);
    }
  }

  connectionState.discord.detail = userIds.length + ' DM' + (userIds.length > 1 ? 's' : '');
  return allUrls;
}

// ---- Telegram ----

async function pollTelegram() {
  const token = state.settings.telegramBotToken;
  if (!token) return [];

  let url = TELEGRAM_API + '/bot' + token + '/getUpdates?limit=100';
  if (telegramCursor) url += '&offset=' + (telegramCursor + 1);

  var data;
  try {
    data = await apiGet(url, {});
  } catch (e) {
    connectionState.telegram = { status: 'error', botName: connectionState.telegram.botName, error: e.message, testedAt: new Date().toISOString() };
    logError('telegram', 'Poll failed: ' + e.message);
    return [];
  }

  if (!data.ok || !Array.isArray(data.result)) {
    connectionState.telegram = { status: 'error', botName: connectionState.telegram.botName, error: 'Unexpected response', testedAt: new Date().toISOString() };
    logError('telegram', 'Unexpected API response');
    return [];
  }

  // Mark connected on successful poll
  connectionState.telegram.status = 'connected';
  connectionState.telegram.error = null;
  connectionState.telegram.testedAt = new Date().toISOString();

  if (data.result.length === 0) return [];

  var hadCursor = !!telegramCursor; // capture BEFORE updating — false on first poll means backlog
  telegramCursor = data.result[data.result.length - 1].update_id;

  const urls = [];
  const seen = new Set();

  for (const update of data.result) {
    const msg = update.message || update.channel_post;
    if (!msg) continue;

    const author = (msg.from && msg.from.username) || (msg.chat && msg.chat.title) || 'Unknown';
    const chatId = msg.chat && msg.chat.id;
    const ts = new Date(msg.date * 1000).toISOString();
    let foundCount = 0;

    // Extract from entities first
    if (msg.entities && msg.text) {
      for (const ent of msg.entities) {
        if (ent.type === 'url') {
          const extracted = cleanUrl(msg.text.substr(ent.offset, ent.length));
          if (!seen.has(extracted)) {
            seen.add(extracted);
            urls.push({ url: extracted, source: 'telegram', author: author, timestamp: ts });
            foundCount++;
          }
        }
      }
    }

    // Regex fallback
    if (msg.text) {
      const found = msg.text.match(URL_REGEX) || [];
      for (const u of found) {
        const cleaned = cleanUrl(u);
        if (!seen.has(cleaned)) {
          seen.add(cleaned);
          urls.push({ url: cleaned, source: 'telegram', author: author, timestamp: ts });
          foundCount++;
        }
      }
    }

    // Reply logic (only for new messages, not backlog)
    if (initialized && hadCursor && chatId) {
      if (foundCount > 0) {
        replyTelegram(token, chatId, 'Got ' + foundCount + ' link' + (foundCount > 1 ? 's' : '') + '! Queued for sync.');
      } else if (msg.text) {
        var cmdReply = handleCommand(msg.text);
        if (cmdReply) {
          replyTelegram(token, chatId, cmdReply);
        } else {
          replyTelegram(token, chatId, 'No links found in that message. Send me video URLs or type /help');
        }
      }
    }
  }

  return urls;
}

// ---- Polling orchestrator ----

async function pollAll() {
  if (polling) return;
  polling = true;

  try {
    const allUrls = [];

    if (state.settings.discordBotToken && (state.settings.discordUserId || state.settings.discordChannelId)) {
      try {
        const urls = await pollDiscord();
        allUrls.push.apply(allUrls, urls);
      } catch (_) {
        // pollDiscord handles its own errors and status messages
      }
    }

    if (state.settings.telegramBotToken) {
      try {
        const urls = await pollTelegram();
        allUrls.push.apply(allUrls, urls);
      } catch (_) {
        // pollTelegram handles its own errors; swallow unexpected ones
      }
    }

    syncStats.pollCount++;
    syncStats.lastSyncAt = new Date().toISOString();

    if (allUrls.length === 0) { polling = false; return; }

    const deduped = deduplicateUrls(allUrls);
    const fresh = deduped.filter(function(item) {
      var norm = normalizeUrl(item.url).toLowerCase();
      // Skip if already pending (normalized comparison)
      if (pendingUrls.some(function(p) { return normalizeUrl(p.url).toLowerCase() === norm; })) {
        logUrl(item, 'duplicate');
        syncStats.totalDuplicate++;
        return false;
      }
      // Skip if already in download queue (normalized comparison)
      if (callbacks.isDuplicateUrl && callbacks.isDuplicateUrl(item.url, norm)) {
        logUrl(item, 'duplicate');
        syncStats.totalDuplicate++;
        return false;
      }
      return true;
    });

    if (fresh.length > 0) {
      for (var i = 0; i < fresh.length; i++) logUrl(fresh[i], 'pending');

      // Auto-queue: skip modal, queue directly
      if (callbacks.shouldAutoQueue && callbacks.shouldAutoQueue()) {
        if (callbacks.onAutoQueue) callbacks.onAutoQueue(fresh);
      } else {
        pendingUrls.push.apply(pendingUrls, fresh);
        if (callbacks.onNewUrls) callbacks.onNewUrls(fresh.length, pendingUrls.length);
      }
      saveCursors();
    }
  } catch (e) {
    try { eagle.log.warn('Bot sync poll error: ' + e.message); } catch (_) {}
  }

  if (!initialized) initialized = true;
  polling = false;
}

// ---- Lifecycle ----

function startPolling(intervalMs) {
  stopPolling();
  pollAll(); // initial poll
  pollTimer = setInterval(pollAll, intervalMs || 60000);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  killBridgeChildren(); // kill any in-flight Discord API calls
  discordDmChannels = {};  // clear cache so it re-resolves on next start
  discordDmCursors = {};
  discordDmFailCount = {};
  discordChannelFailed = false;
  discordTokenBad = false;
  discordBotId = null;
  initialized = false;
  // connectionState intentionally NOT reset — keep last-known state visible
}

async function syncNow() {
  await pollAll();
}

// ---- Connection tests ----

async function testDiscord() {
  const token = state.settings.discordBotToken;
  const channelId = (state.settings.discordChannelId || '').trim();
  const userIds = parseUserIds(state.settings.discordUserId);
  if (!token) throw new Error('Bot token required');
  if (!channelId && userIds.length === 0) throw new Error('User ID or Channel ID required');

  try {
    // Verify token works
    const bot = await apiGet(DISCORD_API + '/users/@me', { 'Authorization': 'Bot ' + token });
    discordBotId = bot.id;
    discordTokenBad = false;
    discordChannelFailed = false;
    discordDmFailCount = {};

    if (channelId) {
      const ch = await apiGet(DISCORD_API + '/channels/' + channelId, { 'Authorization': 'Bot ' + token });
      connectionState.discord = { status: 'connected', botName: bot.username || 'Bot', detail: '#' + (ch.name || channelId), error: null, testedAt: new Date().toISOString() };
      return { botName: bot.username || 'Bot', mode: 'channel', channelName: ch.name || channelId };
    }

    // DM mode — resolve first user's DM to verify
    discordDmChannels = {}; // force re-resolve
    await resolveDmChannel(token, userIds[0]);
    connectionState.discord = { status: 'connected', botName: bot.username || 'Bot', detail: userIds.length + ' DM' + (userIds.length > 1 ? 's' : ''), error: null, testedAt: new Date().toISOString() };
    return { botName: bot.username || 'Bot', mode: 'dm', userCount: userIds.length };
  } catch (e) {
    connectionState.discord = { status: 'error', botName: null, detail: null, error: e.message, testedAt: new Date().toISOString() };
    logError('discord', 'Test failed: ' + e.message);
    throw e;
  }
}

async function testTelegram() {
  const token = state.settings.telegramBotToken;
  if (!token) throw new Error('Bot token required');

  try {
    const data = await apiGet(TELEGRAM_API + '/bot' + token + '/getMe', {});
    if (!data.ok) throw new Error('Invalid token');
    connectionState.telegram = { status: 'connected', botName: '@' + (data.result.username || 'unknown'), error: null, testedAt: new Date().toISOString() };
    return { botUsername: data.result.username || 'unknown' };
  } catch (e) {
    connectionState.telegram = { status: 'error', botName: null, error: e.message, testedAt: new Date().toISOString() };
    logError('telegram', 'Test failed: ' + e.message);
    throw e;
  }
}

// ---- Cursor persistence ----

function loadCursors() {
  discordCursor = state.settings.botSyncLastDiscordId || null;
  telegramCursor = state.settings.botSyncLastTelegramId || null;
  discordDmCursors = state.settings.botSyncDmCursors || {};
}

function saveCursors() {
  state.settings.botSyncLastDiscordId = discordCursor;
  state.settings.botSyncLastTelegramId = telegramCursor;
  state.settings.botSyncDmCursors = discordDmCursors;
  // Actual file write happens via saveSettings() in script.js
}

// ---- Pending URL management ----

function getPendingUrls() { return pendingUrls.slice(); }
function clearPending() { pendingUrls.length = 0; }
function getPendingCount() { return pendingUrls.length; }
function isPolling() { return !!pollTimer; }

// ---- Sync log ----

function logUrl(item, status) {
  syncLog.unshift({
    url: item.url,
    source: item.source,
    author: item.author || 'Unknown',
    timestamp: item.timestamp,
    receivedAt: new Date().toISOString(),
    status: status // 'pending', 'queued', 'dismissed', 'duplicate'
  });
  if (syncLog.length > MAX_LOG_ENTRIES) syncLog.length = MAX_LOG_ENTRIES;
  syncStats.totalReceived++;
  if (item.source === 'discord') syncStats.discord++;
  if (item.source === 'telegram') syncStats.telegram++;
}

function markLogEntries(urls, status) {
  var urlSet = {};
  for (var i = 0; i < urls.length; i++) urlSet[urls[i].url || urls[i]] = true;
  for (var j = 0; j < syncLog.length; j++) {
    if (syncLog[j].status === 'pending' && urlSet[syncLog[j].url]) {
      syncLog[j].status = status;
      if (status === 'queued') syncStats.totalQueued++;
      else if (status === 'dismissed') syncStats.totalDismissed++;
    }
  }
}

function getSyncLog() { return syncLog.slice(); }
function getSyncStats() { return Object.assign({}, syncStats); }

function clearSyncLog() {
  syncLog.length = 0;
  syncStats = { totalReceived: 0, totalQueued: 0, totalDismissed: 0, totalDuplicate: 0, discord: 0, telegram: 0, lastSyncAt: null, pollCount: 0 };
}

function loadSyncLog(data) {
  if (data && Array.isArray(data.log)) syncLog = data.log;
  if (data && data.stats) syncStats = Object.assign(syncStats, data.stats);
  if (data && Array.isArray(data.pending)) { pendingUrls.length = 0; pendingUrls.push.apply(pendingUrls, data.pending); }
}

function getSyncLogData() {
  return { log: syncLog, stats: syncStats, pending: pendingUrls };
}

// ---- Connection state + error log accessors ----

function getConnectionState() { return JSON.parse(JSON.stringify(connectionState)); }
function getErrorLog() { return errorLog.slice(); }
function clearErrorLog() { errorLog.length = 0; }

module.exports = {
  init, startPolling, stopPolling, syncNow, killBridgeChildren,
  testDiscord, testTelegram,
  loadCursors, saveCursors,
  getPendingUrls, clearPending, getPendingCount, isPolling,
  logUrl, markLogEntries, getSyncLog, getSyncStats, clearSyncLog,
  loadSyncLog, getSyncLogData,
  getConnectionState, getErrorLog, clearErrorLog,
  normalizeUrl, extractYoutubeId
};
