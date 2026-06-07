function cleanSegment(value) {
  return String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitFolderPath(value) {
  if (Array.isArray(value)) {
    return value.map(cleanSegment).filter(Boolean);
  }
  if (!value) return [];
  return String(value)
    .replace(/\\/g, '/')
    .replace(/\s*>\s*/g, '/')
    .split(/\s*\/\s*/)
    .map(cleanSegment)
    .filter(Boolean);
}

function truncateSegment(segment, maxLen) {
  var text = String(segment || '');
  var limit = Number(maxLen || 0);
  if (!limit || text.length <= limit) return text;
  if (limit <= 3) return text.slice(0, limit);
  return text.slice(0, limit - 3).trimEnd() + '...';
}

function compactBreadcrumb(value, options) {
  var opts = options || {};
  var segments = splitFolderPath(value);
  var segmentMax = Number(opts.segmentMax || 18);
  var maxVisible = Number(opts.maxVisible || 4);
  var displaySegments = segments.slice();

  if (segments.length > maxVisible) {
    displaySegments = segments.slice(0, 2).concat(['...'], segments.slice(-2));
  }

  var truncated = displaySegments.map(function(segment) {
    return segment === '...' ? segment : truncateSegment(segment, segmentMax);
  });

  return {
    segments: segments,
    displaySegments: truncated,
    display: truncated.join(' / '),
    full: segments.join(' / ')
  };
}

function getSuggestionPathSegments(suggestion, fallbackName) {
  var raw = [];
  if (suggestion && Array.isArray(suggestion.folderPathPlan)) {
    raw = suggestion.folderPathPlan.slice();
  }
  if (!raw.length && suggestion) {
    raw = splitFolderPath(suggestion.proposedFolderPath || suggestion.newFolderPath || suggestion.folderPath || '');
  }
  if (!raw.length && suggestion && suggestion.parentFolderPath) {
    raw = splitFolderPath(suggestion.parentFolderPath);
    raw.push(suggestion.folderName || fallbackName || '');
  }
  if (!raw.length && fallbackName) raw = [fallbackName];
  return raw.map(cleanSegment).filter(Boolean);
}

function normalizeSuggestion(suggestion) {
  var s = suggestion || {};
  var segments = getSuggestionPathSegments(s, s.folderName || '');
  var folderPath = s.folderPath || s.proposedFolderPath || s.newFolderPath || segments.join(' / ') || s.folderName || '';
  var compact = compactBreadcrumb(folderPath || segments);
  return {
    folderId: s.folderId || null,
    folderName: s.folderName || segments[segments.length - 1] || '',
    folderPath: compact.full || folderPath || '',
    pathSegments: compact.segments,
    compactPath: compact.display,
    parentFolderId: s.parentFolderId || null,
    parentFolderPath: s.parentFolderPath || '',
    confidence: Number(s.confidence || 0),
    reason: s.reason || '',
    isNew: s.isNew === true || !s.folderId,
    aiGenerated: s.aiGenerated === true,
    ambiguous: s.ambiguous === true,
    source: s.source || (s.aiGenerated ? 'gemini' : 'local'),
    mode: s.mode || 'suggest',
    autoEligible: s.autoEligible === true,
    pathQuality: s.pathQuality || '',
    margin: Number(s.margin || 0),
    evidence: Array.isArray(s.evidence) ? s.evidence.slice() : []
  };
}

function buildSortDecision(input) {
  var opts = input || {};
  var suggestion = opts.suggestion ? normalizeSuggestion(opts.suggestion) : null;
  var segments = opts.pathSegments && opts.pathSegments.length
    ? splitFolderPath(opts.pathSegments)
    : splitFolderPath(opts.folderPath || (suggestion && suggestion.folderPath) || opts.folderName || (suggestion && suggestion.folderName) || '');
  var compact = compactBreadcrumb(segments);
  var folderName = opts.folderName || (suggestion && suggestion.folderName) || segments[segments.length - 1] || '';
  var folderPath = opts.folderPath || compact.full || folderName;

  if (!folderPath && !folderName && !opts.folderId && !(suggestion && suggestion.folderId)) return null;

  return {
    mode: opts.mode || 'suggested',
    folderId: opts.folderId || (suggestion && suggestion.folderId) || null,
    folderName: folderName,
    folderPath: folderPath,
    pathSegments: compact.segments.length ? compact.segments : splitFolderPath(folderPath || folderName),
    compactPath: compact.display || folderPath || folderName,
    confidence: Number(opts.confidence == null ? (suggestion ? suggestion.confidence : 0) : opts.confidence),
    reason: opts.reason || (suggestion && suggestion.reason) || '',
    source: opts.source || (suggestion && suggestion.aiGenerated ? 'gemini' : 'local'),
    isNew: opts.isNew === true || (suggestion && suggestion.isNew === true) || false,
    edited: opts.edited === true,
    pathQuality: opts.pathQuality || (opts.suggestion && opts.suggestion.pathQuality) || '',
    margin: Number(opts.margin == null ? (opts.suggestion && opts.suggestion.margin || 0) : opts.margin),
    evidence: Array.isArray(opts.evidence) ? opts.evidence.slice() : (opts.suggestion && Array.isArray(opts.suggestion.evidence) ? opts.suggestion.evidence.slice() : []),
    decidedAt: opts.decidedAt || new Date().toISOString()
  };
}

function getHistorySortDecision(item) {
  if (!item || item.failed) return null;
  if (item.sortDecision) {
    return buildSortDecision(Object.assign({}, item.sortDecision, {
      decidedAt: item.sortDecision.decidedAt || item.date || new Date().toISOString()
    }));
  }
  if (item.folder || item.folderId) {
    return buildSortDecision({
      mode: 'folder',
      folderId: item.folderId || null,
      folderName: item.folder || '',
      folderPath: item.folder || '',
      decidedAt: item.date || new Date().toISOString()
    });
  }
  return null;
}

function getRangeStart(range, nowMs) {
  var now = Number(nowMs || Date.now());
  switch (range) {
    case 'day': return now - 24 * 60 * 60 * 1000;
    case 'week': return now - 7 * 24 * 60 * 60 * 1000;
    case 'month': return now - 30 * 24 * 60 * 60 * 1000;
    case 'year': return now - 365 * 24 * 60 * 60 * 1000;
    default: return 0;
  }
}

function filterSortHistory(items, range, nowMs) {
  var start = getRangeStart(range || 'month', nowMs);
  return (items || [])
    .map(function(item) {
      var decision = getHistorySortDecision(item);
      if (!decision) return null;
      var time = new Date(item.date || decision.decidedAt || 0).getTime();
      if (!Number.isFinite(time)) time = 0;
      if (start && time < start) return null;
      return {
        item: item,
        decision: decision,
        time: time
      };
    })
    .filter(Boolean)
    .sort(function(a, b) { return b.time - a.time; });
}

function groupSortHistory(records) {
  var groups = new Map();
  (records || []).forEach(function(record) {
    var key = (record.decision && (record.decision.folderPath || record.decision.folderName)) || 'No Folder';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  });
  return Array.from(groups.entries())
    .map(function(entry) {
      return { key: entry[0], items: entry[1] };
    })
    .sort(function(a, b) {
      if (b.items.length !== a.items.length) return b.items.length - a.items.length;
      return a.key.localeCompare(b.key);
    });
}

module.exports = {
  cleanSegment,
  splitFolderPath,
  truncateSegment,
  compactBreadcrumb,
  getSuggestionPathSegments,
  normalizeSuggestion,
  buildSortDecision,
  getHistorySortDecision,
  filterSortHistory,
  groupSortHistory
};
