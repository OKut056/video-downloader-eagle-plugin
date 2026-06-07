#!/usr/bin/env node
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const RUNTIME_DIRS = new Set([
  '.cache',
  '.claude',
  '.git',
  '.planning',
  '.playwright-mcp',
  '.test-output',
  '.test-tools',
  'cache',
  'downloads',
  'docs',
  'node_modules',
  'sessions',
  'tests',
  'temp',
  'tmp',
  'user guides'
]);

const RUNTIME_FILES = new Set([
  '.env',
  'bot-token.json',
  'dev-log.txt',
  'dev-state.json',
  'history.json',
  'queue.json',
  'secrets.local.json',
  'settings.json',
  'settings.local.json',
  'yt-dlp.exe',
  'yt-dlp',
  'yt-dlp_macos',
  'deno.exe',
  'deno',
  'ffmpeg.exe',
  'ffprobe.exe'
]);

const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._-]{20,}/g,
  /[0-9]{8,12}:[A-Za-z0-9_-]{30,}/g,
  /["'](?:apiKey|botToken|password|secret|token|discordBotToken|telegramBotToken|geminiApiKey|geminiApiKeys|proxyUrl)["']\s*:\s*["'](?!example|fake|test|dummy|REPLACE_ME)[^"']{16,}["']/gi
];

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

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n');
}

function findPluginDir(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(current, 'manifest.json'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error('Could not find manifest.json from ' + startDir);
    }
    current = parent;
  }
}

function slugify(value) {
  return String(value || 'plugin')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'plugin';
}

function removeTree(dirPath) {
  if (!fs.existsSync(dirPath)) {
    return;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      removeTree(fullPath);
    } else {
      fs.unlinkSync(fullPath);
    }
  }
  fs.rmdirSync(dirPath);
}

function shouldExclude(name, relativePath, isDirectory) {
  const lowerName = name.toLowerCase();
  const normalized = relativePath.replace(/\\/g, '/').toLowerCase();
  if (isDirectory) {
    return RUNTIME_DIRS.has(lowerName);
  }
  if (RUNTIME_FILES.has(lowerName)) {
    return true;
  }
  if (/\.private\.local\.json$/i.test(lowerName)) {
    return true;
  }
  if (/\.(log|tmp|bak)$/i.test(lowerName)) {
    return true;
  }
  if (/\.corrupt-\d{8}-\d{6}\.json$/i.test(lowerName)) {
    return true;
  }
  if (normalized.includes('/cache/') || normalized.includes('/downloads/')) {
    return true;
  }
  return false;
}

function copyTree(sourceDir, targetDir, relativeDir, report) {
  fs.mkdirSync(targetDir, { recursive: true });
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const relativePath = path.join(relativeDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);

    if (shouldExclude(entry.name, relativePath, entry.isDirectory())) {
      report.excluded.push(relativePath.replace(/\\/g, '/'));
      continue;
    }

    if (entry.isDirectory()) {
      copyTree(sourcePath, targetPath, relativePath, report);
    } else if (entry.isFile()) {
      fs.copyFileSync(sourcePath, targetPath);
      report.copied += 1;
    }
  }
}

function isTextLike(filePath) {
  return /\.(css|html|js|json|md|mjs|ps1|txt|yaml|yml)$/i.test(filePath);
}

function scanForSecrets(rootDir, report) {
  function walk(dirPath) {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !isTextLike(fullPath)) {
        continue;
      }

      const relativePath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      const text = fs.readFileSync(fullPath, 'utf8');
      for (const pattern of SECRET_PATTERNS) {
        pattern.lastIndex = 0;
        if (pattern.test(text)) {
          report.errors.push('Potential secret in staged first-run copy: ' + relativePath);
          break;
        }
      }
    }
  }
  walk(rootDir);
}

function runCommand(command, args, cwd) {
  const result = childProcess.spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true
  });
  return {
    command: [command].concat(args).join(' '),
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error ? result.error.message : null
  };
}

