const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'utm_id',
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'igshid',
  'mc_cid',
  'mc_eid',
  'ref',
  'ref_src',
  'feature',
  'si',
  'list',
  'index',
  'pp',
  'source',
  'from',
  'hot'
]);

function cleanHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
}

function cleanPath(pathname) {
  const value = pathname || '/';
  if (value === '/') return value;
  return value.replace(/\/+$/, '') || '/';
}

function getYouTubeVideoId(url, host) {
  let videoId = url.searchParams.get('v');
  if (!videoId && host === 'youtu.be') videoId = url.pathname.slice(1).split(/[/?]/)[0];
  if (!videoId && url.pathname.startsWith('/shorts/')) videoId = url.pathname.split('/')[2];
  if (!videoId && url.pathname.startsWith('/embed/')) videoId = url.pathname.split('/')[2];
  if (!videoId && url.pathname.startsWith('/live/')) videoId = url.pathname.split('/')[2];
  return videoId && videoId.length === 11 ? videoId : null;
}

function shouldDropParam(key) {
  const lower = String(key || '').toLowerCase();
  return lower.startsWith('utm_') || TRACKING_PARAMS.has(lower);
}

function buildSortedSearch(searchParams) {
  const pairs = [];
  searchParams.forEach((value, key) => {
    if (!shouldDropParam(key)) pairs.push([key, value]);
  });
  pairs.sort((a, b) => {
    const keyCompare = String(a[0]).localeCompare(String(b[0]));
    return keyCompare || String(a[1]).localeCompare(String(b[1]));
  });
  return pairs.length ? '?' + new URLSearchParams(pairs).toString() : '';
}

function normalizeHistoryUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl || '').trim());
    const host = cleanHost(url.hostname);
    const youtubeId = getYouTubeVideoId(url, host);
    if (youtubeId) return 'youtube:' + youtubeId;

    const path = cleanPath(url.pathname);
    const search = buildSortedSearch(url.searchParams);
    return url.protocol.toLowerCase() + '//' + host + path + search;
  } catch {
    return String(rawUrl || '').toLowerCase().trim();
  }
}

function isSameHistoryUrl(left, right) {
  const a = normalizeHistoryUrl(left);
  const b = normalizeHistoryUrl(right);
  return !!a && !!b && a === b;
}

function isSuccessful(item) {
  return !!item && item.failed !== true;
}

function parseTime(value) {
  const ms = Date.parse(value || '');
  return Number.isFinite(ms) ? ms : 0;
}

function earliestDate(values) {
  const sorted = values.filter(Boolean).sort((a, b) => parseTime(a) - parseTime(b));
  return sorted[0] || null;
}

function latestDate(values) {
  const sorted = values.filter(Boolean).sort((a, b) => parseTime(b) - parseTime(a));
  return sorted[0] || null;
}

function countAttempts(item) {
  const attempts = Number(item && item.attemptCount);
  if (Number.isFinite(attempts) && attempts > 0) return attempts;
  const duplicates = Number(item && item.duplicateCount);
  if (Number.isFinite(duplicates) && duplicates >= 0) return duplicates + 1;
  return 1;
}

function countFailedAttempts(item) {
  const failed = Number(item && item.failedAttemptCount);
  if (Number.isFinite(failed) && failed > 0) return failed;
  return item && item.failed === true ? 1 : 0;
}

function pickThumbnail(primary, secondary, field) {
  return primary[field] || secondary[field] || null;
}

function mergeHistoryItems(primary, secondary) {
  const newer = primary || {};
  const older = secondary || {};
  const newerSuccessful = isSuccessful(newer);
  const olderSuccessful = isSuccessful(older);
  const contentSource = !newerSuccessful && olderSuccessful ? older : newer;
  const fallbackSource = contentSource === newer ? older : newer;
  const merged = Object.assign({}, fallbackSource, contentSource);

  const firstAttemptAt = earliestDate([
    newer.firstAttemptAt,
    older.firstAttemptAt,
    newer.date,
    older.date
  ]);
  const lastAttemptAt = latestDate([
    newer.lastAttemptAt,
    older.lastAttemptAt,
    newer.date,
    older.date
  ]);
  const attemptCount = countAttempts(newer) + countAttempts(older);
  const failedAttemptCount = countFailedAttempts(newer) + countFailedAttempts(older);

  merged.attemptCount = attemptCount;
  merged.duplicateCount = Math.max(0, attemptCount - 1);
  merged.firstAttemptAt = firstAttemptAt;
  merged.lastAttemptAt = lastAttemptAt;
  merged.lastDuplicateAt = lastAttemptAt;
  merged.failedAttemptCount = failedAttemptCount;
  merged.normalizedUrl = normalizeHistoryUrl(merged.url || newer.url || older.url);

  const lastFailed = [newer, older]
    .filter((item) => item && item.failed === true)
    .sort((a, b) => parseTime(b.date) - parseTime(a.date))[0];
  if (lastFailed) {
    merged.lastFailedAt = lastFailed.date || merged.lastFailedAt || null;
    merged.lastError = lastFailed.error || merged.lastError || null;
    merged.lastFixSuggestion = lastFailed.fixSuggestion || merged.lastFixSuggestion || null;
  }

  merged.thumbnailCachePath = pickThumbnail(contentSource, fallbackSource, 'thumbnailCachePath');
  merged.thumbnailRemoteUrl = pickThumbnail(contentSource, fallbackSource, 'thumbnailRemoteUrl');
  merged.thumbnail = pickThumbnail(contentSource, fallbackSource, 'thumbnail');

  return merged;
}

function dedupeHistoryItems(items) {
  const output = [];
  const byUrl = new Map();
  let removed = 0;
  let normalizedChanged = false;

  (Array.isArray(items) ? items : []).forEach((item) => {
    const key = normalizeHistoryUrl(item && item.url);
    if (!key) {
      output.push(item);
      return;
    }

    const existingIndex = byUrl.get(key);
    if (existingIndex == null) {
      if (item.normalizedUrl !== key) {
        item.normalizedUrl = key;
        normalizedChanged = true;
      }
      byUrl.set(key, output.length);
      output.push(item);
      return;
    }

    output[existingIndex] = mergeHistoryItems(output[existingIndex], item);
    removed += 1;
  });

  return {
    items: output,
    removed,
    changed: removed > 0 || normalizedChanged
  };
}

module.exports = {
  dedupeHistoryItems,
  isSameHistoryUrl,
  mergeHistoryItems,
  normalizeHistoryUrl
};
