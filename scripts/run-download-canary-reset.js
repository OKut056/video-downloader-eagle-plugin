#!/usr/bin/env node
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const { loadCanaryFixtures } = require('../tests/helpers/canary-fixtures');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_OUTPUT_DIR = path.join('tests', '.downloads');
const DEFAULT_GROUP = 'problem-auth';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq !== -1) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function normalizeBool(value) {
  return value === true || value === 'true' || value === '1';
}

function safeResolveInside(root, candidate, label) {
  const resolved = path.resolve(root, candidate);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(rootWithSep)) {
    throw new Error(label + ' must stay inside plugin root: ' + resolved);
  }
  return resolved;
}

function hasCliArg(argv, name) {
  return argv.some((token) => token === '--' + name || token.startsWith('--' + name + '='));
}

function runNode(script, args, label, timeoutMs) {
  console.log('[reset] ' + label);
  const result = childProcess.spawnSync(process.execPath, [script].concat(args), {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs || undefined
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(label + ' failed with exit ' + result.status);
  }
}

function removeLocalDownloads(outputDir, dryRun) {
  const resolved = safeResolveInside(ROOT, outputDir, '--output-dir');
  if (!fs.existsSync(resolved)) {
    console.log('[reset] local download directory already clean: ' + resolved);
    return;
  }
  if (dryRun) {
    console.log('[reset] would remove local download directory: ' + resolved);
    return;
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  console.log('[reset] removed local download directory: ' + resolved);
}

function buildCanaryArgs(cli, rawArgv, outputDir) {
  const passThrough = rawArgv.filter((token, index) => {
    const previous = rawArgv[index - 1] || '';
    if (previous.startsWith('--') && !previous.includes('=')) {
      const previousKey = previous.slice(2);
      if ([
        'plugin', 'root', 'folder', 'clean-timeout', 'timeout',
        'skip-local-clean', 'skip-eagle-clean', 'clean-all-items',
        'dry-run-clean', 'launch'
      ].includes(previousKey)) return false;
    }
    const key = token.startsWith('--') ? token.slice(2).split('=')[0] : '';
    return ![
      'plugin', 'root', 'folder', 'clean-timeout', 'timeout',
      'skip-local-clean', 'skip-eagle-clean', 'clean-all-items',
      'dry-run-clean', 'launch'
    ].includes(key);
  });

  const canaryArgs = passThrough.slice();
  const defaultFlags = [
    ['include-private'],
    ['include-auth'],
    ['include-volatile'],
    ['include-downloads'],
    ['use-settings-cookies'],
    ['keep-files'],
    ['import-to-eagle'],
    ['strict-js-runtime'],
    ['output-dir', outputDir]
  ];
  defaultFlags.forEach(([name, value]) => {
    if (hasCliArg(canaryArgs, name)) return;
    canaryArgs.push('--' + name);
    if (value !== undefined) canaryArgs.push(value);
  });

  if (!hasCliArg(canaryArgs, 'group') && !hasCliArg(canaryArgs, 'groups') && !hasCliArg(canaryArgs, 'id') && !hasCliArg(canaryArgs, 'ids') && !hasCliArg(canaryArgs, 'site') && !hasCliArg(canaryArgs, 'sites') && !hasCliArg(canaryArgs, 'fixture') && !hasCliArg(canaryArgs, 'all')) {
    canaryArgs.push('--group', DEFAULT_GROUP);
  }

  if (cli.folder && !hasCliArg(canaryArgs, 'import-folder')) {
    canaryArgs.push('--import-folder', String(cli.folder));
  }
  if (cli.root && !hasCliArg(canaryArgs, 'import-root')) {
    canaryArgs.push('--import-root', String(cli.root));
  }
  if (normalizeBool(cli['import-open']) && !hasCliArg(canaryArgs, 'import-open')) {
    canaryArgs.push('--import-open');
  }
  return canaryArgs;
}

function ensureMatchingFixtures(canaryArgs) {
  const cli = parseArgs(canaryArgs);
  const fixtureLoad = loadCanaryFixtures(cli);
  const fixtures = fixtureLoad.fixtures.filter((fixture) => fixture.downloadCanary || cli['include-downloads']);
  if (fixtures.length > 0) {
    console.log('[reset] matched ' + fixtures.length + ' download fixture(s)');
    return;
  }
  throw new Error(
    'No download fixtures matched this reset run. Add problem videos to ' +
    'tests/fixtures/metadata-canaries.private.local.json with group "problem-auth" ' +
    'and downloadCanary: true, or pass --group/--id/--fixture for an existing set.'
  );
}

function run() {
  const rawArgv = process.argv.slice(2);
  const cli = parseArgs(rawArgv);
  const outputDir = String(cli['output-dir'] || DEFAULT_OUTPUT_DIR);
  const cleanDryRun = normalizeBool(cli['dry-run-clean']);
  const canaryArgs = buildCanaryArgs(cli, rawArgv, outputDir);

  ensureMatchingFixtures(canaryArgs);

  if (!normalizeBool(cli['skip-local-clean'])) {
    removeLocalDownloads(outputDir, cleanDryRun);
  }

  if (!normalizeBool(cli['skip-eagle-clean'])) {
    const cleanArgs = ['clean'];
    if (cli.plugin) cleanArgs.push('--plugin', String(cli.plugin));
    if (cli.root) cleanArgs.push('--root', String(cli.root));
    if (cli.folder) cleanArgs.push('--folder', String(cli.folder));
    if (normalizeBool(cli.launch)) cleanArgs.push('--launch');
    if (normalizeBool(cli['clean-all-items'])) cleanArgs.push('--all-items');
    if (cleanDryRun) cleanArgs.push('--dry-run');
    runNode(
      path.join(ROOT, 'scripts', 'eagle-test-folder.js'),
      cleanArgs,
      'clean Eagle test folder',
      Number(cli['clean-timeout'] || 120000)
    );
  }

  runNode(
    path.join(ROOT, 'tests', 'run-download-canaries.js'),
    canaryArgs,
    'download canaries and import successful files',
    Number(cli.timeout || 0) || undefined
  );
}

try {
  run();
} catch (error) {
  console.error('[reset] ' + error.message);
  process.exit(1);
}
