(async () => {
  const nodeFs = require('fs');
  const nodePath = require('path');
  const nodeReadline = require('readline');
  const nodeCrypto = require('crypto');

  const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', 'm4v', 'wmv']);
  const LIMIT_PER_CATEGORY = 3;

  function hash(value) {
    return nodeCrypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 12);
  }

  function normalizePath(value) {
    return String(value || '').replace(/\\/g, '/').replace(/\s*>\s*/g, '/').replace(/\s*\/\s*/g, ' / ').replace(/\s+/g, ' ').trim();
  }

  function getExt(item) {
    const raw = item.ext || item.extension || (item.meta && (item.meta.ext || item.meta.extension)) || item.fileExt || '';
    if (raw) return String(raw).replace(/^\./, '').toLowerCase();
    const source = item.filePath || item.name || '';
    const match = String(source).match(/\.([a-z0-9]+)$/i);
    return match ? match[1].toLowerCase() : '';
  }

  function toArray(value) {
    if (Array.isArray(value)) return value.filter(Boolean);
    if (typeof value === 'string') return value.split(',').map(part => part.trim()).filter(Boolean);
    return [];
  }

  function getUrl(item) {
    const meta = item.meta || item.richMeta || {};
    return item.url || item.sourceUrl || item.webUrl || meta.url || meta.sourceUrl || '';
  }

  function getDomain(url) {
    try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch (e) { return ''; }
  }

  function itemText(item, folderPaths) {
    const meta = item.meta || item.richMeta || {};
    return [
      item.name,
      item.displayName,
      item.title,
      getUrl(item),
      meta.description,
      meta.channel,
      meta.uploader,
      meta.artist,
      meta.creator
    ].concat(toArray(item.tags), toArray(meta.tags), toArray(item.categories), toArray(meta.categories), folderPaths).join(' ');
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

  function bestExpectedPath(category, folderPaths) {
    const paths = folderPaths.map(normalizePath);
    if (category === 'hmv') {
      return paths.find(path => /music videos? \/ hmv\b/i.test(path)) || paths.find(path => /\bhmv\b/i.test(path)) || '';
    }
    if (category === 'pmv') {
      return paths.find(path => /music videos? \/ pmv\b/i.test(path)) || paths.find(path => /\bpmv'?s?\b/i.test(path)) || '';
    }
    if (category === 'threeD') {
      return paths.find(path => /music videos? \/ 3d/i.test(path)) ||
        paths.find(path => /\b3d animators?\b/i.test(path)) ||
        paths.find(path => /\b3d\b/i.test(path)) ||
        '';
    }
    if (category === 'twoD') {
      return paths.find(path => /\b2d animators?\b/i.test(path)) ||
        paths.find(path => /\b2d artists?\b/i.test(path)) ||
        paths.find(path => /hentai/i.test(path)) ||
        '';
    }
    return '';
  }

  function matchesCategory(category, item, folderPaths) {
    const text = itemText(item, folderPaths);
    if (category === 'hmv') return /\bhmv\b|hentai\s*(music\s*)?video/i.test(text) || folderPaths.some(path => /music videos? \/ hmv\b/i.test(path));
    if (category === 'pmv') return /\bpmv\b|porn\s*music\s*video/i.test(text) || folderPaths.some(path => /music videos? \/ pmv\b/i.test(path));
    if (category === 'threeD') return /\b3d\b|sfm|blender|mmd|koikatsu|honey\s*select|hs2|virt-?a-?mate|\bvam\b|\bvr\b|unreal/i.test(text) ||
      folderPaths.some(path => /music videos? \/ 3d|\b3d animators?\b/i.test(path));
    if (category === 'twoD') return /\b2d\b|anime|manga|doujin|hentai|rule34|\br34\b|pixiv|fanbox|kemono/i.test(text) ||
      folderPaths.some(path => /\b2d animators?\b|\b2d artists?\b|hentai/i.test(path));
    return false;
  }

  function grade(top, expectedPath) {
    if (!top || !expectedPath) return 'miss';
    const actual = normalizePath(top.folderPath || top.proposedFolderPath || top.folderName || '');
    const expected = normalizePath(expectedPath);
    if (actual.toLowerCase() === expected.toLowerCase()) return 'exact';
    if (expected.toLowerCase().startsWith(actual.toLowerCase() + ' / ') || actual.toLowerCase().startsWith(expected.toLowerCase() + ' / ')) return 'parent-child';
    const actualLeaf = actual.split(' / ').pop().toLowerCase();
    const expectedLeaf = expected.split(' / ').pop().toLowerCase();
    if (actualLeaf && actualLeaf === expectedLeaf) return 'leaf';
    return 'miss';
  }

  const index = await window.rebuildSmartSortLibraryIndex({ background: false, silent: true });
  const libraryPath = eagle.library.path;
  const cachePath = index.sourceCachePath || libraryIndex.__test.findBestCacheFile(libraryPath);
  const flatFolders = buildSmartFolderContext('flat');
  const treeContext = buildSmartFolderContext('tree');
  const folderById = {};
  flatFolders.forEach(folder => {
    if (folder && folder.id) folderById[folder.id] = folder;
  });

  const categories = [
    { id: 'hmv', label: 'HMV' },
    { id: 'pmv', label: 'PMV' },
    { id: 'threeD', label: '3D' },
    { id: 'twoD', label: '2D' }
  ];
  const samples = {};
  categories.forEach(category => { samples[category.id] = []; });

  function addSample(categoryId, sample) {
    const list = samples[categoryId];
    if (list.length < LIMIT_PER_CATEGORY) {
      list.push(sample);
      return;
    }
    if (!sample.hasUrl) return;
    const noUrlIndex = list.findIndex(existing => !existing.hasUrl);
    if (noUrlIndex >= 0) list[noUrlIndex] = sample;
  }

  const stream = nodeFs.createReadStream(cachePath, { encoding: 'utf8' });
  const rl = nodeReadline.createInterface({ input: stream, crlfDelay: Infinity });
  let scanned = 0;

  for await (const line of rl) {
    if (!line.trim()) continue;
    scanned++;
    let item = null;
    try { item = JSON.parse(line); } catch (e) { continue; }
    if (!item || item.isDeleted) continue;
    const ext = getExt(item);
    if (!VIDEO_EXTENSIONS.has(ext)) continue;
    const folderIds = item.folderIds || item.folders || [];
    const folderPaths = folderIds.map(id => folderById[id]).filter(Boolean).map(folder => folder.path || folder.folderPath || folder.name || '');
    if (!folderPaths.length) continue;

    categories.forEach(category => {
      if (!matchesCategory(category.id, item, folderPaths)) return;
      const expectedPath = bestExpectedPath(category.id, folderPaths);
      if (!expectedPath) return;
      addSample(category.id, {
        category: category.id,
        label: category.label,
        sourceHash: hash((item.id || '') + '|' + (item.name || item.displayName || '')),
        hasUrl: !!getUrl(item),
        urlDomain: getDomain(getUrl(item)),
        ext: ext,
        expectedFolderPath: normalizePath(expectedPath),
        input: makeInputItem(item)
      });
    });

    if (categories.every(category => samples[category.id].length >= LIMIT_PER_CATEGORY && samples[category.id].every(sample => sample.hasUrl))) break;
  }

  const results = [];
  for (const category of categories) {
    for (const sample of samples[category.id]) {
      const result = await smartSort.suggest(sample.input, flatFolders, treeContext);
      const suggestions = result && result.suggestions || [];
      const top = suggestions[0] || null;
      results.push({
        category: sample.label,
        sourceHash: sample.sourceHash,
        hasUrl: sample.hasUrl,
        urlDomain: sample.urlDomain,
        ext: sample.ext,
        expectedFolderPath: sample.expectedFolderPath,
        topFolderPath: top ? normalizePath(top.folderPath || top.proposedFolderPath || top.folderName || '') : '',
        topConfidence: top ? top.confidence || 0 : 0,
        topSource: top ? top.source || (top.aiGenerated ? 'gemini' : 'profile') : '',
        topReason: top ? String(top.reason || '').slice(0, 120) : '',
        grade: grade(top, sample.expectedFolderPath),
        suggestionCount: suggestions.length
      });
    }
  }

  const summary = {};
  categories.forEach(category => {
    const rows = results.filter(row => row.category === category.label);
    summary[category.label] = {
      sampled: rows.length,
      exact: rows.filter(row => row.grade === 'exact').length,
      parentChild: rows.filter(row => row.grade === 'parent-child').length,
      leaf: rows.filter(row => row.grade === 'leaf').length,
      miss: rows.filter(row => row.grade === 'miss').length,
      withUrl: rows.filter(row => row.hasUrl).length
    };
  });

  const report = {
    ok: true,
    libraryPath: libraryPath,
    index: {
      source: index.source,
      itemCount: index.itemCount,
      folderCount: index.flatFolders ? index.flatFolders.length : 0,
      profileCount: index.profiles ? Object.keys(index.profiles).length : 0,
      warnings: index.warnings || []
    },
    cacheScanned: scanned,
    cachePathHash: hash(cachePath),
    summary: summary,
    results: results,
    note: 'Names and URLs are redacted; sourceHash is stable for this run only.'
  };

  const outDir = nodePath.join(__dirname, '.test-output');
  nodeFs.mkdirSync(outDir, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(outDir, 'smart-sort-live-grade.json'), JSON.stringify(report, null, 2));
  return report;
})()
