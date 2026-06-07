// Active Eagle library index for Smart Sort.
// Builds generic folder taxonomy/profile signals from the active library path.

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', 'm4v', 'wmv']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'wav', 'ogg', 'aac', 'flac']);
const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp']);

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of',
  'with', 'by', 'from', 'is', 'it', 'its', 'this', 'that', 'my', 'your',
  'official', 'video', 'full', 'hd', '4k', '1080p', '720p', 'new', 'best',
  'part', 'vol', 'feat', 'ft', 'download'
]);

const URL_ACCOUNT_KEYS = new Set([
  'user', 'users', 'artist', 'artists', 'creator', 'creators', 'channel', 'channels',
  'profile', 'profiles', 'member', 'members', 'model', 'models', 'account', 'accounts'
]);

function normalizePath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\s*>\s*/g, '/')
    .replace(/\s*\/\s*/g, ' / ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeKey(value) {
  return normalizePath(value).toLowerCase();
}

function libraryKey(libraryPath) {
  return crypto.createHash('sha1').update(String(libraryPath || 'default').toLowerCase()).digest('hex').slice(0, 12);
}

function flattenFolders(folders) {
  const flat = [];
  const seen = new Set();
  const roots = (folders || []).filter(Boolean);
  const byId = {};

  roots.forEach(function(folder) {
    if (folder && folder.id) byId[folder.id] = folder;
  });

  function visit(folder, parentId, parentPath) {
    if (!folder || !folder.id || seen.has(folder.id)) return;
    seen.add(folder.id);

    const name = folder.name || '';
    const parent = folder.parent || folder.parentId || parentId || null;
    const folderPath = normalizePath(folder.folderPath || folder.path || (parentPath ? parentPath + ' / ' + name : name));
    const entry = Object.assign({}, folder, {
      id: folder.id,
      name: name,
      parent: parent,
      parentId: parent,
      folderPath: folderPath,
      path: folderPath
    });

    flat.push(entry);
    (folder.children || []).forEach(function(child) {
      visit(child, folder.id, folderPath);
    });
  }

  if (roots.some(function(folder) { return Array.isArray(folder.children) && folder.children.length; })) {
    roots.forEach(function(folder) {
      visit(folder, folder.parent || null, '');
    });
  } else {
    function pathFor(folder, trail) {
      if (!folder) return '';
      if (folder.folderPath || folder.path) return normalizePath(folder.folderPath || folder.path);
      const parent = folder.parent || folder.parentId;
      if (!parent || !byId[parent] || trail[parent]) return folder.name || '';
      trail[parent] = true;
      const parentPath = pathFor(byId[parent], trail);
      return parentPath ? parentPath + ' / ' + (folder.name || '') : (folder.name || '');
    }

    roots.forEach(function(folder) {
      if (!folder || !folder.id || seen.has(folder.id)) return;
      seen.add(folder.id);
      const folderPath = normalizePath(pathFor(folder, {}));
      flat.push(Object.assign({}, folder, {
        parent: folder.parent || folder.parentId || null,
        parentId: folder.parent || folder.parentId || null,
        folderPath: folderPath,
        path: folderPath
      }));
    });
  }

  return flat;
}

function buildFolderLookup(folders) {
  const flat = flattenFolders(folders);
  const byId = {};
  const byPath = {};
  flat.forEach(function(folder) {
    byId[folder.id] = folder;
    byPath[normalizeKey(folder.path || folder.folderPath || folder.name)] = folder;
  });
  return { flat: flat, byId: byId, byPath: byPath };
}

function getExtension(item) {
  let ext = item && (item.ext || item.extension || (item.meta && (item.meta.ext || item.meta.extension))) || '';
  const format = item && (item.format || item.container || item.mimeType || (item.meta && (item.meta.format || item.meta.mimeType))) || '';
  if (!ext && format) {
    const match = String(format).match(/\b(mp4|webm|mkv|mov|avi|flv|m4v|wmv|mp3|m4a|wav|ogg|aac|flac|jpg|jpeg|png|gif|webp|avif|bmp)\b/i);
    if (match) ext = match[1];
  }
  if (!ext && item && item.filePath) {
    const match = String(item.filePath).match(/\.([a-z0-9]+)$/i);
    if (match) ext = match[1];
  }
  if (!ext && item && item.name) {
    const match = String(item.name).match(/\.([a-z0-9]+)$/i);
    if (match) ext = match[1];
  }
  return String(ext || '').replace(/^\./, '').toLowerCase();
}

