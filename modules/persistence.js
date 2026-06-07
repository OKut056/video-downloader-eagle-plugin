const fs = require('fs');
const path = require('path');

function backupPathFor(filePath) {
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath) || '.json';
  const base = path.basename(filePath, ext);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  return path.join(dir, `${base}.corrupt-${stamp}${ext}`);
}

function backupCorruptFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const backupPath = backupPathFor(filePath);
  try {
    fs.renameSync(filePath, backupPath);
    return backupPath;
  } catch (renameErr) {
    try {
      fs.copyFileSync(filePath, backupPath);
      return backupPath;
    } catch (copyErr) {
      const err = new Error(`Could not back up corrupt file: ${copyErr.message || copyErr}`);
      err.cause = renameErr;
      throw err;
    }
  }
}

function readJsonFile(filePath, fallbackValue) {
  if (!fs.existsSync(filePath)) {
    return { found: false, value: fallbackValue, error: null, backupPath: null };
  }

  try {
    return {
      found: true,
      value: JSON.parse(fs.readFileSync(filePath, 'utf8')),
      error: null,
      backupPath: null
    };
  } catch (error) {
    let backupPath = null;
    try {
      backupPath = backupCorruptFile(filePath);
    } catch (backupErr) {
      error.backupError = backupErr;
    }
    return { found: true, value: fallbackValue, error, backupPath };
  }
}

function atomicWriteFile(filePath, content, encoding = 'utf8') {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, content, encoding);
  fs.renameSync(tmpPath, filePath);
}

function atomicWriteJson(filePath, value) {
  atomicWriteFile(filePath, JSON.stringify(value, null, 2), 'utf8');
}

module.exports = {
  atomicWriteFile,
  atomicWriteJson,
  backupCorruptFile,
  readJsonFile
};
