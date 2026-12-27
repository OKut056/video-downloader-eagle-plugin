#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const { assert, createRunner, ensureDir, writeJson } = require('./helpers/test-runner');
const { loadPluginSettings } = require('./helpers/settings');

const ROOT = path.resolve(__dirname, '..');
const aiSort = require(path.join(ROOT, 'modules', 'ai-sort'));
const state = require(path.join(ROOT, 'modules', 'state'));

const DEFAULT_LIBRARY = 'C:\\Users\\popco\\Documents\\Eagle Libraries\\Main.library';
const ADULT_DOMAIN_RE = /(porn|xvideos|xnxx|spankbang|pmvhaven|missav|jav|onlyfans|fansly)/i;
const ADULT_TEXT_RE = /\b(porn|nsfw|xxx|pmv|hentai|jav|onlyfans|fansly|deepthroat|blowjob|pussy|gooner|sex)\b/i;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function readJsonIfExists(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    return fallback;
  }
}

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function truncate(value, maxLength) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxLength) return text;
  return text.slice(0, Math.max(1, maxLength - 3)).trim() + '...';
}

function domainFromUrl(url) {
  try {
    return new URL(String(url || '')).hostname.replace(/^www\./, '');
  } catch (error) {
    return '';
  }
}

function isAdultLike(item) {
  const text = [
    item && item.name,
    item && item.displayName,
    item && item.url,
    item && item.folder,
    item && item.folderPath,
    item && item.folderPaths && item.folderPaths.join(' ')
  ].filter(Boolean).join(' ');
  return ADULT_DOMAIN_RE.test(text) || ADULT_TEXT_RE.test(text);
}

function safeDisplayName(item) {
  if (isAdultLike(item)) {
    const domain = domainFromUrl(item.url) || 'adult source';
    return '[adult title redacted: ' + domain + ']';
  }
  return truncate(item.name || item.displayName || '(untitled)', 100);
}

function flattenFolders(folders) {
  const out = [];
  function visit(nodes, parentId, parentPath) {
    (nodes || []).forEach(function(folder) {
      const folderPath = parentPath ? parentPath + ' / ' + folder.name : folder.name;
      const entry = {
        id: folder.id,
        name: folder.name,
        parent: parentId || folder.parent || null,
        folderPath: folderPath
      };
      out.push(entry);
      visit(folder.children || [], folder.id, folderPath);
    });
  }
  visit(folders || [], null, '');
  return out;
}

function buildFolderMap(flatFolders) {
  const map = {};
  flatFolders.forEach(function(folder) {
    if (folder.id) map[folder.id] = folder.folderPath || folder.name;
  });
  return map;
}

function loadLibrary(libraryPath, maxItems) {
  const metadataPath = path.join(libraryPath, 'metadata.json');
  const imagesPath = path.join(libraryPath, 'images');
  const metadata = readJsonIfExists(metadataPath, null);
  assert(metadata, 'missing Eagle library metadata: ' + metadataPath);
  const flatFolders = flattenFolders(metadata.folders || []);
  const folderMap = buildFolderMap(flatFolders);
  const dirs = fs.existsSync(imagesPath) ? fs.readdirSync(imagesPath, { withFileTypes: true }) : [];
  const items = [];
  let infoDirs = 0;

  for (const dir of dirs) {
    if (!dir.isDirectory() || !dir.name.endsWith('.info')) continue;
    infoDirs++;
    if (items.length >= maxItems) continue;
    const filePath = path.join(imagesPath, dir.name, 'metadata.json');
    try {
      const item = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (item.isDeleted) continue;
      item.infoDir = dir.name;
      item.folderPaths = (item.folders || []).map(function(id) { return folderMap[id] || id; });
      items.push(item);
    } catch (error) {}
  }

  return {
    libraryPath: libraryPath,
    metadata: metadata,
    flatFolders: flatFolders,
    folderMap: folderMap,
    infoDirs: infoDirs,
    items: items
  };
}

function treeContext(folders, limit) {
  return folders.slice(0, limit).map(function(folder) {
    return '- ' + (folder.folderPath || folder.name);
  }).join('\n');
}

function topCounts(items, getter, limit) {
  const counts = {};
  items.forEach(function(item) {
    const values = getter(item);
    (Array.isArray(values) ? values : [values]).forEach(function(value) {
      const key = String(value || '').trim();
      if (!key) return;
      counts[key] = (counts[key] || 0) + 1;
    });
  });
  return Object.entries(counts).sort(function(a, b) { return b[1] - a[1]; }).slice(0, limit);
}