function getMediaType(ext) {
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  return ext ? 'other' : 'unknown';
}

function toArray(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  if (typeof value === 'string') return value.split(',').map(function(part) { return part.trim(); }).filter(Boolean);
  return [];
}

function getSiteResolution(item) {
  const meta = item && (item.meta || item.richMeta) || {};
  return item && item.siteResolution || meta.siteResolution || {};
}

function getSiteSignals(item) {
  const resolution = getSiteResolution(item);
  return resolution && resolution.signals || {};
}

function getSourceUrlValues(item) {
  const meta = item && (item.meta || item.richMeta) || {};
  const resolution = getSiteResolution(item || {});
  const signals = getSiteSignals(item || {});
  return [
    item && item.url,
    item && item.sourceUrl,
    item && item.webUrl,
    meta.url,
    meta.sourceUrl,
    meta.webUrl,
    resolution.url,
    resolution.pageUrl,
    resolution.originalUrl,
    resolution.finalUrl,
    resolution.canonicalUrl,
    signals.url,
    signals.pageUrl,
    signals.originalUrl,
    signals.finalUrl,
    signals.canonicalUrl,
    signals.mediaUrl,
    signals.src
  ].filter(Boolean);
}

function getDomain(item) {
  const meta = item && (item.meta || item.richMeta) || {};
  const resolution = getSiteResolution(item || {});
  const signals = getSiteSignals(item || {});
  let domain = meta.domain || item.domain || resolution.host || resolution.domain || signals.host || signals.domain || '';
  if (!domain) {
    const values = getSourceUrlValues(item || {});
    for (const value of values) {
      try {
        domain = new URL(value).hostname.replace(/^www\./, '');
        if (domain) break;
      } catch (e) {}
    }
  }
  return String(domain || '').toLowerCase();
}

function getCreator(item) {
  const meta = item && (item.meta || item.richMeta) || {};
  return meta.channel || meta.uploader || meta.artist || meta.creator || item.metaChannel || item.metaUploader || item.artist || '';
}

