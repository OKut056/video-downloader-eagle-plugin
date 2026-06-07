(async () => {
  const fs = require('fs');
  const path = require('path');
  const crypto = require('crypto');
  const readline = require('readline');

  const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', 'm4v', 'wmv']);
  const SAMPLE_PER_GROUP = 5;
  const MAX_SCAN_LINES = 280000;
  const TOP_DYNAMIC_GROUPS = 5;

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

  const STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'from', 'video', 'videos', 'image', 'images',
    'full', 'official', 'download', 'part', 'feat', 'ft', 'new', 'best', 'free',
    'mp4', 'webm', 'mkv', 'mov', 'avi', '1080p', '720p', '2160p', '4k', 'hd'
  ]);

  const GENERIC_VIDEO_LEAF = /^(video|videos|vids|clips?|animation|animations|movies?|posts?|downloads?)$/i;

  function hash(value) {
    return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 12);
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value || {}));
  }

  function normalizePath(value) {
    return String(value || '').replace(/\\/g, '/').replace(/\s*>\s*/g, '/').replace(/\s*\/\s*/g, ' / ').replace(/\s+/g, ' ').trim();
  }

  function splitPath(value) {
    return normalizePath(value).split(' / ').map(part => part.trim()).filter(Boolean);
  }

  function toArray(value) {
    if (Array.isArray(value)) return value.filter(Boolean);
    if (typeof value === 'string') return value.split(',').map(part => part.trim()).filter(Boolean);
    return [];
  }

  function words(value) {
    return String(value || '')
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/[_\-|()[\]{}]+/g, ' ')
      .replace(/[^a-z0-9\s]/gi, ' ')
      .toLowerCase()
      .split(/\s+/)
      .filter(word => word.length >= 2 && !STOP_WORDS.has(word) && !/^[0-9a-f]{8,}$/i.test(word));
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

  function itemSignalText(input) {
    const meta = input.meta || {};
    return [
      input.name,
      input.displayName,
      input.url,
      meta.domain,
      toArray(meta.tags).join(' '),
      toArray(meta.categories).join(' ')
    ].filter(Boolean).join(' ');
  }

  function extractCatalogCodes(value) {
    const text = String(value || '').toUpperCase();
    const codes = new Set();
    const patterns = [
      /\bFC2[-_\s]?(?:PPV[-_\s]?)?\d{5,8}\b/g,
      /\b[A-Z]{2,8}[-_\s]\d{2,6}\b/g,
      /\b[A-Z]{2,8}\d{3,6}\b/g
    ];
    patterns.forEach(pattern => {
      let match = null;
      while ((match = pattern.exec(text))) {
        const normalized = match[0].replace(/[\s_]+/g, '-').replace(/([A-Z])-(\d)/g, '$1-$2');
        if (!/^(IMG|VID|MOV|MP4|WEBM|M4V|HD|FHD|UHD|S\d+E\d+)/i.test(normalized)) {
          codes.add(normalized);
          codes.add(normalized.replace(/-/g, ''));
        }
      }
    });
    return Array.from(codes);
  }

  function gradeSuggestion(top, expectedPath) {
    if (!top || !expectedPath) return 'miss';
    const actual = normalizePath(top.folderPath || top.path || top.folderName || '').toLowerCase();
    const expected = normalizePath(expectedPath).toLowerCase();
    if (actual === expected) return 'exact';
    if (actual && (expected.startsWith(actual + ' / ') || actual.startsWith(expected + ' / '))) return 'parent-child';
    return 'miss';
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

  function buildTree(flatFolders) {
    const byId = {};
    const childrenByParent = {};
    const byPath = {};
    flatFolders.forEach(folder => {
      if (!folder || !folder.id) return;
      const normalized = normalizePath(folder.path || folder.folderPath || folder.name || '');
      const parentId = folder.parent || folder.parentId || null;
      byId[folder.id] = Object.assign({}, folder, { path: normalized, folderPath: normalized, parent: parentId, parentId: parentId });
      byPath[normalized.toLowerCase()] = byId[folder.id];
      if (!childrenByParent[parentId || 'root']) childrenByParent[parentId || 'root'] = [];
      childrenByParent[parentId || 'root'].push(byId[folder.id]);
    });
    return { byId, childrenByParent, byPath };
  }

  function branchProfileIds(index, group) {
    const ids = new Set();
    (index.flatFolders || []).forEach(folder => {
      const folderPath = normalizePath(folder.path || folder.folderPath || folder.name || '');
      if (group.pattern && group.pattern.test(folderPath)) ids.add(folder.id);
    });
    return ids;
  }

  function cloneIndexWithoutProfiles(index, removedIds) {
    const next = clone(index);
    next.profiles = clone(index.profiles || {});
    removedIds.forEach(id => { delete next.profiles[id]; });
    return next;
  }

  function tokenSetForInput(input) {
    const meta = input.meta || {};
    const tokens = new Set(words(input.name || input.displayName));
    toArray(meta.tags).concat(toArray(meta.categories)).forEach(tag => {
      words(tag).forEach(word => tokens.add(word));
    });
    const domain = meta.domain || getDomain(input.url);
    if (domain) tokens.add(String(domain).split('.')[0].replace(/[^a-z0-9]/gi, '').toLowerCase());
    return tokens;
  }

  function folderLexicalSignal(input, flatFolders) {
    const inputTokens = tokenSetForInput(input);
    const cls = libraryIndex.classifyItem(input);
    let best = null;

    flatFolders.forEach(folder => {
      if (!folder || !folder.id) return;
      const folderPath = normalizePath(folder.path || folder.folderPath || folder.name || '');
      const folderTokens = new Set(words(folderPath));
      let score = 0;
      const evidence = [];
      inputTokens.forEach(token => {
        if (folderTokens.has(token)) {
          score += token.length <= 3 ? 5 : 8;
          evidence.push('path-token');
        }
      });
      const lower = folderPath.toLowerCase();
      if (cls.hmv && /\bhmv\b/.test(lower)) { score += 35; evidence.push('hmv-folder'); }
      if (cls.pmv && /\bpmv\b/.test(lower)) { score += 35; evidence.push('pmv-folder'); }
      if (cls.threeD && /\b3d\b/.test(lower)) { score += 18; evidence.push('3d-folder'); }
      if (cls.twoD && /\b2d\b|anime|hentai|manga/.test(lower)) { score += 18; evidence.push('2d-folder'); }
      if (cls.jav && /\bjav\b/.test(lower)) { score += 28; evidence.push('catalog-family-folder'); }
      if (cls.cosplay && /cosplay/.test(lower)) { score += 28; evidence.push('cosplay-folder'); }
      if (score <= 0) return;
      if (!best || score > best.score) {
        best = {
          folderId: folder.id,
          folderName: folder.name || '',
          folderPath: folderPath,
          score,
          confidence: Math.min(92, Math.max(35, score)),
          source: 'folder-lexical',
          evidence: Array.from(new Set(evidence)).slice(0, 6)
        };
      }
    });
    return best;
  }

  function catalogCodeSignal(input, flatFolders) {
    const codes = extractCatalogCodes(itemSignalText(input));
    if (!codes.length) return null;
    let best = null;
    flatFolders.forEach(folder => {
      const folderPath = normalizePath(folder.path || folder.folderPath || folder.name || '');
      const normalizedPath = folderPath.toUpperCase().replace(/[\s_/-]+/g, '');
      let score = 0;
      codes.forEach(code => {
        if (normalizedPath.indexOf(code.replace(/-/g, '')) !== -1) score += 95;
      });
      if (!score) return;
      if (!best || score > best.score) {
        best = {
          folderId: folder.id,
          folderName: folder.name || '',
          folderPath: folderPath,
          score,
          confidence: Math.min(99, score),
          source: 'catalog-code',
          evidence: ['catalog-code']
        };
      }
    });
    return best;
  }

  function sourceClusterSignal(input, index, tree) {
    const tokens = libraryIndex.__test.getItemUrlTokens(input);
    if (!tokens.length) return null;
    const profiles = index.profiles || {};
    const matchedProfiles = [];
    Object.keys(profiles).forEach(folderId => {
      const profile = profiles[folderId] || {};
      let tokenMatches = 0;
      tokens.forEach(token => {
        if (profile.urlTokens && profile.urlTokens[token]) tokenMatches++;
      });
      if (!tokenMatches) return;
      matchedProfiles.push({
        folderId,
        path: normalizePath(profile.path || profile.folderPath || profile.name || ''),
        score: tokenMatches * 45 + Math.min(20, Number(profile.itemCount || 0)),
        tokenMatches
      });
    });
    if (!matchedProfiles.length) return null;

    const anchorScores = {};
    matchedProfiles.forEach(profile => {
      const parts = splitPath(profile.path);
      if (!parts.length) return;
      const leaf = parts[parts.length - 1] || '';
      const anchor = parts.length > 1 && GENERIC_VIDEO_LEAF.test(leaf)
        ? parts.slice(0, -1).join(' / ')
        : parts.slice(0, Math.max(1, parts.length - 1)).join(' / ');
      if (!anchor) return;
      anchorScores[anchor] = (anchorScores[anchor] || 0) + profile.score;
    });

    const inputTokens = tokenSetForInput(input);
    const cls = libraryIndex.classifyItem(input);
    let best = null;
    Object.keys(anchorScores).forEach(anchor => {
      const anchorLower = anchor.toLowerCase();
      const candidates = Object.values(tree.byId).filter(folder => {
        const folderPath = normalizePath(folder.path || folder.folderPath || folder.name || '');
        return folderPath.toLowerCase() === anchorLower || folderPath.toLowerCase().startsWith(anchorLower + ' / ');
      });
      candidates.forEach(folder => {
        const folderPath = normalizePath(folder.path || folder.folderPath || folder.name || '');
        const parts = splitPath(folderPath);
        const leaf = parts[parts.length - 1] || '';
        let score = anchorScores[anchor];
        const evidence = ['source-cluster'];
        if (VIDEO_EXTENSIONS.has(String(input.ext || '').toLowerCase()) && GENERIC_VIDEO_LEAF.test(leaf)) {
          score += 40;
          evidence.push('video-leaf');
        }
        const folderTokens = new Set(words(folderPath));
        inputTokens.forEach(token => {
          if (folderTokens.has(token)) {
            score += token.length <= 3 ? 4 : 7;
            evidence.push('path-token');
          }
        });
        const lower = folderPath.toLowerCase();
        if (cls.hmv && /\bhmv\b/.test(lower)) { score += 24; evidence.push('hmv-folder'); }
        if (cls.pmv && /\bpmv\b/.test(lower)) { score += 24; evidence.push('pmv-folder'); }
        if (cls.threeD && /\b3d\b/.test(lower)) { score += 14; evidence.push('3d-folder'); }
        if (cls.twoD && /\b2d\b|anime|hentai|manga/.test(lower)) { score += 14; evidence.push('2d-folder'); }
        if (!best || score > best.score) {
          best = {
            folderId: folder.id,
            folderName: folder.name || '',
            folderPath: folderPath,
            score,
            confidence: Math.min(99, Math.round(score / 1.6)),
            source: 'source-cluster',
            evidence: Array.from(new Set(evidence)).slice(0, 6)
          };
        }
      });
    });
    return best;
  }

  function ensembleSignal(signals, base) {
    const order = ['catalogCode', 'sourceCluster', 'folderLexical'];
    for (const key of order) {
      const signal = signals[key];
      if (!signal) continue;
      if (key === 'catalogCode' && signal.confidence >= 90) return Object.assign({ picked: key }, signal);
      if (key === 'sourceCluster' && signal.confidence >= 82) return Object.assign({ picked: key }, signal);
      if (key === 'folderLexical' && signal.confidence >= 78) return Object.assign({ picked: key }, signal);
    }
    return base ? Object.assign({ picked: 'smartSort' }, base) : null;
  }

  function summarize(rows, signalKey) {
    const tested = rows.filter(row => row[signalKey] && row[signalKey].covered);
    return {
      covered: tested.length,
      exact: tested.filter(row => row[signalKey].grade === 'exact').length,
      parentChild: tested.filter(row => row[signalKey].grade === 'parent-child').length,
      miss: tested.filter(row => row[signalKey].grade === 'miss').length,
      avgConfidence: average(tested.map(row => row[signalKey]), 'confidence')
    };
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
  const tree = buildTree(flatFolders);
  const samples = {};
  TARGET_GROUPS.forEach(group => { samples[group.id] = []; });
  const dynamicCounts = {};
  const dynamicSamples = {};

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
    const folderPaths = folderIds.map(id => tree.byId[id]).filter(Boolean).map(folder => normalizePath(folder.path || folder.folderPath || folder.name || ''));
    if (!folderPaths.length) continue;
    const input = makeInputItem(item);
    const candidateBase = {
      sourceHash: hash(item.id + '|' + (item.name || item.displayName || '')),
      input,
      hasUrl: true,
      domain: getDomain(getUrl(item)),
      hasTags: toArray(item.tags || (item.meta && item.meta.tags)).length > 0,
      tagCount: toArray(item.tags || (item.meta && item.meta.tags)).length,
      duration: Number((item.meta && item.meta.duration) || item.duration || 0),
      ext
    };

    TARGET_GROUPS.forEach(group => {
      const matchIndex = folderPaths.findIndex(folderPath => group.pattern.test(folderPath));
      if (matchIndex < 0) return;
      addCandidate(samples, group.id, Object.assign({}, candidateBase, {
        groupId: group.id,
        group: group.label,
        expectedFolderId: folderIds[matchIndex] || folderIds[0],
        expectedFolderPath: folderPaths[matchIndex] || folderPaths[0],
        expectedPathHash: hash(folderPaths[matchIndex] || folderPaths[0]),
        expectedPathDepth: splitPath(folderPaths[matchIndex] || folderPaths[0]).length
      }));
    });

    const branch = splitPath(folderPaths[0]).slice(0, 2).join(' / ');
    if (branch) {
      dynamicCounts[branch] = (dynamicCounts[branch] || 0) + 1;
      if (!dynamicSamples[branch]) dynamicSamples[branch] = [];
      addCandidate(dynamicSamples, branch, Object.assign({}, candidateBase, {
        groupId: 'dynamic:' + hash(branch),
        group: 'Top Branch ' + hash(branch),
        expectedFolderId: folderIds[0],
        expectedFolderPath: folderPaths[0],
        expectedPathHash: hash(folderPaths[0]),
        expectedPathDepth: splitPath(folderPaths[0]).length
      }));
    }
  }

  const selected = [];
  TARGET_GROUPS.forEach(group => {
    samples[group.id]
      .sort((a, b) => candidateScore(b) - candidateScore(a) || a.sourceHash.localeCompare(b.sourceHash))
      .slice(0, SAMPLE_PER_GROUP)
      .forEach(candidate => selected.push(candidate));
  });

  Object.keys(dynamicCounts)
    .sort((a, b) => dynamicCounts[b] - dynamicCounts[a])
    .slice(0, TOP_DYNAMIC_GROUPS)
    .forEach(branch => {
      (dynamicSamples[branch] || [])
        .sort((a, b) => candidateScore(b) - candidateScore(a) || a.sourceHash.localeCompare(b.sourceHash))
        .slice(0, Math.min(3, SAMPLE_PER_GROUP))
        .forEach(candidate => selected.push(candidate));
    });

  const rows = [];
  try {
    for (const sample of selected) {
      const targetGroup = TARGET_GROUPS.find(group => group.id === sample.groupId);
      const removedIds = targetGroup ? branchProfileIds(rebuiltIndex, targetGroup) : new Set([sample.expectedFolderId]);
      if (!removedIds.size) removedIds.add(sample.expectedFolderId);
      const holdoutIndex = cloneIndexWithoutProfiles(rebuiltIndex, removedIds);
      smartSort.setLibraryIndex(holdoutIndex);

      const smartResult = await smartSort.suggest(sample.input, flatFolders, treeContext);
      const smartTop = smartResult && smartResult.suggestions && smartResult.suggestions[0] || null;
      const signals = {
        smartSort: smartTop,
        catalogCode: catalogCodeSignal(sample.input, flatFolders),
        folderLexical: folderLexicalSignal(sample.input, flatFolders),
        sourceCluster: sourceClusterSignal(sample.input, holdoutIndex, tree)
      };
      signals.ensemble = ensembleSignal(signals, smartTop);

      const row = {
        groupId: sample.groupId,
        group: sample.group,
        sourceHash: sample.sourceHash,
        expectedPathHash: sample.expectedPathHash,
        expectedPathDepth: sample.expectedPathDepth,
        removedProfileCount: removedIds.size,
        hasUrl: sample.hasUrl,
        domainHash: hash(sample.domain),
        hasTags: sample.hasTags,
        tagCount: sample.tagCount,
        durationBucket: smartSort.__test.getDurationBucket(sample.duration),
        ext: sample.ext
      };

      Object.keys(signals).forEach(key => {
        const signal = signals[key];
        row[key] = signal ? {
          covered: true,
          grade: gradeSuggestion(signal, sample.expectedFolderPath),
          confidence: Number(signal.confidence || 0),
          source: signal.source || key,
          picked: signal.picked || key,
          score: Number(signal.score || 0),
          evidence: Array.isArray(signal.evidence) ? signal.evidence.slice(0, 6) : [],
          pathHash: hash(signal.folderPath || signal.path || signal.folderName || '')
        } : {
          covered: false,
          grade: 'miss',
          confidence: 0,
          source: key,
          picked: key,
          score: 0,
          evidence: [],
          pathHash: ''
        };
      });
      rows.push(row);
    }
  } finally {
    smartSort.setLibraryIndex(originalIndex);
    smartSort.__test.setData(originalData);
    smartSort.__test.setPersistenceEnabled(true);
  }

  const groupSummary = {};
  Array.from(new Set(rows.map(row => row.group))).sort().forEach(group => {
    const groupRows = rows.filter(row => row.group === group);
    groupSummary[group] = {
      sampled: groupRows.length,
      smartSort: summarize(groupRows, 'smartSort'),
      catalogCode: summarize(groupRows, 'catalogCode'),
      folderLexical: summarize(groupRows, 'folderLexical'),
      sourceCluster: summarize(groupRows, 'sourceCluster'),
      ensemble: summarize(groupRows, 'ensemble')
    };
  });

  const report = {
    ok: true,
    libraryPath,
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
      maxScanLines: MAX_SCAN_LINES,
      topDynamicGroups: TOP_DYNAMIC_GROUPS
    },
    scan: {
      scanned,
      active,
      videos,
      linkedVideos,
      selected: selected.length
    },
    totals: {
      smartSort: summarize(rows, 'smartSort'),
      catalogCode: summarize(rows, 'catalogCode'),
      folderLexical: summarize(rows, 'folderLexical'),
      sourceCluster: summarize(rows, 'sourceCluster'),
      ensemble: summarize(rows, 'ensemble')
    },
    byGroup: groupSummary,
    codeSignalExamples: rows
      .filter(row => row.catalogCode.covered)
      .slice(0, 20)
      .map(row => ({
        group: row.group,
        grade: row.catalogCode.grade,
        confidence: row.catalogCode.confidence,
        expectedPathHash: row.expectedPathHash,
        pathHash: row.catalogCode.pathHash
      })),
    rows,
    timings: {
      totalMs: Date.now() - startedAt
    },
    note: 'Titles, URLs, source accounts, and full folder paths are omitted or hashed. This eval removes the target branch profile contribution but leaves destination folders visible.'
  };

  const outDir = path.join(__dirname, '.test-output');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'smart-sort-signal-discovery.json'), JSON.stringify(report, null, 2));
  return report;
})()
