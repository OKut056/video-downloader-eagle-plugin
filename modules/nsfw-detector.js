// NSFW thumbnail detection using NSFWJS (TensorFlow.js)
// Downloads runtime + model on first use (~4MB), then runs fully offline
// ~50-100ms per thumbnail, non-blocking, results cached

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('url');
const contentFilter = require('./content-filter');

const VENDOR_DIR = path.join(__dirname, '..', 'vendor');

// nsfwjs v4 browser bundle includes tfjs — no separate tf.min.js needed
const NSFWJS_URL = 'https://cdn.jsdelivr.net/npm/nsfwjs@4.2.1/dist/browser/nsfwjs.min.js';
const MODEL_URL = 'https://cdn.jsdelivr.net/npm/nsfwjs@4.2.1/dist/models/mobilenet_v2/model.min.js';
const SHARD_URL = 'https://cdn.jsdelivr.net/npm/nsfwjs@4.2.1/dist/models/mobilenet_v2/group1-shard1of1.min.js';

const CLASSES = ['Drawing', 'Hentai', 'Neutral', 'Porn', 'Sexy'];

let model = null;
let loading = false;
let ready = false;
let initError = null;
const cache = new Map();
let callbacks = {};

function init(cb) { callbacks = cb || {}; }
function isReady() { return ready; }
function isLoading() { return loading; }
function getError() { return initError; }

// ── Download helper ──

function downloadToFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    const proto = url.startsWith('https') ? https : http;
    proto.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 30000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        try { fs.unlinkSync(destPath); } catch {}
        downloadToFile(res.headers.location, destPath).then(resolve).catch(reject);
        return;
      }
      if (res.statusCode !== 200) {
        file.close();
        try { fs.unlinkSync(destPath); } catch {}
        reject(new Error('HTTP ' + res.statusCode));
        return;
      }
      res.pipe(file);
      file.on('finish', () => { file.close(resolve); });
    }).on('error', (err) => {
      file.close();
      try { fs.unlinkSync(destPath); } catch {}
      reject(err);
    }).on('timeout', function() { this.destroy(); reject(new Error('Download timeout')); });
  });
}

// ── File management ──

async function ensureFiles() {
  if (!fs.existsSync(VENDOR_DIR)) fs.mkdirSync(VENDOR_DIR, { recursive: true });

  const nsfwjsPath = path.join(VENDOR_DIR, 'nsfwjs.min.js');
  if (!fs.existsSync(nsfwjsPath)) {
    await downloadToFile(NSFWJS_URL, nsfwjsPath);
  }

  const modelPath = path.join(VENDOR_DIR, 'nsfw-model.min.js');
  if (!fs.existsSync(modelPath)) {
    await downloadToFile(MODEL_URL, modelPath);
  }

  const shardPath = path.join(VENDOR_DIR, 'nsfw-shard.min.js');
  if (!fs.existsSync(shardPath)) {
    await downloadToFile(SHARD_URL, shardPath);
  }
}

// ── Script injection ──

function injectScript(filePath) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'file:///' + filePath.replace(/\\/g, '/');
    script.onload = resolve;
    script.onerror = () => reject(new Error('Script load failed: ' + path.basename(filePath)));
    document.head.appendChild(script);
  });
}

async function loadScripts() {
  if (window.nsfwjs) return;
  // nsfwjs browser bundle includes tfjs — load it first, then model files
  await injectScript(path.join(VENDOR_DIR, 'nsfwjs.min.js'));
  await injectScript(path.join(VENDOR_DIR, 'nsfw-model.min.js'));
  await injectScript(path.join(VENDOR_DIR, 'nsfw-shard.min.js'));
}

// ── Model loading ──

async function loadModel() {
  // nsfwjs v4 bundles model weights — just call load() with no URL
  model = await window.nsfwjs.load();
}

// ── Public API ──

async function load() {
  if (ready || loading) return ready;
  loading = true;
  initError = null;

  try {
    if (callbacks.onStatus) callbacks.onStatus('Downloading content filter...');
    await ensureFiles();

    if (callbacks.onStatus) callbacks.onStatus('Loading content filter...');
    await loadScripts();

    if (callbacks.onStatus) callbacks.onStatus('Initializing content filter...');
    await loadModel();

    ready = true;
    if (callbacks.onStatus) callbacks.onStatus(null);
    if (callbacks.onReady) callbacks.onReady();
  } catch (err) {
    initError = err.message || 'Failed to load content filter';
    if (callbacks.onStatus) callbacks.onStatus(null);
    if (callbacks.onError) callbacks.onError(initError);
  }

  loading = false;
  return ready;
}

function isHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || ''));
}

function getLocalImagePath(value) {
  const source = String(value || '');
  if (!source) return null;
  if (/^file:\/\//i.test(source)) {
    try { return fileURLToPath(source); } catch { return null; }
  }
  if (path.isAbsolute(source)) return source;
  return null;
}

function toImageSrc(source) {
  const value = String(source || '');
  const localPath = getLocalImagePath(value);
  if (localPath) return pathToFileURL(localPath).href;
  return value;
}

function mimeFromPath(filePath, fallback) {
  const ext = String(path.extname(filePath || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return fallback || 'image/jpeg';
}

function loadImageFromBuffer(buffer, mimeType) {
  return new Promise((resolve, reject) => {
    const blob = new Blob([buffer], { type: mimeType || 'image/jpeg' });
    const blobUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(blobUrl); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(blobUrl); reject(new Error('Image decode failed')); };
    img.src = blobUrl;
  });
}

function loadImageViaNode(url) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    proto.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 10000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        loadImageViaNode(res.headers.location).then(resolve).catch(reject);
        res.resume();
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('Image HTTP ' + res.statusCode));
        return;
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const contentType = String(res.headers['content-type'] || '').split(';')[0];
        loadImageFromBuffer(Buffer.concat(chunks), contentType).then(resolve).catch(reject);
      });
      res.on('error', reject);
    }).on('error', reject).on('timeout', function() { this.destroy(); reject(new Error('Image timeout')); });
  });
}

// Load an image from URL or local thumbnail cache path.
function loadImage(source) {
  return new Promise((resolve, reject) => {
    const localPath = getLocalImagePath(source);
    const img = new Image();
    if (isHttpUrl(source)) img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => {
      if (localPath) {
        fs.readFile(localPath, (err, buffer) => {
          if (err) {
            reject(err);
            return;
          }
          loadImageFromBuffer(buffer, mimeFromPath(localPath)).then(resolve).catch(reject);
        });
        return;
      }

      // CORS fallback: fetch image buffer via Node.js, create blob URL
      if (isHttpUrl(source)) {
        loadImageViaNode(source).then(resolve).catch(reject);
        return;
      }

      reject(new Error('Unsupported image source'));
    };
    img.src = toImageSrc(source);
  });
}

async function classify(imageUrl) {
  if (!ready || !imageUrl) return null;
  if (cache.has(imageUrl)) return cache.get(imageUrl);

  try {
    const img = await loadImage(imageUrl);
    const predictions = await model.classify(img, 5);
    const scores = {};
    predictions.forEach(p => { scores[p.className.toLowerCase()] = p.probability; });
    const decision = contentFilter.classifyScores(scores);
    const result = {
      nsfw: decision.nsfw,
      scores,
      reason: decision.reason,
      confidence: decision.confidence
    };
    cache.set(imageUrl, result);
    return result;
  } catch {
    return null;
  }
}

function clearCache() { cache.clear(); }

module.exports = { init, load, classify, isReady, isLoading, getError, clearCache };