function runNpmScript(scriptName, cwd, report) {
  const packagePath = path.join(cwd, 'package.json');
  if (!fs.existsSync(packagePath)) {
    report.warnings.push('No package.json in staged copy.');
    return;
  }
  const pkg = readJson(packagePath);
  if (!pkg.scripts || !pkg.scripts[scriptName]) {
    report.warnings.push('No npm script in staged copy: ' + scriptName);
    return;
  }

  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = runCommand(npmCommand, ['run', scriptName], cwd);
  report.commands.push(result);
  if (result.status !== 0) {
    report.errors.push('npm run ' + scriptName + ' failed in staged first-run copy.');
  }
}

function collectManifestPaths(value) {
  const paths = [];
  if (!value) {
    return paths;
  }
  if (typeof value === 'string') {
    paths.push(value);
    return paths;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      paths.push.apply(paths, collectManifestPaths(item));
    }
    return paths;
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) {
      paths.push.apply(paths, collectManifestPaths(value[key]));
    }
  }
  return paths;
}

function checkManifestAsset(stageDir, label, assetPath, report) {
  if (/^[a-z]+:\/\//i.test(String(assetPath))) {
    return;
  }
  const normalized = String(assetPath).replace(/^[\\/]+/, '');
  if (!normalized) {
    return;
  }
  if (!fs.existsSync(path.join(stageDir, normalized))) {
    report.errors.push('Staged copy is missing manifest ' + label + ': ' + assetPath);
  }
}

function verifyStage(stageDir, report) {
  const manifestPath = path.join(stageDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    report.errors.push('Staged copy is missing manifest.json.');
    return;
  }

  const manifest = readJson(manifestPath);
  const mainFiles = collectManifestPaths(manifest.main);
  if (mainFiles.length === 0) {
    mainFiles.push('index.html');
  }
  for (const mainFile of mainFiles) {
    checkManifestAsset(stageDir, 'main file', mainFile, report);
  }
  for (const logoPath of collectManifestPaths(manifest.logo)) {
    checkManifestAsset(stageDir, 'logo', logoPath, report);
  }

  for (const runtimeFile of RUNTIME_FILES) {
    if (fs.existsSync(path.join(stageDir, runtimeFile))) {
      report.errors.push('Runtime file leaked into first-run copy: ' + runtimeFile);
    }
  }

  scanForSecrets(stageDir, report);
}

function run() {
  const args = parseArgs(process.argv.slice(2));
  const pluginDir = path.resolve(args['plugin-dir'] || findPluginDir(process.cwd()));
  const manifest = readJson(path.join(pluginDir, 'manifest.json'));
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outputRoot = path.resolve(args.output || path.join(pluginDir, '.test-output', 'first-run'));
  const stageDir = path.join(outputRoot, slugify(manifest.name || path.basename(pluginDir)) + '-' + timestamp);

  const report = {
    ok: false,
    pluginDir,
    stageDir,
    copied: 0,
    excluded: [],
    commands: [],
    warnings: [],
    errors: []
  };

  fs.mkdirSync(outputRoot, { recursive: true });
  if (fs.existsSync(stageDir)) {
    removeTree(stageDir);
  }
  copyTree(pluginDir, stageDir, '', report);
  verifyStage(stageDir, report);

  if (args['skip-node16'] !== true && args['skip-node16'] !== 'true') {
    runNpmScript('check:node16', stageDir, report);
  }
  if (args['run-health'] === true || args['run-health'] === 'true') {
    runNpmScript('eagle:health', stageDir, report);
  }

  report.ok = report.errors.length === 0;
  writeJson(path.join(stageDir, 'first-run-report.json'), report);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');

  if (args.keep !== true && args.keep !== 'true' && report.ok) {
    removeTree(stageDir);
  }

  process.exit(report.ok ? 0 : 1);
}

try {
  run();
} catch (error) {
  console.error('[eagle-first-run-sim] ' + error.message);
  process.exit(1);
}
