const fs = require('fs');
const path = require('path');

const secureStore = require('../../modules/secure-store');

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    return fallback;
  }
}

function loadPluginSettings(rootDir) {
  const root = rootDir || path.resolve(__dirname, '..', '..');
  const settings = readJson(path.join(root, 'settings.json'), {});
  const loadedSecrets = secureStore.loadSensitiveSettings(root);
  if (loadedSecrets.error) {
    return { ...settings, _secretLoadError: loadedSecrets.error.message || String(loadedSecrets.error) };
  }
  return secureStore.mergeSecretsIntoSettings(settings, loadedSecrets.value || {});
}

module.exports = {
  loadPluginSettings
};
