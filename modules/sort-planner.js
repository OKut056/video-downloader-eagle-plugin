// Cost-first library sort planner.
// Local signals produce keep/move/create/review decisions; AI should only handle review/ambiguous cases.

const AUDIO_EXTS = new Set(['mp3', 'm4a', 'wav', 'ogg', 'aac', 'flac']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', 'm4v']);
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp']);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'official', 'video', 'audio',
  'full', 'hd', 'uhd', '4k', '8k', '1080p', '720p', 'download', 'final', 'copy'
]);

const DEFAULTS = {
  moveConfidence: 72,
  createConfidence: 68,
  minMargin: 14,
  maxExamples: 4
};

function normalizeText(value) {
  return String(value || '').trim().toLowerCase();
}

function toArray(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  if (typeof value === 'string') return value.split(',').map(function(part) { return part.trim(); }).filter(Boolean);
  return [];
}

function getExt(item) {
  var ext = item.ext || (item.meta && (item.meta.ext || item.meta.extension)) || '';
  if (!ext && item.filePath) {
    var fileMatch = String(item.filePath).match(/\.([a-z0-9]+)$/i);
    if (fileMatch) ext = fileMatch[1];
  }
  if (!ext && item.name) {
    var nameMatch = String(item.name).match(/\.([a-z0-9]+)$/i);
    if (nameMatch) ext = nameMatch[1];
  }
  return String(ext || '').replace(/^\./, '').toLowerCase();
}

function getMediaType(ext) {
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (IMAGE_EXTS.has(ext)) return 'image';
  return ext ? 'other' : 'unknown';
}

function getDomain(item, meta) {
  var domain = meta.domain || '';
  if (!domain && item.url) {
    try { domain = new URL(item.url).hostname.replace(/^www\./, ''); } catch (e) {}
  }
  return domain;
}

function getCreator(item, meta) {
  return meta.artist || meta.channel || meta.uploader || meta.creator || item.artist || item.metaChannel || item.metaUploader || '';
}

function getAlbum(item, meta) {
  return meta.album || item.album || '';
}