function selectedFolder(item) {
  return item.folderPaths && item.folderPaths[0] || '';
}

function rootFolder(item) {
  const folder = selectedFolder(item);
  return folder ? folder.split(' / ')[0] : '';
}

function hasUsefulName(item) {
  const name = String(item.name || '').trim();
  if (!name || name.length < 3) return false;
  if (aiSort.isGarbageTitle(name)) return false;
  return true;
}

function hasEvidence(item) {
  return hasUsefulName(item) || !!item.url || !!(item.tags && item.tags.length) || !!item.annotation;
}

function addUniqueCandidate(list, item, label) {
  if (!item) return;
  const id = item.id || item.infoDir || item.name;
  if (list.some(function(existing) { return (existing.id || existing.infoDir || existing.name) === id; })) return;
  const copy = Object.assign({}, item);
  copy.probeLabel = label;
  list.push(copy);
}

function pickLibraryCandidates(items, wantedCount) {
  const candidates = [];
  const groups = [
    { label: 'profile/media cleanup', folder: /Media Library \/ Photos \/ Profile Pictures/i, name: /aesthetic|anime|icon|pin|download|purple/i },
    { label: 'minecraft memes', folder: /Media Library \/ Photos \/ Minecraft/i, name: /minecraft|meme|imgflip|maxresdefault/i },
    { label: 'design icon assets', folder: /Design Assets \/ Icon Sets/i, name: /japan|icon|flower|flag|sakura|ramen|google|coolicons/i },
    { label: 'creative project assets', folder: /Creative Projects/i, name: /overlay|transition|sfx|anime|film|glass/i },
    { label: 'plugin development assets', folder: /Work & Development \/ Plug Ins/i, name: /plugin|video|image|template|karasu|chisel|etch/i },
    { label: 'anime episode library', folder: /Entertainment \/ Anime/i, name: /mob|takt|episode|anime|ncop|nced/i },
    { label: 'audio/music library', folder: /Media Library \/ Audio/i, name: /music|song|sfx|sound|audio|alpha|electro/i },
    { label: 'video/gif library', folder: /Media Library \/ Videos/i, name: /gif|anime|video|clip/i }
  ];

  groups.forEach(function(group) {
    const exact = items.find(function(item) {
      return group.folder.test(selectedFolder(item)) && group.name.test(item.name || '') && hasEvidence(item);
    });
    addUniqueCandidate(candidates, exact, group.label);
  });

  const roots = {};
  items.forEach(function(item) {
    if (candidates.length >= wantedCount) return;
    if (!hasUsefulName(item) || !selectedFolder(item)) return;
    const root = rootFolder(item);
    if (!root || roots[root]) return;
    roots[root] = true;
    addUniqueCandidate(candidates, item, root + ' sample');
  });

  items.forEach(function(item) {
    if (candidates.length >= wantedCount) return;
    if (!hasEvidence(item) || !selectedFolder(item)) return;
    addUniqueCandidate(candidates, item, 'fallback named sample');
  });

  return candidates.slice(0, wantedCount);
}

function pickReviewCandidates(items, wantedCount) {
  return items.filter(function(item) {
    return selectedFolder(item) && aiSort.isGarbageTitle(item.name || '') && !item.url && !(item.tags && item.tags.length);
  }).slice(0, wantedCount).map(function(item) {
    const copy = Object.assign({}, item);
    copy.probeLabel = 'garbage-name review sample';
    return copy;
  });
}

function loadQueueItems() {
  const queuePath = path.join(ROOT, 'queue.json');
  const parsed = readJsonIfExists(queuePath, {});
  return Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : [];
}

function loadHistoryItems() {
  const historyPath = path.join(ROOT, 'history.json');
  const parsed = readJsonIfExists(historyPath, {});
  return Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : Array.isArray(parsed.history) ? parsed.history : [];
}

function pickIncomingCandidates(wantedCount) {
  const queue = loadQueueItems().filter(function(item) {
    return item && !item.failed && (item.name || item.displayName || item.url);
  }).slice(-8).reverse();
  const history = loadHistoryItems().filter(function(item) {
    return item && !item.failed && (item.name || item.url);
  }).slice(-16).reverse();
  const out = [];

  queue.forEach(function(item) {
    addUniqueCandidate(out, Object.assign({}, item, { probeLabel: 'recent queue/download' }), 'recent queue/download');
  });
  history.forEach(function(item) {
    if (out.length >= wantedCount) return;
    addUniqueCandidate(out, Object.assign({}, item, { probeLabel: 'recent history/download' }), 'recent history/download');
  });

  return out.slice(0, wantedCount);
}

