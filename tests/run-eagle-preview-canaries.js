#!/usr/bin/env node
const path = require('path');

const { assert, includes, createRunner, writeJson } = require('./helpers/test-runner');
const { runNodeScript } = require('./helpers/process');
const { ROOT, loadCanaryFixtures, matchesText } = require('./helpers/canary-fixtures');

const LIVE_TEST = path.join(ROOT, 'scripts', 'eagle-live-test.js');
const TMP_DIR = path.join(ROOT, 'tests', '.tmp');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      if (Object.prototype.hasOwnProperty.call(args, key)) {
        args[key] = Array.isArray(args[key]) ? args[key].concat(next) : [args[key], next];
      } else {
        args[key] = next;
      }
      i += 1;
    }
  }
  if (!args.plugin) args.plugin = 'Video Downloader - dev';
  if (!args.timeout) args.timeout = '90000';
  return args;
}

function parseJsonOutput(result, label) {
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(label + ' returned non-JSON output:\n' + (result.stdout || result.stderr || error.message));
  }
}

async function liveEval(plugin, js, timeout) {
  const timeoutMs = Number.isFinite(Number(timeout)) ? Number(timeout) : 90000;
  const evalPath = path.join(TMP_DIR, 'eagle-preview-eval-' + process.pid + '-' + Date.now() + '.js');
  require('fs').mkdirSync(TMP_DIR, { recursive: true });
  require('fs').writeFileSync(evalPath, js);
  const result = await runNodeScript(LIVE_TEST, ['eval', '--plugin', plugin, '--timeout', String(timeoutMs), '--file', evalPath], { cwd: ROOT });
  try { require('fs').unlinkSync(evalPath); } catch (_) {}
  if (result.code !== 0) {
    throw new Error('eval failed:\n' + (result.stdout || '') + (result.stderr || ''));
  }
  return parseJsonOutput(result, 'eval');
}

function previewJs(fixture) {
  return `
(async () => {
  if (typeof window.runPreviewTimingSelfCheck !== 'function') {
    return { ok: false, error: 'runPreviewTimingSelfCheck missing' };
  }
  return await window.runPreviewTimingSelfCheck(${JSON.stringify(fixture.url)}, {
    timeoutMs: ${Number(fixture.maxPreviewUiMs || fixture.timeoutMs || 60000)},
    thumbnailRequired: ${fixture.thumbnailRequired !== false ? 'true' : 'false'},
    restore: true
  });
})()
`;
}

(async () => {
  const cli = parseArgs(process.argv.slice(2));
  const fixtureLoad = loadCanaryFixtures(cli);
  const runnable = [];
  const skipped = fixtureLoad.skipped.slice();
  fixtureLoad.fixtures.forEach((fixture) => {
    if (fixture.previewCanary === false) {
      skipped.push({ id: fixture.id, site: fixture.site, reason: 'preview-disabled' });
      return;
    }
    if (fixture.expectFailure) {
      skipped.push({ id: fixture.id, site: fixture.site, reason: 'expected-failure' });
      return;
    }
    runnable.push(fixture);
  });

  const runner = createRunner();
  const report = {
    plugin: cli.plugin,
    files: fixtureLoad.files,
    skipped,
    fixtures: []
  };

  runnable.forEach((fixture) => {
    runner.test('Eagle preview canary: ' + fixture.id, async () => {
      const payload = await liveEval(cli.plugin, previewJs(fixture), Number(cli.timeout || 90000));
      const result = payload.result || {};
      const entry = { id: fixture.id, site: fixture.site, group: fixture.group, url: fixture.url, result };
      report.fixtures.push(entry);

      assert(result.ok, 'preview self-check failed: ' + JSON.stringify(result));
      if (fixture.titleRequired) assert(result.title && result.title !== 'NA', 'missing preview title for ' + fixture.id);
      const hasPreviewTitleExpectation =
        Object.prototype.hasOwnProperty.call(fixture, 'previewTitleContains') ||
        Object.prototype.hasOwnProperty.call(fixture, 'previewTitleContainsCaseInsensitive');
      const titleContains = hasPreviewTitleExpectation ? fixture.previewTitleContains : fixture.titleContains;
      const titleContainsCaseInsensitive = hasPreviewTitleExpectation
        ? fixture.previewTitleContainsCaseInsensitive
        : fixture.titleContainsCaseInsensitive;
      if (titleContains) includes(result.title, titleContains, 'preview title mismatch for ' + fixture.id);
      if (titleContainsCaseInsensitive) {
        assert(matchesText(result.title, titleContainsCaseInsensitive), 'preview title mismatch for ' + fixture.id + ': ' + result.title);
      }
      if (fixture.thumbnailRequired) assert(result.thumbnail, 'missing preview thumbnail for ' + fixture.id);
      if (fixture.thumbnailContains) includes(result.rawThumbnail || result.thumbnail || '', fixture.thumbnailContains, 'preview thumbnail mismatch for ' + fixture.id);
      if (fixture.maxPreviewUiMs) {
        assert(result.ms <= fixture.maxPreviewUiMs, fixture.id + ' preview UI took ' + result.ms + 'ms, budget is ' + fixture.maxPreviewUiMs + 'ms');
      }
      entry.ok = true;
    });
  });

  const summary = await runner.run();
  report.summary = summary;
  writeJson(path.join(ROOT, '.test-output', 'eagle-preview-canary-report.json'), report);
})();
