const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DOWNLOAD_STEM = /^eagle_(?:ytdlp|hls)_[a-f0-9]{24}$/;
const DOWNLOAD_LEFTOVER = /^(?:eagle_(?:ytdlp|hls)_(?:[a-f0-9]{24}|[a-f0-9]{12}|\d{13})|eagle_video_(?:[a-f0-9]{12}|\d{13})|eagle_thumb_\d{13})\./;

function trackDownloadStem(tempDir, prefix, tempFiles) {
  const stem = prefix + crypto.randomBytes(12).toString('hex');
  tempFiles.push(path.join(tempDir, stem));
  return stem;
}

function removeFile(file) {
  try { fs.unlinkSync(file); } catch {}
}

function cleanupTempFiles(files) {
  for (const file of files || []) {
    if (!file) continue;
    const stem = path.basename(file);
    if (!DOWNLOAD_STEM.test(stem)) {
      removeFile(file);
      continue;
    }
    const dir = path.dirname(file);
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith(stem + '.')) removeFile(path.join(dir, name));
      }
    } catch {}
  }
}

function cleanupOldTempFiles(tempDir) {
  if (!tempDir) return;
  const cutoff = Date.now() - 3600000;
  try {
    for (const name of fs.readdirSync(tempDir)) {
      if (!DOWNLOAD_LEFTOVER.test(name)) continue;
      const file = path.join(tempDir, name);
      try {
        if (fs.lstatSync(file).mtimeMs < cutoff) removeFile(file);
      } catch {}
    }
  } catch {}
}

module.exports = { trackDownloadStem, cleanupTempFiles, cleanupOldTempFiles };