function toAiItem(item) {
  const domain = domainFromUrl(item.url || item.thumbnailRemoteUrl || '');
  const tags = []
    .concat(item.tags || [])
    .concat(item.metaTags || [])
    .filter(Boolean)
    .slice(0, 10);
  const categories = []
    .concat(item.metaCategories || [])
    .filter(Boolean)
    .slice(0, 6);
  return {
    name: item.displayName || item.name || item.url || 'Untitled',
    displayName: item.displayName || item.name || '',
    ext: item.ext || item.format || '',
    url: item.url || '',
    meta: {
      domain: domain,
      uploader: item.uploader || item.metaUploader || item.metaChannel || '',
      channel: item.channel || item.metaChannel || item.metaUploader || '',
      tags: tags,
      categories: categories,
      description: item.annotation || item.metaDescription || '',
      duration: item.duration || item.metaDuration || item.richMeta && item.richMeta.duration || ''
    }
  };
}

function pathMatchesSuggested(currentPaths, suggestion) {
  const target = String(suggestion && (suggestion.folderPath || suggestion.proposedFolderPath || suggestion.folderName) || '').toLowerCase();
  if (!target) return false;
  return (currentPaths || []).some(function(pathValue) {
    const current = String(pathValue || '').toLowerCase();
    return current === target || current.indexOf(target + ' / ') === 0 || target.indexOf(current + ' / ') === 0;
  });
}

function normalizeSuggestion(result) {
  if (!result) return null;
  return {
    folderName: result.folderName || '',
    folderPath: result.folderPath || '',
    proposedFolderPath: result.proposedFolderPath || '',
    folderPathPlan: result.folderPathPlan || [],
    isNew: result.isNew === true,
    confidence: result.confidence || 0,
    reason: result.reason || ''
  };
}

function makeHistoryForReorg(items, limit) {
  return items.filter(function(item) {
    return selectedFolder(item);
  }).slice(0, limit).map(function(item) {
    return {
      name: item.name,
      url: item.url || '',
      folder: selectedFolder(item),
      tags: item.tags || []
    };
  });
}

function pickNoisyTitles(items, wantedCount) {
  const noisy = items.filter(function(item) {
    const name = String(item.name || '');
    if (!name || isAdultLike(item)) return false;
    return /(___| {2,}|\[|\]|\bhd\b|1080p|720p|4k|twitter|youtube|pin on|made w|imgflip|maxresdefault|download)/i.test(name);
  });
  return noisy.slice(0, wantedCount);
}

