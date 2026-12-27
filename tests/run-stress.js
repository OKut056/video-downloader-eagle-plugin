#!/usr/bin/env node
const path = require('path');

const { assert, createRunner, writeJson } = require('./helpers/test-runner');
const { runNodeScript } = require('./helpers/process');

const ROOT = path.resolve(__dirname, '..');

function hasFlag(name) {
  return process.argv.slice(2).includes('--' + name);
}

function valuesFor(name) {
  const args = process.argv.slice(2);
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--' + name && args[i + 1] && !args[i + 1].startsWith('--')) {
      values.push(args[i + 1]);
      i += 1;
    }
  }
  return values;
}

function buildCanaryArgs() {
  const passFlags = [
    'strict-js-runtime',
    'include-private',
    'include-auth',
    'include-volatile',
    'include-disabled',
    'all',
    'strict-performance',
    'compare-baseline',
    'update-baseline',
    'use-settings-cookies'
  ];
  const passValues = ['site', 'sites', 'group', 'groups', 'id', 'ids', 'fixture', 'baseline', 'baseline-multiplier', 'baseline-floor-ms'];
  const args = [];
  passFlags.forEach((flag) => {
    if (hasFlag(flag)) args.push('--' + flag);
  });
  passValues.forEach((name) => {
    valuesFor(name).forEach((value) => args.push('--' + name, value));
  });
  return args;
}

async function runStep(script, args) {
  const result = await runNodeScript(path.join(ROOT, script), args || [], { cwd: ROOT });
  return {
    script,
    code: result.code,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim()
  };
}

(async () => {
  const realSites = hasFlag('real-sites');
  const eagle = hasFlag('eagle');
  const eaglePreview = hasFlag('eagle-preview');
  const downloads = hasFlag('downloads');
  const strictJsRuntime = hasFlag('strict-js-runtime');
  const runner = createRunner();
  const report = { realSites, eagle, eaglePreview, downloads, strictJsRuntime, steps: [] };

  function addStep(name, script, args) {
    runner.test(name, async () => {
      const result = await runStep(script, args);
      report.steps.push(result);
      assert(result.code === 0, script + ' failed:\n' + result.stdout + '\n' + result.stderr);
    });
  }

  addStep('syntax check', 'scripts/check-syntax.js');
  addStep('unit tests', 'tests/run-unit.js');
  addStep('local fake-source tests', 'tests/run-local-source.js');

  if (realSites) {
    addStep('real metadata canaries', 'tests/run-metadata-canaries.js', buildCanaryArgs());
  }

  if (downloads) {
    addStep('download canaries', 'tests/run-download-canaries.js', buildCanaryArgs());
  }

  if (eagle) {
    addStep('live Eagle suite', 'tests/run-eagle-live.js');
  }

  if (eaglePreview) {
    addStep('live Eagle preview canaries', 'tests/run-eagle-preview-canaries.js', buildCanaryArgs());
  }

  const summary = await runner.run();
  report.summary = summary;
  writeJson(path.join(ROOT, '.test-output', 'stress-report.json'), report);
})();
