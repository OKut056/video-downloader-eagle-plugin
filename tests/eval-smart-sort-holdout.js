(async () => {
  const fs = require('fs');
  const path = require('path');
  const crypto = require('crypto');
  const readline = require('readline');

  const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', 'm4v', 'wmv']);
  const SAMPLE_PER_GROUP = 4;
  const MAX_SCAN_LINES = 160000;

  const GROUPS = [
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

  function normalizePath(value) {
    return String(value || '').replace(/\\/g, '/').replace(/\s*>\s*/g, '/').replace(/\s*\/\s*/g, ' / ').replace(/\s+/g, ' ').trim();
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
    try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch (e) { return ''; }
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

  function addCandidate(samples, groupId, candidate) {
    const list = samples[groupId];
    if (list.length < SAMPLE_PER_GROUP) {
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
    const actual = normalizePath(top.folderPath || top.proposedFolderPath || top.folderName || '').toLowerCase();
    const expected = normalizePath(expectedPath).toLowerCase();
    if (actual === expected) return 'exact';
    if (actual && (expected.startsWith(actual + ' / ') || actual.startsWith(expected + ' / '))) return 'parent-child';
    return 'miss';
  }

  function branchProfileIds(index, group) {
    const ids = new Set();
    (index.flatFolders || []).forEach(folder => {
      const folderPath = normalizePath(folder.path || folder.folderPath || folder.name || '');
      if (group.pattern.test(folderPath)) ids.add(folder.id);
    });
    return ids;
  }

  function cloneIndexWithoutProfiles(index, removedIds) {
    const next = clone(index);
    next.profiles = clone(index.profiles || {});
    removedIds.forEach(id => { delete next.profiles[id]; });
    next.holdout = {
      removedProfileCount: removedIds.size,
      mode: 'profile-holdout'
    };
    return next;
  }

  function summarize(rows) {
    const summary = {};
    GROUPS.forEach(group => {
      const groupRows = rows.filter(row => row.groupId === group.id);
      summary[group.label] = {
        sampled: groupRows.length,
        exact: groupRows.filter(row => row.grade === 'exact').length,
        parentChild: groupRows.filter(row => row.grade === 'parent-child').length,
        miss: groupRows.filter(row => row.grade === 'miss').length,
        auto: groupRows.filter(row => row.mode === 'auto').length,
        suggested: groupRows.filter(row => row.mode === 'suggest').length,
        autoMiss: groupRows.filter(row => row.mode === 'auto' && row.grade === 'miss').length,
        avgConfidence: average(groupRows, 'confidence')
      };
    });
    return summary;
  }

  function average(rows, key) {
    const values = rows.map(row => Number(row[key] || 0)).filter(value => Number.isFinite(value));
    if (!values.length) return 0;
    return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2));
  }

  const startedAt = Date.now();
  const libraryPath = eagle.library.path;
  const cachePath = libraryIndex.__test.findBestCacheFile(libraryPath);
  const rebuiltIndex = await window.rebuildSmartSortLibraryIndex({ background: false, silent: true });
  const originalIndex = smartSort.__test.getLibraryIndex();
  const originalData = smartSort.__test.getData();
  smartSort.__test.setPersistenceEnabled(false);
  smartSort.__test.setData({ version: 1, profiles: {}, decisions: [], rules: [] });

  const flatFolders = buildSmartFolderContext('flat');
  const treeContext = buildSmartFolderContext('tree');
  const folderById = {};
  flatFolders.forEach(folder => { if (folder && folder.id) folderById[folder.id] = folder; });

  const samples = {};
  GROUPS.forEach(group => { samples[group.id] = []; });

  const stream = fs.createReadStream(cachePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let scanned = 0;
  let active = 0;
  let videos = 0;
  let linkedVideos = 0;

  for await (const line of rl) {
    if (!line.trim()) continue;
    scanned++;
    if (scanned > MAX_SCAN_LINES) break;
    let item = null;
    try { item = JSON.parse(line); } catch (e) { continue; }
    if (!item || item.isDeleted) continue;
    active++;
    const ext = getExt(item);
    if (!VIDEO_EXTENSIONS.has(ext)) continue;
    videos++;
    if (!getUrl(item)) continue;
    linkedVideos++;
    const folderIds = item.folderIds || item.folders || [];
    const folderPaths = folderIds.map(id => folderById[id]).filter(Boolean).map(folder => normalizePath(folder.path || folder.folderPath || folder.name || ''));
    if (!folderPaths.length) continue;

    GROUPS.forEach(group => {
      const matchIndex = folderPaths.findIndex(folderPath => group.pattern.test(folderPath));
      if (matchIndex < 0) return;
      const expectedFolderId = folderIds[matchIndex] || folderIds[0];
      const expectedFolderPath = folderPaths[matchIndex] || folderPaths[0];
      const input = makeInputItem(item);
      addCandidate(samples, group.id, {
        groupId: group.id,
        group: group.label,
        sourceHash: hash(item.id + '|' + (item.name || item.displayName || '')),
        expectedFolderId: expectedFolderId,
        expectedPathHash: hash(expectedFolderPath),
        expectedPathDepth: normalizePath(expectedFolderPath).split(' / ').length,
        input: input,
        expectedFolderPath: expectedFolderPath,
        hasUrl: !!getUrl(item),
        domain: getDomain(getUrl(item)),
        hasTags: toArray(item.tags || (item.meta && item.meta.tags)).length > 0,
        tagCount: toArray(item.tags || (item.meta && item.meta.tags)).length,
        duration: Number((item.meta && item.meta.duration) || item.duration || 0),
        ext: ext
      });
    });
  }

  const selected = [];
  GROUPS.forEach(group => {
    samples[group.id]
      .sort((a, b) => candidateScore(b) - candidateScore(a) || a.sourceHash.localeCompare(b.sourceHash))
      .slice(0, SAMPLE_PER_GROUP)
      .forEach(candidate => selected.push(candidate));
  });

  const rows = [];
  try {
    for (const sample of selected) {
      const group = GROUPS.find(entry => entry.id === sample.groupId);
      const branchIds = branchProfileIds(rebuiltIndex, group);
      const modes = [
        { id: 'same-folder-profile-holdout', removedIds: new Set([sample.expectedFolderId]) },
        { id: 'main-branch-profile-holdout', removedIds: branchIds.size ? branchIds : new Set([sample.expectedFolderId]) }
      ];

      for (const mode of modes) {
        const holdoutIndex = cloneIndexWithoutProfiles(rebuiltIndex, mode.removedIds);
        smartSort.setLibraryIndex(holdoutIndex);
        const result = await smartSort.suggest(sample.input, flatFolders, treeContext);
        const suggestions = result && result.suggestions || [];
        const top = suggestions[0] || null;
        rows.push({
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
          sorterMode: top ? top.mode || '' : '',
          mode: top ? top.mode || '' : '',
          autoEligible: top ? top.autoEligible === true : false,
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
  const branchRows = rows.filter(row => row.modeId === 'main-branch-profile-holdout');
  const report = {
    ok: true,
    libraryPath: libraryPath,
    cacheHash: hash(cachePath),
    index: {
      source: rebuiltIndex.source,
      itemCount: rebuiltIndex.itemCount,
      folderCount: rebuiltIndex.flatFolders ? rebuiltIndex.flatFolders.length : 0,
      profileCount: rebuiltIndex.profiles ? Object.keys(rebuiltIndex.profiles).length : 0,
      warnings: rebuiltIndex.warnings || []
    },
    caps: {
      samplePerGroup: SAMPLE_PER_GROUP,
      maxScanLines: MAX_SCAN_LINES
    },
    scan: {
      scanned: scanned,
      active: active,
      videos: videos,
      linkedVideos: linkedVideos,
      selected: selected.length
    },
    aiAvailable: !!(aiSort && aiSort.isAvailable && aiSort.isAvailable()),
    timings: {
      totalMs: Date.now() - startedAt
    },
    totals: {
      sameFolderProfileHoldout: {
        total: sameFolderRows.length,
        exact: sameFolderRows.filter(row => row.grade === 'exact').length,
        parentChild: sameFolderRows.filter(row => row.grade === 'parent-child').length,
        miss: sameFolderRows.filter(row => row.grade === 'miss').length,
        auto: sameFolderRows.filter(row => row.mode === 'auto').length,
        suggested: sameFolderRows.filter(row => row.mode === 'suggest').length,
        autoMiss: sameFolderRows.filter(row => row.mode === 'auto' && row.grade === 'miss').length,
        avgConfidence: average(sameFolderRows, 'confidence')
      },
      mainBranchProfileHoldout: {
        total: branchRows.length,
        exact: branchRows.filter(row => row.grade === 'exact').length,
        parentChild: branchRows.filter(row => row.grade === 'parent-child').length,
        miss: branchRows.filter(row => row.grade === 'miss').length,
        auto: branchRows.filter(row => row.mode === 'auto').length,
        suggested: branchRows.filter(row => row.mode === 'suggest').length,
        autoMiss: branchRows.filter(row => row.mode === 'auto' && row.grade === 'miss').length,
        avgConfidence: average(branchRows, 'confidence')
      }
    },
    byGroup: {
      sameFolderProfileHoldout: summarize(sameFolderRows),
      mainBranchProfileHoldout: summarize(branchRows)
    },
    confidenceForReviewCases: rows
      .filter(row => row.grade !== 'exact')
      .map(row => ({
        modeId: row.modeId,
        group: row.group,
        grade: row.grade,
        confidence: row.confidence,
        sorterMode: row.mode,
        autoEligible: row.autoEligible,
        source: row.source,
        pathQuality: row.pathQuality,
        margin: row.margin,
        evidence: row.evidence
      })),
    rows: rows,
    note: 'Titles, URLs, source accounts, and full folder paths are omitted or hashed. Holdout deletes active-library profiles only; folder destinations stay visible so existing Eagle folders can still be suggested.'
  };

  const outDir = path.join(__dirname, '.test-output');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'smart-sort-holdout.json'), JSON.stringify(report, null, 2));
  return report;
})()
