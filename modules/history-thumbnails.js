const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('url');

const MIN_THUMB_BYTES = 512;
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

function isRemoteUrl(value) {
  return /^https?:\/\//i.test(String(value || ''));
}

function normalizeLocalPath(value) {
  const source = String(value || '').trim();
  if (!source || isRemoteUrl(source)) return null;
  if (/^file:\/\//i.test(source)) {
    try { return fileURLToPath(source); } catch { return null; }
  }
  if (path.isAbsolute(source) || /^[A-Za-z]:[\\/]/.test(source)) return source;
  return null;
}

function isUsableThumbnailFile(filePath) {
  try {
    return !!filePath && fs.existsSync(filePath) && fs.statSync(filePath).size > MIN_THUMB_BYTES;
  } catch {
    return false;
  }
}

function ensureThumbDir(cacheDir) {
  try {
    if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

function hash(value) {
  return crypto.createHash('md5').update(String(value || '')).digest('hex');
}

function imageExtFromSource(value, fallback) {
  const raw = String(value || '').toLowerCase();
  if (IMAGE_EXTS.has(raw)) return raw === '.jpeg' ? '.jpg' : raw;
  const source = raw.split(/[?#]/)[0];
  const ext = path.extname(source).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return ext === '.jpeg' ? '.jpg' : ext;
  return fallback || '.jpg';
}

function cacheFileName(cacheKey, ext) {
  return 'hist_' + hash(cacheKey) + imageExtFromSource(ext || '', '.jpg');
}

function getRemoteCacheDestination(cacheDir, remoteUrl) {
  return path.join(cacheDir, cacheFileName(remoteUrl, imageExtFromSource(remoteUrl, '.jpg')));
}

function legacyProxyCacheName(remoteUrl) {
  const thumbUrl = String(remoteUrl || '');
  const ext = (thumbUrl.match(/\.(jpe?g|png|webp|gif)/i) || [, 'jpg'])[1];
  let urlHash = 0;
  for (let i = 0; i < thumbUrl.length; i += 1) {
    urlHash = (Math.imul(31, urlHash) + thumbUrl.charCodeAt(i)) | 0;
  }
  return 'thumb_' + Math.abs(urlHash).toString(36) + '.' + ext;
}

function getRemoteCacheCandidates(cacheDir, remoteUrl) {
  if (!remoteUrl) return [];
  const ext = imageExtFromSource(remoteUrl, '.jpg');
  return [
    getRemoteCacheDestination(cacheDir, remoteUrl),
    path.join(cacheDir, hash(remoteUrl) + '.jpg'),
    path.join(cacheDir, hash(remoteUrl) + ext),
    path.join(cacheDir, legacyProxyCacheName(remoteUrl))
  ];
}

function findCachedRemoteThumbnail(cacheDir, remoteUrl) {
  const candidates = getRemoteCacheCandidates(cacheDir, remoteUrl);
  return candidates.find(isUsableThumbnailFile) || null;
}

function copyLocalThumbnailToCache(cacheDir, source, cacheKey) {
  const sourcePath = normalizeLocalPath(source);
  if (!isUsableThumbnailFile(sourcePath)) return null;
  if (!ensureThumbDir(cacheDir)) return null;

  const sourceDir = path.resolve(path.dirname(sourcePath)).toLowerCase();
  const targetDir = path.resolve(cacheDir).toLowerCase();
  if (sourceDir === targetDir) return sourcePath;

  const ext = imageExtFromSource(sourcePath, '.jpg');
  const dest = path.join(cacheDir, cacheFileName(cacheKey || sourcePath, ext));
  if (isUsableThumbnailFile(dest)) return dest;

  try {
    fs.copyFileSync(sourcePath, dest);
    return isUsableThumbnailFile(dest) ? dest : null;
  } catch {
    try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch {}
    return null;
  }
}

function firstRemote(values) {
  return values.find(isRemoteUrl) || null;
}

function firstUsableLocal(values) {
  for (const value of values) {
    const localPath = normalizeLocalPath(value);
    if (isUsableThumbnailFile(localPath)) return localPath;
  }
  return null;
}

function buildHistoryThumbnailFields(item, cacheDir) {
  const remoteUrl = firstRemote([
    item.thumbnailRemoteUrl,
    item.thumbnailUrl,
    item.rawThumbnailUrl,
    item.thumbnailPreview,
    item.thumbnail
  ]);

  const localSource = firstUsableLocal([
    item.thumbnailCachePath,
    item.thumbnailPreview,
    item.thumbnail
  ]);

  const cacheKey = item.url || item.eagleItemId || item.id || remoteUrl || localSource;
  const cachePath = localSource
    ? copyLocalThumbnailToCache(cacheDir, localSource, cacheKey)
    : (remoteUrl ? findCachedRemoteThumbnail(cacheDir, remoteUrl) : null);

  return {
    thumbnail: remoteUrl || null,
    thumbnailRemoteUrl: remoteUrl || null,
    thumbnailCachePath: cachePath || null
  };
}

function normalizeHistoryItemThumbnail(item, cacheDir) {
  const before = {
    thumbnail: item.thumbnail || null,
    thumbnailRemoteUrl: item.thumbnailRemoteUrl || null,
    thumbnailCachePath: item.thumbnailCachePath || null
  };
  const next = buildHistoryThumbnailFields(item, cacheDir);
  item.thumbnail = next.thumbnail;
  item.thumbnailRemoteUrl = next.thumbnailRemoteUrl;
  item.thumbnailCachePath = next.thumbnailCachePath;
  return before.thumbnail !== item.thumbnail ||
    before.thumbnailRemoteUrl !== item.thumbnailRemoteUrl ||
    before.thumbnailCachePath !== item.thumbnailCachePath;
}

function resolveHistoryThumbnail(item, cacheDir) {
  const localPath = firstUsableLocal([
    item.thumbnailCachePath,
    item.thumbnail
  ]);
  if (localPath) return { localPath, source: 'local' };

  const remoteUrl = firstRemote([item.thumbnailRemoteUrl, item.thumbnail]);
  if (remoteUrl) {
    const cached = findCachedRemoteThumbnail(cacheDir, remoteUrl);
    if (cached) return { localPath: cached, remoteUrl, source: 'remote-cache' };
    return { remoteUrl, source: 'remote' };
  }

  return null;
}

function findEagleSidecarThumbnail(filePath) {
  const videoPath = normalizeLocalPath(filePath);
  if (!videoPath) return null;
  const dir = path.dirname(videoPath);
  const base = path.basename(videoPath, path.extname(videoPath));

  const exactCandidates = Array.from(IMAGE_EXTS).map(ext => path.join(dir, base + '_thumbnail' + ext));
  const exact = exactCandidates.find(isUsableThumbnailFile);
  if (exact) return exact;

  try {
    const loose = fs.readdirSync(dir)
      .filter(name => /thumbnail/i.test(name) && IMAGE_EXTS.has(path.extname(name).toLowerCase()))
      .map(name => path.join(dir, name))
      .filter(isUsableThumbnailFile)
      .map(candidate => ({ path: candidate, size: fs.statSync(candidate).size }))
      .sort((a, b) => a.size - b.size);
    return loose[0] ? loose[0].path : null;
  } catch {
    return null;
  }
}

function cacheEagleThumbnailForHistory(item, eagleItem, cacheDir) {
  const sidecar = findEagleSidecarThumbnail(eagleItem && eagleItem.filePath);
  if (!sidecar) return null;
  const cacheKey = 'eagle:' + (item.eagleItemId || item.id || eagleItem.id || sidecar) + ':' + (eagleItem.modificationTime || '');
  return copyLocalThumbnailToCache(cacheDir, sidecar, cacheKey);
}

function toDisplayUrl(value) {
  const localPath = normalizeLocalPath(value);
  if (localPath) return pathToFileURL(localPath).href;
  return value || '';
}

function getReferencedThumbnailPaths(items) {
  const paths = new Set();
  (items || []).forEach(item => {
    [item.thumbnailCachePath, item.thumbnail].forEach(value => {
      const localPath = normalizeLocalPath(value);
      if (localPath) paths.add(path.resolve(localPath).toLowerCase());
    });
  });
  return paths;
}

module.exports = {
  buildHistoryThumbnailFields,
  cacheEagleThumbnailForHistory,
  cacheFileName,
  copyLocalThumbnailToCache,
  ensureThumbDir,
  findCachedRemoteThumbnail,
  findEagleSidecarThumbnail,
  getReferencedThumbnailPaths,
  getRemoteCacheDestination,
  getRemoteCacheCandidates,
  imageExtFromSource,
  isRemoteUrl,
  isUsableThumbnailFile,
  normalizeHistoryItemThumbnail,
  normalizeLocalPath,
  resolveHistoryThumbnail,
  toDisplayUrl
};
