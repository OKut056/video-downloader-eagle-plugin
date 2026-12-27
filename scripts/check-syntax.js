#!/usr/bin/env node
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const IGNORE_DIRS = new Set(['.git', '.claude', '.planning', 'cache', 'sessions', 'vendor', '.test-output', '.test-tools', '.tmp', '.playwright-mcp']);
const JS_DIRS = ['modules', 'scripts', 'tests'];

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(path.join(dir, entry.name));
    }
  }
}

function getFiles() {
  const files = [path.join(ROOT, 'script.js')];
  for (const dir of JS_DIRS) {
    const full = path.join(ROOT, dir);
    if (fs.existsSync(full)) walk(full, files);
  }
  return Array.from(new Set(files)).sort();
}

function relative(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

let failed = 0;
for (const file of getFiles()) {
  try {
    childProcess.execFileSync(process.execPath, ['--check', file], {
      cwd: ROOT,
      stdio: 'pipe',
      windowsHide: true
    });
    console.log('ok   ' + relative(file));
  } catch (error) {
    failed += 1;
    console.error('fail ' + relative(file));
    const stderr = error.stderr ? error.stderr.toString('utf8') : '';
    const stdout = error.stdout ? error.stdout.toString('utf8') : '';
    console.error((stderr || stdout || error.message).trim());
  }
}

if (failed > 0) {
  console.error('\nSyntax check failed for ' + failed + ' file(s).');
  process.exit(1);
}

console.log('\nSyntax check passed for ' + getFiles().length + ' file(s) with ' + process.version + '.');
