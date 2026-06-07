// Self-learning site profiles — tracks which download method works per domain.
// After enough consistent outcomes, future downloads skip known-bad methods.
// Profiles decay over time and periodically revalidate to stay current.

const fs = require('fs');
const path = require('path');
const persistence = require('./persistence');

const PROFILES_PATH = path.join(__dirname, '..', 'site-profiles.json');
const SCHEMA_VERSION = 2;
const MIN_SAMPLES = 3;
const MIN_SUCCESS_RATE = 0.7;
const DECAY_INTERVAL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const REVALIDATION_INTERVAL = 10; // every 10th download, run full chain
const SAVE_DEBOUNCE_MS = 5000;
const DEFAULT_RECOMMENDATIONS = {
  '24av.net': 'headless',
  'bigtitstokyo.com': 'headless',
  'faperoni.com': 'ytdlp-impersonate',
  'jable.tv': 'page-scrape',
  'javxx.com': 'headless',
  'missav.ws': 'headless',
  'm.proporn.com': 'page-scrape',
  'nl.faperoni.com': 'ytdlp-impersonate',
  'pmvhaven.com': 'page-scrape',
  'pornlib.com': 'page-scrape',
  'proporn.com': 'page-scrape'
};

const PINNED_RECOMMENDATIONS = {
  'faperoni.com': 'ytdlp-impersonate',
  'nl.faperoni.com': 'ytdlp-impersonate'
};

let profiles = {};
let saveTimer = null;

// ---- Internals ----

function extractDomain(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); }
  catch { return ''; }
}

function computeBest(profile) {
  if (!profile || !profile.stats) return null;
  let best = null;
  let bestScore = 0;
  for (const [method, stat] of Object.entries(profile.stats)) {
    if (stat.s < MIN_SAMPLES) continue;
    const total = stat.s + stat.f;
    const rate = stat.s / total;
    if (rate < MIN_SUCCESS_RATE) continue;
    const score = stat.s * rate;
    if (score > bestScore) {
      bestScore = score;
      best = method;
    }
  }
  return best;
}

function applyDecay(profile) {
  const now = Date.now();
  if ((now - (profile.decayAt || 0)) < DECAY_INTERVAL_MS) return false;
  let newTotal = 0;
  for (const stat of Object.values(profile.stats || {})) {
    stat.s = Math.floor(stat.s / 2);
    stat.f = Math.floor(stat.f / 2);
    newTotal += stat.s + stat.f;
  }
  profile.total = newTotal;
  profile.decayAt = now;
  profile.best = computeBest(profile);
  return true;
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; writeFile(); }, SAVE_DEBOUNCE_MS);
}

function writeFile() {
  try {
    persistence.atomicWriteJson(PROFILES_PATH, { v: SCHEMA_VERSION, profiles });
  } catch (e) {
    try { eagle.log.warn('Site profiles save failed: ' + e.message); } catch {}
  }
}

// ---- Public API ----

function load() {
  try {
    if (!fs.existsSync(PROFILES_PATH)) { profiles = {}; return; }
    const read = persistence.readJsonFile(PROFILES_PATH, null);
    const data = read.value || null;
    if (read.error) {
      try { eagle.log.warn('Site profiles were corrupt; backed up and reset: ' + read.error.message); } catch {}
    }
    profiles = data && data.profiles && typeof data.profiles === 'object' ? data.profiles : {};
  } catch {
    profiles = {};
  }
}

function save() { scheduleSave(); }

function forceSave() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (Object.keys(profiles).length > 0) writeFile();
}

