// Smart Folder Sort — local pattern-learning folder recommendation engine
// Builds folder profiles from download history, scores incoming items,
// tracks user decisions, and generates trust rules for auto-sorting.
// Optional AI fallback via ai-sort.js when local confidence is low.

const fs = require('fs');
const path = require('path');
const state = require('./state');
const libraryIndex = require('./library-index');

const DATA_FILE = path.join(__dirname, '..', 'smart-sort.json');
const MAX_DECISIONS = 500;
const MAX_SAMPLE_ITEMS = 5;
const AI_CONFIDENCE_THRESHOLD = 70; // Only skip AI when local is genuinely confident
const MIN_SUGGESTION_CONFIDENCE = 15;
const SIGNATURE_CONFIDENCE_MAX_SCORE = 145;
const AMBIGUITY_MARGIN_SCORE = 12;
const AUTO_CONFIDENCE_FLOOR = 80;
const AUTO_MARGIN_SCORE = 12;
const SOURCE_CLUSTER_MIN_CONFIDENCE = 82;
const NEW_FOLDER_MIN_CONFIDENCE = 72;
const NEW_FOLDER_CONFIDENCE_CAP = 86;
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', 'm4v']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'wav', 'ogg', 'aac', 'flac']);
const GENERIC_VIDEO_LEAF = /^(video|videos|vids|clips?|animation|animations|movies?|posts?|downloads?)$/i;
const GENERIC_MEDIA_LEAF = /^(image|images|picture|pictures|photo|photos|art|artwork|gallery|galleries|video|videos|vids|clips?|animation|animations|movies?|posts?|downloads?|audio|music|songs?|tracks?)$/i;
const GENERIC_IMAGE_LEAF = /^(image|images|picture|pictures|photo|photos|art|artwork|gallery|galleries)$/i;
const GENERIC_AUDIO_LEAF = /^(audio|music|songs?|tracks?)$/i;

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of',
  'with', 'by', 'from', 'is', 'it', 'its', 'this', 'that', 'my', 'your',
  'how', 'what', 'why', 'who', 'when', 'where', 'not', 'no', 'vs', 'ft',
  'feat', 'vol', 'part', 'ep', 'episode', 'official', 'video', 'full', 'hd',
  '4k', '1080p', '720p', 'new', 'best', 'top', 'free'
]);

const URL_ACCOUNT_KEYS = new Set([
  'user', 'users', 'artist', 'artists', 'creator', 'creators', 'channel', 'channels',
  'profile', 'profiles', 'member', 'members', 'model', 'models', 'account', 'accounts'
]);

function createEmptyData() {
  return { version: 1, profiles: {}, decisions: [], rules: [] };
}

function createEmptyStore() {
  return {
    version: 2,
    activeLibraryKey: 'default',
    libraries: {
      default: createEmptyData()
    }
  };
}

function cloneData(value) {
  return JSON.parse(JSON.stringify(value || createEmptyData()));
}

let store = createEmptyStore();
let data = store.libraries.default;
let activeLibraryPath = '';
let activeLibraryKey = 'default';
let activeLibraryIndex = libraryIndex.createFolderOnlyIndex('', []);
let callbacks = {};
let aiSortModule = null;
let persistenceEnabled = true;

function init(cb) {
  callbacks = cb || {};
  aiSortModule = cb.aiSort || null;
}

// ── Persistence ──

function normalizeStore(parsed) {
  if (parsed && parsed.version === 2 && parsed.libraries) {
    if (!parsed.activeLibraryKey) parsed.activeLibraryKey = 'default';
    Object.keys(parsed.libraries).forEach(function(key) {
      parsed.libraries[key] = Object.assign(createEmptyData(), parsed.libraries[key] || {});
    });
    if (!parsed.libraries[parsed.activeLibraryKey]) parsed.libraries[parsed.activeLibraryKey] = createEmptyData();
    return parsed;
  }

  if (parsed && parsed.version) {
    return {
      version: 2,
      activeLibraryKey: 'default',
      libraries: {
        default: Object.assign(createEmptyData(), parsed)
      }
    };
  }

  return createEmptyStore();
}

function syncActiveData() {
  if (!store.libraries[activeLibraryKey]) store.libraries[activeLibraryKey] = createEmptyData();
  store.activeLibraryKey = activeLibraryKey;
  data = store.libraries[activeLibraryKey];
  data.libraryPath = activeLibraryPath || data.libraryPath || '';
}

function load() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      store = normalizeStore(parsed);
      activeLibraryKey = store.activeLibraryKey || 'default';
      activeLibraryPath = store.libraries[activeLibraryKey] && store.libraries[activeLibraryKey].libraryPath || '';
      syncActiveData();
    }
  } catch (e) {
    // Corrupted file — start fresh
    store = createEmptyStore();
    activeLibraryKey = 'default';
    activeLibraryPath = '';
    syncActiveData();
  }
}

function save() {
  if (!persistenceEnabled) return;
  try {
    // Trim decisions
    if (data.decisions.length > MAX_DECISIONS) {
      data.decisions = data.decisions.slice(-MAX_DECISIONS);
    }
    syncActiveData();
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
  } catch (e) {
    // Non-fatal
  }
}

function reset() {
  store.libraries[activeLibraryKey] = createEmptyData();
  syncActiveData();
  save();
}

function setActiveLibrary(libraryPath) {
  activeLibraryPath = String(libraryPath || '');
  activeLibraryKey = activeLibraryPath ? libraryIndex.libraryKey(activeLibraryPath) : 'default';
  syncActiveData();
  save();
  return activeLibraryKey;
}

function setLibraryIndex(index) {
  activeLibraryIndex = index || libraryIndex.createFolderOnlyIndex(activeLibraryPath, []);
}

function getLibraryIndex() {
  return activeLibraryIndex || libraryIndex.createFolderOnlyIndex(activeLibraryPath, []);
}

// ── Profile Building ──

function getDurationBucket(seconds) {
  if (!seconds || seconds <= 0) return 'unknown';
  if (seconds < 300) return 'short';
  if (seconds < 1200) return 'medium';
  if (seconds < 3600) return 'long';
  return 'extra';
}

function getItemCreator(item, meta) {
  return meta.channel || meta.uploader || meta.artist || meta.creator || item.metaChannel || item.metaUploader || item.artist || item.creator || '';
}

function getSiteResolution(item, meta) {
  const sourceItem = item || {};
  const sourceMeta = meta || sourceItem.meta || sourceItem.richMeta || {};
  return sourceItem.siteResolution || sourceMeta.siteResolution || {};
}

function getSiteSignals(item, meta) {
  const resolution = getSiteResolution(item, meta);
  return resolution && resolution.signals || {};
}

