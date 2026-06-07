(async () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const crypto = require('crypto');
  const readline = require('readline');
  const { spawn } = require('child_process');
  const { pathToFileURL } = require('url');

  const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', 'm4v', 'wmv']);
  const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
  const SAMPLE_PER_GROUP = 5;
  const MAX_SCAN_LINES = 140000;
  const MAX_FFPROBE = 28;
  const MAX_THUMB_CLASSIFY = 28;
  const MAX_FRAME_EXTRACT = 14;

  const GROUPS = [
    { id: 'hmv', label: 'HMV', pattern: /content type \/ music videos \/ hmv\b/i, target: 'hmv' },
    { id: 'pmv', label: 'PMV', pattern: /content type \/ music videos \/ pmv\b/i, target: 'pmv' },
    { id: 'music_3d', label: 'Music 3D', pattern: /content type \/ music videos \/ 3d\b/i, target: 'threeD' },
    { id: 'creator_3d', label: 'Creator 3D', pattern: /creators \/ 3d animators\b/i, target: 'threeD' },
    { id: 'creator_2d', label: 'Creator 2D', pattern: /creators \/ 2d animators\b/i, target: 'twoD' },
    { id: 'jav', label: 'JAV', pattern: /(^| \/ )jav( \/ |$)/i, target: 'jav' },
    { id: 'platform_creator', label: 'Creator Platform', pattern: /onlyfans|only fans|fansly/i, target: 'platform' },
    { id: 'cosplay', label: 'Cosplay', pattern: /cosplay|cosplayers/i, target: 'cosplay' }
  ];

  function hash(value) {
    return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 12);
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

  function listInfoFiles(libraryPath, id) {
    if (!id) return { infoDir: '', videoPath: '', imagePath: '' };
    const infoDir = path.join(libraryPath, 'images', id + '.info');
    let names = [];
    try { names = fs.readdirSync(infoDir); } catch (e) { return { infoDir: infoDir, videoPath: '', imagePath: '' }; }
    const videoName = names.find(name => VIDEO_EXTENSIONS.has(getExtFromName(name))) || '';
    const imageName = names.find(name => IMAGE_EXTENSIONS.has(getExtFromName(name))) || '';
    return {
      infoDir: infoDir,
      videoPath: videoName ? path.join(infoDir, videoName) : '',
      imagePath: imageName ? path.join(infoDir, imageName) : ''
    };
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
    return (candidate.hasVideo ? 8 : 0) +
      (candidate.hasThumb ? 5 : 0) +
      (candidate.hasUrl ? 4 : 0) +
      (candidate.hasTags ? 2 : 0) +
      (candidate.duration ? 1 : 0);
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
    if (candidateScore(candidate) > weakestScore && weakestIndex >= 0) {
      list[weakestIndex] = candidate;
    }
  }

  function smartGrade(top, expectedPath) {
    if (!top || !expectedPath) return 'miss';
    const actual = normalizePath(top.folderPath || top.proposedFolderPath || top.folderName || '').toLowerCase();
    const expected = normalizePath(expectedPath).toLowerCase();
    if (actual === expected) return 'exact';
    if (expected.startsWith(actual + ' / ') || actual.startsWith(expected + ' / ')) return 'parent-child';
    return 'miss';
  }

  function metadataGuess(input) {
    const cls = libraryIndex.classifyItem(input);
    if (cls.hmv) return 'hmv';
    if (cls.pmv) return 'pmv';
    if (cls.jav) return 'jav';
    if (cls.onlyFans) return 'platform';
    if (cls.cosplay) return 'cosplay';
    if (cls.threeD) return 'threeD';
    if (cls.twoD) return 'twoD';
    return 'unknown';
  }

  function durationBucket(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return 'unknown';
    if (value < 300) return 'short';
    if (value < 1200) return 'medium';
    if (value < 3600) return 'long';
    return 'extra';
  }

  function titleWords(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(word => word.length >= 2 && !/^(the|and|for|with|from|video|full|official|download|part|feat|ft|new|best|free)$/i.test(word));
  }

  function sourceTokens(input) {
    if (!libraryIndex.__test || !libraryIndex.__test.getItemUrlTokens) return [];
    return libraryIndex.__test.getItemUrlTokens(input);
  }

  function scoreFolderSignature(input, profiles) {
    const meta = input.meta || {};
    const tags = toArray(meta.tags || input.tags).concat(toArray(meta.categories || input.categories)).map(tag => String(tag).toLowerCase());
    const words = titleWords(input.name || input.displayName);
    const tokens = sourceTokens(input);
    const domain = meta.domain || getDomain(input.url);
    const ext = getExt(input);
    const bucket = durationBucket(meta.duration || input.duration);
    let best = null;

    Object.keys(profiles || {}).forEach(folderId => {
      const profile = profiles[folderId] || {};
      const itemCount = Math.max(1, Number(profile.itemCount || 0));
      let score = 0;
      const reasons = [];

      let tokenMatches = 0;
      tokens.forEach(token => {
        if (profile.urlTokens && profile.urlTokens[token]) tokenMatches++;
      });
      if (tokenMatches) {
        score += Math.min(90, tokenMatches * 45);
        reasons.push('source-token');
      }

      if (domain && profile.domains && profile.domains[domain]) {
        const freq = profile.domains[domain] / itemCount;
        score += Math.round(18 * Math.min(1, freq * 3));
        reasons.push('domain');
      }

      let tagMatches = 0;
      tags.forEach(tag => {
        if (profile.tags && profile.tags[tag]) {
          tagMatches++;
          const freq = profile.tags[tag] / itemCount;
          score += 8 + Math.round(18 * Math.min(1, freq * 3));
        }
      });
      if (tagMatches) reasons.push('tags:' + tagMatches);

      let wordMatches = 0;
      words.forEach(word => {
        if (profile.titleWords && profile.titleWords[word] >= 2) {
          wordMatches++;
          score += 5;
        }
      });
      if (wordMatches) reasons.push('title:' + wordMatches);

      if (ext && profile.extensions && profile.extensions[ext]) score += 4;
      if (bucket !== 'unknown' && profile.durationBucket && profile.durationBucket[bucket]) score += 5;

      if (!best || score > best.score) {
        best = {
          folderId: folderId,
          path: profile.path || profile.folderPath || profile.name || '',
          score: score,
          reasons: reasons
        };
      }
    });

    return best || { folderId: '', path: '', score: 0, reasons: [] };
  }

  function visualGuess(classification, stats) {
    const scores = classification && classification.scores || {};
    const drawing = Number(scores.drawing || 0);
    const hentai = Number(scores.hentai || 0);
    const porn = Number(scores.porn || 0);
    const sexy = Number(scores.sexy || 0);
    if (hentai >= 0.35 || (drawing + hentai) >= Math.max(0.5, porn + sexy + 0.2)) return 'twoD';
    if ((porn + sexy) >= 0.45 && drawing < 0.25 && hentai < 0.25) return 'photo_or_3d';
    if (stats && stats.edgeDensity >= 0.18 && stats.saturation >= 0.28 && stats.colorVariance <= 0.09) return 'twoD_like';
    return 'unknown';
  }

  function probeJson(commandPath, args, timeoutMs) {
    return new Promise(resolve => {
      const started = Date.now();
      let out = '';
      let err = '';
      let settled = false;
      const settle = value => {
        if (settled) return;
        settled = true;
        resolve(Object.assign({ ms: Date.now() - started }, value));
      };
      const proc = spawn(commandPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      proc.stdout.on('data', chunk => { out += chunk.toString(); });
      proc.stderr.on('data', chunk => { err += chunk.toString(); });
      proc.on('close', code => {
        if (code !== 0) {
          settle({ ok: false, error: String(err || 'exit ' + code).slice(0, 160) });
          return;
        }
        try { settle({ ok: true, json: JSON.parse(out) }); } catch (e) { settle({ ok: false, error: 'json parse failed' }); }
      });
      proc.on('error', error => settle({ ok: false, error: error.message }));
      setTimeout(() => {
        try { proc.kill(); } catch (e) {}
        settle({ ok: false, error: 'timeout' });
      }, timeoutMs || 8000);
    });
  }

  async function ffprobeVideo(videoPath, ffmpegPath) {
    if (!videoPath || !ffmpegPath) return { ok: false, error: 'missing path' };
    const ffprobePath = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
    if (!fs.existsSync(ffprobePath)) return { ok: false, error: 'ffprobe missing' };
    const result = await probeJson(ffprobePath, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,profile,width,height,avg_frame_rate,r_frame_rate,pix_fmt,bit_rate,duration,nb_frames:stream_tags:format=duration,bit_rate,size:format_tags',
      '-of', 'json',
      videoPath
    ], 8000);
    if (!result.ok) return result;
    const stream = result.json.streams && result.json.streams[0] || {};
    const format = result.json.format || {};
    return {
      ok: true,
      ms: result.ms,
      width: Number(stream.width || 0),
      height: Number(stream.height || 0),
      duration: Number(format.duration || stream.duration || 0),
      codec: stream.codec_name || '',
      pixFmt: stream.pix_fmt || '',
      bitrate: Number(format.bit_rate || stream.bit_rate || 0),
      streamTagKeys: Object.keys(stream.tags || {}).sort(),
      formatTagKeys: Object.keys(format.tags || {}).sort(),
      hasUsefulTags: Object.keys(Object.assign({}, stream.tags || {}, format.tags || {})).some(key => /title|artist|genre|comment|description|encoder/i.test(key))
    };
  }

  function loadImage(imagePath) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('image load failed'));
      img.src = pathToFileURL(imagePath).href;
    });
  }

  function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    const s = max === 0 ? 0 : d / max;
    return { v: max, s: s };
  }

  async function imageStats(imagePath) {
    if (!imagePath || !fs.existsSync(imagePath)) return null;
    const img = await loadImage(imagePath);
    const maxSide = 96;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
    const width = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height).data;
    let brightness = 0;
    let saturation = 0;
    let variance = 0;
    let edgeCount = 0;
    let comparisons = 0;
    const lumas = new Float32Array(width * height);
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const hsv = rgbToHsv(r, g, b);
      const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      lumas[p] = luma;
      brightness += luma;
      saturation += hsv.s;
    }
    const pixels = Math.max(1, width * height);
    brightness /= pixels;
    saturation /= pixels;
    for (let p = 0; p < lumas.length; p++) {
      const diff = lumas[p] - brightness;
      variance += diff * diff;
    }
    variance /= pixels;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        if (x + 1 < width) {
          comparisons++;
          if (Math.abs(lumas[p] - lumas[p + 1]) > 0.16) edgeCount++;
        }
        if (y + 1 < height) {
          comparisons++;
          if (Math.abs(lumas[p] - lumas[p + width]) > 0.16) edgeCount++;
        }
      }
    }
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      sampleWidth: width,
      sampleHeight: height,
      brightness: Number(brightness.toFixed(4)),
      saturation: Number(saturation.toFixed(4)),
      colorVariance: Number(variance.toFixed(4)),
      edgeDensity: Number((edgeCount / Math.max(1, comparisons)).toFixed(4))
    };
  }

  async function extractFrame(videoPath, ffmpegPath, duration) {
    if (!videoPath || !ffmpegPath || !fs.existsSync(videoPath)) return { ok: false, error: 'missing path' };
    const seek = Math.max(1, Math.min(Number(duration || 0) * 0.35 || 5, 60)).toFixed(2);
    const outPath = path.join(os.tmpdir(), 'video_dl_signal_' + Date.now() + '_' + hash(videoPath) + '.jpg');
    return new Promise(resolve => {
      const started = Date.now();
      let err = '';
      let settled = false;
      const settle = value => {
        if (settled) return;
        settled = true;
        resolve(Object.assign({ ms: Date.now() - started, framePath: outPath }, value));
      };
      const proc = spawn(ffmpegPath, [
        '-v', 'error',
        '-ss', seek,
        '-i', videoPath,
        '-frames:v', '1',
        '-vf', 'scale=192:-2',
        '-q:v', '4',
        '-y',
        outPath
      ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      proc.stderr.on('data', chunk => { err += chunk.toString(); });
      proc.on('close', code => {
        settle({ ok: code === 0 && fs.existsSync(outPath), error: code === 0 ? '' : String(err || 'exit ' + code).slice(0, 160) });
      });
      proc.on('error', error => settle({ ok: false, error: error.message }));
      setTimeout(() => {
        try { proc.kill(); } catch (e) {}
        settle({ ok: false, error: 'timeout' });
      }, 12000);
    });
  }

  function avg(rows, key) {
    const vals = rows.map(row => row && row[key]).filter(value => Number.isFinite(value));
    if (!vals.length) return null;
    return Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(4));
  }

  function summarizeVisual(rows, sourceKey) {
    const byGroup = {};
    GROUPS.forEach(group => {
      const statsRows = rows.filter(row => row.groupId === group.id && row[sourceKey]);
      byGroup[group.label] = {
        count: statsRows.length,
        brightness: avg(statsRows.map(row => row[sourceKey].stats).filter(Boolean), 'brightness'),
        saturation: avg(statsRows.map(row => row[sourceKey].stats).filter(Boolean), 'saturation'),
        edgeDensity: avg(statsRows.map(row => row[sourceKey].stats).filter(Boolean), 'edgeDensity'),
        colorVariance: avg(statsRows.map(row => row[sourceKey].stats).filter(Boolean), 'colorVariance'),
        drawing: avg(statsRows.map(row => row[sourceKey].classification && row[sourceKey].classification.scores).filter(Boolean), 'drawing'),
        hentai: avg(statsRows.map(row => row[sourceKey].classification && row[sourceKey].classification.scores).filter(Boolean), 'hentai'),
        porn: avg(statsRows.map(row => row[sourceKey].classification && row[sourceKey].classification.scores).filter(Boolean), 'porn'),
        sexy: avg(statsRows.map(row => row[sourceKey].classification && row[sourceKey].classification.scores).filter(Boolean), 'sexy')
      };
    });
    return byGroup;
  }

  const startedAt = Date.now();
  const libraryPath = eagle.library.path;
  const cachePath = libraryIndex.__test.findBestCacheFile(libraryPath);
  const index = await window.rebuildSmartSortLibraryIndex({ background: false, silent: true });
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
    const folderIds = item.folderIds || item.folders || [];
    const folderPaths = folderIds.map(id => folderById[id]).filter(Boolean).map(folder => normalizePath(folder.path || folder.folderPath || folder.name || ''));
    if (!folderPaths.length) continue;
    const io = listInfoFiles(libraryPath, item.id);
    GROUPS.forEach(group => {
      if (!folderPaths.some(folderPath => group.pattern.test(folderPath))) return;
      const input = makeInputItem(item);
      const candidate = {
        groupId: group.id,
        group: group.label,
        target: group.target,
        sourceHash: hash(item.id + '|' + (item.name || item.displayName || '')),
        expectedPathHash: hash(folderPaths.find(folderPath => group.pattern.test(folderPath)) || folderPaths[0]),
        expectedPathDepth: normalizePath(folderPaths.find(folderPath => group.pattern.test(folderPath)) || folderPaths[0]).split(' / ').length,
        hasUrl: !!getUrl(item),
        domain: getDomain(getUrl(item)),
        hasTags: toArray(item.tags || (item.meta && item.meta.tags)).length > 0,
        tagCount: toArray(item.tags || (item.meta && item.meta.tags)).length,
        ext: ext,
        duration: Number(item.duration || 0),
        cacheWidth: Number(item.width || item.resolutionWidth || 0),
        cacheHeight: Number(item.height || item.resolutionHeight || 0),
        sizeMb: Number(((Number(item.size || 0) || 0) / 1024 / 1024).toFixed(2)),
        hasVideo: !!io.videoPath && fs.existsSync(io.videoPath),
        hasThumb: !!io.imagePath && fs.existsSync(io.imagePath),
        videoPath: io.videoPath,
        imagePath: io.imagePath,
        input: input,
        expectedFolderPath: folderPaths.find(folderPath => group.pattern.test(folderPath)) || folderPaths[0]
      };
      addCandidate(samples, group.id, candidate);
    });
  }

  const selected = [];
  GROUPS.forEach(group => {
    samples[group.id]
      .sort((a, b) => candidateScore(b) - candidateScore(a) || a.sourceHash.localeCompare(b.sourceHash))
      .slice(0, SAMPLE_PER_GROUP)
      .forEach(candidate => selected.push(candidate));
  });

  const ffmpegPath = await getFFmpegPath();
  let modelReady = false;
  let modelLoadMs = 0;
  const modelStarted = Date.now();
  try {
    if (typeof nsfwDetector !== 'undefined' && nsfwDetector) {
      if (!nsfwDetector.isReady()) await nsfwDetector.load();
      modelReady = nsfwDetector.isReady();
      modelLoadMs = Date.now() - modelStarted;
    }
  } catch (e) {
    modelReady = false;
    modelLoadMs = Date.now() - modelStarted;
  }

  const rows = [];
  let ffprobeCount = 0;
  let thumbClassifyCount = 0;
  let frameCount = 0;
  for (const sample of selected) {
    const result = await smartSort.suggest(sample.input, flatFolders, treeContext);
    const suggestions = result && result.suggestions || [];
    const top = suggestions[0] || null;
    const signature = scoreFolderSignature(sample.input, index.profiles);
    const row = {
      groupId: sample.groupId,
      group: sample.group,
      target: sample.target,
      sourceHash: sample.sourceHash,
      expectedPathHash: sample.expectedPathHash,
      expectedPathDepth: sample.expectedPathDepth,
      hasUrl: sample.hasUrl,
      domain: sample.domain,
      hasTags: sample.hasTags,
      tagCount: sample.tagCount,
      ext: sample.ext,
      duration: sample.duration,
      cacheWidth: sample.cacheWidth,
      cacheHeight: sample.cacheHeight,
      sizeMb: sample.sizeMb,
      hasVideo: sample.hasVideo,
      hasThumb: sample.hasThumb,
      metadataGuess: metadataGuess(sample.input),
      smartSort: {
        grade: smartGrade(top, sample.expectedFolderPath),
        confidence: top ? top.confidence || 0 : 0,
        source: top ? top.source || (top.aiGenerated ? 'gemini' : 'profile') : '',
        reason: top ? String(top.reason || '').slice(0, 100) : '',
        topPathHash: top ? hash(top.folderPath || top.proposedFolderPath || top.folderName || '') : ''
      },
      signature: {
        grade: smartGrade({ folderPath: signature.path }, sample.expectedFolderPath),
        score: signature.score,
        reason: signature.reasons.join(', '),
        topPathHash: signature.path ? hash(signature.path) : ''
      }
    };

    if (sample.hasVideo && ffprobeCount < MAX_FFPROBE) {
      ffprobeCount++;
      row.ffprobe = await ffprobeVideo(sample.videoPath, ffmpegPath);
    }

    if (sample.hasThumb) {
      try {
        row.thumbnail = { stats: await imageStats(sample.imagePath) };
      } catch (e) {
        row.thumbnail = { error: e.message };
      }
      if (modelReady && thumbClassifyCount < MAX_THUMB_CLASSIFY) {
        thumbClassifyCount++;
        row.thumbnail.classification = await nsfwDetector.classify(sample.imagePath);
        row.thumbnail.visualGuess = visualGuess(row.thumbnail.classification, row.thumbnail.stats);
      }
    }

    if (sample.hasVideo && ffmpegPath && frameCount < MAX_FRAME_EXTRACT) {
      frameCount++;
      const frame = await extractFrame(sample.videoPath, ffmpegPath, row.ffprobe && row.ffprobe.duration || sample.duration);
      row.frame = { ok: frame.ok, ms: frame.ms, error: frame.error || '' };
      if (frame.ok && frame.framePath && fs.existsSync(frame.framePath)) {
        try {
          row.frame.stats = await imageStats(frame.framePath);
          if (modelReady) {
            row.frame.classification = await nsfwDetector.classify(frame.framePath);
            row.frame.visualGuess = visualGuess(row.frame.classification, row.frame.stats);
          }
        } catch (e) {
          row.frame.error = e.message;
        }
        try { fs.unlinkSync(frame.framePath); } catch (e) {}
      }
    }

    rows.push(row);
  }

  const groupSummary = {};
  GROUPS.forEach(group => {
    const groupRows = rows.filter(row => row.groupId === group.id);
    groupSummary[group.label] = {
      sampled: groupRows.length,
      hasUrl: groupRows.filter(row => row.hasUrl).length,
      hasTags: groupRows.filter(row => row.hasTags).length,
      hasLocalVideo: groupRows.filter(row => row.hasVideo).length,
      hasLocalThumb: groupRows.filter(row => row.hasThumb).length,
      currentExact: groupRows.filter(row => row.smartSort.grade === 'exact').length,
      currentParentChild: groupRows.filter(row => row.smartSort.grade === 'parent-child').length,
      currentMiss: groupRows.filter(row => row.smartSort.grade === 'miss').length,
      signatureExact: groupRows.filter(row => row.signature.grade === 'exact').length,
      signatureParentChild: groupRows.filter(row => row.signature.grade === 'parent-child').length,
      signatureMiss: groupRows.filter(row => row.signature.grade === 'miss').length,
      metadataHit: groupRows.filter(row => row.metadataGuess === group.target || (group.target === 'platform' && row.metadataGuess === 'platform')).length,
      ffprobeOk: groupRows.filter(row => row.ffprobe && row.ffprobe.ok).length,
      ffprobeUsefulTags: groupRows.filter(row => row.ffprobe && row.ffprobe.hasUsefulTags).length,
      thumbnailClassified: groupRows.filter(row => row.thumbnail && row.thumbnail.classification).length,
      frameExtracted: groupRows.filter(row => row.frame && row.frame.ok).length
    };
  });

  const timings = {
    totalMs: Date.now() - startedAt,
    modelLoadMs: modelLoadMs,
    ffprobeAvgMs: avg(rows.map(row => row.ffprobe).filter(Boolean), 'ms'),
    frameAvgMs: avg(rows.map(row => row.frame).filter(Boolean), 'ms')
  };

  const signalSummary = {
    currentSmartSort: {
      exact: rows.filter(row => row.smartSort.grade === 'exact').length,
      parentChild: rows.filter(row => row.smartSort.grade === 'parent-child').length,
      miss: rows.filter(row => row.smartSort.grade === 'miss').length
    },
    folderSignature: {
      exact: rows.filter(row => row.signature.grade === 'exact').length,
      parentChild: rows.filter(row => row.signature.grade === 'parent-child').length,
      miss: rows.filter(row => row.signature.grade === 'miss').length,
      avgScore: avg(rows.map(row => row.signature).filter(Boolean), 'score')
    },
    metadataClassifier: {
      hit: rows.filter(row => row.metadataGuess === row.target || (row.target === 'platform' && row.metadataGuess === 'platform')).length,
      unknown: rows.filter(row => row.metadataGuess === 'unknown').length,
      total: rows.length
    },
    ffprobe: {
      attempted: rows.filter(row => row.ffprobe).length,
      ok: rows.filter(row => row.ffprobe && row.ffprobe.ok).length,
      usefulTags: rows.filter(row => row.ffprobe && row.ffprobe.hasUsefulTags).length,
      uniqueFormatTagKeys: Array.from(new Set([].concat(...rows.map(row => row.ffprobe && row.ffprobe.formatTagKeys || [])))).sort(),
      uniqueStreamTagKeys: Array.from(new Set([].concat(...rows.map(row => row.ffprobe && row.ffprobe.streamTagKeys || [])))).sort()
    },
    thumbnail: {
      attempted: rows.filter(row => row.thumbnail).length,
      classified: rows.filter(row => row.thumbnail && row.thumbnail.classification).length,
      visual2dHits: rows.filter(row => row.target === 'twoD' && row.thumbnail && row.thumbnail.visualGuess === 'twoD').length,
      visual3dOrPhotoOn3d: rows.filter(row => row.target === 'threeD' && row.thumbnail && row.thumbnail.visualGuess === 'photo_or_3d').length
    },
    frame: {
      attempted: rows.filter(row => row.frame).length,
      ok: rows.filter(row => row.frame && row.frame.ok).length,
      visual2dHits: rows.filter(row => row.target === 'twoD' && row.frame && row.frame.visualGuess === 'twoD').length,
      visual3dOrPhotoOn3d: rows.filter(row => row.target === 'threeD' && row.frame && row.frame.visualGuess === 'photo_or_3d').length
    },
    visualAverages: {
      thumbnail: summarizeVisual(rows, 'thumbnail'),
      frame: summarizeVisual(rows, 'frame')
    }
  };

  const report = {
    ok: true,
    libraryPath: libraryPath,
    cacheHash: hash(cachePath),
    index: {
      source: index.source,
      itemCount: index.itemCount,
      folderCount: index.flatFolders ? index.flatFolders.length : 0,
      profileCount: index.profiles ? Object.keys(index.profiles).length : 0,
      warnings: index.warnings || []
    },
    caps: {
      samplePerGroup: SAMPLE_PER_GROUP,
      maxScanLines: MAX_SCAN_LINES,
      maxFfprobe: MAX_FFPROBE,
      maxThumbClassify: MAX_THUMB_CLASSIFY,
      maxFrameExtract: MAX_FRAME_EXTRACT
    },
    scan: {
      scanned: scanned,
      active: active,
      videos: videos,
      selected: selected.length
    },
    tooling: {
      ffmpegAvailable: !!ffmpegPath,
      modelReady: modelReady
    },
    timings: timings,
    groupSummary: groupSummary,
    signalSummary: signalSummary,
    rows: rows,
    note: 'Titles, filenames, full folder paths, URLs, and source account tokens are intentionally omitted or hashed.'
  };

  const outDir = path.join(__dirname, '.test-output');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'media-signal-lab.json'), JSON.stringify(report, null, 2));
  return report;
})()