function normalizeTokenValue(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '@')
    .replace(/[^a-z0-9@._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function getItemUrl(item) {
  return getSourceUrlValues(item || {})[0] || '';
}

function extractUrlTokensFromValue(url) {
  const tokens = new Set();
  if (!url) return [];
  try {
    const parsed = new URL(url);
    const parts = decodeURIComponent(parsed.pathname || '')
      .split('/')
      .map(normalizeTokenValue)
      .filter(Boolean);

    parts.forEach(function(part, index) {
      if (part.charAt(0) === '@' && part.length > 1) tokens.add('account:' + part);
      if (URL_ACCOUNT_KEYS.has(part) && parts[index + 1]) {
        tokens.add('account:' + part + ':' + parts[index + 1]);
        if (index > 0) tokens.add('account:' + parts[index - 1] + ':' + part + ':' + parts[index + 1]);
      }
    });

    parsed.searchParams.forEach(function(value, key) {
      const normalizedKey = normalizeTokenValue(key);
      if (URL_ACCOUNT_KEYS.has(normalizedKey) || /^(uid|user_id|creator_id|channel_id|artist_id|model_id)$/i.test(normalizedKey)) {
        const normalizedValue = normalizeTokenValue(value);
        if (normalizedValue) tokens.add('account:' + normalizedKey + ':' + normalizedValue);
      }
    });
  } catch (e) {}
  return Array.from(tokens);
}

function getItemUrlTokens(item) {
  const values = getSourceUrlValues(item || {});
  const tokens = new Set();
  values.forEach(function(value) {
    extractUrlTokensFromValue(value).forEach(function(token) { tokens.add(token); });
  });
  return Array.from(tokens);
}

function words(value) {
  return String(value || '')
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[_\-|()[\]{}]+/g, ' ')
    .replace(/[^a-z0-9\s]/gi, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(function(word) {
      return word.length >= 2 && !STOP_WORDS.has(word) && !/^[0-9a-f]{8,}$/i.test(word);
    });
}

function increment(map, key, amount) {
  if (!key) return;
  map[key] = (map[key] || 0) + (amount || 1);
}

function durationBucket(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return 'unknown';
  if (value < 300) return 'short';
  if (value < 1200) return 'medium';
  if (value < 3600) return 'long';
  return 'extra';
}

function createProfile(folder) {
  return {
    name: folder.name || '',
    path: folder.path || folder.folderPath || folder.name || '',
    domains: {},
    uploaders: {},
    titleWords: {},
    tags: {},
    durationBucket: {},
    extensions: {},
    urlTokens: {},
    nsfwClass: {},
    itemCount: 0,
    sampleItems: []
  };
}

function addItemToProfile(profiles, folder, item) {
  if (!folder || !folder.id || !item) return;
  if (!profiles[folder.id]) profiles[folder.id] = createProfile(folder);
  const profile = profiles[folder.id];
  const meta = item.meta || item.richMeta || {};
  const ext = getExtension(item);
  const domain = getDomain(item);
  const creator = getCreator(item);
  const tags = toArray(meta.tags || item.tags).map(function(tag) { return String(tag).toLowerCase(); });
  const categories = toArray(meta.categories || item.categories).map(function(tag) { return String(tag).toLowerCase(); });

  profile.itemCount++;
  increment(profile.domains, domain);
  increment(profile.uploaders, creator);
  getItemUrlTokens(item).forEach(function(token) { increment(profile.urlTokens, token); });
  words(item.name || item.displayName).slice(0, 12).forEach(function(word) { increment(profile.titleWords, word); });
  tags.concat(categories).slice(0, 16).forEach(function(tag) { increment(profile.tags, tag); });
  increment(profile.durationBucket, durationBucket(meta.duration || item.duration));
  increment(profile.extensions, ext);
  increment(profile.nsfwClass, 'neutral');
  if (profile.sampleItems.length < 5) {
    profile.sampleItems.push({
      name: String(item.name || item.displayName || '').slice(0, 60),
      domain: domain,
      duration: meta.duration || item.duration || 0,
      ext: ext
    });
  }
}

function textForItem(item) {
  const meta = item && (item.meta || item.richMeta) || {};
  const resolution = getSiteResolution(item || {});
  const signals = getSiteSignals(item || {});
  return [
    item && item.name,
    item && item.displayName,
    item && item.url,
    item && item.sourceUrl,
    getDomain(item || {}),
    getCreator(item || {}),
    meta.description,
    item && item.metaDescription,
    resolution.host,
    resolution.domain,
    signals.title,
    signals.description,
    signals.mediaUrl,
    signals.canonicalUrl
  ].concat(
    toArray(meta.tags || item.tags),
    toArray(meta.categories || item.categories),
    toArray(signals.tags),
    toArray(signals.categories),
    toArray(signals.keywords)
  ).join(' ');
}

function classifyItem(item) {
  const text = textForItem(item);
  const lower = text.toLowerCase();
  const tags = toArray((item.meta || item.richMeta || {}).tags || item.tags).map(function(tag) { return String(tag).toLowerCase(); });
  const ext = getExtension(item);
  const mediaType = getMediaType(ext);
  const tagHas = function(value) { return tags.some(function(tag) { return tag === value || tag.replace(/['\s]+/g, '') === value; }); };

  const hmv = tagHas('hmv') || /\bhmv\b|hentai\s*(music\s*)?video|hentai\s*mv/i.test(text);
  const pmv = tagHas('pmv') || /\bpmv\b|porn\s*music\s*video/i.test(text);
  const musicVideo = hmv || pmv || /\bamv\b|music\s*video|\bmv\b|fap\s*hero|faphero/i.test(text);
  const threeD = /\b3d\b|sfm|blender|mmd|koikatsu|koi\s*katsu|honey\s*select|hs2|virt-?a-?mate|\bvam\b|\bvr\b|unreal/i.test(text);
  const twoD = /\b2d\b|anime|manga|doujin|doujinshi|hentai|rule34|\br34\b|pixiv|fanbox|kemono/i.test(text);
  const anime = /anime|hentai|doujin|manga|rule34|\br34\b|pixiv|fanbox|kemono/i.test(text);
  const asian = /\basian\b|\bjav\b|japanese|korean|chinese|thai|vietnamese/i.test(text);
  const edit = /\bedit(s|ed)?\b|compilation|loop|clip|transition|remix/i.test(text);
  const jav = /\bjav\b|japanese\s+adult\s+video|missav|javdb|javlibrary|jable/i.test(lower);
  const onlyFans = /\bonly\s*fans\b|\bonlyfans\b|\bfansly\b|\[\s*of\s*\]|\(\s*of\s*\)|#of\b|\bof\.tv\b/i.test(text);
  const cosplay = /cosplay|cosplayer/i.test(text);

  return {
    ext: ext,
    mediaType: mediaType,
    hmv: hmv,
    pmv: pmv,
    musicVideo: musicVideo,
    threeD: threeD,
    twoD: twoD,
    anime: anime,
    asian: asian,
    edit: edit,
    jav: jav,
    onlyFans: onlyFans,
    cosplay: cosplay
  };
}

function pathMatches(folder, patterns) {
  const value = normalizeKey((folder && (folder.path || folder.folderPath || folder.name)) || '');
  return patterns.every(function(pattern) { return pattern.test(value); });
}

function leafMatches(folder, pattern) {
  return pattern.test(normalizeKey((folder && folder.name) || ''));
}

function findFolder(flat, patterns, leafPattern, options) {
  const opts = options || {};
  const matches = (flat || []).filter(function(folder) {
    return pathMatches(folder, patterns) && (!leafPattern || leafMatches(folder, leafPattern));
  });
  matches.sort(function(a, b) {
    const aPath = normalizeKey(a.path || a.folderPath || a.name);
    const bPath = normalizeKey(b.path || b.folderPath || b.name);
    const aDepth = aPath.split(' / ').length;
    const bDepth = bPath.split(' / ').length;
    if (opts.prefer === 'shallow') return aDepth - bDepth || aPath.length - bPath.length;
    return bDepth - aDepth || aPath.length - bPath.length;
  });
  return matches[0] || null;
}

function makeSuggestion(folder, confidence, reason, source) {
  if (!folder) return null;
  return {
    folderId: folder.id,
    folderName: folder.name || '',
    folderPath: folder.path || folder.folderPath || folder.name || '',
    confidence: confidence,
    reason: reason,
    score: confidence,
    source: source || 'library-taxonomy'
  };
}

function getCategorySuggestions(item, index) {
  const active = index || {};
  const flat = active.flatFolders || active.folders && active.folders.flat || [];
  if (!flat.length) return [];

  const cls = classifyItem(item);
  const suggestions = [];

  function push(folder, confidence, reason) {
    const suggestion = makeSuggestion(folder, confidence, reason);
    if (!suggestion) return;
    if (suggestions.some(function(existing) { return existing.folderId === suggestion.folderId; })) return;
    suggestions.push(suggestion);
  }

  if (cls.hmv) {
    if (cls.threeD && cls.anime) {
      push(findFolder(flat, [/music videos?/, /\b3d\b/, /anime/]), 94, 'HMV + 3D/anime taxonomy');
    }
    if (cls.threeD) {
      push(findFolder(flat, [/music videos?/, /\b3d\b/]), 91, 'HMV + 3D taxonomy');
    }
    push(findFolder(flat, [/music videos?/, /\bhmv\b/], /\bhmv\b/), 92, 'HMV taxonomy');
  }

  if (cls.pmv) {
    if (cls.asian) {
      push(findFolder(flat, [/music videos?/, /\bpmv\b/, /asian/]), 92, 'PMV + Asian taxonomy');
    }
    push(findFolder(flat, [/music videos?/, /\bpmv\b/], /\bpmv'?s?\b/), 90, 'PMV taxonomy');
  }

  if (cls.musicVideo && !cls.hmv && !cls.pmv) {
    if (cls.threeD) push(findFolder(flat, [/music videos?/, /\b3d\b/]), 86, '3D music video taxonomy');
    if (cls.edit) push(findFolder(flat, [/music videos?/, /edit/]), 84, 'music video edit taxonomy');
    push(findFolder(flat, [/music videos?/]), 78, 'music video taxonomy');
  }

  if (!cls.musicVideo && cls.mediaType === 'video' && cls.threeD) {
    push(findFolder(flat, [/\b3d animators?\b/], null, { prefer: 'shallow' }), 82, '3D animator taxonomy');
    push(findFolder(flat, [/\b3d\b/, /creator|animator/], null, { prefer: 'shallow' }), 78, '3D creator taxonomy');
  }

  if (!cls.musicVideo && cls.mediaType === 'video' && cls.twoD) {
    push(findFolder(flat, [/\b2d animators?\b/], null, { prefer: 'shallow' }), 82, '2D animator taxonomy');
    push(findFolder(flat, [/\b2d\b/, /creator|artist|animator/], null, { prefer: 'shallow' }), 76, '2D creator taxonomy');
    if (cls.anime) push(findFolder(flat, [/hentai/], null, { prefer: 'shallow' }), 74, '2D/anime content taxonomy');
  }

  if (cls.jav) push(findFolder(flat, [/^jav( \/ |$)| \/ jav( \/ |$)/]), 88, 'JAV taxonomy');
  if (cls.onlyFans) push(findFolder(flat, [/onlyfans|only fans/], null, { prefer: 'shallow' }), 72, 'creator platform taxonomy');
  if (cls.cosplay) push(findFolder(flat, [/cosplayers?|cosplay/]), 82, 'cosplay taxonomy');

  suggestions.sort(function(a, b) { return (b.confidence || 0) - (a.confidence || 0); });
  return suggestions.slice(0, 3);
}

function createFolderOnlyIndex(libraryPath, folders) {
  const lookup = buildFolderLookup(folders);
  return {
    version: 1,
    libraryPath: libraryPath || '',
    libraryKey: libraryKey(libraryPath || ''),
    builtAt: new Date().toISOString(),
    source: 'folders',
    itemCount: 0,
    profiles: {},
    flatFolders: lookup.flat,
    folders: lookup,
    warnings: []
  };
}

function getLibraryCacheDir() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Eagle', 'library-caches');
}

function firstJsonLine(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.slice(0, bytes).toString('utf8');
    const line = text.split(/\r?\n/)[0];
    return line ? JSON.parse(line) : null;
  } catch (e) {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function itemDirExists(libraryPath, id) {
  if (!libraryPath || !id) return false;
  return fs.existsSync(path.join(libraryPath, 'images', id + '.info'));
}

function findBestCacheFile(libraryPath) {
  const dir = getLibraryCacheDir();
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter(function(name) { return /^[a-z0-9]+\.txt$/i.test(name); })
    .map(function(name) {
      const filePath = path.join(dir, name);
      const stat = fs.statSync(filePath);
      const first = stat.size > 0 ? firstJsonLine(filePath) : null;
      const score = first && itemDirExists(libraryPath, first.id) ? 1000000000 + stat.size : 0;
      return { filePath: filePath, size: stat.size, score: score, firstId: first && first.id || '' };
    })
    .filter(function(entry) { return entry.score > 0; })
    .sort(function(a, b) { return b.score - a.score; });
  return files[0] ? files[0].filePath : null;
}

async function readCacheProfiles(cachePath, folderLookup, options) {
  const opts = options || {};
  const maxItems = Number(opts.maxItems || 0);
  const profiles = {};
  const stats = { scanned: 0, active: 0, profiled: 0, skipped: 0 };
  const stream = fs.createReadStream(cachePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (!line.trim()) continue;
    stats.scanned++;
    if (maxItems && stats.active >= maxItems) break;
    let item = null;
    try { item = JSON.parse(line); } catch (e) { stats.skipped++; continue; }
    if (!item || item.isDeleted) continue;
    stats.active++;
    const folderIds = item.folderIds || item.folders || [];
    if (!folderIds.length) { stats.skipped++; continue; }
    const meta = Object.assign({}, item.meta || item.richMeta || {});
    if (!meta.tags && item.tags) meta.tags = item.tags;
    if (!meta.categories && item.categories) meta.categories = item.categories;
    if (!meta.duration && item.duration) meta.duration = item.duration;
    if (!meta.domain && item.url) meta.domain = getDomain(item);
    const normalized = Object.assign({}, item, { meta: meta, ext: getExtension(item) });
    folderIds.forEach(function(folderId) {
      const folder = folderLookup.byId[folderId];
      if (!folder) return;
      addItemToProfile(profiles, folder, normalized);
      stats.profiled++;
    });
  }

  return { profiles: profiles, stats: stats };
}

async function rebuildIndex(options) {
  const opts = options || {};
  const libraryPath = opts.libraryPath || '';
  const index = createFolderOnlyIndex(libraryPath, opts.folders || []);
  const cachePath = opts.cachePath || findBestCacheFile(libraryPath);
  index.sourceCachePath = cachePath || '';

  if (!cachePath) {
    index.warnings.push('No matching Eagle library cache found');
    return index;
  }

  const result = await readCacheProfiles(cachePath, index.folders, opts);
  index.source = 'library-cache';
  index.profiles = result.profiles;
  index.itemCount = result.stats.active;
  index.cacheStats = result.stats;
  index.builtAt = new Date().toISOString();
  return index;
}

module.exports = {
  libraryKey,
  normalizePath,
  normalizeKey,
  flattenFolders,
  buildFolderLookup,
  createFolderOnlyIndex,
  rebuildIndex,
  classifyItem,
  getCategorySuggestions,
  __test: {
    findFolder,
    getExtension,
    getMediaType,
    getItemUrlTokens,
    findBestCacheFile
  }
};