function getSourceUrlValues(item, meta) {
  const sourceItem = item || {};
  const sourceMeta = meta || sourceItem.meta || sourceItem.richMeta || {};
  const resolution = getSiteResolution(sourceItem, sourceMeta);
  const signals = getSiteSignals(sourceItem, sourceMeta);
  return [
    sourceItem.url,
    sourceItem.sourceUrl,
    sourceItem.webUrl,
    sourceMeta.url,
    sourceMeta.sourceUrl,
    sourceMeta.webUrl,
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

function normalizeUrlTokenValue(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '@')
    .replace(/[^a-z0-9@._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function extractUrlTokensFromValue(url) {
  const tokens = new Set();
  if (!url) return [];
  try {
    const parsed = new URL(url);
    const parts = decodeURIComponent(parsed.pathname || '')
      .split('/')
      .map(normalizeUrlTokenValue)
      .filter(Boolean);

    parts.forEach(function(part, index) {
      if (part.charAt(0) === '@' && part.length > 1) tokens.add('account:' + part);
      if (URL_ACCOUNT_KEYS.has(part) && parts[index + 1]) {
        tokens.add('account:' + part + ':' + parts[index + 1]);
        if (index > 0) tokens.add('account:' + parts[index - 1] + ':' + part + ':' + parts[index + 1]);
      }
    });

    parsed.searchParams.forEach(function(value, key) {
      const normalizedKey = normalizeUrlTokenValue(key);
      if (URL_ACCOUNT_KEYS.has(normalizedKey) || /^(uid|user_id|creator_id|channel_id|artist_id|model_id)$/i.test(normalizedKey)) {
        const normalizedValue = normalizeUrlTokenValue(value);
        if (normalizedValue) tokens.add('account:' + normalizedKey + ':' + normalizedValue);
      }
    });
  } catch (e) {}
  return Array.from(tokens);
}

function getItemUrlTokens(item, meta) {
  const values = getSourceUrlValues(item, meta);
  const tokens = new Set();
  values.forEach(function(value) {
    extractUrlTokensFromValue(value).forEach(function(token) { tokens.add(token); });
  });
  return Array.from(tokens);
}

function getItemExtension(item, meta) {
  var ext = item.ext || item.extension || meta.ext || meta.extension || '';
  var format = item.format || item.container || item.mimeType || meta.format || meta.mimeType || '';
  if (!ext && format) {
    var formatMatch = String(format).match(/\b(mp4|webm|mkv|mov|avi|flv|m4v|mp3|m4a|wav|ogg|aac|flac)\b/i);
    if (formatMatch) ext = formatMatch[1];
  }
  if (!ext && item.filePath) {
    var match = String(item.filePath).match(/\.([a-z0-9]+)$/i);
    if (match) ext = match[1];
  }
  if (!ext && item.name) {
    var nameMatch = String(item.name).match(/\.([a-z0-9]+)$/i);
    if (nameMatch) ext = nameMatch[1];
  }
  return String(ext || '').replace(/^\./, '').toLowerCase();
}

function hasAnyExtension(extensionMap, extensionSet) {
  const map = extensionMap || {};
  for (const ext of extensionSet) {
    if (map[ext]) return true;
  }
  return false;
}

function hasProfileMediaLeafMismatch(item, profile) {
  const meta = item.meta || item.richMeta || {};
  const ext = getItemExtension(item, meta);
  const parts = splitFolderPath(profile && (profile.path || profile.name) || '');
  const leaf = parts[parts.length - 1] || '';
  const profileExtensions = profile && profile.extensions || {};
  if (VIDEO_EXTENSIONS.has(ext) && GENERIC_IMAGE_LEAF.test(leaf) && !hasAnyExtension(profileExtensions, VIDEO_EXTENSIONS)) return true;
  if (VIDEO_EXTENSIONS.has(ext) && GENERIC_AUDIO_LEAF.test(leaf) && !hasAnyExtension(profileExtensions, VIDEO_EXTENSIONS)) return true;
  if (AUDIO_EXTENSIONS.has(ext) && (GENERIC_VIDEO_LEAF.test(leaf) || GENERIC_IMAGE_LEAF.test(leaf)) && !hasAnyExtension(profileExtensions, AUDIO_EXTENSIONS)) return true;
  return false;
}

function extractTitleWords(name) {
  if (!name) return [];
  return name.toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !STOP_WORDS.has(w));
}

function getTopNsfwClass(scores) {
  if (!scores) return 'neutral';
  let top = 'neutral';
  let topVal = 0;
  for (const [cls, val] of Object.entries(scores)) {
    if (val > topVal) { top = cls; topVal = val; }
  }
  return top;
}

function toArray(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  if (typeof value === 'string') return value.split(',').map(function(part) { return part.trim(); }).filter(Boolean);
  return [];
}

function getItemTags(item, meta) {
  return toArray((meta && meta.tags) || item.metaTags || item.tags)
    .concat(toArray((meta && meta.categories) || item.metaCategories || item.categories))
    .map(function(tag) { return String(tag || '').toLowerCase().trim(); })
    .filter(Boolean);
}

function incrementMap(map, key, amount) {
  if (!key) return;
  map[key] = (map[key] || 0) + (amount || 1);
}

function buildProfiles(history) {
  data.profiles = {};
  for (const item of history) {
    if (!item.folderId || item.failed) continue;
    addItemToProfile(item);
  }
}

function buildFolderLookup(folders) {
  var list = libraryIndex.flattenFolders(folders || []).filter(Boolean);
  var byId = {};
  list.forEach(function(folder) {
    if (folder && folder.id) byId[folder.id] = folder;
  });

  function pathFor(folder, seen) {
    if (!folder) return '';
    if (folder.folderPath) return folder.folderPath;
    if (folder.path) return folder.path;
    var parentId = folder.parent || folder.parentId;
    if (!parentId || !byId[parentId] || seen[parentId]) return folder.name || '';
    seen[parentId] = true;
    var parentPath = pathFor(byId[parentId], seen);
    return parentPath ? parentPath + ' / ' + (folder.name || '') : (folder.name || '');
  }

  var lookup = {};
  Object.keys(byId).forEach(function(id) {
    var folder = byId[id];
    lookup[id] = {
      id: id,
      name: folder.name || '',
      path: pathFor(folder, {})
    };
  });
  return lookup;
}

function normalizeLibraryItem(item, folders) {
  var folderIds = item.folderIds || item.folders || [];
  var folderId = item.folderId || folderIds[0] || null;
  var folderLookup = buildFolderLookup(folders);
  var folderInfo = folderId ? folderLookup[folderId] : null;
  var meta = Object.assign({}, item.meta || item.richMeta || {});
  if (!meta.tags && item.tags) meta.tags = item.tags;
  if (!meta.duration && item.duration) meta.duration = item.duration;
  if (!meta.artist && item.artist) meta.artist = item.artist;
  if (!meta.album && item.album) meta.album = item.album;

  return Object.assign({}, item, {
    folderId: folderId,
    folder: item.folder || (folderInfo && folderInfo.name) || '',
    folderPath: item.folderPath || (folderInfo && folderInfo.path) || '',
    meta: meta,
    ext: getItemExtension(item, meta)
  });
}

function buildProfilesFromLibraryItems(items, folders) {
  buildProfiles((items || []).map(function(item) {
    return normalizeLibraryItem(item, folders);
  }));
}

function addItemToProfile(item) {
  const fid = item.folderId;
  if (!fid) return;

  if (!data.profiles[fid]) {
    data.profiles[fid] = {
      name: item.folder || '',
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
  const p = data.profiles[fid];
  if (item.folder) p.name = item.folder;
  if (item.folderPath) p.path = item.folderPath;
  p.domains = p.domains || {};
  p.uploaders = p.uploaders || {};
  p.titleWords = p.titleWords || {};
  p.tags = p.tags || {};
  p.durationBucket = p.durationBucket || {};
  p.extensions = p.extensions || {};
  p.urlTokens = p.urlTokens || {};
  p.nsfwClass = p.nsfwClass || {};
  p.sampleItems = p.sampleItems || [];
  p.itemCount++;

  // Domain
  let domain = getItemDomain(item, item.meta || {});
  incrementMap(p.domains, domain);

  // Uploader/channel
  const meta = item.meta || {};
  incrementMap(p.uploaders, getItemCreator(item, meta));
  getItemUrlTokens(item, meta).forEach(function(token) { incrementMap(p.urlTokens, token); });

  // Title words
  const words = extractTitleWords(item.name);
  words.forEach(w => incrementMap(p.titleWords, w));

  // Tags
  if (meta.tags) meta.tags.slice(0, 10).forEach(t => incrementMap(p.tags, t.toLowerCase()));
  if (meta.categories) meta.categories.forEach(c => incrementMap(p.tags, c.toLowerCase()));

  // Duration bucket
  incrementMap(p.durationBucket, getDurationBucket(meta.duration));

  // File type
  incrementMap(p.extensions, getItemExtension(item, meta));

  // NSFW class
  incrementMap(p.nsfwClass, getTopNsfwClass(item.nsfwScores));

  // Sample items (keep last N)
  p.sampleItems.push({
    name: (item.name || '').slice(0, 60),
    domain: domain,
    duration: meta.duration || 0,
    ext: getItemExtension(item, meta)
  });
  if (p.sampleItems.length > MAX_SAMPLE_ITEMS) {
    p.sampleItems = p.sampleItems.slice(-MAX_SAMPLE_ITEMS);
  }
}

function updateProfile(historyItem) {
  if (!historyItem.folderId || historyItem.failed) return;
  addItemToProfile(historyItem);
  save();
}

// ── Scoring ──

function clampConfidence(value) {
  return Math.max(0, Math.min(99, Math.round(value || 0)));
}

function scoreProfile(item, profile) {
  const meta = item.meta || item.richMeta || {};
  const itemCount = Math.max(1, Number(profile.itemCount || 0));
  const evidence = [];
  let score = 0;
  let urlTokenMatches = 0;
  let tagMatches = 0;
  let wordMatches = 0;

  const uploader = getItemCreator(item, meta);
  if (uploader && profile.uploaders && profile.uploaders[uploader]) {
    score += 34;
    evidence.push('creator');
  }

  const urlTokens = getItemUrlTokens(item, meta);
  if (profile.urlTokens && urlTokens.length) {
    for (const token of urlTokens) {
      if (profile.urlTokens[token]) urlTokenMatches++;
    }
  }
  if (urlTokenMatches > 0) {
    score += Math.min(90, urlTokenMatches * 45);
    evidence.push('source-token:' + urlTokenMatches);
  }

  let domain = getItemDomain(item, meta);
  if (domain && profile.domains && profile.domains[domain]) {
    const freq = profile.domains[domain] / itemCount;
    score += Math.round(20 * Math.min(1, freq * 3));
    evidence.push('domain');
  }

  const itemTags = getItemTags(item, meta);
  for (const tag of itemTags) {
    if (profile.tags && profile.tags[tag]) {
      tagMatches++;
      const freq = profile.tags[tag] / itemCount;
      score += 8 + Math.round(18 * Math.min(1, freq * 3));
      if (tagMatches >= 6) break;
    }
  }
  if (tagMatches > 0) evidence.push('tags:' + tagMatches);

  const words = extractTitleWords(item.name || item.displayName);
  for (const word of words) {
    if (profile.titleWords && profile.titleWords[word] && profile.titleWords[word] >= 2) {
      wordMatches++;
      score += 5;
      if (wordMatches >= 7) break;
    }
  }
  if (wordMatches > 0) evidence.push('title:' + wordMatches);

  const durBucket = getDurationBucket(meta.duration || item.duration);
  if (durBucket !== 'unknown' && profile.durationBucket && profile.durationBucket[durBucket]) {
    const freq = profile.durationBucket[durBucket] / itemCount;
    if (freq > 0.2) {
      score += 5;
      evidence.push('duration');
    }
  }

  const ext = getItemExtension(item, meta);
  if (ext && profile.extensions && profile.extensions[ext]) {
    score += 4;
    evidence.push('extension');
  }

  if (hasProfileMediaLeafMismatch(item, profile)) {
    score -= 55;
    evidence.push('media-leaf-mismatch');
  }

  const itemNsfwClass = getTopNsfwClass(item.nsfwScores);
  if (itemNsfwClass !== 'neutral' && profile.nsfwClass && profile.nsfwClass[itemNsfwClass]) {
    const total = Object.values(profile.nsfwClass).reduce((a, b) => a + b, 0) || 1;
    const freq = profile.nsfwClass[itemNsfwClass] / total;
    if (freq > 0.3) {
      score += 8;
      evidence.push('visual-class');
    }
  }

  let confidence = Math.round(score / SIGNATURE_CONFIDENCE_MAX_SCORE * 100);
  if (urlTokenMatches >= 2) confidence = Math.max(confidence, 88);
  if (urlTokenMatches >= 1 && (tagMatches > 0 || wordMatches > 0 || domain)) confidence = Math.max(confidence, 82);
  if (tagMatches >= 3 && (domain || wordMatches >= 2)) confidence = Math.max(confidence, 78);
  if (tagMatches >= 2 && score >= 70) confidence = Math.max(confidence, 70);
  if (domain && wordMatches >= 4) confidence = Math.max(confidence, 66);
  if (evidence.indexOf('media-leaf-mismatch') !== -1) confidence = Math.min(confidence, 62);

  return {
    score: score,
    confidence: clampConfidence(confidence),
    evidence: evidence,
    metrics: {
      sourceTokens: urlTokenMatches,
      tags: tagMatches,
      titleWords: wordMatches,
      domain: !!domain && !!(profile.domains && profile.domains[domain])
    }
  };
}

function scoreItem(item, profile) {
  return scoreProfile(item, profile).score;
}

function buildReason(item, profile, scored) {
  const meta = item.meta || item.richMeta || {};
  const parts = [];
  const evidence = scored && scored.evidence || [];
  const uploader = getItemCreator(item, meta);
  if (uploader && profile.uploaders && profile.uploaders[uploader]) parts.push(uploader);
  if (evidence.some(function(part) { return /^source-token:/.test(part); })) parts.push('same source account');
  let domain = getItemDomain(item, meta);
  if (domain && profile.domains && profile.domains[domain]) parts.push(domain);
  if (evidence.some(function(part) { return /^tags:/.test(part); })) parts.push('matching tags');
  if (evidence.some(function(part) { return /^title:/.test(part); })) parts.push('similar title');
  if (parts.length === 0) parts.push('content similarity');
  return parts.join(', ');
}

function mergeCountMap(target, source) {
  Object.keys(source || {}).forEach(function(key) {
    target[key] = (target[key] || 0) + (source[key] || 0);
  });
}

function cloneProfile(profile, origin) {
  const cloned = cloneData(profile || {});
  const itemCount = Math.max(0, Number(cloned.itemCount || 0));
  cloned.profileOriginCounts = Object.assign({}, cloned.profileOriginCounts || {});
  if (origin && itemCount > 0) cloned.profileOriginCounts[origin] = (cloned.profileOriginCounts[origin] || 0) + itemCount;
  return cloned;
}

function mergeProfile(base, extra) {
  const merged = cloneProfile(base);
  const source = extra || {};
  merged.name = source.name || merged.name || '';
  merged.path = source.path || merged.path || source.folderPath || merged.folderPath || merged.name || '';
  merged.itemCount = (merged.itemCount || 0) + (source.itemCount || 0);
  ['domains', 'uploaders', 'titleWords', 'tags', 'durationBucket', 'extensions', 'urlTokens', 'nsfwClass'].forEach(function(key) {
    merged[key] = merged[key] || {};
    mergeCountMap(merged[key], source[key]);
  });
  merged.sampleItems = (merged.sampleItems || []).concat(source.sampleItems || []).slice(-MAX_SAMPLE_ITEMS);
  merged.profileOriginCounts = Object.assign({}, merged.profileOriginCounts || {});
  Object.keys(source.profileOriginCounts || {}).forEach(function(key) {
    merged.profileOriginCounts[key] = (merged.profileOriginCounts[key] || 0) + (source.profileOriginCounts[key] || 0);
  });
  return merged;
}

function getCombinedProfiles() {
  const combined = {};
  const indexProfiles = getLibraryIndex().profiles || {};
  Object.keys(indexProfiles).forEach(function(folderId) {
    combined[folderId] = cloneProfile(indexProfiles[folderId], 'library');
  });
  Object.keys(data.profiles || {}).forEach(function(folderId) {
    const historyProfile = cloneProfile(data.profiles[folderId], 'history');
    combined[folderId] = combined[folderId]
      ? mergeProfile(combined[folderId], historyProfile)
      : historyProfile;
  });
  return combined;
}

function mergeSuggestion(list, suggestion) {
  if (!suggestion || (!suggestion.folderId && !suggestion.isNew && !suggestion.folderName)) return;
  const key = suggestionKey(suggestion);
  if (!key) return;
  const existing = list.find(function(entry) { return suggestionKey(entry) === key; });
  if (!existing) {
    list.push(suggestion);
    return;
  }
  if (suggestionRank(suggestion) > suggestionRank(existing) || (suggestionRank(suggestion) === suggestionRank(existing) && (suggestion.confidence || 0) > (existing.confidence || 0))) {
    Object.assign(existing, suggestion);
  }
}

function suggestionKey(suggestion) {
  if (!suggestion) return '';
  if (suggestion.folderId) return 'id:' + suggestion.folderId;
  const planned = suggestion.proposedFolderPath
    || suggestion.newFolderPath
    || (Array.isArray(suggestion.folderPathPlan) ? suggestion.folderPathPlan.join(' / ') : '')
    || (suggestion.parentFolderPath && suggestion.folderName ? suggestion.parentFolderPath + ' / ' + suggestion.folderName : '')
    || suggestion.folderPath
    || suggestion.folderName;
  return planned ? 'path:' + normalizeFolderPath(planned).toLowerCase() : '';
}

function getItemDomain(item, meta) {
  const sourceMeta = meta || item && (item.meta || item.richMeta) || {};
  const resolution = item ? getSiteResolution(item, sourceMeta) : {};
  const signals = item ? getSiteSignals(item, sourceMeta) : {};
  let domain = sourceMeta.domain || (item && item.domain) || resolution.host || resolution.domain || signals.host || signals.domain || '';
  if (!domain && item) {
    const values = getSourceUrlValues(item, sourceMeta);
    for (const value of values) {
      try {
        domain = new URL(value).hostname.replace(/^www\./, '');
        if (domain) break;
      } catch {}
    }
  }
  if (domain) return String(domain).replace(/^www\./, '').toLowerCase();
  return '';
}

function getDomainKeyword(domain) {
  if (!domain) return '';
  const first = String(domain).split('.')[0] || '';
  return first.replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function hasWord(text, word) {
  return new RegExp('(^|[^a-z0-9])' + word + '([^a-z0-9]|$)', 'i').test(String(text || ''));
}

function normalizeFolderPath(value) {
  return libraryIndex.normalizePath ? libraryIndex.normalizePath(value) : String(value || '').replace(/\\/g, '/').replace(/\s*\/\s*/g, ' / ').replace(/\s+/g, ' ').trim();
}

function splitFolderPath(value) {
  return normalizeFolderPath(value).split(' / ').map(function(part) { return part.trim(); }).filter(Boolean);
}

function tokenSetForItem(item) {
  const meta = item.meta || item.richMeta || {};
  const tokens = new Set(extractTitleWords(item.name || item.displayName));
  getItemTags(item, meta).forEach(function(tag) {
    extractTitleWords(tag).forEach(function(word) { tokens.add(word); });
  });
  const domain = getItemDomain(item, meta);
  const domainKeyword = getDomainKeyword(domain);
  if (domainKeyword) tokens.add(domainKeyword);
  return tokens;
}

function getFlatFoldersFromIndex(index) {
  const active = index || {};
  return active.flatFolders || active.folders && active.folders.flat || [];
}

function buildSourceClusterSuggestions(item, index, profiles) {
  const active = index || getLibraryIndex();
  const flatFolders = getFlatFoldersFromIndex(active).filter(function(folder) { return folder && folder.id; });
  if (!flatFolders.length) return [];

  const meta = item.meta || item.richMeta || {};
  const urlTokens = getItemUrlTokens(item, meta);
  if (!urlTokens.length) return [];

  const folderProfiles = profiles || getCombinedProfiles();
  const anchorScores = {};
  Object.keys(folderProfiles || {}).forEach(function(folderId) {
    const profile = folderProfiles[folderId] || {};
    if (!profile.urlTokens) return;
    let tokenMatches = 0;
    urlTokens.forEach(function(token) {
      if (profile.urlTokens[token]) tokenMatches++;
    });
    if (!tokenMatches) return;

    const profilePath = normalizeFolderPath(profile.path || profile.folderPath || profile.name || '');
    const parts = splitFolderPath(profilePath);
    if (!parts.length) return;
    const leaf = parts[parts.length - 1] || '';
    const anchor = parts.length > 1 && GENERIC_VIDEO_LEAF.test(leaf)
      ? parts.slice(0, -1).join(' / ')
      : parts.slice(0, Math.max(1, parts.length - 1)).join(' / ');
    if (!anchor) return;
    anchorScores[anchor] = (anchorScores[anchor] || 0) + tokenMatches * 45 + Math.min(20, Number(profile.itemCount || 0));
  });

  const anchors = Object.keys(anchorScores);
  if (!anchors.length) return [];

  const itemTokens = tokenSetForItem(item);
  const itemClass = libraryIndex.classifyItem ? libraryIndex.classifyItem(item) : {};
  const ext = getItemExtension(item, meta);
  const suggestions = [];

  anchors.forEach(function(anchor) {
    const anchorLower = normalizeFolderPath(anchor).toLowerCase();
    flatFolders.forEach(function(folder) {
      const folderPath = normalizeFolderPath(folder.path || folder.folderPath || folder.name || '');
      const lowerPath = folderPath.toLowerCase();
      if (lowerPath !== anchorLower && lowerPath.indexOf(anchorLower + ' / ') !== 0) return;

      const parts = splitFolderPath(folderPath);
      const leaf = parts[parts.length - 1] || '';
      let score = anchorScores[anchor];
      const evidence = ['source-cluster'];

      if (VIDEO_EXTENSIONS.has(ext) && GENERIC_VIDEO_LEAF.test(leaf)) {
        score += 40;
        evidence.push('video-leaf');
      }

      const folderTokens = new Set(extractTitleWords(folderPath));
      itemTokens.forEach(function(token) {
        if (folderTokens.has(token)) {
          score += token.length <= 3 ? 4 : 7;
          evidence.push('path-token');
        }
      });

      if (itemClass.hmv && /\bhmv\b/i.test(folderPath)) {
        score += 24;
        evidence.push('hmv-folder');
      }
      if (itemClass.pmv && /\bpmv\b/i.test(folderPath)) {
        score += 24;
        evidence.push('pmv-folder');
      }
      if (itemClass.threeD && /\b3d\b/i.test(folderPath)) {
        score += 14;
        evidence.push('3d-folder');
      }
      if (itemClass.twoD && /\b2d\b|anime|hentai|manga/i.test(folderPath)) {
        score += 14;
        evidence.push('2d-folder');
      }

      const confidence = Math.min(99, Math.round(score / 1.6));
      if (confidence < SOURCE_CLUSTER_MIN_CONFIDENCE || evidence.indexOf('video-leaf') === -1) return;

      suggestions.push({
        folderId: folder.id,
        folderName: folder.name || leaf || folderPath,
        folderPath: folderPath,
        confidence: confidence,
        reason: 'same source cluster, matching video folder',
        score: score,
        source: 'source-cluster',
        pathQuality: 'source-cluster',
        mode: 'suggest',
        autoEligible: false,
        evidence: Array.from(new Set(evidence)).slice(0, 6)
      });
    });
  });

  suggestions.sort(function(a, b) {
    return (b.score || 0) - (a.score || 0);
  });
  return suggestions.slice(0, 3);
}

function cleanNewFolderSegment(value) {
  return String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
}

function titleCaseFolderSegment(value) {
  const cleaned = cleanNewFolderSegment(value);
  if (!cleaned) return '';
  return cleaned.split(' ').map(function(part) {
    if (!part) return '';
    if (/^[A-Z0-9]{2,}$/.test(part)) return part;
    if (/^\d+d$/i.test(part)) return part.toUpperCase();
    return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
  }).join(' ');
}

function getFolderPath(folder) {
  return normalizeFolderPath(folder && (folder.path || folder.folderPath || folder.name) || '');
}

function findFolderByPath(flatFolders, folderPath) {
  const target = normalizeFolderPath(folderPath).toLowerCase();
  if (!target) return null;
  return (flatFolders || []).find(function(folder) {
    return getFolderPath(folder).toLowerCase() === target;
  }) || null;
}

function findFolderByPatterns(flatFolders, patterns, options) {
  const opts = options || {};
  const matches = (flatFolders || []).filter(function(folder) {
    const folderPath = getFolderPath(folder).toLowerCase();
    return patterns.every(function(pattern) { return pattern.test(folderPath); });
  });
  matches.sort(function(a, b) {
    const aPath = getFolderPath(a);
    const bPath = getFolderPath(b);
    const aDepth = splitFolderPath(aPath).length;
    const bDepth = splitFolderPath(bPath).length;
    if (opts.prefer === 'shallow') return aDepth - bDepth || aPath.length - bPath.length;
    return bDepth - aDepth || aPath.length - bPath.length;
  });
  return matches[0] || null;
}

function childFolderExists(flatFolders, parentPath, childName) {
  const parent = normalizeFolderPath(parentPath).toLowerCase();
  const child = normalizeFolderPath(childName).toLowerCase();
  if (!parent || !child) return false;
  return (flatFolders || []).some(function(folder) {
    return getFolderPath(folder).toLowerCase() === parent + ' / ' + child;
  });
}

function folderLeafExists(flatFolders, childName) {
  const child = normalizeFolderPath(childName).toLowerCase();
  if (!child) return false;
  return (flatFolders || []).some(function(folder) {
    return normalizeFolderPath(folder && folder.name || '').toLowerCase() === child;
  });
}

function isGlobalTaxonomyLeaf(childName) {
  return /^(hmv|pmv|jav|3d|2d|asian|anime|music videos?)$/i.test(String(childName || '').trim());
}

function getParentPathForProfile(profile) {
  const parts = splitFolderPath(profile && profile.path || '');
  if (!parts.length) return '';
  const leaf = parts[parts.length - 1] || '';
  if (parts.length > 1 && GENERIC_MEDIA_LEAF.test(leaf)) return parts.slice(0, -1).join(' / ');
  return parts.slice(0, Math.max(1, parts.length - 1)).join(' / ');
}

function getPreferredMediaLeaf(item) {
  const meta = item.meta || item.richMeta || {};
  const ext = getItemExtension(item, meta);
  const format = String(item.format || '').toLowerCase();
  if (AUDIO_EXTENSIONS.has(ext) || format === 'mp3' || format === 'audio') return 'Audio';
  if (VIDEO_EXTENSIONS.has(ext) || format !== 'mp3') return 'Video';
  return '';
}

function getCreatorNameCandidate(item) {
  const meta = item.meta || item.richMeta || {};
  const raw = getItemCreator(item, meta);
  const cleaned = titleCaseFolderSegment(String(raw || '').replace(/^@+/, ''));
  if (!cleaned || cleaned.length < 3) return '';
  if (/^\d+$/.test(cleaned)) return '';
  if (/^(unknown|anonymous|user|artist|creator|channel)$/i.test(cleaned)) return '';
  return cleaned;
}

function buildNewFolderSuggestion(parentFolder, childName, confidence, reason, evidence, source) {
  const parentPath = getFolderPath(parentFolder);
  const leaf = cleanNewFolderSegment(childName);
  if (!parentFolder || !parentPath || !leaf) return null;
  const plan = splitFolderPath(parentPath).concat([leaf]).slice(0, 8);
  const proposedPath = plan.join(' / ');
  return {
    folderId: null,
    folderName: leaf,
    folderPath: proposedPath,
    parentFolderId: parentFolder.id || null,
    parentFolderPath: parentPath,
    folderPathPlan: plan,
    proposedFolderPath: proposedPath,
    isNew: true,
    confidence: Math.min(NEW_FOLDER_CONFIDENCE_CAP, Math.max(NEW_FOLDER_MIN_CONFIDENCE, Math.round(confidence || NEW_FOLDER_MIN_CONFIDENCE))),
    reason: reason,
    score: Math.round((confidence || NEW_FOLDER_MIN_CONFIDENCE) * 1.08),
    source: source || 'new-folder-plan',
    pathQuality: 'new-plan',
    mode: 'suggest',
    autoEligible: false,
    evidence: Array.from(new Set(evidence || ['new-folder-plan'])).slice(0, 8)
  };
}

function buildSourceClusterNewFolderSuggestions(item, flatFolders, profiles) {
  const meta = item.meta || item.richMeta || {};
  const urlTokens = getItemUrlTokens(item, meta);
  const leaf = getPreferredMediaLeaf(item);
  if (!urlTokens.length || !leaf) return [];

  const folderProfiles = profiles || getCombinedProfiles();
  const anchorScores = {};
  Object.keys(folderProfiles || {}).forEach(function(folderId) {
    const profile = folderProfiles[folderId] || {};
    const profileTokens = profile.urlTokens || {};
    let tokenMatches = 0;
    urlTokens.forEach(function(token) {
      if (profileTokens[token]) tokenMatches += profileTokens[token];
    });
    if (!tokenMatches) return;
    const anchorPath = getParentPathForProfile(profile);
    const parentFolder = findFolderByPath(flatFolders, anchorPath);
    if (!parentFolder) return;
    anchorScores[parentFolder.id] = anchorScores[parentFolder.id] || { folder: parentFolder, score: 0 };
    anchorScores[parentFolder.id].score += tokenMatches;
  });

  return Object.keys(anchorScores).map(function(key) {
    const entry = anchorScores[key];
    const parentPath = getFolderPath(entry.folder);
    if (childFolderExists(flatFolders, parentPath, leaf)) return null;
    const confidence = Math.min(90, 82 + Math.min(8, entry.score));
    return buildNewFolderSuggestion(
      entry.folder,
      leaf,
      confidence,
      'same source cluster; create missing ' + leaf + ' folder',
      ['source-cluster', 'missing-' + leaf.toLowerCase() + '-leaf', 'new-folder-plan'],
      'new-folder-plan'
    );
  }).filter(Boolean);
}

function buildTaxonomyNewFolderSuggestions(item, flatFolders) {
  const cls = libraryIndex.classifyItem(item);
  const suggestions = [];

  function push(parentFolder, childName, confidence, reason, evidence) {
    if (!parentFolder) return;
    const parentPath = getFolderPath(parentFolder);
    if (childFolderExists(flatFolders, parentPath, childName)) return;
    if (isGlobalTaxonomyLeaf(childName) && folderLeafExists(flatFolders, childName)) return;
    const suggestion = buildNewFolderSuggestion(parentFolder, childName, confidence, reason, evidence, 'new-folder-plan');
    if (suggestion) suggestions.push(suggestion);
  }

  const musicVideos = findFolderByPatterns(flatFolders, [/music videos?/], { prefer: 'shallow' });
  const pmvFolder = findFolderByPatterns(flatFolders, [/music videos?/, /\bpmv\b/], { prefer: 'shallow' });
  const music3dFolder = findFolderByPatterns(flatFolders, [/music videos?/, /\b3d\b/], { prefer: 'shallow' });
  const contentType = findFolderByPatterns(flatFolders, [/content type/], { prefer: 'shallow' });
  const creators = findFolderByPatterns(flatFolders, [/creators?/], { prefer: 'shallow' });

  if (cls.hmv) {
    push(musicVideos, 'HMV', 84, 'HMV signal under existing Music Videos parent', ['taxonomy', 'hmv', 'new-folder-plan']);
    if (!musicVideos) push(contentType, 'Music Videos', 76, 'music-video signal under Content Type parent', ['taxonomy', 'music-video', 'new-folder-plan']);
  }

  if (cls.pmv) {
    if (cls.asian) push(pmvFolder, 'Asian', 82, 'PMV + Asian signal under existing PMV parent', ['taxonomy', 'pmv', 'asian', 'new-folder-plan']);
    push(musicVideos, 'PMV', 84, 'PMV signal under existing Music Videos parent', ['taxonomy', 'pmv', 'new-folder-plan']);
    if (!musicVideos) push(contentType, 'Music Videos', 76, 'music-video signal under Content Type parent', ['taxonomy', 'music-video', 'new-folder-plan']);
  }

  if (cls.musicVideo && cls.threeD) {
    if (cls.anime) push(music3dFolder, 'Anime', 80, '3D anime music-video signal under existing 3D parent', ['taxonomy', '3d', 'anime', 'music-video', 'new-folder-plan']);
    push(musicVideos, '3D', 80, '3D music-video signal under existing Music Videos parent', ['taxonomy', '3d', 'music-video', 'new-folder-plan']);
  }

  if (cls.jav && !cls.hmv && !cls.pmv && !cls.musicVideo) {
    push(contentType, 'JAV', 82, 'JAV signal under Content Type parent', ['taxonomy', 'jav', 'new-folder-plan']);
  }

  if (!cls.musicVideo && cls.mediaType === 'video' && cls.threeD) {
    push(creators, '3D Animators', 76, '3D creator signal under existing Creators parent', ['taxonomy', '3d', 'creator', 'new-folder-plan']);
  }

  if (!cls.musicVideo && cls.mediaType === 'video' && cls.twoD) {
    push(creators, '2D Animators', 76, '2D creator signal under existing Creators parent', ['taxonomy', '2d', 'creator', 'new-folder-plan']);
  }

  const creatorName = getCreatorNameCandidate(item);
  if (creatorName && !cls.musicVideo && cls.mediaType === 'video') {
    const creatorParent = cls.threeD
      ? findFolderByPatterns(flatFolders, [/\b3d animators?\b/], { prefer: 'shallow' })
      : cls.twoD
        ? findFolderByPatterns(flatFolders, [/\b2d animators?\b/], { prefer: 'shallow' })
        : null;
    push(creatorParent, creatorName, 74, 'creator name under matching creator parent', ['creator', 'taxonomy', 'new-folder-plan']);
  }

  return suggestions;
}

function buildNewFolderSuggestions(item, index, profiles) {
  const active = index || getLibraryIndex();
  const flatFolders = getFlatFoldersFromIndex(active).filter(function(folder) { return folder && folder.id; });
  if (!flatFolders.length) return [];

  const suggestions = []
    .concat(buildSourceClusterNewFolderSuggestions(item, flatFolders, profiles))
    .concat(buildTaxonomyNewFolderSuggestions(item, flatFolders));

  suggestions.sort(function(a, b) {
    const rankDiff = suggestionRank(b) - suggestionRank(a);
    if (rankDiff) return rankDiff;
    return String(a.proposedFolderPath || '').localeCompare(String(b.proposedFolderPath || ''));
  });

  const seen = {};
  return suggestions.filter(function(suggestion) {
    const key = suggestionKey(suggestion);
    if (!key || seen[key]) return false;
    seen[key] = true;
    return true;
  }).slice(0, 3);
}

function buildFolderNameSuggestions(item, folders) {
  const folderList = (folders || []).filter(folder => folder && folder.id);
  if (!folderList.length) return [];

  const meta = item.meta || item.richMeta || {};
  const ext = getItemExtension(item, meta);
  const format = String(item.format || '').toLowerCase();
  const isAudio = AUDIO_EXTENSIONS.has(ext) || format === 'mp3' || format === 'audio';
  const isVideo = !isAudio && (VIDEO_EXTENSIONS.has(ext) || format !== 'mp3');
  const domain = getItemDomain(item, meta);
  const domainKeyword = getDomainKeyword(domain);
  const lookup = buildFolderLookup(folderList);
  const scored = [];

  folderList.forEach(function(folder) {
    const info = lookup[folder.id] || { id: folder.id, name: folder.name || '', path: folder.name || '' };
    const folderName = info.name || folder.name || '';
    const folderPath = info.path || folderName;
    const haystack = (folderPath + ' ' + folderName).toLowerCase();
    let score = 0;
    const reasons = [];

    if (isVideo) {
      if (/^videos?$/i.test(folderName)) {
        score += 86;
        reasons.push('folder named Videos');
      } else if (hasWord(haystack, 'videos')) {
        score += 74;
        reasons.push('video folder path');
      } else if (hasWord(haystack, 'video')) {
        score += 42;
        reasons.push('video folder name');
      }
    }

    if (isAudio) {
      if (/^audio$/i.test(folderName) || /^music$/i.test(folderName)) {
        score += 86;
        reasons.push('audio folder name');
      } else if (hasWord(haystack, 'audio') || hasWord(haystack, 'music')) {
        score += 74;
        reasons.push('audio folder path');
      }
    }

    if (domainKeyword && hasWord(haystack, domainKeyword)) {
      score += 65;
      reasons.push(domain);
    }

    if (hasWord(haystack, 'test') || hasWord(haystack, 'tests')) score -= 25;
    if (hasWord(haystack, 'editing')) score -= 10;
    if (score < 50) return;

    scored.push({
      folderId: folder.id,
      folderName: folderName,
      folderPath: folderPath,
      confidence: Math.max(50, Math.min(88, score)),
      reason: reasons.join(', ') || 'folder name match',
      score: score,
      source: 'folder-name',
      pathQuality: 'broad',
      mode: 'suggest',
      autoEligible: false
    });
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 2);
}

function suggestionRank(suggestion) {
  if (!suggestion) return 0;
  const score = Number(suggestion.score || 0);
  if (score > 0) return score;
  return Number(suggestion.confidence || 0);
}

function evidenceCount(suggestion, prefix) {
  const evidence = suggestion && suggestion.evidence || [];
  for (const part of evidence) {
    if (part.indexOf(prefix + ':') === 0) {
      const count = Number(part.slice(prefix.length + 1));
      return Number.isFinite(count) ? count : 0;
    }
  }
  return 0;
}

function hasSourceTokenEvidence(suggestion) {
  return evidenceCount(suggestion, 'source-token') > 0;
}

function hasStrongFolderEvidence(suggestion) {
  if (!suggestion || suggestion.source !== 'folder-signature') return false;
  const originCounts = suggestion.profileOriginCounts || {};
  if (Number(originCounts.history || 0) < 3) return false;
  const sourceTokens = evidenceCount(suggestion, 'source-token');
  const tagCount = evidenceCount(suggestion, 'tags');
  const titleCount = evidenceCount(suggestion, 'title');
  const evidence = suggestion.evidence || [];
  if (sourceTokens > 0 && (tagCount >= 2 || titleCount >= 4 || evidence.indexOf('creator') !== -1)) return true;
  if (evidenceCount(suggestion, 'tags') >= 3) return true;
  if (evidenceCount(suggestion, 'tags') >= 2 && evidenceCount(suggestion, 'title') >= 2) return true;
  if (evidenceCount(suggestion, 'title') >= 5 && suggestion.evidence && suggestion.evidence.indexOf('domain') !== -1) return true;
  return false;
}

function classifySuggestion(suggestion, nextSuggestion) {
  if (!suggestion) return suggestion;

  const currentRank = suggestionRank(suggestion);
  const nextRank = suggestionRank(nextSuggestion);
  const margin = nextSuggestion ? Math.round(currentRank - nextRank) : Math.round(currentRank);
  const confidence = Number(suggestion.confidence || 0);
  const source = suggestion.source || (suggestion.aiGenerated ? 'gemini' : 'local');
  const ambiguous = !!nextSuggestion && margin < AMBIGUITY_MARGIN_SCORE;

  suggestion.margin = margin;
  suggestion.source = source;
  suggestion.ambiguous = suggestion.ambiguous === true || ambiguous;

  if (!suggestion.pathQuality) {
    if (source === 'folder-signature') suggestion.pathQuality = 'signature';
    else if (source === 'source-cluster') suggestion.pathQuality = 'source-cluster';
    else if (source === 'library-taxonomy') suggestion.pathQuality = 'taxonomy';
    else if (source === 'new-folder-plan') suggestion.pathQuality = 'new-plan';
    else if (source === 'folder-name') suggestion.pathQuality = 'broad';
    else if (source === 'gemini') suggestion.pathQuality = suggestion.isNew ? 'new-plan' : 'ai';
    else suggestion.pathQuality = 'unverified';
  }

  const canAuto = !suggestion.isNew
    && !!suggestion.folderId
    && source === 'folder-signature'
    && !suggestion.ambiguous
    && confidence >= AUTO_CONFIDENCE_FLOOR
    && margin >= AUTO_MARGIN_SCORE
    && hasStrongFolderEvidence(suggestion);

  suggestion.autoEligible = canAuto;
  if (canAuto) {
    suggestion.mode = 'auto';
  } else if (confidence >= MIN_SUGGESTION_CONFIDENCE || source === 'source-cluster' || source === 'library-taxonomy' || source === 'new-folder-plan' || source === 'folder-name' || source === 'gemini') {
    suggestion.mode = 'suggest';
  } else {
    suggestion.mode = 'review';
  }

  if (suggestion.ambiguous && suggestion.mode === 'auto') {
    suggestion.mode = 'suggest';
    suggestion.autoEligible = false;
  }

  if (suggestion.ambiguous && confidence >= AI_CONFIDENCE_THRESHOLD) {
    suggestion.confidence = AI_CONFIDENCE_THRESHOLD - 1;
  }

  return suggestion;
}

function finalizeSuggestions(list) {
  const filtered = (list || []).filter(function(suggestion) {
    return suggestion && (suggestion.folderId || suggestion.isNew || suggestion.folderName);
  });
  filtered.sort(function(a, b) {
    const rankDiff = suggestionRank(b) - suggestionRank(a);
    if (rankDiff) return rankDiff;
    return Number(b.confidence || 0) - Number(a.confidence || 0);
  });
  filtered.forEach(function(suggestion, index) {
    classifySuggestion(suggestion, filtered[index + 1] || null);
  });
  return filtered;
}

// ── Main suggestion function ──

async function suggest(item, folders, treeContext) {
  // 1. Check trust rules first (instant, no API call)
  const matchedRule = matchRule(item);
  if (matchedRule) {
    return {
      suggestions: [{
        folderId: matchedRule.folderId,
        folderName: matchedRule.folderName,
        confidence: 99,
        reason: 'Trusted rule: ' + matchedRule.description,
        source: 'rule',
        pathQuality: 'rule',
        mode: 'auto',
        autoEligible: true,
        evidence: ['trusted-rule']
      }],
      rule: matchedRule
    };
  }

  // 2. Use active-library taxonomy before AI. This is fast and works before
  // any download-history rules exist.
  const scored = [];
  libraryIndex.getCategorySuggestions(item, getLibraryIndex()).forEach(function(suggestion) {
    mergeSuggestion(scored, Object.assign({}, suggestion, {
      score: Math.round((suggestion.confidence || 0) * 0.85),
      source: 'library-taxonomy',
      pathQuality: 'taxonomy',
      mode: 'suggest',
      autoEligible: false,
      evidence: ['taxonomy']
    }));
  });

  // 3. Score against active-library and download-history profiles
  const profiles = getCombinedProfiles();
  for (const [fid, profile] of Object.entries(profiles)) {
    if (profile.itemCount < 1) continue;
    const scoredProfile = scoreProfile(item, profile);
    if (scoredProfile.confidence >= MIN_SUGGESTION_CONFIDENCE) {
      mergeSuggestion(scored, {
        folderId: fid,
        folderName: profile.name,
        folderPath: profile.path || profile.name,
        confidence: scoredProfile.confidence,
        reason: buildReason(item, profile, scoredProfile),
        score: scoredProfile.score,
        source: 'folder-signature',
        pathQuality: 'signature',
        evidence: scoredProfile.evidence,
        evidenceMetrics: scoredProfile.metrics,
        profileOriginCounts: Object.assign({}, profile.profileOriginCounts || {})
      });
    }
  }

  buildSourceClusterSuggestions(item, getLibraryIndex(), profiles).forEach(function(suggestion) {
    mergeSuggestion(scored, suggestion);
  });

  buildNewFolderSuggestions(item, getLibraryIndex(), profiles).forEach(function(suggestion) {
    mergeSuggestion(scored, suggestion);
  });

  let ranked = finalizeSuggestions(scored);
  let top2 = ranked.slice(0, 2);

  // 3. AI is the primary engine — fires unless local is already confident (>70% with history)
  // With no history, topConfidence is 0, so AI always fires on a fresh library.
  const topConfidence = top2.length > 0 ? top2[0].confidence : 0;
  const topIsTentativeNewPlan = top2[0] && top2[0].isNew && top2[0].source === 'new-folder-plan' && topConfidence < 82;
  if ((topConfidence < AI_CONFIDENCE_THRESHOLD || topIsTentativeNewPlan) && aiSortModule && aiSortModule.isAvailable()) {
    try {
      const aiResult = await aiSortModule.suggest(item, folders || [], treeContext);
      if (aiResult) {
        const aiSuggestion = {
          folderId: aiResult.folderId || null,
          folderName: aiResult.folderName,
          folderPath: aiResult.folderPath || aiResult.folderName,
          parentFolderId: aiResult.parentFolderId || null,
          parentFolderPath: aiResult.parentFolderPath || '',
          folderPathPlan: aiResult.folderPathPlan || [],
          proposedFolderPath: aiResult.proposedFolderPath || '',
          confidence: aiResult.confidence || 70,
          reason: 'AI: ' + (aiResult.reason || 'content analysis'),
          isNew: aiResult.isNew || false,
          aiGenerated: true,
          source: 'gemini',
          pathQuality: aiResult.isNew ? 'new-plan' : 'ai',
          mode: 'suggest',
          autoEligible: false,
          evidence: ['gemini']
        };
        if (aiSuggestion.folderId) mergeSuggestion(scored, aiSuggestion);
        else scored.push(aiSuggestion);
        ranked = finalizeSuggestions(scored);
        top2 = ranked.slice(0, 2);
      }
    } catch (e) {
      // AI failure is non-fatal
    }
  }

  if (top2.length === 0) {
    const folderNameSuggestions = buildFolderNameSuggestions(item, folders);
    folderNameSuggestions.forEach(function(suggestion) {
      mergeSuggestion(scored, suggestion);
    });
    ranked = finalizeSuggestions(scored);
    top2 = ranked.slice(0, 2);
  }

  return { suggestions: top2, rule: null };
}

// ── Trust Rules ──

function matchRule(item) {
  const meta = item.meta || item.richMeta || {};
  for (const rule of data.rules) {
    if (matchSignal(rule.signal, item, meta)) return rule;
  }
  return null;
}

function matchSignal(signal, item, meta) {
  const parts = signal.split('+');
  return parts.every(part => {
    const [type, value] = part.split(':', 2);
    if (!value) return false;
    switch (type) {
      case 'uploader': return getItemCreator(item, meta) === value;
      case 'domain': {
        let d = meta.domain || '';
        if (!d && item.url) { try { d = new URL(item.url).hostname.replace(/^www\./, ''); } catch {} }
        return d === value;
      }
      case 'titleWord': return extractTitleWords(item.name || item.displayName).includes(value);
      case 'durationBucket': return getDurationBucket(meta.duration) === value;
      default: return false;
    }
  });
}

function createRule(prompt) {
  const rule = {
    id: 'r' + Date.now(),
    signal: prompt.signal,
    description: prompt.description,
    folderId: prompt.folderId,
    folderName: prompt.folderName,
    createdAt: new Date().toISOString()
  };
  data.rules.push(rule);
  // Mark decision as ruled so it doesn't re-prompt
  const dec = data.decisions.find(d => d.signal === prompt.signal && d.folderId === prompt.folderId);
  if (dec) dec.ruled = true;
  return rule;
}

function createRuleFromItem(item, folderId, folderName) {
  if (!item || !folderId) return null;
  const meta = item.meta || item.richMeta || {};
  const signal = extractStrongestSignal(item, meta);
  if (!signal) return null;

  const existing = data.rules.find(function(rule) {
    return rule.signal === signal && rule.folderId === folderId;
  });
  if (existing) return existing;

  const rule = createRule({
    signal: signal,
    description: buildTrustDescription(signal, folderName || ''),
    folderId: folderId,
    folderName: folderName || ''
  });
  save();
  return rule;
}

function dismissPrompt(signal) {
  const dec = data.decisions.find(d => d.signal === signal);
  if (dec) dec.dismissed = true;
}

function deleteRule(ruleId) {
  data.rules = data.rules.filter(r => r.id !== ruleId);
}

function getRules() { return data.rules; }

// ── Decision Tracking ──

function confirmChoice(item, folderId, folderName) {
  const meta = item.meta || item.richMeta || {};
  const threshold = (state.settings && state.settings.smartSortThreshold) || 5;

  // Determine strongest signal
  const signal = extractStrongestSignal(item, meta);
  if (!signal) return;

  // Find or create decision
  let dec = data.decisions.find(d => d.signal === signal && d.folderId === folderId);
  if (!dec) {
    dec = { signal, folderId, folderName, count: 0, lastUsed: '', prompted: false, dismissed: false, ruled: false };
    data.decisions.push(dec);
  }
  dec.count++;
  dec.folderName = folderName;
  dec.lastUsed = new Date().toISOString();

  // Check trust threshold
  if (dec.count >= threshold && !dec.prompted && !dec.dismissed && !dec.ruled) {
    // Check no existing rule for this signal
    const hasRule = data.rules.some(r => r.signal === signal);
    if (!hasRule) {
      dec.prompted = true;
      const description = buildTrustDescription(signal, folderName);
      if (callbacks.onTrustPrompt) {
        callbacks.onTrustPrompt({ signal, description, folderId, folderName });
      }
    }
  }

  save();
}

function extractStrongestSignal(item, meta) {
  // Priority: uploader > uploader+domain > domain > titleWord+duration
  const uploader = getItemCreator(item, meta);
  let domain = getItemDomain(item, meta);

  // Compound: uploader+domain (strongest — same person on same site)
  if (uploader && domain) return 'uploader:' + uploader + '+domain:' + domain;

  if (uploader) return 'uploader:' + uploader;
  if (domain) return 'domain:' + domain;

  // Fallback: top title word + duration bucket
  const words = extractTitleWords(item.name || item.displayName);
  const bucket = getDurationBucket(meta.duration);
  if (words.length > 0 && bucket !== 'unknown') {
    return 'titleWord:' + words[0] + '+durationBucket:' + bucket;
  }
  if (words.length > 0) return 'titleWord:' + words[0];

  return null;
}

function buildTrustDescription(signal, folderName) {
  const parts = signal.split('+');
  const descriptions = parts.map(part => {
    const [type, value] = part.split(':', 2);
    switch (type) {
      case 'uploader': return "'" + value + "' videos";
      case 'domain': return value + ' downloads';
      case 'titleWord': return "files with '" + value + "' in title";
      case 'durationBucket': {
        const labels = { short: 'under 5 min', medium: '5-20 min', long: '20-60 min', extra: 'over 1 hour' };
        return labels[value] || value;
      }
      default: return value;
    }
  });
  return 'Always sort ' + descriptions.join(' + ') + " to '" + folderName + "'?";
}

// ── Profile Garbage Collection ──

function pruneProfiles(activeFolderIds) {
  if (!activeFolderIds || !activeFolderIds.length) return;
  const activeSet = new Set(activeFolderIds);
  let pruned = 0;
  for (const fid of Object.keys(data.profiles)) {
    if (!activeSet.has(fid)) {
      delete data.profiles[fid];
      pruned++;
    }
  }
  // Also prune rules pointing to deleted folders
  const beforeRules = data.rules.length;
  data.rules = data.rules.filter(r => activeSet.has(r.folderId));
  // Also prune decisions pointing to deleted folders
  data.decisions = data.decisions.filter(d => activeSet.has(d.folderId));
  if (pruned > 0 || data.rules.length < beforeRules) save();
}

// ── Folder Comparison ──

function getProfile(folderId) {
  return getCombinedProfiles()[folderId] || null;
}

function getAllProfiles() {
  return getCombinedProfiles();
}

function resetTestState() {
  store = createEmptyStore();
  activeLibraryKey = 'default';
  activeLibraryPath = '';
  data = store.libraries.default;
  activeLibraryIndex = libraryIndex.createFolderOnlyIndex('', []);
  callbacks = {};
  aiSortModule = null;
  persistenceEnabled = false;
}

function setTestData(nextData) {
  store = createEmptyStore();
  store.libraries.default = cloneData(nextData);
  activeLibraryKey = 'default';
  activeLibraryPath = '';
  syncActiveData();
}

function getTestData() {
  return cloneData(data);
}

function setTestPersistenceEnabled(enabled) {
  persistenceEnabled = enabled !== false;
}

module.exports = {
  init, load, save, reset, setActiveLibrary, setLibraryIndex, getLibraryIndex,
  buildProfiles, updateProfile, pruneProfiles,
  buildProfilesFromLibraryItems,
  suggest, confirmChoice,
  createRule, createRuleFromItem, dismissPrompt, deleteRule, getRules,
  getProfile, getAllProfiles,
  __test: {
    reset: resetTestState,
    setData: setTestData,
    getData: getTestData,
    setPersistenceEnabled: setTestPersistenceEnabled,
    extractStrongestSignal: extractStrongestSignal,
    matchSignal: matchSignal,
    scoreItem: scoreItem,
    scoreProfile: scoreProfile,
    getDurationBucket: getDurationBucket,
    extractTitleWords: extractTitleWords,
    normalizeLibraryItem: normalizeLibraryItem,
    buildFolderNameSuggestions: buildFolderNameSuggestions,
    buildSourceClusterSuggestions: buildSourceClusterSuggestions,
    buildNewFolderSuggestions: buildNewFolderSuggestions,
    finalizeSuggestions: finalizeSuggestions,
    setLibraryIndex: setLibraryIndex,
    getLibraryIndex: getLibraryIndex,
    getCombinedProfiles: getCombinedProfiles
  }
};
