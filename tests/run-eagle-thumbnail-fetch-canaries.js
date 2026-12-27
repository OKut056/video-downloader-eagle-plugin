#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const { assert, createRunner, writeJson } = require('./helpers/test-runner');
const { runNodeScript } = require('./helpers/process');
const { ROOT, loadCanaryFixtures } = require('./helpers/canary-fixtures');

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
  const evalPath = path.join(TMP_DIR, 'eagle-thumbnail-fetch-eval-' + process.pid + '-' + Date.now() + '.js');
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(evalPath, js);
  const result = await runNodeScript(LIVE_TEST, ['eval', '--plugin', plugin, '--timeout', String(timeoutMs), '--file', evalPath], { cwd: ROOT });
  try { fs.unlinkSync(evalPath); } catch (_) {}
  if (result.code !== 0) {
    throw new Error('eval failed:\n' + (result.stdout || '') + (result.stderr || ''));
  }
  return parseJsonOutput(result, 'eval');
}

async function reloadPlugin(plugin, timeout) {
  const timeoutMs = Number.isFinite(Number(timeout)) ? Number(timeout) : 90000;
  const result = await runNodeScript(LIVE_TEST, [
    'smoke',
    '--plugin', plugin,
    '--timeout', String(timeoutMs),
    '--ready-timeout', String(timeoutMs),
    '--reload'
  ], { cwd: ROOT });
  if (result.code !== 0) {
    throw new Error('reload smoke failed:\n' + (result.stdout || '') + (result.stderr || ''));
  }
  return parseJsonOutput(result, 'reload smoke');
}

function thumbnailFetchJs(fixture) {
  return `
(async () => {
  if (typeof window.runThumbnailFetchSelfCheck !== 'function') {
    return { ok: false, error: 'runThumbnailFetchSelfCheck missing' };
  }
  return await window.runThumbnailFetchSelfCheck(${JSON.stringify(fixture.url)}, {
    timeoutMs: ${Number(fixture.maxThumbnailFetchUiMs || fixture.maxPreviewUiMs || fixture.timeoutMs || 60000)}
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
    if (fixture.thumbnailFetchCanary === false) {
      skipped.push({ id: fixture.id, site: fixture.site, reason: 'thumbnail-fetch-disabled' });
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
  if (!cli['no-reload']) {
    report.reload = await reloadPlugin(cli.plugin, Number(cli.timeout || 90000));
  }

  runnable.forEach((fixture) => {
    runner.test('Eagle thumbnail fetch canary: ' + fixture.id, async () => {
      const payload = await liveEval(cli.plugin, thumbnailFetchJs(fixture), Number(cli.timeout || 90000));
      const result = payload.result || {};
      const entry = { id: fixture.id, site: fixture.site, group: fixture.group, url: fixture.url, result };
      report.fixtures.push(entry);

      assert(result.ok, 'thumbnail fetch self-check failed: ' + JSON.stringify(result));
      assert(result.setCustomThumbnailCalls === 1, 'expected one setCustomThumbnail call for ' + fixture.id);
      assert(Number(result.thumbnailBytes || 0) > 500, 'thumbnail too small for ' + fixture.id + ': ' + result.thumbnailBytes);
      const budget = Number(fixture.maxThumbnailFetchUiMs || fixture.maxPreviewUiMs || 0);
      if (budget) assert(result.ms <= budget, fixture.id + ' thumbnail fetch took ' + result.ms + 'ms, budget is ' + budget + 'ms');
      entry.ok = true;
    });
  });

  const summary = await runner.run();
  report.summary = summary;
  writeJson(path.join(ROOT, '.test-output', 'eagle-thumbnail-fetch-canary-report.json'), report);
})();
