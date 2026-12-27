#!/usr/bin/env node
const childProcess = require('child_process');
const fs = require('fs');
const https = require('https');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TOOLS_DIR = path.join(ROOT, '.test-tools');
const BIN_DIR = path.join(TOOLS_DIR, 'bin');
const DOWNLOAD_DIR = path.join(TOOLS_DIR, 'downloads');
const EXTRACT_DIR = path.join(TOOLS_DIR, 'deno-extract');
const DENO_EXE = process.platform === 'win32' ? 'deno.exe' : 'deno';
const DEST = path.join(BIN_DIR, DENO_EXE);
const MIN_VERSION = [2, 0, 0];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function run(command, args, options) {
  return childProcess.spawnSync(command, args, Object.assign({
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true
  }, options || {}));
}

function getVersion(exePath) {
  const result = run(exePath, ['--version']);
  if (result.status !== 0) return null;
  const match = result.stdout.match(/deno\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!match) return null;
  return match.slice(1).map(Number);
}

function versionMeets(version) {
  if (!version) return false;
  for (let i = 0; i < MIN_VERSION.length; i += 1) {
    if (version[i] > MIN_VERSION[i]) return true;
    if (version[i] < MIN_VERSION[i]) return false;
  }
  return true;
}

function getDenoUrl() {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === 'win32' && arch === 'x64') {
    return 'https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip';
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return 'https://github.com/denoland/deno/releases/latest/download/deno-aarch64-apple-darwin.zip';
  }
  if (platform === 'darwin') {
    return 'https://github.com/denoland/deno/releases/latest/download/deno-x86_64-apple-darwin.zip';
  }
  if (platform === 'linux') {
    return 'https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip';
  }
  throw new Error('Unsupported platform for managed Deno install: ' + platform + ' ' + arch);
}

function download(url, destPath) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.resume();
        download(response.headers.location, destPath).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error('HTTP ' + response.statusCode + ' while downloading ' + url));
        return;
      }
      const total = Number(response.headers['content-length'] || 0);
      let downloaded = 0;
      let lastPct = -1;
      const file = fs.createWriteStream(destPath);
      response.on('data', (chunk) => {
        downloaded += chunk.length;
        if (total > 0) {
          const pct = Math.floor((downloaded / total) * 100);
          if (pct !== lastPct) {
            lastPct = pct;
            process.stdout.write('\rDownloading Deno... ' + pct + '%');
          }
        }
      });
      response.pipe(file);
      file.on('finish', () => {
        file.close(() => {
          if (total > 0) process.stdout.write('\n');
          resolve(destPath);
        });
      });
      file.on('error', reject);
    });
    request.setTimeout(120000, () => request.destroy(new Error('Deno download timed out')));
    request.on('error', reject);
  });
}

function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

function extractZip(zipPath) {
  removeDir(EXTRACT_DIR);
  ensureDir(EXTRACT_DIR);

  const tar = run('tar', ['-xf', zipPath, '-C', EXTRACT_DIR]);
  if (tar.status === 0) return;

  if (process.platform === 'win32') {
    const ps = run('powershell', [
      '-NoProfile',
      '-Command',
      'Expand-Archive -LiteralPath ' + JSON.stringify(zipPath) + ' -DestinationPath ' + JSON.stringify(EXTRACT_DIR) + ' -Force'
    ]);
    if (ps.status === 0) return;
    throw new Error('Could not extract Deno zip: ' + (ps.stderr || tar.stderr || '').trim());
  }

  const unzip = run('unzip', ['-o', zipPath, '-d', EXTRACT_DIR]);
  if (unzip.status !== 0) {
    throw new Error('Could not extract Deno zip: ' + (unzip.stderr || tar.stderr || '').trim());
  }
}

function findFile(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory()) {
      const found = findFile(full, name);
      if (found) return found;
    }
  }
  return null;
}

(async () => {
  ensureDir(BIN_DIR);
  const existing = getVersion(DEST);
  if (versionMeets(existing)) {
    console.log('Deno already ready at ' + DEST + ' (' + existing.join('.') + ')');
    return;
  }

  ensureDir(DOWNLOAD_DIR);
  const zipPath = path.join(DOWNLOAD_DIR, 'deno.zip');
  const url = getDenoUrl();
  console.log('Installing managed Deno for tests...');
  console.log(url);
  await download(url, zipPath);
  extractZip(zipPath);

  const extracted = findFile(EXTRACT_DIR, DENO_EXE);
  if (!extracted) throw new Error('Deno executable not found in extracted archive');
  fs.copyFileSync(extracted, DEST);
  if (process.platform !== 'win32') fs.chmodSync(DEST, 0o755);

  const installed = getVersion(DEST);
  if (!versionMeets(installed)) {
    throw new Error('Installed Deno is too old or could not be verified');
  }

  console.log('Deno ready at ' + DEST + ' (' + installed.join('.') + ')');
})();
