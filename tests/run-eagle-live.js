#!/usr/bin/env node
const path = require('path');

const { assert, createRunner, writeJson } = require('./helpers/test-runner');
const { runNodeScript } = require('./helpers/process');

const ROOT = path.resolve(__dirname, '..');
const LIVE_TEST = path.join(ROOT, 'scripts', 'eagle-live-test.js');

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
      args[key] = next;
      i += 1;
    }
  }
  if (!args.plugin) args.plugin = 'Video Downloader - dev';
  if (!args.timeout) args.timeout = '15000';
  return args;
}

function parseJsonOutput(result, label) {
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(label + ' returned non-JSON output:\n' + (result.stdout || result.stderr || error.message));
  }
}

async function live(command, args) {
  const result = await runNodeScript(LIVE_TEST, [command].concat(args || []), { cwd: ROOT });
  if (result.code !== 0) {
    throw new Error(command + ' failed:\n' + (result.stdout || '') + (result.stderr || ''));
  }
  return parseJsonOutput(result, command);
}

(async () => {
  const cli = parseArgs(process.argv.slice(2));
  const common = ['--plugin', cli.plugin, '--timeout', cli.timeout];
  const runner = createRunner();
  const report = { plugin: cli.plugin, checks: [] };

  runner.test('Eagle preflight finds plugin window', async () => {
    const result = await live('preflight', common);
    report.checks.push({ id: 'preflight', result });
    assert(result.ok, 'preflight failed: ' + (result.failures || []).join(', '));
  });

  runner.test('Eagle smoke uses dashboard self-check', async () => {
    const result = await live('smoke', common.concat(['--reload', '--ready-timeout', cli.timeout]));
    report.checks.push({ id: 'smoke', result });
    assert(result.ok, 'smoke failed: ' + (result.failures || []).join(', '));
    assert(result.check && result.check.dashboard, 'dashboard self-check did not run');
  });

  runner.test('Eagle live state snapshot is readable', async () => {
    const js = '(() => window.runDashboardSelfCheck ? window.runDashboardSelfCheck() : { ok:false, missing:["runDashboardSelfCheck"] })()';
    const result = await live('eval', common.concat(['--js', js]));
    report.checks.push({ id: 'self-check-eval', result });
    assert(result.result && result.result.ok, 'self-check failed: ' + JSON.stringify(result.result));
  });

  const summary = await runner.run();
  report.summary = summary;
  writeJson(path.join(ROOT, '.test-output', 'eagle-live-report.json'), report);
})();