function writeMarkdownReport(filePath, report) {
  ensureDir(path.dirname(filePath));
  const lines = [];
  lines.push('# Live Gemini Library Identification');
  lines.push('');
  lines.push('- Library: ' + report.libraryPath);
  lines.push('- Items discovered: ' + report.libraryStats.infoDirs);
  lines.push('- Items scanned: ' + report.libraryStats.itemsScanned);
  lines.push('- Folders discovered: ' + report.libraryStats.folderCount);
  lines.push('- Gemini model: ' + report.model);
  lines.push('- Gemini calls attempted: ' + report.callsAttempted + '/' + report.maxCalls);
  lines.push('- Read-only: yes; no Eagle writes, file moves, renames, or folder creates were performed.');
  lines.push('');
  if (report.summaryText) {
    lines.push('## Library Summary');
    lines.push(report.summaryText);
    lines.push('');
  }
  lines.push('## Top Existing Buckets');
  report.libraryStats.topFolders.forEach(function(entry) {
    lines.push('- ' + entry[0] + ': ' + entry[1]);
  });
  lines.push('');
  lines.push('## Existing Item Identification');
  report.sortResults.forEach(function(item) {
    lines.push('- ' + item.label + ': ' + item.name);
    lines.push('  current: ' + (item.currentFolders.join(' | ') || '(none)'));
    if (item.suggestion) {
      lines.push('  Gemini: ' + (item.suggestion.folderPath || item.suggestion.proposedFolderPath || item.suggestion.folderName) + ' confidence=' + item.suggestion.confidence + ' status=' + item.status);
    } else {
      lines.push('  Gemini: no safe suggestion status=' + item.status);
    }
  });
  lines.push('');
  lines.push('## Incoming Download Identification');
  report.incomingResults.forEach(function(item) {
    lines.push('- ' + item.label + ': ' + item.name);
    if (item.suggestion) {
      lines.push('  Gemini: ' + (item.suggestion.folderPath || item.suggestion.proposedFolderPath || item.suggestion.folderName) + ' confidence=' + item.suggestion.confidence + ' status=' + item.status);
    } else {
      lines.push('  Gemini: no safe suggestion status=' + item.status);
    }
  });
  if (report.titleCleanup.length) {
    lines.push('');
    lines.push('## Title Cleanup');
    report.titleCleanup.forEach(function(item) {
      lines.push('- ' + item.before + ' -> ' + (item.after || '(no change)'));
    });
  }
  if (report.reorgSuggestions.length) {
    lines.push('');
    lines.push('## Reorg Suggestions');
    report.reorgSuggestions.forEach(function(item) {
      if (item.action === 'merge') lines.push('- merge: ' + item.from.join(' + ') + ' -> ' + item.into + ' (' + item.reason + ')');
      else if (item.action === 'create') lines.push('- create: ' + item.name + ' (' + item.reason + ')');
      else if (item.action === 'rename') lines.push('- rename: ' + item.from + ' -> ' + item.to + ' (' + item.reason + ')');
      else if (item.action === 'split') lines.push('- split: ' + item.folder + ' -> ' + (item.children || []).join(', ') + ' (' + item.reason + ')');
    });
  }
  if (report.skipped.length) {
    lines.push('');
    lines.push('## Skipped');
    report.skipped.forEach(function(item) {
      lines.push('- ' + item);
    });
  }
  lines.push('');
  lines.push('## API Log');
  report.apiLog.forEach(function(entry) {
    lines.push('- ' + entry.feature + ' ' + (entry.success ? 'ok' : 'failed') + ' ' + entry.durationMs + 'ms model=' + entry.model + (entry.error ? ' error=' + entry.error : ''));
  });
  fs.writeFileSync(filePath, lines.join('\n') + '\n');
}

const cli = parseArgs(process.argv.slice(2));
const libraryPath = path.resolve(cli.library || DEFAULT_LIBRARY);
const scanItems = positiveInt(cli['scan-items'], 40000);
const maxCalls = positiveInt(cli['max-calls'], 22);
const librarySamples = positiveInt(cli['library-samples'], 10);
const reviewSamples = positiveInt(cli['review-samples'], 2);
const incomingSamples = positiveInt(cli['incoming-samples'], 5);
const titleSamples = positiveInt(cli['title-samples'], 4);
const folderLimit = positiveInt(cli['folder-limit'], 320);
const reportPath = path.resolve(ROOT, cli.report || path.join('.test-output', 'ai-gemini-library-identify-report.json'));
const markdownPath = path.resolve(ROOT, cli.markdown || path.join('.test-output', 'ai-gemini-library-identify-report.md'));
const settings = loadPluginSettings(ROOT);

if (aiSort.normalizeGeminiApiKeySettings) aiSort.normalizeGeminiApiKeySettings(settings);
state.settings = {
  geminiApiKey: settings.geminiApiKey || '',
  geminiApiKeys: settings.geminiApiKeys || [],
  geminiActiveKeyIndex: settings.geminiActiveKeyIndex || 0,
  geminiModel: aiSort.normalizeModelName(cli.model || settings.geminiModel || aiSort.DEFAULT_GEMINI_MODEL),
  smartSort: true
};
aiSort.clearLog();

const model = state.settings.geminiModel;
const library = loadLibrary(libraryPath, scanItems);
const context = treeContext(library.flatFolders, folderLimit);
const keySummary = aiSort.getGeminiKeySummary();
const report = {
  startedAt: new Date().toISOString(),
  libraryPath: libraryPath,
  model: model,
  maxCalls: maxCalls,
  callsAttempted: 0,
  geminiKeys: {
    total: keySummary.total,
    available: keySummary.available,
    quotaBlocked: keySummary.quotaBlocked,
    activeMasked: keySummary.active && keySummary.active.masked || ''
  },
  libraryStats: {
    infoDirs: library.infoDirs,
    itemsScanned: library.items.length,
    folderCount: library.flatFolders.length,
    topExtensions: topCounts(library.items, function(item) { return item.ext || '(none)'; }, 15),
    topFolders: topCounts(library.items, function(item) { return item.folderPaths || []; }, 20),
    garbageNameCount: library.items.filter(function(item) { return aiSort.isGarbageTitle(item.name || ''); }).length,
    withUrlCount: library.items.filter(function(item) { return !!item.url; }).length,
    withTagsCount: library.items.filter(function(item) { return item.tags && item.tags.length; }).length
  },
  summaryText: '',
  sortResults: [],
  incomingResults: [],
  titleCleanup: [],
  reorgSuggestions: [],
  skipped: []
};

