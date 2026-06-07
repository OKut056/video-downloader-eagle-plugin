// Source Health Monitor — checks if downloaded video URLs are still available
// Also provides Wayback Machine (Archive.org) availability checking

const https = require('https');
const http = require('http');
const state = require('./state');

const DELAY_BETWEEN_CHECKS_MS = 3000;
const CHECK_TIMEOUT_MS = 15000;

let callbacks = {};
let running = false;

function init(cb) {
  callbacks = cb;
}

function checkUrl(url) {
  return new Promise((resolve) => {
    try {
      const urlObj = new URL(url);
      const protocol = urlObj.protocol === 'https:' ? https : http;
      const req = protocol.request({
        method: 'HEAD',
        hostname: urlObj.hostname,
        port: urlObj.port || undefined,
        path: urlObj.pathname + urlObj.search,
        timeout: CHECK_TIMEOUT_MS,
        headers: { 'User-Agent': state.USER_AGENT }
      }, (res) => {
        const code = res.statusCode;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          const loc = res.headers.location;
          const redirect = loc.startsWith('http') ? loc : new URL(loc, url).toString();
          checkUrl(redirect).then(resolve);
          return;
        }
        if (code >= 200 && code < 400) resolve('alive');
        else if (code === 403) resolve('restricted');
        else if (code === 404 || code === 410) resolve('dead');
        else if (code === 405) { checkUrlGet(url).then(resolve); return; }
        else resolve('unknown');
      });
      req.on('timeout', () => { req.destroy(); resolve('unknown'); });
      req.on('error', () => resolve('unknown'));
      req.end();
    } catch { resolve('unknown'); }
  });
}

function checkUrlGet(url) {
  return new Promise((resolve) => {
    try {
      const urlObj = new URL(url);
      const protocol = urlObj.protocol === 'https:' ? https : http;
      const req = protocol.get({
        hostname: urlObj.hostname,
        port: urlObj.port || undefined,
        path: urlObj.pathname + urlObj.search,
        timeout: CHECK_TIMEOUT_MS,
        headers: { 'User-Agent': state.USER_AGENT, 'Range': 'bytes=0-0' }
      }, (res) => {
        res.resume();
        const code = res.statusCode;
        if (code >= 200 && code < 400) resolve('alive');
        else if (code === 403) resolve('restricted');
        else if (code === 404 || code === 410) resolve('dead');
        else resolve('unknown');
      });
      req.on('timeout', () => { req.destroy(); resolve('unknown'); });
      req.on('error', () => resolve('unknown'));
    } catch { resolve('unknown'); }
  });
}

function checkWayback(url) {
  return new Promise((resolve) => {
    const apiUrl = 'https://archive.org/wayback/available?url=' + encodeURIComponent(url);
    const urlObj = new URL(apiUrl);
    const req = https.get({
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      timeout: CHECK_TIMEOUT_MS,
      headers: { 'User-Agent': state.USER_AGENT }
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const snap = JSON.parse(body)?.archived_snapshots?.closest;
          if (snap && snap.available && snap.url) {
            resolve({ available: true, url: snap.url });
          } else {
            resolve({ available: false, url: null });
          }
        } catch { resolve({ available: false, url: null }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ available: false, url: null }); });
    req.on('error', () => resolve({ available: false, url: null }));
  });
}

async function checkBatch(items) {
  if (running) return;
  running = true;

  const total = items.length;
  let checked = 0;

  for (const item of items) {
    if (!running) break;

    try {
      const status = await checkUrl(item.url);
      item.sourceStatus = status;
      item.sourceCheckedAt = new Date().toISOString();

      // Auto-check Wayback for dead sources
      if (status === 'dead') {
        try {
          const wb = await checkWayback(item.url);
          item.archiveAvailable = wb.available;
          item.archiveUrl = wb.url || null;
          item.archiveCheckedAt = new Date().toISOString();
        } catch {
          item.archiveAvailable = false;
          item.archiveUrl = null;
          item.archiveCheckedAt = new Date().toISOString();
        }
      }

      if (callbacks.onItemChecked) callbacks.onItemChecked(item);
    } catch {
      item.sourceStatus = 'unknown';
      item.sourceCheckedAt = new Date().toISOString();
    }

    checked++;
    if (callbacks.onProgress) callbacks.onProgress(checked, total);

    if (running) await new Promise(r => setTimeout(r, DELAY_BETWEEN_CHECKS_MS));
  }

  running = false;
  if (callbacks.onBatchComplete) callbacks.onBatchComplete();
}

function startCheck(historyItems, maxAgeMs) {
  if (running) return 0;
  const cutoff = Date.now() - maxAgeMs;
  const needsCheck = historyItems.filter(item =>
    !item.failed &&
    item.url &&
    (!item.sourceCheckedAt || new Date(item.sourceCheckedAt).getTime() < cutoff)
  );
  if (needsCheck.length === 0) return 0;
  checkBatch(needsCheck);
  return needsCheck.length;
}

function stop() { running = false; }
function isRunning() { return running; }

module.exports = { init, checkUrl, checkWayback, startCheck, stop, isRunning };