function looksLikeGarbageName(name) {
  var base = String(name || '').replace(/\.[a-z0-9]+$/i, '').trim();
  if (base.length < 4) return true;
  if (/^[0-9a-f]{8,}$/i.test(base)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(base)) return true;
  if (/^(img|vid|dsc|tmp|file|download|output|untitled)[-_ ]?\d*/i.test(base)) return true;
  if (/^\d{6,}$/.test(base)) return true;
  return false;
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

function flattenFolders(folders) {
  var flat = [];
  var byId = {};

  function visit(folder, parentId, parentPath) {
    if (!folder || !folder.id) return;
    var name = folder.name || '';
    var path = folder.folderPath || folder.path || (parentPath ? parentPath + ' / ' + name : name);
    var entry = {
      id: folder.id,
      name: name,
      parent: folder.parent || folder.parentId || parentId || null,
      path: path
    };
    flat.push(entry);
    byId[entry.id] = entry;
    (folder.children || []).forEach(function(child) { visit(child, entry.id, path); });
  }

  (folders || []).forEach(function(folder) { visit(folder, folder.parent || null, ''); });

  flat.forEach(function(folder) {
    if (!folder.path && folder.parent && byId[folder.parent]) {
      folder.path = byId[folder.parent].path + ' / ' + folder.name;
    }
  });

  return flat;
}

function buildFolderLookup(folders) {
  var flat = flattenFolders(folders);
  var byId = {};
  var byPath = {};
  flat.forEach(function(folder) {
    byId[folder.id] = folder;
    byPath[normalizeText(folder.path)] = folder;
  });
  return { flat: flat, byId: byId, byPath: byPath };
}

function isCatchallFolder(folder) {
  var text = normalizeText((folder && (folder.path || folder.name)) || '');
  return /\b(unsorted|inbox|dump|downloads?|needs review|review|to sort|misc)\b/.test(text);
}

function isWorkspaceOrTestFolder(folder) {
  var text = normalizeText((folder && (folder.path || folder.name)) || '');
  return /\b(test|tests|dev|development|plugin|plugins|work|coding|project|projects)\b/.test(text);
}

function scoreParentCandidate(folder, mediaType) {
  var path = normalizeText((folder && folder.path) || '');
  var name = normalizeText((folder && folder.name) || '');
  var score = 0;

  if (isCatchallFolder(folder)) score -= 50;
  if (isWorkspaceOrTestFolder(folder)) score -= 25;
  if (path.indexOf('media library') !== -1 || path.indexOf('library') !== -1) score += 20;

  if (mediaType === 'audio') {
    if (name === 'music') score += 24;
    if (name === 'audio') score += 16;
    if (path.indexOf('audio') !== -1) score += 14;
    if (path.indexOf('music') !== -1) score += 12;
    if (path.indexOf('artist') !== -1) score += 8;
  } else if (mediaType === 'video') {
    if (name === 'videos' || name === 'video') score += 24;
    if (path.indexOf('videos') !== -1 || path.indexOf('video') !== -1) score += 14;
    if (path.indexOf('creator') !== -1 || path.indexOf('channel') !== -1) score += 8;
  } else if (mediaType === 'image') {
    if (name === 'photos' || name === 'images') score += 24;
    if (path.indexOf('photos') !== -1 || path.indexOf('images') !== -1) score += 14;
    if (path.indexOf('artist') !== -1) score += 8;
  }

  // Prefer stable parent folders over overly deep leaves for creating new children.
  score -= Math.max(0, path.split('/').length - 3) * 2;
  return score;
}

function normalizeLibraryItem(item, folders) {
  var lookup = buildFolderLookup(folders);
  var folderIds = item.folderIds || item.folders || [];
  var folderId = item.folderId || folderIds[0] || null;
  var folder = folderId ? lookup.byId[folderId] : null;
  var meta = Object.assign({}, item.meta || item.richMeta || {});
  if (!meta.tags && item.tags) meta.tags = item.tags;
  if (!meta.artist && item.artist) meta.artist = item.artist;
  if (!meta.album && item.album) meta.album = item.album;
  if (!meta.duration && item.duration) meta.duration = item.duration;
  return Object.assign({}, item, {
    ext: getExt(Object.assign({}, item, { meta: meta })),
    folderId: folderId,
    folder: item.folder || (folder && folder.name) || '',
    folderPath: item.folderPath || (folder && folder.path) || '',
    meta: meta
  });
}

function extractSignals(item) {
  var meta = item.meta || item.richMeta || {};
  var ext = getExt(item);
  var mediaType = getMediaType(ext);
  var tags = toArray(meta.tags || item.tags).map(normalizeText);
  var creator = getCreator(item, meta);
  var album = getAlbum(item, meta);
  var domain = getDomain(item, meta);
  var titleWords = words(item.name || item.displayName);
  var garbageName = looksLikeGarbageName(item.name || item.displayName);

  return {
    ext: ext,
    mediaType: mediaType,
    creator: creator,
    creatorKey: normalizeText(creator),
    album: album,
    albumKey: normalizeText(album),
    domain: domain,
    domainKey: normalizeText(domain),
    tags: tags,
    titleWords: titleWords,
    garbageName: garbageName,
    hasUsefulSignals: !!(creator || domain || tags.length || (!garbageName && titleWords.length >= 2))
  };
}

function createProfile(folder) {
  return {
    folderId: folder.id,
    folderName: folder.name,
    folderPath: folder.path || folder.name,
    itemCount: 0,
    mediaTypes: {},
    extensions: {},
    creators: {},
    domains: {},
    tags: {},
    titleWords: {},
    examples: []
  };
}

function addToProfile(profile, item, maxExamples) {
  var signals = extractSignals(item);
  profile.itemCount++;
  increment(profile.mediaTypes, signals.mediaType);
  increment(profile.extensions, signals.ext);
  increment(profile.creators, signals.creatorKey);
  increment(profile.domains, signals.domainKey);
  signals.tags.slice(0, 12).forEach(function(tag) { increment(profile.tags, tag); });
  signals.titleWords.slice(0, 12).forEach(function(word) { increment(profile.titleWords, word); });
  if (profile.examples.length < maxExamples) {
    profile.examples.push({
      name: item.name || item.displayName || '',
      ext: signals.ext,
      creator: signals.creator,
      folderPath: item.folderPath || profile.folderPath
    });
  }
}

function buildProfileModel(items, folders, options) {
  var opts = Object.assign({}, DEFAULTS, options || {});
  var lookup = buildFolderLookup(folders);
  var profiles = {};
  var stats = { totalItems: 0, profiledItems: 0, unfiledItems: 0, folders: lookup.flat.length };

  (items || []).forEach(function(raw) {
    stats.totalItems++;
    var item = normalizeLibraryItem(raw, folders);
    if (!item.folderId || !lookup.byId[item.folderId]) {
      stats.unfiledItems++;
      return;
    }
    if (isCatchallFolder(lookup.byId[item.folderId])) {
      stats.unfiledItems++;
      return;
    }
    if (!profiles[item.folderId]) profiles[item.folderId] = createProfile(lookup.byId[item.folderId]);
    addToProfile(profiles[item.folderId], item, opts.maxExamples);
    stats.profiledItems++;
  });

  return {
    profiles: profiles,
    folders: lookup,
    stats: stats,
    options: opts
  };
}

function mapHitScore(map, key, maxScore, minCount) {
  if (!key || !map || !map[key] || map[key] < (minCount || 1)) return 0;
  return Math.min(maxScore, maxScore * Math.min(1, map[key] / 3));
}

function scoreProfile(item, profile) {
  var signals = extractSignals(item);
  var score = 0;
  var evidence = [];
  var pathText = normalizeText(profile.folderPath || profile.folderName);

  if (signals.mediaType === 'audio' && /\b(video|videos|photo|photos|image|images)\b/.test(pathText) && !/\b(audio|music|sound)\b/.test(pathText)) {
    score -= 30;
    evidence.push('folder-media-mismatch');
  } else if (signals.mediaType === 'video' && /\b(audio|music|photo|photos|image|images)\b/.test(pathText) && !/\b(video|videos|media)\b/.test(pathText)) {
    score -= 30;
    evidence.push('folder-media-mismatch');
  } else if (signals.mediaType === 'image' && /\b(audio|music|video|videos)\b/.test(pathText) && !/\b(image|images|photo|photos|artist)\b/.test(pathText)) {
    score -= 30;
    evidence.push('folder-media-mismatch');
  }

  var creatorScore = mapHitScore(profile.creators, signals.creatorKey, 42, 1);
  if (creatorScore) { score += creatorScore; evidence.push('creator'); }

  var domainScore = mapHitScore(profile.domains, signals.domainKey, 22, 1);
  if (domainScore) { score += domainScore; evidence.push('domain'); }

  var mediaCount = profile.mediaTypes[signals.mediaType] || 0;
  if (signals.mediaType !== 'unknown' && mediaCount) {
    var mediaShare = mediaCount / Math.max(1, profile.itemCount);
    if (mediaShare >= 0.5) {
      var mediaScore = mediaShare >= 0.65 ? 18 : 9;
      score += mediaScore;
      evidence.push('media:' + signals.mediaType);
    }
  }

  var extScore = mapHitScore(profile.extensions, signals.ext, 8, 1);
  if (extScore) { score += extScore; evidence.push('ext:' + signals.ext); }

  var tagMatches = 0;
  signals.tags.forEach(function(tag) {
    if (profile.tags[tag]) tagMatches++;
  });
  if (tagMatches) {
    score += Math.min(20, tagMatches * 5);
    evidence.push('tags:' + tagMatches);
  }

  var wordMatches = 0;
  if (!signals.garbageName) {
    signals.titleWords.forEach(function(word) {
      if (profile.titleWords[word]) wordMatches++;
    });
  }
  if (wordMatches) {
    score += Math.min(18, wordMatches * 4);
    evidence.push('title:' + wordMatches);
  }

  return {
    folderId: profile.folderId,
    folderName: profile.folderName,
    folderPath: profile.folderPath,
    score: Math.round(score),
    confidence: Math.min(99, Math.round(score)),
    evidence: evidence
  };
}

function rankItem(item, model) {
  var ranked = Object.keys(model.profiles).map(function(folderId) {
    return scoreProfile(item, model.profiles[folderId]);
  }).filter(function(result) {
    return result.score > 0;
  }).sort(function(a, b) {
    return b.score - a.score;
  });
  return ranked;
}

function inferParentForNewFolder(signals, model) {
  var folders = model.folders.flat;
  var creator = signals.creator || '';
  if (!creator) return null;

  function findPath(patterns) {
    return folders
      .filter(function(folder) {
        var path = normalizeText(folder.path);
        return patterns.every(function(pattern) { return path.indexOf(pattern) !== -1; });
      })
      .sort(function(a, b) { return scoreParentCandidate(b, signals.mediaType) - scoreParentCandidate(a, signals.mediaType); })[0] || null;
  }

  var parent = null;
  if (signals.mediaType === 'audio') {
    parent = findPath(['music', 'artist']) || findPath(['audio', 'music']) || findPath(['music']);
  } else if (signals.mediaType === 'video') {
    parent = findPath(['video', 'creator']) || findPath(['video']) || findPath(['media']);
  } else if (signals.mediaType === 'image') {
    parent = findPath(['artist']) || findPath(['image']) || findPath(['photo']);
  }

  if (!parent && folders.length <= 2) {
    var rootName = signals.mediaType === 'audio' ? 'Music' : signals.mediaType === 'video' ? 'Videos' : signals.mediaType === 'image' ? 'Images' : 'Sorted';
    return { id: null, name: rootName, path: rootName, missing: true };
  }

  return parent ? { id: parent.id, name: parent.name, path: parent.path, missing: false } : null;
}

function findExistingCreatorFolder(signals, model) {
  if (!signals.creator) return null;
  var creatorKey = normalizeText(signals.creator);
  var matches = model.folders.flat.filter(function(folder) {
    return normalizeText(folder.name) === creatorKey && !isCatchallFolder(folder);
  });
  if (!matches.length) return null;

  if (signals.mediaType === 'audio') {
    var audio = matches.find(function(folder) { return normalizeText(folder.path).indexOf('music') !== -1 || normalizeText(folder.path).indexOf('audio') !== -1; });
    if (audio) return audio;
  }
  if (signals.mediaType === 'video') {
    var video = matches.find(function(folder) { return normalizeText(folder.path).indexOf('video') !== -1 || normalizeText(folder.path).indexOf('media') !== -1; });
    if (video) return video;
  }
  if (signals.mediaType === 'image') {
    var image = matches.find(function(folder) { return normalizeText(folder.path).indexOf('image') !== -1 || normalizeText(folder.path).indexOf('photo') !== -1 || normalizeText(folder.path).indexOf('artist') !== -1; });
    if (image) return image;
  }
  return matches.length === 1 ? matches[0] : null;
}

function findSemanticFolder(signals, model) {
  var tagText = signals.tags.join(' ') + ' ' + signals.titleWords.join(' ') + ' ' + normalizeText(signals.album);
  if (signals.mediaType === 'audio' && /\b(soundtrack|ost|game)\b/.test(tagText)) {
    return model.folders.flat.find(function(folder) {
      var path = normalizeText(folder.path);
      return path.indexOf('music') !== -1 && path.indexOf('soundtrack') !== -1 && !isCatchallFolder(folder);
    }) || null;
  }
  return null;
}

function planItem(item, model, options) {
  var opts = Object.assign({}, DEFAULTS, model.options || {}, options || {});
  var normalized = normalizeLibraryItem(item, model.folders.flat);
  var signals = extractSignals(normalized);
  var ranked = rankItem(normalized, model);
  var top = ranked[0] || null;
  var second = ranked[1] || null;
  var margin = top && second ? top.score - second.score : top ? top.score : 0;

  if (!signals.hasUsefulSignals) {
    return {
      action: 'review',
      confidence: 0,
      reason: 'not enough metadata or usable filename',
      itemId: normalized.id || null,
      currentFolderId: normalized.folderId || null,
      candidates: ranked.slice(0, 3)
    };
  }

  if (top && top.confidence >= opts.moveConfidence && margin >= opts.minMargin) {
    var currentIsTop = normalized.folderId && normalized.folderId === top.folderId;
    return {
      action: currentIsTop ? 'keep' : 'move',
      confidence: top.confidence,
      reason: top.evidence.join(', '),
      itemId: normalized.id || null,
      currentFolderId: normalized.folderId || null,
      targetFolderId: top.folderId,
      targetFolderName: top.folderName,
      targetFolderPath: top.folderPath,
      margin: margin,
      candidates: ranked.slice(0, 3)
    };
  }

  if (top && top.confidence >= opts.moveConfidence && margin < opts.minMargin) {
    return {
      action: 'review',
      confidence: top.confidence,
      reason: 'ambiguous between folders',
      itemId: normalized.id || null,
      currentFolderId: normalized.folderId || null,
      candidates: ranked.slice(0, 3)
    };
  }

  var semanticFolder = findSemanticFolder(signals, model);
  if (semanticFolder) {
    return {
      action: normalized.folderId === semanticFolder.id ? 'keep' : 'move',
      confidence: opts.createConfidence + 8,
      reason: 'semantic folder pattern',
      itemId: normalized.id || null,
      currentFolderId: normalized.folderId || null,
      targetFolderId: semanticFolder.id,
      targetFolderName: semanticFolder.name,
      targetFolderPath: semanticFolder.path,
      margin: margin,
      candidates: ranked.slice(0, 3)
    };
  }

  var creatorFolder = findExistingCreatorFolder(signals, model);
  if (creatorFolder) {
    return {
      action: normalized.folderId === creatorFolder.id ? 'keep' : 'move',
      confidence: opts.createConfidence + 7,
      reason: 'existing creator folder',
      itemId: normalized.id || null,
      currentFolderId: normalized.folderId || null,
      targetFolderId: creatorFolder.id,
      targetFolderName: creatorFolder.name,
      targetFolderPath: creatorFolder.path,
      margin: margin,
      candidates: ranked.slice(0, 3)
    };
  }

  var parent = inferParentForNewFolder(signals, model);
  if (parent && signals.creator) {
    return {
      action: 'create-folder',
      confidence: opts.createConfidence,
      reason: 'creator pattern with inferred parent',
      itemId: normalized.id || null,
      currentFolderId: normalized.folderId || null,
      targetFolderName: signals.creator,
      parentFolderId: parent.id,
      parentFolderPath: parent.path,
      parentMissing: !!parent.missing,
      candidates: ranked.slice(0, 3)
    };
  }

  return {
    action: 'review',
    confidence: top ? top.confidence : 0,
    reason: top ? 'below confidence threshold' : 'no matching folder profile',
    itemId: normalized.id || null,
    currentFolderId: normalized.folderId || null,
    candidates: ranked.slice(0, 3)
  };
}

function analyzeLibrary(items, folders, options) {
  var model = buildProfileModel(items, folders, options);
  var summary = {
    total: 0,
    keep: 0,
    move: 0,
    createFolder: 0,
    review: 0,
    lowSignalReview: 0,
    ambiguousReview: 0,
    byAction: {},
    examples: []
  };

  (items || []).forEach(function(item) {
    var decision = planItem(item, model, options);
    summary.total++;
    if (decision.action === 'keep') summary.keep++;
    if (decision.action === 'move') summary.move++;
    if (decision.action === 'create-folder') summary.createFolder++;
    if (decision.action === 'review') {
      summary.review++;
      if (decision.reason.indexOf('not enough') !== -1) summary.lowSignalReview++;
      if (decision.reason.indexOf('ambiguous') !== -1) summary.ambiguousReview++;
    }
    summary.byAction[decision.action] = (summary.byAction[decision.action] || 0) + 1;
    if (summary.examples.length < 20 && decision.action !== 'keep') summary.examples.push(decision);
  });

  return { model: model, summary: summary };
}

module.exports = {
  buildProfileModel,
  buildFolderLookup,
  normalizeLibraryItem,
  extractSignals,
  rankItem,
  planItem,
  analyzeLibrary,
  looksLikeGarbageName,
  getMediaType,
  isCatchallFolder
};