function spend(label) {
  if (report.callsAttempted >= maxCalls) {
    report.skipped.push(label + ': call budget exhausted');
    return false;
  }
  report.callsAttempted++;
  return true;
}

async function callGemini(label, fn) {
  if (!spend(label)) return null;
  return fn();
}

async function identifyItem(item, list) {
  const result = await callGemini('sort ' + safeDisplayName(item), function() {
    return aiSort.suggest(toAiItem(item), library.flatFolders, context);
  });
  const suggestion = normalizeSuggestion(result);
  const status = !suggestion ? 'review' :
    pathMatchesSuggested(item.folderPaths || [], suggestion) ? 'matches-current-folder' :
    suggestion.isNew ? 'new-folder-suggestion' :
    suggestion.confidence < 65 ? 'review-low-confidence' :
    'different-existing-folder';
  list.push({
    label: item.probeLabel || 'sample',
    id: item.id || '',
    name: safeDisplayName(item),
    ext: item.ext || item.format || '',
    currentFolders: item.folderPaths || (item.folder ? [item.folder] : []),
    sourceDomain: domainFromUrl(item.url || ''),
    status: status,
    suggestion: suggestion
  });
}

const runner = createRunner();

runner.test('Gemini key responds', async () => {
  assert(aiSort.isKeyConfigured(), 'No Gemini API key configured');
  const result = await callGemini('connection', function() {
    return aiSort.testConnection();
  });
  assert(result && result.ok, 'Gemini connection failed: ' + (result && result.error || 'unknown'));
});

runner.test('Gemini summarizes current Eagle folder structure', async () => {
  const result = await callGemini('library summary', function() {
    return aiSort.generateSummary(context, []);
  });
  assert(result && result.length >= 20, 'expected library summary');
  report.summaryText = truncate(result, 700);
});

runner.test('Gemini identifies existing live library samples', async () => {
  const candidates = pickLibraryCandidates(library.items, librarySamples).concat(pickReviewCandidates(library.items, reviewSamples));
  assert(candidates.length > 0, 'expected live library candidates');
  for (let i = 0; i < candidates.length; i++) {
    await identifyItem(candidates[i], report.sortResults);
  }
});

runner.test('Gemini identifies recent/incoming download samples', async () => {
  const incoming = pickIncomingCandidates(incomingSamples);
  if (!incoming.length) {
    report.skipped.push('incoming downloads: no queue/history candidates found');
    return;
  }
  for (let i = 0; i < incoming.length; i++) {
    await identifyItem(incoming[i], report.incomingResults);
  }
});

runner.test('Gemini cleans noisy real library titles', async () => {
  const noisy = pickNoisyTitles(library.items, titleSamples);
  for (let i = 0; i < noisy.length; i++) {
    const item = noisy[i];
    const cleaned = await callGemini('title cleanup ' + safeDisplayName(item), function() {
      return aiSort.cleanTitle(toAiItem(item));
    });
    report.titleCleanup.push({
      before: safeDisplayName(item),
      after: cleaned ? truncate(cleaned, 100) : null
    });
  }
});

runner.test('Gemini suggests library reorg actions from live metadata', async () => {
  const history = makeHistoryForReorg(library.items, 5000);
  const suggestions = await callGemini('library reorg', function() {
    return aiSort.analyzeReorg(history, library.flatFolders);
  });
  if (Array.isArray(suggestions)) {
    report.reorgSuggestions = suggestions;
  }
});

(async function main() {
  let summary;
  try {
    summary = await runner.run();
    report.finishedAt = new Date().toISOString();
    report.summary = summary;
    report.stats = aiSort.getStats();
    report.apiLog = aiSort.getLog().map(function(entry) {
      return {
        feature: entry.feature,
        success: entry.success,
        error: entry.error,
        durationMs: entry.durationMs,
        model: entry.model,
        structuredOutput: entry.structuredOutput
      };
    });
    writeJson(reportPath, report);
    writeMarkdownReport(markdownPath, report);
    console.log('json report ' + path.relative(ROOT, reportPath).replace(/\\/g, '/'));
    console.log('markdown report ' + path.relative(ROOT, markdownPath).replace(/\\/g, '/'));
  } finally {
    try { aiSort.__test.reset(); } catch (error) {}
  }
})();
