const fs = require('fs');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');

const libraryIndex = require('../modules/library-index');
const smartSort = require('../modules/smart-sort');

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', 'm4v', 'wmv']);
const DEFAULT_SAMPLE_PER_GROUP = 12;
const DEFAULT_DYNAMIC_GROUPS = 6;
const DEFAULT_DYNAMIC_SAMPLE = 8;

const TARGET_GROUPS = [
  { id: 'hmv', label: 'HMV', pattern: /content type \/ music videos \/ hmv\b/i },
  { id: 'pmv', label: 'PMV', pattern: /content type \/ music videos \/ pmv\b/i },
  { id: 'music_3d', label: 'Music 3D', pattern: /content type \/ music videos \/ 3d\b/i },
  { id: 'creator_3d', label: 'Creator 3D', pattern: /creators \/ 3d animators\b/i },
  { id: 'creator_2d', label: 'Creator 2D', pattern: /creators \/ 2d animators\b/i },
  { id: 'jav', label: 'JAV', pattern: /(^| \/ )jav( \/ |$)/i },
  { id: 'platform_creator', label: 'Creator Platform', pattern: /onlyfans|only fans|fansly/i },
  { id: 'cosplay', label: 'Cosplay', pattern: /cosplay|cosplayers/i }
];

function hash(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 12);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value || {}));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function normalizePath(value) {
  return libraryIndex.normalizePath(value);
}

function splitPath(value) {
  return normalizePath(value).split(' / ').map(part => part.trim()).filter(Boolean);
}

function toArray(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  if (typeof value === 'string') return value.split(',').map(part => part.trim()).filter(Boolean);
  return [];
}

function getExtFromName(name) {
  const match = String(name || '').match(/\.([a-z0-9]+)$/i);
  return match ? match[1].toLowerCase() : '';
}

function getExt(item) {
  const raw = item.ext || item.extension || (item.meta && (item.meta.ext || item.meta.extension)) || '';
  return String(raw || getExtFromName(item.name || item.filePath || '')).replace(/^\./, '').toLowerCase();
}

function getUrl(item) {
  const meta = item.meta || item.richMeta || {};
  return item.url || item.sourceUrl || item.webUrl || meta.url || meta.sourceUrl || '';
}

function getDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch (e) {
    return '';
  }
}

function makeInputItem(item) {
  const meta = item.meta || item.richMeta || {};
  const url = getUrl(item);
  return {
    name: item.name || item.displayName || item.title || '',
    displayName: item.displayName || item.name || item.title || '',
    url: url,
    ext: getExt(item),
    meta: {
      domain: getDomain(url) || meta.domain || '',
      tags: toArray(meta.tags || item.tags),
      categories: toArray(meta.categories || item.categories),
      duration: meta.duration || item.duration || 0,
      channel: meta.channel || item.channel || '',
      uploader: meta.uploader || item.uploader || '',
      artist: meta.artist || item.artist || '',
      creator: meta.creator || item.creator || ''
    }
  };
}

function candidateScore(candidate) {
  return (candidate.hasUrl ? 8 : 0) +
    (candidate.hasTags ? 4 : 0) +
    (candidate.duration ? 2 : 0) +
    (candidate.domain ? 1 : 0);
}

function addCandidate(samples, groupId, candidate, limit) {
  if (!samples[groupId]) samples[groupId] = [];
  const list = samples[groupId];
  if (list.length < limit) {
    list.push(candidate);
    return;
  }
  let weakestIndex = -1;
  let weakestScore = Infinity;
  list.forEach((existing, index) => {
    const score = candidateScore(existing);
    if (score < weakestScore) {
      weakestScore = score;
      weakestIndex = index;
    }
  });
  if (candidateScore(candidate) > weakestScore && weakestIndex >= 0) list[weakestIndex] = candidate;
}

function gradeSuggestion(top, expectedPath) {
  if (!top || !expectedPath) return 'miss';
  const actual = normalizePath(top.folderPath || top.proposedFolderPath || top.path || top.folderName || '').toLowerCase();
  const expected = normalizePath(expectedPath).toLowerCase();
  if (actual === expected) return 'exact';
  if (actual && (expected.startsWith(actual + ' / ') || actual.startsWith(expected + ' / '))) return 'parent-child';
  return 'miss';
}