function getRecommendation(url) {
  const domain = extractDomain(url);
  if (!domain) return null;
  if (PINNED_RECOMMENDATIONS[domain]) {
    const method = PINNED_RECOMMENDATIONS[domain];
    const seeded = ensureProfile(domain);
    seeded.defaultSeeded = true;
    seeded.pinnedRecommendation = method;
    seeded.stats[method] = seeded.stats[method] || { s: MIN_SAMPLES, f: 0 };
    if (seeded.stats[method].s < MIN_SAMPLES) seeded.stats[method].s = MIN_SAMPLES;
    seeded.best = method;
    seeded.total = Math.max(
      MIN_SAMPLES,
      Object.values(seeded.stats).reduce((sum, stat) => sum + stat.s + stat.f, 0)
    );
    scheduleSave();
    return method;
  }
  if (DEFAULT_RECOMMENDATIONS[domain] && !profiles[domain]) {
    const method = DEFAULT_RECOMMENDATIONS[domain];
    const seeded = ensureProfile(domain);
    seeded.defaultSeeded = true;
    seeded.stats[method] = seeded.stats[method] || { s: MIN_SAMPLES, f: 0 };
    seeded.best = method;
    seeded.total = MIN_SAMPLES;
    scheduleSave();
  }
  const p = profiles[domain];
  if (!p) return null;

  // Apply time decay if overdue
  applyDecay(p);

  // Periodic revalidation: every Nth download, run full chain
  if (p.total > 0 && p.total % REVALIDATION_INTERVAL === 0) return null;

  return p.best || null;
}

function recordOutcome(url, method, success, meta) {
  const domain = extractDomain(url);
  if (!domain || !method) return;

  const p = ensureProfile(domain);

  if (!p.stats[method]) p.stats[method] = { s: 0, f: 0 };
  if (success) {
    p.stats[method].s++;
    p.lastOk = Date.now();
  } else {
    p.stats[method].f++;
  }

  if (meta && meta.cookies && success) {
    p.cookieSuccesses = (p.cookieSuccesses || 0) + 1;
    p.cookies = true;
  }

  // Recompute total and best
  let total = 0;
  for (const stat of Object.values(p.stats)) total += stat.s + stat.f;
  p.total = total;
  p.best = computeBest(p);

  scheduleSave();
}

function ensureProfile(domain) {
  if (!profiles[domain]) {
    profiles[domain] = { best: null, stats: {}, cookies: false, lastOk: 0, total: 0, decayAt: Date.now() };
  }
  if (!profiles[domain].stats) profiles[domain].stats = {};
  return profiles[domain];
}

function bumpCounter(target, key) {
  if (!key) return;
  target[key] = (target[key] || 0) + 1;
}

function recordResolution(url, resolution) {
  const domain = extractDomain(url);
  if (!domain || !resolution) return;
  const p = ensureProfile(domain);
  const resolver = p.resolver || {
    total: 0,
    routes: {},
    types: {},
    avgMs: 0,
    lastAt: 0,
    last: null
  };
  const elapsedMs = Number(resolution.elapsedMs || 0);
  resolver.total += 1;
  resolver.lastAt = Date.now();
  resolver.avgMs = resolver.total <= 1
    ? elapsedMs
    : Math.round(((resolver.avgMs || 0) * (resolver.total - 1) + elapsedMs) / resolver.total);
  bumpCounter(resolver.routes, resolution.route);
  bumpCounter(resolver.types, resolution.type);
  resolver.last = {
    route: resolution.route || null,
    type: resolution.type || null,
    confidence: resolution.confidence == null ? null : resolution.confidence,
    source: resolution.source || null,
    reason: resolution.reason || null,
    elapsedMs
  };
  p.resolver = resolver;
  scheduleSave();
}

function getDomainProfile(url) {
  const domain = extractDomain(url);
  return domain ? (profiles[domain] || null) : null;
}

function needsCookies(url) {
  const domain = extractDomain(url);
  if (!domain) return false;
  const p = profiles[domain];
  return !!(p && p.cookies && (p.cookieSuccesses || 0) >= 2);
}

function getAllProfiles() {
  return Object.assign({}, profiles);
}

function reset() {
  profiles = {};
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  try { fs.unlinkSync(PROFILES_PATH); } catch {}
}

module.exports = { load, save, forceSave, getRecommendation, recordOutcome, recordResolution, getDomainProfile, needsCookies, getAllProfiles, reset };
