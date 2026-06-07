const fs = require('fs');
const path = require('path');
const secureStore = require('./secure-store');

function sessionsDir(pluginRoot) {
  return path.join(pluginRoot, 'sessions');
}

function loadSession(domain, pluginRoot) {
  try {
    const file = path.join(sessionsDir(pluginRoot), domain + '.json');
    if (!fs.existsSync(file)) return null;
    const read = secureStore.readEncryptedJson(file, pluginRoot);
    return read.value || null;
  } catch { return null; }
}

function saveSession(domain, data, pluginRoot) {
  const dir = sessionsDir(pluginRoot);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, domain + '.json');
  secureStore.writeEncryptedJson(dest, { ...data, domain, capturedAt: Date.now() }, pluginRoot);
}

function hasSession(domain, pluginRoot) {
  return fs.existsSync(path.join(sessionsDir(pluginRoot), domain + '.json'));
}

function deleteSession(domain, pluginRoot) {
  try { fs.unlinkSync(path.join(sessionsDir(pluginRoot), domain + '.json')); } catch {}
}

module.exports = { loadSession, saveSession, hasSession, deleteSession };