function average(rows, key) {
  const values = rows.map(row => Number(row[key] || 0)).filter(value => Number.isFinite(value));
  if (!values.length) return 0;
  return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2));
}

function summarize(rows) {
  const sourceCounts = {};
  rows.forEach(row => {
    sourceCounts[row.source || 'none'] = (sourceCounts[row.source || 'none'] || 0) + 1;
  });
  return {
    total: rows.length,
    exact: rows.filter(row => row.grade === 'exact').length,
    parentChild: rows.filter(row => row.grade === 'parent-child').length,
    miss: rows.filter(row => row.grade === 'miss').length,
    auto: rows.filter(row => row.mode === 'auto').length,
    suggested: rows.filter(row => row.mode === 'suggest').length,
    autoMiss: rows.filter(row => row.mode === 'auto' && row.grade === 'miss').length,
    avgConfidence: average(rows, 'confidence'),
    sources: sourceCounts
  };
}

function groupSummary(rows) {
  const result = {};
  Array.from(new Set(rows.map(row => row.group))).sort().forEach(group => {
    result[group] = summarize(rows.filter(row => row.group === group));
  });
  return result;
}

async function* readJsonLines(filePath, maxItems) {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let count = 0;
  for await (const line of rl) {
    if (!line.trim()) continue;
    if (maxItems && count >= maxItems) break;
    try {
      count++;
      yield JSON.parse(line);
    } catch (e) {}
  }
}

