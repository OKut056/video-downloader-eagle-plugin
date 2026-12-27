#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const { assert, ensureDir, writeJson, createRunner } = require('./helpers/test-runner');
const { loadPluginSettings } = require('./helpers/settings');

const ROOT = path.resolve(__dirname, '..');
const aiSort = require(path.join(ROOT, 'modules', 'ai-sort'));
const state = require(path.join(ROOT, 'modules', 'state'));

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

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return {};
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) || {};
}

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function cleanPath(value) {
  return String(value || '').replace(/\\/g, ' / ').replace(/\s*\/\s*/g, ' / ').replace(/\s+/g, ' ').trim();
}

function safeTitle(title) {
  assert(title && title.length >= 3, 'expected non-empty title');
  assert(title.length <= 140, 'title too long: ' + title.length);
  assert(!/[<>:"/\\|?*\x00-\x1F]/.test(title), 'title contains path-unsafe characters: ' + title);
  assert(!/\.(mp4|webm|mkv|mov|avi|flv|mp3|m4a|wav|ogg|aac)$/i.test(title), 'title kept file extension: ' + title);
}

function assertNoTitleJunk(title) {
  safeTitle(title);
  assert(!/(official video|official audio|official music video|lyric video|lyrics|2160p|1440p|1080p|720p|480p|60fps|120fps|youtube|twitter|tiktok|x\.com|\bhd\b|\buhd\b)/i.test(title), 'title kept platform/quality junk: ' + title);
}

function treeContext(folders) {
  return folders.map(function(folder) { return '- ' + (folder.folderPath || folder.path || folder.name); }).join('\n');
}

function folderPaths(folders) {
  return folders.map(function(folder) { return cleanPath(folder.folderPath || folder.path || folder.name); });
}

function createFolders() {
  return [
    { id: 'fld-media', name: 'Media Library', folderPath: 'Media Library' },
    { id: 'fld-audio', name: 'Audio', parent: 'fld-media', folderPath: 'Media Library / Audio' },
    { id: 'fld-music', name: 'Music', parent: 'fld-audio', folderPath: 'Media Library / Audio / Music' },
    { id: 'fld-artists', name: 'Artists', parent: 'fld-music', folderPath: 'Media Library / Audio / Music / Artists' },
    { id: 'fld-midnight', name: 'The Midnight', parent: 'fld-artists', folderPath: 'Media Library / Audio / Music / Artists / The Midnight' },
    { id: 'fld-video', name: 'Videos', parent: 'fld-media', folderPath: 'Media Library / Videos' },
    { id: 'fld-tutorials', name: 'Tutorials', parent: 'fld-video', folderPath: 'Media Library / Videos / Tutorials' },
    { id: 'fld-construction', name: 'Construction', parent: 'fld-tutorials', folderPath: 'Media Library / Videos / Tutorials / Construction' },
    { id: 'fld-fitness', name: 'Fitness', parent: 'fld-video', folderPath: 'Media Library / Videos / Fitness' },
    { id: 'fld-gaming', name: 'Gaming Clips', parent: 'fld-video', folderPath: 'Media Library / Videos / Gaming Clips' },
    { id: 'fld-review', name: 'Needs Review', folderPath: 'Needs Review' },
    { id: 'fld-work-tests', name: 'Video Tests', folderPath: 'Work & Development / Video Tests' }
  ];
}

function createReorgFolders() {
  return [
    { id: 'r1', name: 'Music Videos', folderPath: 'Media Library / Videos / Music Videos' },
    { id: 'r2', name: 'Music Vids', folderPath: 'Media Library / Videos / Music Vids' },
    { id: 'r3', name: 'Tutorial', folderPath: 'Media Library / Videos / Tutorial' },
    { id: 'r4', name: 'Tutorials', folderPath: 'Media Library / Videos / Tutorials' },
    { id: 'r5', name: 'Downloads', folderPath: 'Downloads' },
    { id: 'r6', name: 'Unsorted', folderPath: 'Unsorted' },
    { id: 'r7', name: 'Misc', folderPath: 'Misc' },
    { id: 'r8', name: 'Gaming Clips', folderPath: 'Media Library / Videos / Gaming Clips' },
    { id: 'r9', name: 'Minecraft Clips', folderPath: 'Media Library / Videos / Minecraft Clips' },
    { id: 'r10', name: 'XxMiscxX', folderPath: 'XxMiscxX' }
  ];
}

function createBigHistory(count) {
  const patterns = [
    { folder: 'Music Videos', uploader: 'The Midnight', url: 'https://youtube.com/watch?v=music1', tags: ['music', 'music-video', 'synthwave'] },
    { folder: 'Music Vids', uploader: 'The Midnight', url: 'https://youtube.com/watch?v=music2', tags: ['music', 'music-video', 'synthwave'] },
    { folder: 'Tutorial', uploader: 'Karasuda Tools', url: 'https://youtube.com/watch?v=tool1', tags: ['tutorial', 'software', 'ffmpeg'] },
    { folder: 'Tutorials', uploader: 'Karasuda Tools', url: 'https://youtube.com/watch?v=tool2', tags: ['tutorial', 'software', 'download-tools'] },
    { folder: 'Downloads', uploader: 'Build Lab', url: 'https://vimeo.com/1001', tags: ['construction', 'tutorial', 'deck'] },
    { folder: 'Unsorted', uploader: 'Build Lab', url: 'https://vimeo.com/1002', tags: ['construction', 'jobsite', 'slab'] },
    { folder: 'Misc', uploader: 'Mobility Coach', url: 'https://youtube.com/watch?v=fit1', tags: ['fitness', 'mobility', 'workout'] },
    { folder: 'Gaming Clips', uploader: 'Karalith', url: 'https://youtube.com/watch?v=game1', tags: ['gaming', 'clip', 'minecraft'] },
    { folder: 'Minecraft Clips', uploader: 'Karalith', url: 'https://youtube.com/watch?v=game2', tags: ['gaming', 'clip', 'minecraft'] },
    { folder: 'XxMiscxX', uploader: 'Archive Bot', url: 'https://example.com/archive', tags: ['random', 'download', 'review'] },
    { folder: '', uploader: 'Unknown', url: 'https://example.com/file', tags: ['orphaned', 'download'] }
  ];

  const history = [];
  for (let i = 0; i < count; i++) {
    const pattern = patterns[i % patterns.length];
    history.push({
      name: pattern.folder ? pattern.folder + ' item ' + (i + 1) + '.mp4' : 'download_' + (i + 1) + '.mp4',
      folder: pattern.folder,
      uploader: pattern.uploader,
      url: pattern.url,
      tags: pattern.tags
    });
  }
  return history;
}

function validAction(suggestion) {
  if (!suggestion || !suggestion.action || !suggestion.reason) return false;
  if (suggestion.action === 'merge') return Array.isArray(suggestion.from) && suggestion.from.length >= 2 && !!suggestion.into;
  if (suggestion.action === 'create') return !!suggestion.name;
  if (suggestion.action === 'rename') return !!suggestion.from && !!suggestion.to;
  if (suggestion.action === 'split') return !!suggestion.folder && Array.isArray(suggestion.children) && suggestion.children.length >= 2;
  return false;
}

function lastErrorFor(feature) {
  const entry = aiSort.getLog().find(function(item) { return item.feature === feature; });
  return entry && entry.error ? entry.error : 'unknown failure';
}

function writeMarkdownReport(filePath, report) {
  ensureDir(path.dirname(filePath));
  const lines = [];
  lines.push('# Gemini Stress Report');
  lines.push('');
  lines.push('- Model: ' + report.model);
  lines.push('- API key configured: ' + (report.hasKey ? 'yes' : 'no'));
  lines.push('- Max Gemini calls: ' + report.maxCalls);
  lines.push('- Gemini calls attempted: ' + report.callsAttempted);
  lines.push('- Synthetic library size: ' + report.syntheticItems);
  lines.push('- No file moves, folder creates, or Eagle writes were performed.');
  lines.push('');
  lines.push('## Checks');
  report.checks.forEach(function(check) {
    const stateText = check.skipped ? 'SKIPPED' : check.blocked ? 'BLOCKED' : check.ok === false ? 'FAIL' : 'OK';
    lines.push('- ' + stateText + ' - ' + check.name + (check.detail ? ': ' + check.detail : ''));
  });
  lines.push('');
  lines.push('## Examples');
  (report.examples || []).forEach(function(example) {
    lines.push('- ' + example.name + ': ' + example.before + ' -> ' + example.after);
  });
  if (report.reorgSuggestions && report.reorgSuggestions.length) {
    lines.push('');
    lines.push('## Reorg Suggestions');
    report.reorgSuggestions.forEach(function(item) {
      lines.push('- ' + item.action + ': ' + item.summary);
    });
  }
  if (report.log && report.log.length) {
    lines.push('');
    lines.push('## API Log');
    report.log.forEach(function(entry) {
      lines.push('- ' + entry.feature + ' ' + (entry.success ? 'ok' : 'failed') + ' ' + entry.durationMs + 'ms model=' + entry.model + ' structured=' + entry.structuredOutput + (entry.error ? ' error=' + entry.error : ''));
    });
  }
  fs.writeFileSync(filePath, lines.join('\n') + '\n');
}

const cli = parseArgs(process.argv.slice(2));
const settings = loadPluginSettings(ROOT);
if (aiSort.normalizeGeminiApiKeySettings) aiSort.normalizeGeminiApiKeySettings(settings);
if (!settings.geminiApiKey && process.env.GEMINI_API_KEY && aiSort.addGeminiApiKeys) {
  state.settings = settings;
  aiSort.addGeminiApiKeys(process.env.GEMINI_API_KEY);
}
const apiKey = String(settings.geminiApiKey || '').trim();
const model = aiSort.normalizeModelName(cli.model || settings.geminiModel || aiSort.DEFAULT_GEMINI_MODEL);
const maxCalls = parsePositiveInt(cli['max-calls'], 10);
const syntheticItems = parsePositiveInt(cli.items, 200000);
const reportPath = path.resolve(ROOT, cli.report || path.join('.test-output', 'ai-gemini-stress-report.json'));
const markdownPath = path.resolve(ROOT, cli.markdown || path.join('.test-output', 'ai-gemini-stress-report.md'));
const folders = createFolders();
const reorgFolders = createReorgFolders();
const report = {
  startedAt: new Date().toISOString(),
  model: model,
  hasKey: !!apiKey,
  maxCalls: maxCalls,
  callsAttempted: 0,
  syntheticItems: syntheticItems,
  checks: [],
  examples: [],
  reorgSuggestions: []
};

let apiReady = false;
let apiBlockedReason = '';

state.settings = {
  geminiApiKey: apiKey,
  geminiApiKeys: settings.geminiApiKeys || [],
  geminiActiveKeyIndex: settings.geminiActiveKeyIndex || 0,
  geminiModel: model,
  smartSort: true
};
aiSort.clearLog();

function spendCall(label) {
  if (report.callsAttempted >= maxCalls) {
    throw new Error('Gemini call budget exceeded before ' + label + ' (' + report.callsAttempted + '/' + maxCalls + ')');
  }
  report.callsAttempted++;
}

function canRunApiCheck(name) {
  if (!apiKey) {
    report.checks.push({ name: name, skipped: true, detail: 'No Gemini API key configured' });
    return false;
  }
  if (apiBlockedReason) {
    report.checks.push({ name: name, blocked: true, detail: apiBlockedReason });
    return false;
  }
  if (!apiReady) {
    report.checks.push({ name: name, blocked: true, detail: 'Connection check did not pass' });
    return false;
  }
  return true;
}

function addOk(name, detail) {
  report.checks.push({ name: name, ok: true, detail: detail || '' });
}

function assertAiResult(result, feature, checkName, message) {
  if (result) return;
  const error = lastErrorFor(feature);
  if (/HTTP 429|quota/i.test(error)) apiBlockedReason = error;
  report.checks.push({ name: checkName, ok: false, detail: error });
  assert(result, message + ', got ' + error);
}

const runner = createRunner();

runner.test('live Gemini connection is available', async () => {
  if (!apiKey) {
    if (cli['require-key']) throw new Error('No Gemini API key configured');
    report.checks.push({ name: 'connection', skipped: true, detail: 'No Gemini API key configured' });
    return;
  }

  spendCall('connection');
  const result = await aiSort.testConnection();
  if (!result.ok) {
    if (/HTTP 429|quota/i.test(result.error || '')) apiBlockedReason = result.error;
    report.checks.push({ name: 'connection', ok: false, detail: result.error || 'unknown error' });
    throw new Error('Gemini connection failed: ' + (result.error || 'unknown error'));
  }

  apiReady = true;
  addOk('connection', result.ms + 'ms');
});

runner.test('existing library sort chooses an existing nested destination', async () => {
  if (!canRunApiCheck('existing nested sort')) return;
  spendCall('existing nested sort');
  const result = await aiSort.suggest({
    name: 'The Midnight - Lost Boy.mp3',
    ext: 'mp3',
    meta: {
      artist: 'The Midnight',
      album: 'Endless Summer',
      tags: ['music', 'synthwave', 'audio']
    }
  }, folders, treeContext(folders));

  assertAiResult(result, 'sort', 'existing nested sort', 'expected sort result');
  assert(result.isNew === false, 'expected existing destination, got new folder: ' + JSON.stringify(result));
  const knownPaths = folderPaths(folders);
  const chosenPath = cleanPath(result.folderPath || result.folderName);
  assert(knownPaths.indexOf(chosenPath) !== -1 || /The Midnight/i.test(chosenPath), 'expected known library path, got ' + chosenPath);
  assert(/The Midnight|Music/i.test(chosenPath), 'expected music/artist destination, got ' + chosenPath);

  report.examples.push({ name: 'existing-sort', before: 'The Midnight - Lost Boy.mp3', after: chosenPath });
  addOk('existing nested sort', chosenPath + ' confidence=' + result.confidence);
});

runner.test('new destination sort returns editable nested folder plan', async () => {
  if (!canRunApiCheck('new nested folder plan')) return;
  spendCall('new nested folder plan');
  const result = await aiSort.suggest({
    name: 'roleplay_scene_download_0007.mp4',
    ext: 'mp4',
    meta: {
      domain: 'adult.example',
      tags: ['adult', 'roleplay', 'category'],
      categories: ['roleplay'],
      description: 'Adult roleplay category video with no matching existing folder in the current library.'
    }
  }, folders, treeContext(folders));

  assertAiResult(result, 'sort', 'new nested folder plan', 'expected sort result');
  assert(result.isNew === true, 'expected new destination because no adult folder exists: ' + JSON.stringify(result));
  assert(Array.isArray(result.folderPathPlan), 'missing folderPathPlan');
  assert(result.folderPathPlan.length >= 2, 'expected nested path plan, got ' + JSON.stringify(result.folderPathPlan));
  assert(result.proposedFolderPath || result.folderPathPlan.join(' / '), 'missing proposed folder path');
  assert(result.confidence >= 10 && result.confidence <= 95, 'confidence out of range: ' + result.confidence);

  const plannedPath = result.proposedFolderPath || result.folderPathPlan.join(' / ');
  report.examples.push({ name: 'new-folder-plan', before: 'roleplay_scene_download_0007.mp4', after: plannedPath });
  addOk('new nested folder plan', plannedPath + ' confidence=' + result.confidence);
});

runner.test('smart rename handles random filenames with metadata', async () => {
  if (!canRunApiCheck('smart rename random filenames')) return;
  const cases = [
    {
      name: 'VID_20260519_143322.mp4',
      meta: {
        channel: 'SitePrep Daily',
        tags: ['construction', 'slab', 'jobsite'],
        description: 'Concrete slab preparation walkthrough showing grading, form layout, and base compaction.'
      }
    },
    {
      name: 'a83f92d0c112.mp4',
      meta: {
        channel: 'Design Lab',
        tags: ['photoshop', 'masking', 'tutorial'],
        description: 'A Photoshop tutorial explaining clean edge masking and layer refinement for product images.'
      }
    },
    {
      name: 'download_001.webm',
      meta: {
        channel: 'Mobility Coach',
        tags: ['fitness', 'mobility', 'morning'],
        description: 'A short guided morning mobility routine focused on hips, shoulders, and breathing.'
      }
    }
  ];

  for (let i = 0; i < cases.length; i++) {
    spendCall('smart rename ' + cases[i].name);
    const renamed = await aiSort.smartRename(cases[i]);
    assertAiResult(renamed, 'smartRename', 'smart rename random filenames', 'expected rename for ' + cases[i].name);
    safeTitle(renamed);
    assert(!aiSort.isGarbageTitle(renamed), 'AI returned garbage title: ' + renamed);
    report.examples.push({ name: 'smart-rename', before: cases[i].name, after: renamed });
  }

  const beforeLogCount = aiSort.getLog().length;
  const noContext = await aiSort.smartRename({ name: 'f9c28d11aa91.mp4', meta: {} });
  assert(noContext === null, 'expected no rename when metadata is missing');
  assert(aiSort.getLog().length === beforeLogCount, 'metadata-free garbage filename should not spend an API call');
  addOk('smart rename random filenames', cases.length + ' renamed, no-context file held for review');
});

runner.test('title cleanup removes platform and quality junk', async () => {
  if (!canRunApiCheck('title cleanup')) return;
  const cases = [
    { name: '[HD] How to Build a Deck (Official Video) 1080p - YouTube.mp4' },
    { name: 'Photoshop Masking Tutorial!!! [4K] (60fps).webm' },
    { name: 'Live Synth Concert | Twitter | 720p.mov' }
  ];

  for (let i = 0; i < cases.length; i++) {
    spendCall('title cleanup ' + cases[i].name);
    const cleaned = await aiSort.cleanTitle(cases[i]);
    assertAiResult(cleaned, 'titleCleanup', 'title cleanup', 'expected cleaned title for ' + cases[i].name);
    assertNoTitleJunk(cleaned);
    report.examples.push({ name: 'title-cleanup', before: cases[i].name, after: cleaned });
  }
  addOk('title cleanup', cases.length + ' noisy titles cleaned');
});

runner.test('big library reorg returns actionable merge and restructure suggestions', async () => {
  if (!canRunApiCheck('big library reorg')) return;
  spendCall('big library reorg');
  const history = createBigHistory(syntheticItems);
  const suggestions = await aiSort.analyzeReorg(history, reorgFolders);

  assertAiResult(suggestions, 'reorg', 'big library reorg', 'expected reorg suggestions array');
  assert(Array.isArray(suggestions), 'expected reorg suggestions array');
  assert(suggestions.length > 0, 'expected at least one reorg suggestion for duplicate and catch-all folders');
  suggestions.forEach(function(suggestion) {
    assert(validAction(suggestion), 'invalid reorg suggestion: ' + JSON.stringify(suggestion));
  });

  const actions = {};
  suggestions.forEach(function(suggestion) { actions[suggestion.action] = true; });
  assert(actions.merge, 'expected at least one merge suggestion for duplicate folders: ' + JSON.stringify(suggestions));
  assert(actions.create || actions.rename || actions.split, 'expected create, rename, or split suggestion for broad/unclear folders: ' + JSON.stringify(suggestions));

  report.reorgSuggestions = suggestions.map(function(item) {
    let summary = item.reason;
    if (item.action === 'merge') summary = item.from.join(' + ') + ' -> ' + item.into + ' (' + item.reason + ')';
    if (item.action === 'create') summary = item.name + ' (' + item.reason + ')';
    if (item.action === 'rename') summary = item.from + ' -> ' + item.to + ' (' + item.reason + ')';
    if (item.action === 'split') summary = item.folder + ' -> ' + item.children.join(', ') + ' (' + item.reason + ')';
    return { action: item.action, summary: summary };
  });
  addOk('big library reorg', suggestions.length + ' suggestions, actions=' + Object.keys(actions).join(','));
});

(async function main() {
  let summary;
  try {
    summary = await runner.run();
    report.finishedAt = new Date().toISOString();
    report.summary = summary;
    report.stats = aiSort.getStats();
    report.log = aiSort.getLog().map(function(entry) {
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
    try { aiSort.__test.reset(); } catch (_) {}
  }
})();
