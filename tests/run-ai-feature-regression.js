#!/usr/bin/env node
const path = require('path');

const { assert, equal, includes, createRunner, writeJson } = require('./helpers/test-runner');

const ROOT = path.resolve(__dirname, '..');
const aiSort = require(path.join(ROOT, 'modules', 'ai-sort'));
const smartSort = require(path.join(ROOT, 'modules', 'smart-sort'));
const state = require(path.join(ROOT, 'modules', 'state'));
const fixtures = require('./fixtures/ai-feature-cases.json');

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

function createRandom(seed) {
  let value = Number(seed) >>> 0;
  return function random() {
    value += 0x6D2B79F5;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(list, random) {
  return list[Math.floor(random() * list.length) % list.length];
}

function normalize(value) {
  return String(value || '').toLowerCase();
}

function getPromptLine(prompt, label) {
  const prefix = label + ':';
  const lines = String(prompt || '').split(/\r?\n/);
  for (const line of lines) {
    if (line.indexOf(prefix) === 0) return line.slice(prefix.length).trim();
  }
  return '';
}

function getPromptQuotedValue(prompt, label) {
  const match = String(prompt || '').match(new RegExp(label + ':\\s*"([\\s\\S]*?)"'));
  if (match) return match[1];
  return getPromptLine(prompt, label).replace(/^["']|["']$/g, '');
}

function scoreCategory(category, text) {
  const haystack = normalize(text);
  let score = 0;

  if (category.domain && haystack.indexOf(normalize(category.domain)) !== -1) score += 6;
  if (haystack.indexOf(normalize(category.folder)) !== -1) score += 5;

  category.channels.forEach(function(channel) {
    if (haystack.indexOf(normalize(channel)) !== -1) score += 12;
  });

  category.tags.forEach(function(tag) {
    if (haystack.indexOf(normalize(tag)) !== -1) score += 6;
  });

  category.keywords.forEach(function(keyword) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('\\b' + escaped + '\\b', 'i');
    if (re.test(text)) score += 8;
  });

  category.titles.forEach(function(title) {
    normalize(title).split(/\s+/).forEach(function(word) {
      if (word.length > 3 && haystack.indexOf(word) !== -1) score += 2;
    });
  });

  return score;
}

function chooseCategory(text) {
  let best = null;
  let bestScore = 0;
  fixtures.categories.forEach(function(category) {
    const score = scoreCategory(category, text);
    if (score > bestScore) {
      best = category;
      bestScore = score;
    }
  });
  return { category: best, score: bestScore };
}

function cleanTitleText(title) {
  let value = String(title || '').trim();
  value = value.replace(/\.(mp4|webm|mkv|mov|avi|flv|mp3|m4a|wav|ogg|aac)$/i, '');
  value = value.replace(/https?:\/\/\S+/gi, ' ');
  value = value.replace(/\[[^\]]*\]/g, function(match) {
    return /(hd|uhd|4k|8k|2160p|1440p|1080p|720p|480p|60fps|120fps|youtube|twitter|tiktok|x\.com|official|download)/i.test(match) ? ' ' : match;
  });
  value = value.replace(/\([^)]*\)/g, function(match) {
    return /(official|audio|video|lyrics?|hd|uhd|4k|8k|2160p|1440p|1080p|720p|480p|60fps|120fps|youtube|twitter|tiktok|x\.com|download)/i.test(match) ? ' ' : match;
  });
  value = value.replace(/\b(official music video|official video|official audio|full video|lyric video|lyrics|60fps|120fps|2160p|1440p|1080p|720p|480p|4k|8k|hd|uhd|youtube|twitter|tiktok|x\.com|download)\b/gi, ' ');
  value = value.replace(/\s*[|]\s*/g, ' ');
  value = value.replace(/[_]+/g, ' ');
  value = value.replace(/!+/g, '');
  value = value.replace(/\s+/g, ' ').trim();
  value = value.replace(/^[\s#\-_.|]+|[\s#\-_.|]+$/g, '');
  return value || String(title || '').trim();
}

function mockSortResponse(prompt) {
  const title = getPromptLine(prompt, 'Title');
  const fileType = normalize(getPromptLine(prompt, 'File type'));
  const artist = getPromptLine(prompt, 'Artist') || getPromptLine(prompt, 'Uploader');
  const album = getPromptLine(prompt, 'Album');
  const tags = getPromptLine(prompt, 'Tags');
  const audioText = [title, artist, album, tags].join(' ');
  const audioHaystack = normalize(audioText);

  if (fileType === 'mp3' || fileType === 'm4a' || fileType === 'wav') {
    if (normalize(artist) === 'the midnight') {
      return JSON.stringify({
        folder: 'The Midnight',
        folderPath: 'Music / Artists / The Midnight',
        isNew: false,
        confidence: 94,
        reason: 'matched existing artist folder'
      });
    }
    if (audioHaystack.indexOf('soundtrack') !== -1 || audioHaystack.indexOf('game') !== -1 || audioHaystack.indexOf('ost') !== -1) {
      return JSON.stringify({
        folder: 'Soundtracks',
        folderPath: 'Music / Soundtracks',
        isNew: false,
        confidence: 88,
        reason: 'matched soundtrack music pattern'
      });
    }
    if (artist) {
      return JSON.stringify({
        folder: artist,
        isNew: true,
        parentFolderPath: 'Music / Artists',
        confidence: 82,
        reason: 'new music artist belongs under Music / Artists'
      });
    }
  }

  const text = [
    title,
    getPromptLine(prompt, 'Source'),
    getPromptLine(prompt, 'Uploader'),
    getPromptLine(prompt, 'Artist'),
    getPromptLine(prompt, 'Album'),
    getPromptLine(prompt, 'Tags'),
    getPromptLine(prompt, 'Description')
  ].join(' ');
  const choice = chooseCategory(text);
  if (!choice.category) {
    return JSON.stringify({ folder: 'Needs Review', isNew: true, confidence: 45, reason: 'no strong match' });
  }
  return JSON.stringify({
    folder: choice.category.folder,
    isNew: false,
    confidence: Math.max(72, Math.min(95, 60 + choice.score)),
    reason: 'matched ' + choice.category.folder.toLowerCase() + ' signals'
  });
}

function mockRenameResponse(prompt) {
  const channel = getPromptLine(prompt, 'Uploader');
  const text = [
    channel,
    getPromptLine(prompt, 'Source'),
    getPromptLine(prompt, 'Tags'),
    getPromptLine(prompt, 'Categories'),
    getPromptLine(prompt, 'Description')
  ].join(' ');
  const choice = chooseCategory(text);
  const title = choice.category ? choice.category.renameTitle : 'Recovered Video Title';
  return channel ? channel + ' - ' + title : title;
}

const mockStats = { sort: 0, tags: 0, titleCleanup: 0, annotation: 0, smartRename: 0, reorg: 0, other: 0 };
const mockCallLog = [];

function mockGemini(prompt, meta) {
  mockCallLog.push({ feature: meta && meta.feature, meta: meta || {}, prompt: prompt });
  if (prompt.indexOf('Pick the best folder') !== -1) {
    mockStats.sort++;
    return mockSortResponse(prompt);
  }
  if (prompt.indexOf('Generate 3-8 relevant tags') !== -1) {
    mockStats.tags++;
    return JSON.stringify(['tutorial', 'workflow', 'reference']);
  }
  if (prompt.indexOf('Clean up this video title') !== -1) {
    mockStats.titleCleanup++;
    return cleanTitleText(getPromptQuotedValue(prompt, 'Title'));
  }
  if (prompt.indexOf('Write a 1-2 sentence summary') !== -1) {
    mockStats.annotation++;
    return JSON.stringify({ summary: 'A concise reference video based on the supplied metadata.' });
  }
  if (prompt.indexOf('generic/garbage filename') !== -1) {
    mockStats.smartRename++;
    return mockRenameResponse(prompt);
  }
  if (prompt.indexOf('Analyze this download history') !== -1) {
    mockStats.reorg++;
    return JSON.stringify([
      { "action": "merge", "from": ["Music Videos", "Music Vids"], "into": "Music", "reason": "same music signal" },
      { "action": "create", "name": "Construction", "reason": "jobsite content is recurring" },
      { "action": "rename", "from": "Howto", "to": "Tutorials", "reason": "clearer tutorial folder name" },
      { "action": "merge", "from": ["Broken"], "reason": "invalid fixture that should be filtered" }
    ]);
  }
  mockStats.other++;
  return 'OK';
}

function configureHarness(onTrustPrompt) {
  state.settings = {
    geminiApiKey: 'test-gemini-key',
    geminiModel: 'gemini-2.5-flash-lite',
    smartSort: true,
    smartSortThreshold: 3
  };
  mockCallLog.length = 0;
  aiSort.clearLog();
  aiSort.__test.reset();
  aiSort.__test.setRateDelayMs(0);
  aiSort.__test.setGeminiResponder(mockGemini);
  smartSort.__test.reset();
  smartSort.__test.setPersistenceEnabled(false);
  smartSort.init({ aiSort: aiSort, onTrustPrompt: onTrustPrompt || function() {} });
}

function folderTree() {
  return fixtures.folders.map(function(folder) {
    return '- ' + (folder.folderPath || folder.path || folder.name);
  }).join('\n');
}

function makeItem(category, random, index) {
  const title = pick(category.titles, random);
  const channel = pick(category.channels, random);
  const duration = pick([95, 240, 620, 1440, 2700], random);
  return {
    id: category.folderId + '-' + index,
    name: title + ' ' + pick(category.keywords, random),
    displayName: title,
    url: 'https://' + category.domain + '/watch/' + category.folderId + '-' + index,
    meta: {
      domain: category.domain,
      channel: channel,
      duration: duration,
      tags: category.tags.slice(),
      categories: [category.folder],
      description: 'A ' + category.folder.toLowerCase() + ' video about ' + title.toLowerCase() + '.'
    }
  };
}

function makeHistory(random, perCategory) {
  const history = [];
  fixtures.categories.forEach(function(category) {
    for (let i = 0; i < perCategory; i++) {
      const item = makeItem(category, random, i);
      item.folderId = category.folderId;
      item.folder = category.folder;
      history.push(item);
    }
  });
  return history;
}

function makeGeneratedTitleCase(category, random, index) {
  const base = pick(category.titles, random);
  const patterns = [
    '[HD] ' + base + ' (Official Video) 1080p - YouTube.mp4',
    base + ' | Twitter | 720p.webm',
    base + ' [4K] (60fps).mov',
    base + '!!! [2160p].mkv'
  ];
  return { input: patterns[index % patterns.length], expected: base };
}

function makeGeneratedRenameCase(category, random, index) {
  const channel = pick(category.channels, random);
  const names = [
    'VID_20260519_' + String(100000 + index) + '.mp4',
    'download_' + String(index).padStart(4, '0') + '.webm',
    'a83f92d0c' + String(index).padStart(4, '0') + '.mp4',
    '2026-05-19_clip_' + String(index).padStart(4, '0') + '.mov',
    'tmp_' + String(index).padStart(4, '0') + '.mkv'
  ];
  return {
    name: names[index % names.length],
    channel: channel,
    description: 'A video about ' + category.renameTitle.toLowerCase() + ' with ' + category.keywords.join(', ') + ' context.',
    tags: category.tags.slice(),
    expectedContains: [channel, category.renameTitle]
  };
}

function toRenameItem(testCase) {
  return {
    name: testCase.name,
    meta: {
      channel: testCase.channel || '',
      description: testCase.description || '',
      tags: testCase.tags || []
    }
  };
}

function assertSafeLibraryTitle(title, label) {
  assert(title && title.length >= 3, label + ' returned an empty title');
  assert(title.length <= 120, label + ' returned an oversized title: ' + title.length);
  assert(!/[<>:"/\\|?*\x00-\x1F]/.test(title), label + ' returned path-unsafe characters: ' + title);
  assert(!/\.(mp4|webm|mkv|mov|avi|flv|mp3|m4a|wav|ogg|aac)$/i.test(title), label + ' kept a media extension: ' + title);
  assert(!aiSort.isGarbageTitle(title), label + ' still looks like garbage: ' + title);
}

function assertCleanedTitle(input, actual, expected) {
  if (expected === null) {
    equal(actual, null, 'expected no title cleanup for: ' + input);
    return;
  }
  equal(actual, expected, 'title cleanup mismatch for: ' + input);
  assertSafeLibraryTitle(actual, 'title cleanup');
  assert(!/(1080p|720p|2160p|4k|60fps|youtube|twitter|tiktok|official video)/i.test(actual), 'title cleanup kept metadata: ' + actual);
}

async function expectSort(item, expectedFolder, failures) {
  const result = await smartSort.suggest(item, fixtures.folders, folderTree());
  const top = result && result.suggestions && result.suggestions[0];
  if (!top || top.folderName !== expectedFolder) {
    failures.push({
      title: item.name,
      expected: expectedFolder,
      actual: top ? top.folderName : null,
      result: result
    });
    return;
  }
  if (top.confidence < 40) {
    failures.push({ title: item.name, expected: expectedFolder, actual: top.folderName, confidence: top.confidence });
  }
}

const cli = parseArgs(process.argv.slice(2));
const sampleCount = Math.max(1, Number(cli.samples || 250));
const seed = Number(cli.seed || 20260519);
const random = createRandom(seed);
const reportPath = path.resolve(ROOT, cli.report || path.join('.test-output', 'ai-feature-report.json'));
const report = {
  seed: seed,
  samplesPerFeature: sampleCount,
  startedAt: new Date().toISOString(),
  checks: [],
  mockStats: mockStats
};

const runner = createRunner();

runner.test('smart sort uses AI fallback on a fresh library', async () => {
  configureHarness();
  const category = fixtures.categories[0];
  const item = makeItem(category, random, 1);
  const before = mockStats.sort;
  const failures = [];
  await expectSort(item, category.folder, failures);
  equal(failures.length, 0, 'fresh-library smart sort failed: ' + JSON.stringify(failures[0]));
  assert(mockStats.sort > before, 'expected AI sort mock to be called for empty profile set');
  report.checks.push({ name: 'fresh-sort-ai-fallback', cases: 1 });
});

runner.test('smart sort picks expected folders across large generated samples', async () => {
  configureHarness();
  smartSort.buildProfiles(makeHistory(random, 10));
  const failures = [];
  for (let i = 0; i < sampleCount; i++) {
    const category = fixtures.categories[i % fixtures.categories.length];
    await expectSort(makeItem(category, random, i), category.folder, failures);
  }
  equal(failures.length, 0, 'smart sort failures: ' + JSON.stringify(failures.slice(0, 5)));
  report.checks.push({ name: 'smart-sort-large-sample', cases: sampleCount });
});

runner.test('existing library music items use artist patterns and nested folders', async () => {
  configureHarness();
  const normalized = smartSort.__test.normalizeLibraryItem(fixtures.existingLibrary.musicHistory[0], fixtures.folders);
  equal(normalized.folderId, 'fld-music-midnight', 'expected Eagle item folder id to normalize');
  equal(normalized.folderPath, 'Music / Artists / The Midnight', 'expected Eagle item folder path to normalize');
  smartSort.buildProfilesFromLibraryItems(fixtures.existingLibrary.musicHistory, fixtures.folders);

  const failures = [];
  for (const testCase of fixtures.existingLibrary.cases) {
    const item = JSON.parse(JSON.stringify(testCase));
    const result = await smartSort.suggest(item, fixtures.folders, folderTree());
    const top = result && result.suggestions && result.suggestions[0];
    if (!top) {
      failures.push({ name: testCase.name, reason: 'no suggestion' });
      continue;
    }

    if (testCase.expectedIsNew) {
      if (!top.isNew || top.folderName !== testCase.expectedFolderName) {
        failures.push({ name: testCase.name, expected: testCase.expectedFolderName, actual: top });
      }
      if (top.parentFolderId !== testCase.expectedParentFolderId || top.parentFolderPath !== testCase.expectedParentFolderPath) {
        failures.push({ name: testCase.name, expectedParent: testCase.expectedParentFolderPath, actual: top });
      }
    } else {
      if (top.folderId !== testCase.expectedFolderId || top.folderPath !== testCase.expectedFolderPath || top.isNew) {
        failures.push({ name: testCase.name, expected: testCase.expectedFolderPath, actual: top });
      }
    }
  }

  equal(failures.length, 0, 'existing library music sort failures: ' + JSON.stringify(failures.slice(0, 5)));
  report.checks.push({ name: 'existing-library-music-nested-sort', cases: fixtures.existingLibrary.cases.length });
});

runner.test('AI folder resolver disambiguates duplicate subfolder names by path', async () => {
  configureHarness();
  aiSort.__test.setGeminiResponder(function() {
    return JSON.stringify({
      folder: 'Live',
      folderPath: 'Music / Live',
      isNew: false,
      confidence: 91,
      reason: 'music live recordings'
    });
  });

  const result = await aiSort.suggest({
    name: 'The Midnight - Live at the Wiltern.mp3',
    ext: 'mp3',
    meta: { artist: 'The Midnight', tags: ['music', 'live'] }
  }, fixtures.folders, folderTree());

  equal(result.folderId, 'fld-music-live', 'expected Music / Live, not duplicate Gaming / Live');
  equal(result.folderPath, 'Music / Live', 'expected folder path to be preserved');
  equal(result.isNew, false, 'existing duplicate path should not be marked new');
  report.checks.push({ name: 'duplicate-folder-path-resolution', cases: 1 });
});

runner.test('new destination suggestions preserve editable nested folder plans', async () => {
  configureHarness();
  aiSort.__test.setGeminiResponder(function() {
    return JSON.stringify({
      folder: 'Roleplay',
      folderPathPlan: ['NSFW', 'Categories', 'Roleplay'],
      proposedFolderPath: 'NSFW / Categories / Roleplay',
      isNew: true,
      confidence: 83,
      reason: 'adult category pattern with no existing destination'
    });
  });

  const result = await aiSort.suggest({
    name: 'adult-site categorized clip.mp4',
    ext: 'mp4',
    meta: { domain: 'example-adult.test', tags: ['adult', 'roleplay'] }
  }, fixtures.folders, folderTree());

  equal(result.isNew, true, 'expected new destination suggestion');
  equal(result.folderName, 'Roleplay', 'expected leaf folder from plan');
  equal(result.proposedFolderPath, 'NSFW / Categories / Roleplay', 'expected proposed folder path to survive parsing');
  equal(result.folderPathPlan.join(' / '), 'NSFW / Categories / Roleplay', 'expected editable path plan');
  report.checks.push({ name: 'editable-new-folder-plan', cases: 1 });
});

runner.test('AI sort prompt requires parent-first new folder plans with clean leaves', async () => {
  configureHarness();
  await aiSort.suggest({
    name: 'download_001 random creator clip 1080p.mp4',
    ext: 'mp4',
    meta: { domain: 'example.test', tags: ['creator', 'clip'] }
  }, fixtures.folders, folderTree());

  const sortCall = mockCallLog.find(entry => entry.feature === 'sort');
  assert(sortCall, 'expected sort call to be captured');
  includes(sortCall.prompt, 'choose the best existing parent first');
  includes(sortCall.prompt, 'never use a noisy full video title as a folder name');
  report.checks.push({ name: 'parent-first-new-folder-prompt', cases: 1 });
});

runner.test('adult items do not fall back to broad video folders when no adult destination exists', async () => {
  configureHarness();
  aiSort.__test.setGeminiResponder(function() {
    return JSON.stringify({
      folder: 'Videos',
      folderPath: 'Media Library / Videos',
      isNew: false,
      confidence: 70,
      reason: 'generic video destination'
    });
  });

  const result = await aiSort.suggest({
    name: 'roleplay_scene_download_0007.mp4',
    ext: 'mp4',
    meta: {
      domain: 'adult.example',
      tags: ['adult', 'roleplay', 'category'],
      categories: ['roleplay'],
      description: 'Adult category video with no matching existing destination.'
    }
  }, fixtures.folders, folderTree());

  equal(result.isNew, true, 'expected broad video destination to be rejected for adult content');
  equal(result.folderPathPlan.join(' / '), 'NSFW / Categories / Roleplay', 'expected editable adult folder plan');
  equal(result.proposedFolderPath, 'NSFW / Categories / Roleplay', 'expected proposed path');
  report.checks.push({ name: 'adult-broad-folder-guardrail', cases: 1 });
});

runner.test('adult items do not route into unrelated safe folders when no adult destination exists', async () => {
  configureHarness();
  aiSort.__test.setGeminiResponder(function() {
    return JSON.stringify({
      folder: 'Video Editing',
      folderPath: 'Creative Projects / Video Editing',
      isNew: false,
      confidence: 90,
      reason: 'PMV is video editing content'
    });
  });

  const result = await aiSort.suggest({
    name: 'GOONER DESIRE | World PMV Games 2025 | [Creator].mp4',
    ext: 'mp4',
    url: 'https://pmvhaven.com/video/example',
    meta: {
      domain: 'pmvhaven.com',
      description: 'Adult PMV download with no matching existing destination.'
    }
  }, fixtures.folders, folderTree());

  equal(result.isNew, true, 'expected unrelated safe destination to be rejected for adult content');
  equal(result.folderPathPlan.join(' / '), 'NSFW / Categories / PMV', 'expected editable PMV adult folder plan');
  equal(result.proposedFolderPath, 'NSFW / Categories / PMV', 'expected proposed path');
  report.checks.push({ name: 'adult-unrelated-folder-guardrail', cases: 1 });
});

runner.test('Gemini 2.5 calls use structured output schemas for AI tab features', async () => {
  configureHarness();
  equal(aiSort.DEFAULT_GEMINI_MODEL, 'gemini-2.5-flash-lite', 'expected 2.5 Flash-Lite default');
  equal(aiSort.normalizeModelName('gemini-2.0-flash'), 'gemini-2.5-flash-lite', 'expected deprecated 2.0 model to migrate');
  equal(aiSort.normalizeModelName('gemini-3-flash-preview'), 'gemini-2.5-flash-lite', 'expected stale preview model to migrate');

  const category = fixtures.categories[0];
  await aiSort.suggest(makeItem(category, random, 211), fixtures.folders, folderTree());
  await aiSort.suggestTags(makeItem(category, random, 212));
  await aiSort.cleanTitle({ name: '[HD] ' + category.titles[0] + ' (Official Video) 1080p - YouTube.mp4' });
  await aiSort.generateAnnotation(makeItem(category, random, 213));
  await aiSort.smartRename(toRenameItem(makeGeneratedRenameCase(category, random, 214)));
  await aiSort.analyzeReorg(makeHistory(random, 2), fixtures.folders);

  const required = ['sort', 'tags', 'titleCleanup', 'annotation', 'smartRename', 'reorg'];
  required.forEach(function(feature) {
    const call = mockCallLog.find(function(item) { return item.feature === feature; });
    assert(call, 'missing Gemini call for ' + feature);
    equal(call.meta.model, 'gemini-2.5-flash-lite', feature + ' used wrong model');
    equal(call.meta.responseMimeType, 'application/json', feature + ' did not request JSON output');
    assert(call.meta.responseSchema, feature + ' missing response schema');
    equal(call.meta.structuredOutput, true, feature + ' did not mark structured output');
  });

  const stats = aiSort.getStats();
  assert(stats.sort.structured >= 1, 'expected structured sort call in stats');
  assert(stats.tags.structured >= 1, 'expected structured tag call in stats');
  report.checks.push({ name: 'gemini-25-structured-output', cases: required.length });
});

runner.test('Gemini API keys migrate, count, and rotate on quota', async () => {
  configureHarness();
  state.settings = aiSort.normalizeGeminiApiKeySettings({
    geminiApiKey: 'AIzaLegacyKey0001',
    geminiApiKeys: ['AIzaPrimaryKey0002', 'AIzaBackupKey0003'],
    geminiModel: 'gemini-2.5-flash-lite',
    smartSort: true
  });

  var summary = aiSort.getGeminiKeySummary();
  equal(summary.total, 3, 'expected legacy key and key list to merge');
  equal(summary.available, 3, 'expected all keys available before quota');

  var seenKeys = [];
  aiSort.clearLog();
  aiSort.__test.reset();
  aiSort.__test.setRateDelayMs(0);
  aiSort.__test.setGeminiResponder(function(prompt, meta) {
    seenKeys.push(meta.apiKey);
    if (meta.apiKey === 'AIzaPrimaryKey0002') {
      return { error: 'HTTP 429: quota exceeded' };
    }
    return JSON.stringify({
      folder: 'Tutorials',
      folderPath: 'Tutorials',
      isNew: false,
      confidence: 88,
      reason: 'backup key succeeded'
    });
  });

  var result = await aiSort.suggest({
    name: 'FFmpeg setup guide.mp4',
    ext: 'mp4',
    meta: { tags: ['tutorial'], description: 'FFmpeg setup walkthrough' }
  }, fixtures.folders, folderTree());

  assert(result, 'expected retry to backup key after quota');
  equal(result.folderName, 'Tutorials', 'expected backup key result');
  equal(seenKeys[0], 'AIzaPrimaryKey0002', 'expected primary key first');
  equal(seenKeys[1], 'AIzaBackupKey0003', 'expected backup key retry');

  summary = aiSort.getGeminiKeySummary();
  equal(summary.total, 3, 'key count changed unexpectedly');
  equal(summary.quotaBlocked, 1, 'expected one quota-blocked key');
  assert(summary.activeMasked.indexOf('0003') !== -1, 'expected active key to move to backup');
  assert(summary.totalCalls >= 2, 'expected per-key call counter to update');

  aiSort.resetGeminiKeyQuota();
  summary = aiSort.getGeminiKeySummary();
  equal(summary.quotaBlocked, 0, 'expected quota reset to clear blocked keys');
  report.checks.push({ name: 'gemini-key-rotation', cases: seenKeys.length });
});

runner.test('create rules prompts once, persists in memory, and auto-applies', async () => {
  const prompts = [];
  configureHarness(function(prompt) { prompts.push(prompt); });
  const category = fixtures.categories.find(function(item) { return item.folder === 'Construction'; }) || fixtures.categories[0];
  const item = makeItem(category, random, 99);

  for (let i = 0; i < state.settings.smartSortThreshold; i++) {
    smartSort.confirmChoice(item, category.folderId, category.folder);
  }
  equal(prompts.length, 1, 'expected one trust rule prompt');
  includes(prompts[0].description, category.folder, 'trust prompt should name the target folder');

  smartSort.createRule(prompts[0]);
  const rules = smartSort.getRules();
  equal(rules.length, 1, 'expected created rule to be stored');
  equal(rules[0].folderName, category.folder, 'created rule target mismatch');

  for (let i = 0; i < state.settings.smartSortThreshold; i++) {
    smartSort.confirmChoice(item, category.folderId, category.folder);
  }
  equal(prompts.length, 1, 'expected no duplicate trust prompts after rule creation');

  const matchingItem = JSON.parse(JSON.stringify(item));
  matchingItem.id = category.folderId + '-rule-match';
  matchingItem.name = 'Follow Up ' + item.name;
  const result = await smartSort.suggest(matchingItem, fixtures.folders, folderTree());
  assert(result.rule, 'expected matching trust rule to auto-apply');
  equal(result.suggestions[0].folderName, category.folder, 'trusted rule sorted to wrong folder');
  equal(result.suggestions[0].confidence, 99, 'trusted rule should be high confidence');
  report.checks.push({ name: 'rule-creation-and-auto-apply', cases: state.settings.smartSortThreshold * 2 + 1 });
});

runner.test('title cleanup handles curated and generated noisy titles', async () => {
  configureHarness();
  const cases = fixtures.titleCleanup.slice();
  for (let i = 0; i < sampleCount; i++) {
    const category = fixtures.categories[i % fixtures.categories.length];
    cases.push(makeGeneratedTitleCase(category, random, i));
  }

  for (const testCase of cases) {
    const result = await aiSort.cleanTitle({ name: testCase.input });
    assertCleanedTitle(testCase.input, result, testCase.expected);
  }
  report.checks.push({ name: 'title-cleanup-large-sample', cases: cases.length });
});

runner.test('smart rename handles garbage names, safe names, and no-context cases', async () => {
  configureHarness();
  const cases = fixtures.smartRename.slice();
  for (let i = 0; i < sampleCount; i++) {
    const category = fixtures.categories[i % fixtures.categories.length];
    cases.push(makeGeneratedRenameCase(category, random, i));
  }

  for (const testCase of cases) {
    const result = await aiSort.smartRename(toRenameItem(testCase));
    if (testCase.expectedNull) {
      equal(result, null, 'expected smart rename to skip: ' + testCase.name);
      continue;
    }
    assertSafeLibraryTitle(result, 'smart rename');
    testCase.expectedContains.forEach(function(fragment) {
      includes(result, fragment, 'smart rename missing expected fragment for ' + testCase.name);
    });
  }
  report.checks.push({ name: 'smart-rename-large-sample', cases: cases.length });
});

runner.test('reorg analysis filters malformed suggestions and keeps actionable rule inputs', async () => {
  configureHarness();
  const result = await aiSort.analyzeReorg(makeHistory(random, 2), fixtures.folders);
  assert(Array.isArray(result), 'expected reorg result array');
  equal(result.length, 3, 'expected invalid reorg fixture to be filtered');
  equal(result[0].action, 'merge', 'expected first reorg suggestion to be merge');
  equal(result[1].action, 'create', 'expected second reorg suggestion to be create');
  equal(result[2].action, 'rename', 'expected third reorg suggestion to be rename');
  report.checks.push({ name: 'reorg-rule-input-filtering', cases: result.length });
});

runner.test('AI feature failures degrade to null or empty suggestions without throwing', async () => {
  configureHarness();
  aiSort.__test.setGeminiResponder(function(prompt) {
    if (prompt.indexOf('Pick the best folder') !== -1) return 'not json';
    if (prompt.indexOf('Clean up this video title') !== -1) return '';
    if (prompt.indexOf('generic/garbage filename') !== -1) return 'VID_1234';
    return '[]';
  });

  const clean = await aiSort.cleanTitle({ name: 'Broken Fixture [HD].mp4' });
  equal(clean, null, 'expected failed title cleanup to return null');

  const renamed = await aiSort.smartRename({
    name: 'download_999.mp4',
    meta: { channel: 'Broken Channel', description: 'enough context to call AI', tags: ['broken'] }
  });
  equal(renamed, null, 'expected garbage rename response to return null');

  const result = await smartSort.suggest({
    name: 'Unmatched Fixture',
    url: 'https://example.com/watch/1',
    meta: { domain: 'example.com', channel: 'Example' }
  }, fixtures.folders, folderTree());
  assert(result && Array.isArray(result.suggestions), 'expected smart sort to return a stable result object');
  equal(result.suggestions.length, 0, 'expected no suggestions when local and AI both fail');
  report.checks.push({ name: 'failure-degrade-paths', cases: 3 });
});

(async function main() {
  let summary;
  try {
    summary = await runner.run();
    report.finishedAt = new Date().toISOString();
    report.summary = summary;
    report.mockStats = mockStats;
    writeJson(reportPath, report);
    console.log('report ' + path.relative(ROOT, reportPath).replace(/\\/g, '/'));
  } finally {
    try { aiSort.__test.reset(); } catch (_) {}
    try {
      smartSort.__test.reset();
      smartSort.__test.setPersistenceEnabled(true);
    } catch (_) {}
  }
})();