async function* readImageMetadata(libraryPath, maxItems) {
  const imageDir = path.join(libraryPath, 'images');
  if (!fs.existsSync(imageDir)) return;
  let count = 0;
  for (const name of fs.readdirSync(imageDir)) {
    if (!name.endsWith('.info')) continue;
    if (maxItems && count >= maxItems) break;
    const filePath = path.join(imageDir, name, 'metadata.json');
    if (!fs.existsSync(filePath)) continue;
    try {
      count++;
      yield JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {}
  }
}

async function writeDirectCache(libraryPath, outDir, maxItems) {
  ensureDir(outDir);
  const outPath = path.join(outDir, 'multi-library-direct-cache-' + hash(libraryPath) + '.jsonl');
  const lines = [];
  for await (const item of readImageMetadata(libraryPath, maxItems)) {
    lines.push(JSON.stringify(item));
  }
  fs.writeFileSync(outPath, lines.join('\n') + (lines.length ? '\n' : ''));
  return { cachePath: outPath, itemCount: lines.length };
}

function loadFolders(libraryPath) {
  const metadataPath = path.join(libraryPath, 'metadata.json');
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  return metadata.folders || [];
}

function cloneIndexWithoutProfiles(index, removedIds) {
  const next = clone(index);
  next.profiles = clone(index.profiles || {});
  removedIds.forEach(id => { delete next.profiles[id]; });
  return next;
}

function idsMatchingPattern(index, pattern) {
  const ids = new Set();
  (index.flatFolders || []).forEach(folder => {
    const folderPath = normalizePath(folder.path || folder.folderPath || folder.name || '');
    if (pattern.test(folderPath)) ids.add(folder.id);
  });
  return ids;
}

function idsUnderPrefix(index, prefix) {
  const normalizedPrefix = normalizePath(prefix).toLowerCase();
  const ids = new Set();
  (index.flatFolders || []).forEach(folder => {
    const folderPath = normalizePath(folder.path || folder.folderPath || folder.name || '').toLowerCase();
    if (folderPath === normalizedPrefix || folderPath.startsWith(normalizedPrefix + ' / ')) ids.add(folder.id);
  });
  return ids;
}

function buildTreeContext(folders) {
  const flat = libraryIndex.flattenFolders(folders);
  const byId = {};
  const roots = [];
  flat.forEach(folder => {
    byId[folder.id] = Object.assign({}, folder, { children: [] });
  });
  flat.forEach(folder => {
    const entry = byId[folder.id];
    const parentId = folder.parent || folder.parentId || null;
    if (parentId && byId[parentId]) byId[parentId].children.push(entry);
    else roots.push(entry);
  });
  return roots;
}

function removeFoldersByIds(folders, removedIds) {
  const ids = removedIds || new Set();
  return (folders || [])
    .filter(folder => folder && !ids.has(folder.id))
    .map(folder => {
      const next = Object.assign({}, folder);
      next.children = removeFoldersByIds(folder.children || [], ids);
      return next;
    });
}

function buildVisibleIndex(baseIndex, visibleFolders) {
  const visibleFlat = libraryIndex.flattenFolders(visibleFolders);
  const visibleIds = new Set(visibleFlat.map(folder => folder.id));
  const next = clone(baseIndex);
  next.flatFolders = visibleFlat;
  next.folders = libraryIndex.buildFolderLookup(visibleFolders);
  next.profiles = {};
  Object.keys(baseIndex.profiles || {}).forEach(folderId => {
    if (visibleIds.has(folderId)) next.profiles[folderId] = clone(baseIndex.profiles[folderId]);
  });
  next.missingFolderSimulation = true;
  return next;
}

function getFolderPaths(folderIds, folderById) {
  return folderIds
    .map(id => folderById[id])
    .filter(Boolean)
    .map(folder => normalizePath(folder.path || folder.folderPath || folder.name || ''));
}

function makeCandidate(item, expectedFolderId, expectedFolderPath, group, branchPrefix) {
  const input = makeInputItem(item);
  const tags = toArray(item.tags || (item.meta && item.meta.tags));
  return {
    groupId: group.id,
    group: group.label,
    branchPrefix: branchPrefix || '',
    sourceHash: hash(item.id + '|' + (item.name || item.displayName || '')),
    expectedFolderId: expectedFolderId,
    expectedFolderPath: expectedFolderPath,
    expectedPathHash: hash(expectedFolderPath),
    expectedPathDepth: splitPath(expectedFolderPath).length,
    input: input,
    hasUrl: !!getUrl(item),
    domain: getDomain(getUrl(item)),
    hasTags: tags.length > 0,
    tagCount: tags.length,
    duration: Number((item.meta && item.meta.duration) || item.duration || 0),
    ext: getExt(item)
  };
}

async function prepareLibrary(libraryPath, outDir, maxItems) {
  const folders = loadFolders(libraryPath);
  const cachePath = libraryIndex.__test.findBestCacheFile(libraryPath);
  if (cachePath) {
    return { folders, cachePath, itemSource: 'eagle-cache', directItemCount: 0 };
  }
  const direct = await writeDirectCache(libraryPath, outDir, maxItems);
  return { folders, cachePath: direct.cachePath, itemSource: 'image-metadata', directItemCount: direct.itemCount };
}

async function evaluateLibrary(libraryPath, options) {
  const startedAt = Date.now();
  const prepared = await prepareLibrary(libraryPath, options.outDir, options.maxItems);
  const folders = prepared.folders;
  const flatFolders = libraryIndex.flattenFolders(folders);
  const folderById = {};
  flatFolders.forEach(folder => {
    if (folder && folder.id) folderById[folder.id] = folder;
  });

  const rebuiltIndex = await libraryIndex.rebuildIndex({
    libraryPath,
    folders,
    cachePath: prepared.cachePath,
    maxItems: options.maxItems
  });

  const targetSamples = {};
  TARGET_GROUPS.forEach(group => { targetSamples[group.id] = []; });
  const dynamicCounts = {};
  const dynamicSamples = {};
  const scan = {
    scanned: 0,
    active: 0,
    videos: 0,
    linkedVideos: 0,
    unlinkedVideos: 0,
    targetVideos: {},
    targetLinkedVideos: {}
  };
  TARGET_GROUPS.forEach(group => {
    scan.targetVideos[group.label] = 0;
    scan.targetLinkedVideos[group.label] = 0;
  });

  for await (const item of readJsonLines(prepared.cachePath, options.maxItems)) {
    scan.scanned++;
    if (!item || item.isDeleted) continue;
    scan.active++;
    const ext = getExt(item);
    if (!VIDEO_EXTENSIONS.has(ext)) continue;
    scan.videos++;
    const hasUrl = !!getUrl(item);
    if (hasUrl) scan.linkedVideos++;
    else scan.unlinkedVideos++;

    const folderIds = item.folderIds || item.folders || [];
    const folderPaths = getFolderPaths(folderIds, folderById);
    if (!folderPaths.length) continue;

    TARGET_GROUPS.forEach(group => {
      const matchIndex = folderPaths.findIndex(folderPath => group.pattern.test(folderPath));
      if (matchIndex < 0) return;
      scan.targetVideos[group.label]++;
      if (hasUrl) scan.targetLinkedVideos[group.label]++;
      if (!hasUrl && options.linkedOnly) return;
      const expectedFolderId = folderIds[matchIndex] || folderIds[0];
      const expectedFolderPath = folderPaths[matchIndex] || folderPaths[0];
      addCandidate(
        targetSamples,
        group.id,
        makeCandidate(item, expectedFolderId, expectedFolderPath, group, ''),
        options.samplePerGroup
      );
    });

    if (hasUrl || !options.linkedOnly) {
      const primaryPath = folderPaths[0];
      const branch = splitPath(primaryPath).slice(0, 2).join(' / ');
      if (branch) {
        dynamicCounts[branch] = (dynamicCounts[branch] || 0) + 1;
        addCandidate(
          dynamicSamples,
          branch,
          makeCandidate(item, folderIds[0], primaryPath, {
            id: 'dynamic:' + hash(branch),
            label: 'Dynamic Branch ' + hash(branch)
          }, branch),
          options.dynamicSample
        );
      }
    }
  }

  const selected = [];
  TARGET_GROUPS.forEach(group => {
    (targetSamples[group.id] || [])
      .sort((a, b) => candidateScore(b) - candidateScore(a) || a.sourceHash.localeCompare(b.sourceHash))
      .slice(0, options.samplePerGroup)
      .forEach(candidate => selected.push(candidate));
  });
  Object.keys(dynamicCounts)
    .sort((a, b) => dynamicCounts[b] - dynamicCounts[a])
    .slice(0, options.dynamicGroups)
    .forEach(branch => {
      (dynamicSamples[branch] || [])
        .sort((a, b) => candidateScore(b) - candidateScore(a) || a.sourceHash.localeCompare(b.sourceHash))
        .slice(0, options.dynamicSample)
        .forEach(candidate => selected.push(candidate));
    });

  const rows = [];
  const originalIndex = smartSort.__test.getLibraryIndex();
  const originalData = smartSort.__test.getData();
  try {
    smartSort.init({});
    smartSort.__test.setPersistenceEnabled(false);
    smartSort.__test.setData({ version: 1, profiles: {}, decisions: [], rules: [] });
    smartSort.setActiveLibrary(libraryPath);

    for (const sample of selected) {
      const targetGroup = TARGET_GROUPS.find(group => group.id === sample.groupId);
      const modes = [
        { id: 'same-folder-profile-holdout', removedIds: new Set([sample.expectedFolderId]), folders, flatFolders },
        {
          id: 'branch-profile-holdout',
          removedIds: targetGroup
            ? idsMatchingPattern(rebuiltIndex, targetGroup.pattern)
            : idsUnderPrefix(rebuiltIndex, sample.branchPrefix),
          folders,
          flatFolders
        }
      ];
      const expectedPathParts = splitPath(sample.expectedFolderPath);
      if (expectedPathParts.length > 1) {
        const missingIds = idsUnderPrefix(rebuiltIndex, sample.expectedFolderPath);
        if (missingIds.size) {
          const visibleFolders = removeFoldersByIds(folders, missingIds);
          modes.push({
            id: 'missing-folder-new-plan',
            removedIds: missingIds,
            folders: visibleFolders,
            flatFolders: libraryIndex.flattenFolders(visibleFolders),
            missingFolder: true
          });
        }
      }

      for (const mode of modes) {
        if (!mode.removedIds.size) mode.removedIds.add(sample.expectedFolderId);
        const activeIndex = mode.missingFolder
          ? buildVisibleIndex(rebuiltIndex, mode.folders)
          : cloneIndexWithoutProfiles(rebuiltIndex, mode.removedIds);
        smartSort.setLibraryIndex(activeIndex);
        const result = await smartSort.suggest(sample.input, mode.flatFolders, buildTreeContext(mode.folders));
        const suggestions = result && result.suggestions || [];
        const top = suggestions[0] || null;
        rows.push({
          libraryHash: hash(libraryPath),
          modeId: mode.id,
          groupId: sample.groupId,
          group: sample.group,
          sourceHash: sample.sourceHash,
          expectedPathHash: sample.expectedPathHash,
          expectedPathDepth: sample.expectedPathDepth,
          removedProfileCount: mode.removedIds.size,
          hasUrl: sample.hasUrl,
          domainHash: hash(sample.domain),
          hasTags: sample.hasTags,
          tagCount: sample.tagCount,
          durationBucket: smartSort.__test.getDurationBucket(sample.duration),
          ext: sample.ext,
          grade: gradeSuggestion(top, sample.expectedFolderPath),
          confidence: top ? Number(top.confidence || 0) : 0,
          mode: top ? top.mode || '' : '',
          autoEligible: top ? top.autoEligible === true : false,
          isNew: top ? top.isNew === true : false,
          parentFolderPathHash: top ? hash(top.parentFolderPath || '') : '',
          source: top ? top.source || (top.aiGenerated ? 'gemini' : 'local') : '',
          pathQuality: top ? top.pathQuality || '' : '',
          margin: top ? Number(top.margin || 0) : 0,
          evidence: top && Array.isArray(top.evidence) ? top.evidence.slice(0, 6) : [],
          topPathHash: top ? hash(top.folderPath || top.proposedFolderPath || top.folderName || '') : '',
          secondConfidence: suggestions[1] ? Number(suggestions[1].confidence || 0) : 0,
          secondPathHash: suggestions[1] ? hash(suggestions[1].folderPath || suggestions[1].proposedFolderPath || suggestions[1].folderName || '') : ''
        });
      }
    }
  } finally {
    smartSort.setLibraryIndex(originalIndex);
    smartSort.__test.setData(originalData);
    smartSort.__test.setPersistenceEnabled(true);
  }

  const sameFolderRows = rows.filter(row => row.modeId === 'same-folder-profile-holdout');
  const branchRows = rows.filter(row => row.modeId === 'branch-profile-holdout');
  const missingFolderRows = rows.filter(row => row.modeId === 'missing-folder-new-plan');
  return {
    ok: true,
    libraryPath,
    libraryHash: hash(libraryPath),
    itemSource: prepared.itemSource,
    cacheHash: hash(prepared.cachePath),
    index: {
      source: rebuiltIndex.source,
      itemCount: rebuiltIndex.itemCount,
      folderCount: rebuiltIndex.flatFolders ? rebuiltIndex.flatFolders.length : 0,
      profileCount: rebuiltIndex.profiles ? Object.keys(rebuiltIndex.profiles).length : 0,
      warnings: rebuiltIndex.warnings || []
    },
    scan,
    selected: {
      total: selected.length,
      target: selected.filter(row => !String(row.groupId).startsWith('dynamic:')).length,
      dynamic: selected.filter(row => String(row.groupId).startsWith('dynamic:')).length,
      linked: selected.filter(row => row.hasUrl).length
    },
    totals: {
      sameFolderProfileHoldout: summarize(sameFolderRows),
      branchProfileHoldout: summarize(branchRows),
      missingFolderNewPlan: summarize(missingFolderRows)
    },
    byGroup: {
      sameFolderProfileHoldout: groupSummary(sameFolderRows),
      branchProfileHoldout: groupSummary(branchRows),
      missingFolderNewPlan: groupSummary(missingFolderRows)
    },
    reviewCases: rows
      .filter(row => row.grade !== 'exact')
      .map(row => ({
        modeId: row.modeId,
        group: row.group,
        grade: row.grade,
        confidence: row.confidence,
        mode: row.mode,
        autoEligible: row.autoEligible,
        source: row.source,
        pathQuality: row.pathQuality,
        isNew: row.isNew,
        margin: row.margin,
        evidence: row.evidence,
        hasUrl: row.hasUrl
      })),
    rows,
    timings: {
      totalMs: Date.now() - startedAt
    }
  };
}

function parseArgs(argv) {
  const options = {
    libraries: [],
    samplePerGroup: DEFAULT_SAMPLE_PER_GROUP,
    dynamicGroups: DEFAULT_DYNAMIC_GROUPS,
    dynamicSample: DEFAULT_DYNAMIC_SAMPLE,
    maxItems: 0,
    linkedOnly: true,
    outDir: path.join(process.cwd(), '.test-output')
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--library') options.libraries.push(argv[++index]);
    else if (arg === '--sample-per-group') options.samplePerGroup = Number(argv[++index] || options.samplePerGroup);
    else if (arg === '--dynamic-groups') options.dynamicGroups = Number(argv[++index] || options.dynamicGroups);
    else if (arg === '--dynamic-sample') options.dynamicSample = Number(argv[++index] || options.dynamicSample);
    else if (arg === '--max-items') options.maxItems = Number(argv[++index] || 0);
    else if (arg === '--include-unlinked') options.linkedOnly = false;
    else if (arg === '--out-dir') options.outDir = argv[++index] || options.outDir;
  }
  if (!options.libraries.length) {
    throw new Error('Pass at least one --library <path>');
  }
  return options;
}

function buildMarkdown(report) {
  const lines = [];
  lines.push('# Smart Sort Multi-Library Evaluation');
  lines.push('');
  lines.push('Read-only holdout test. Titles, URLs, source accounts, and full folder paths are omitted or hashed in JSON.');
  lines.push('');
  for (const library of report.libraries) {
    lines.push('## Library ' + library.libraryHash);
    lines.push('');
    lines.push('- Item source: ' + library.itemSource);
    lines.push('- Items indexed: ' + library.index.itemCount + ', folders: ' + library.index.folderCount + ', profiles: ' + library.index.profileCount);
    lines.push('- Videos scanned: ' + library.scan.videos + ', linked videos: ' + library.scan.linkedVideos);
    lines.push('- Selected samples: ' + library.selected.total + ' (' + library.selected.linked + ' linked)');
    lines.push('- Same-folder holdout: ' + JSON.stringify(library.totals.sameFolderProfileHoldout));
    lines.push('- Branch holdout: ' + JSON.stringify(library.totals.branchProfileHoldout));
    lines.push('- Missing-folder new-plan: ' + JSON.stringify(library.totals.missingFolderNewPlan));
    lines.push('');
    lines.push('### Target Video Counts');
    Object.keys(library.scan.targetVideos).forEach(group => {
      const total = library.scan.targetVideos[group];
      const linked = library.scan.targetLinkedVideos[group];
      if (total || linked) lines.push('- ' + group + ': ' + total + ' videos, ' + linked + ' linked');
    });
    lines.push('');
  }
  return lines.join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  ensureDir(options.outDir);
  const libraries = [];
  for (const libraryPath of options.libraries) {
    libraries.push(await evaluateLibrary(path.resolve(libraryPath), options));
  }
  const report = {
    ok: true,
    generatedAt: new Date().toISOString(),
    caps: {
      samplePerGroup: options.samplePerGroup,
      dynamicGroups: options.dynamicGroups,
      dynamicSample: options.dynamicSample,
      maxItems: options.maxItems,
      linkedOnly: options.linkedOnly
    },
    libraries
  };
  const jsonPath = path.join(options.outDir, 'smart-sort-multi-library.json');
  const mdPath = path.join(options.outDir, 'smart-sort-multi-library.md');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(mdPath, buildMarkdown(report));
  console.log(JSON.stringify({
    ok: true,
    jsonPath,
    mdPath,
    libraries: libraries.map(library => ({
      libraryHash: library.libraryHash,
      itemSource: library.itemSource,
      videos: library.scan.videos,
      linkedVideos: library.scan.linkedVideos,
      selected: library.selected.total,
      sameFolder: library.totals.sameFolderProfileHoldout,
      branch: library.totals.branchProfileHoldout,
      missingFolderNewPlan: library.totals.missingFolderNewPlan
    }))
  }, null, 2));
}

main().catch(error => {
  console.error(error && error.stack || error);
  process.exit(1);
});
