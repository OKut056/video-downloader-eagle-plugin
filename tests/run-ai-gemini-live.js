#!/usr/bin/env node
const path = require('path');

const { assert, equal, createRunner, writeJson } = require('./helpers/test-runner');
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

function safeTitle(title) {
  assert(title && title.length >= 3, 'expected non-empty title');
  assert(title.length <= 140, 'title too long: ' + title.length);
  assert(!/[<>:"/\\|?*\x00-\x1F]/.test(title), 'title contains path-unsafe characters: ' + title);
}

const folders = [
  { id: 'fld-music', name: 'Music', folderPath: 'Music' },
  { id: 'fld-artists', name: 'Artists', parent: 'fld-music', folderPath: 'Music / Artists' },
  { id: 'fld-midnight', name: 'The Midnight', parent: 'fld-artists', folderPath: 'Music / Artists / The Midnight' },
  { id: 'fld-tutorials', name: 'Tutorials', folderPath: 'Tutorials' },
  { id: 'fld-review', name: 'Needs Review', folderPath: 'Needs Review' }
];

function treeContext() {
  return folders.map(function(folder) { return '- ' + folder.folderPath; }).join('\n');
}

function historyFixture() {
  return [
    { name: 'The Midnight - Sunset.mp3', folder: 'The Midnight', tags: ['music'], uploader: 'The Midnight' },
    { name: 'The Midnight - Vampires.mp3', folder: 'The Midnight', tags: ['music'], uploader: 'The Midnight' },
    { name: 'Window install walkthrough.mp4', folder: 'Tutorials', tags: ['tutorial'], uploader: 'Karasuda' },
    { name: 'FFmpeg setup guide.mp4', folder: 'Tutorials', tags: ['tutorial'], uploader: 'Karasuda' },
    { name: 'output_final_001.mp4', tags: ['tutorial'], uploader: 'Karasuda' },
    { name: 'random-unknown-file.webm' }
  ];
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
const reportPath = path.resolve(ROOT, cli.report || path.join('.test-output', 'ai-gemini-live-report.json'));
const report = {
  startedAt: new Date().toISOString(),
  model: model,
  hasKey: !!apiKey,
  checks: []
};

state.settings = {
  geminiApiKey: apiKey,
  geminiApiKeys: settings.geminiApiKeys || [],
  geminiActiveKeyIndex: settings.geminiActiveKeyIndex || 0,
  geminiModel: model,
  smartSort: true
};
aiSort.clearLog();

const runner = createRunner();

runner.test('live Gemini key and model respond', async () => {
  if (!apiKey) {
    if (cli['require-key']) throw new Error('No Gemini API key configured');
    report.checks.push({ name: 'connection', skipped: true, reason: 'No Gemini API key configured' });
    return;
  }
  const result = await aiSort.testConnection();
  assert(result.ok, 'Gemini connection failed: ' + (result.error || 'unknown'));
  equal(result.model, model, 'connection used unexpected model');
  report.checks.push({ name: 'connection', ms: result.ms });
});

runner.test('live Gemini structured sort returns safe folder suggestion', async () => {
  if (!apiKey) return;
  const result = await aiSort.suggest({
    name: 'The Midnight - Sunset.mp3',
    ext: 'mp3',
    meta: { artist: 'The Midnight', album: 'Endless Summer', tags: ['music', 'synthwave'] }
  }, folders, treeContext());
  assert(result, 'expected sort result');
  assert(result.folderName, 'expected folder name');
  assert(result.confidence >= 10 && result.confidence <= 95, 'confidence out of range: ' + result.confidence);
  if (!result.isNew) assert(result.folderId || result.folderPath, 'existing folder result needs id/path');
  report.checks.push({ name: 'structured-sort', folderName: result.folderName, confidence: result.confidence, isNew: result.isNew });
});

runner.test('live Gemini AI tab metadata features return valid values', async () => {
  if (!apiKey) return;
  const item = {
    name: '[HD] Installing FFmpeg for Video Downloads (Official Video) 1080p - YouTube.mp4',
    url: 'https://youtube.com/watch?v=test',
    meta: {
      domain: 'youtube.com',
      channel: 'Karasuda Tools',
      duration: 430,
      tags: ['tutorial', 'ffmpeg'],
      categories: ['Tutorials'],
      description: 'A direct walkthrough for installing FFmpeg so video downloads can be processed locally.'
    }
  };

  const tags = await aiSort.suggestTags(item);
  assert(Array.isArray(tags), 'expected tags array');
  assert(tags.length <= 8, 'too many tags');
  tags.forEach(function(tag) {
    assert(typeof tag === 'string' && tag.length >= 2 && tag.length <= 40, 'invalid tag: ' + tag);
  });

  const cleaned = await aiSort.cleanTitle(item);
  if (cleaned) {
    safeTitle(cleaned);
    assert(!/(1080p|720p|2160p|youtube|official video|official audio|official music video|\.mp4|\.webm|\.mkv|\.mov)/i.test(cleaned), 'cleanup kept junk: ' + cleaned);
  }

  const annotation = await aiSort.generateAnnotation(item);
  assert(annotation && annotation.length >= 10 && annotation.length <= 300, 'invalid annotation');

  const renamed = await aiSort.smartRename({
    name: 'download_0001.mp4',
    meta: {
      channel: 'Karasuda Tools',
      tags: ['tutorial', 'ffmpeg'],
      description: 'A direct walkthrough for installing FFmpeg so video downloads can be processed locally.'
    }
  });
  safeTitle(renamed);

  report.checks.push({
    name: 'metadata-features',
    tags: tags.length,
    cleaned: cleaned || null,
    annotationLength: annotation.length,
    renamed: renamed
  });
});

runner.test('live Gemini reorg suggestions are filtered before use', async () => {
  if (!apiKey) return;
  const result = await aiSort.analyzeReorg(historyFixture(), folders);
  assert(result === null || Array.isArray(result), 'expected null or suggestion array');
  if (Array.isArray(result)) {
    assert(result.length <= 8, 'too many reorg suggestions');
    result.forEach(function(item) {
      assert(item.action && item.reason, 'invalid reorg suggestion: ' + JSON.stringify(item));
    });
  }
  report.checks.push({ name: 'reorg-filtering', suggestions: Array.isArray(result) ? result.length : 0 });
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
    console.log('report ' + path.relative(ROOT, reportPath).replace(/\\/g, '/'));
  } finally {
    try { aiSort.__test.reset(); } catch (_) {}
  }
})();
