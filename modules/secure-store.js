const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const persistence = require('./persistence');

const SENSITIVE_FIELDS = [
  'discordBotToken',
  'telegramBotToken',
  'geminiApiKey',
  'geminiApiKeys',
  'proxyUrl'
];

function hasValue(value) {
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null && String(value).length > 0;
}

function extractSensitiveValues(settings) {
  const values = {};
  SENSITIVE_FIELDS.forEach((field) => {
    if (hasValue(settings[field])) values[field] = settings[field];
  });
  return values;
}

function sanitizeSettings(settings) {
  const sanitized = { ...settings };
  SENSITIVE_FIELDS.forEach((field) => {
    sanitized[field] = Array.isArray(settings[field]) ? [] : '';
  });
  return sanitized;
}

function mergeSecretsIntoSettings(settings, secrets) {
  return { ...settings, ...(secrets || {}) };
}

function runPowerShell(script, args) {
  const exe = process.platform === 'win32' ? 'powershell.exe' : 'powershell';
  const env = { ...process.env };
  (args || []).forEach((arg, index) => {
    env[`VIDEODL_SECURESTORE_ARG${index}`] = String(arg);
  });
  return execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    env,
    timeout: 10000,
    windowsHide: true
  }).trim();
}

function encryptWithDpapi(text) {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  const script = [
    '$plain = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:VIDEODL_SECURESTORE_ARG0));',
    '$secure = ConvertTo-SecureString -String $plain -AsPlainText -Force;',
    'ConvertFrom-SecureString -SecureString $secure'
  ].join(' ');
  return runPowerShell(script, [b64]);
}

function decryptWithDpapi(payload) {
  const script = [
    '$secure = ConvertTo-SecureString -String $env:VIDEODL_SECURESTORE_ARG0;',
    '$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure);',
    'try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }',
    'finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }'
  ].join(' ');
  return runPowerShell(script, [payload]);
}

function localKey(pluginRoot) {
  const user = (() => {
    try { return os.userInfo().username || ''; } catch { return ''; }
  })();
  const seed = [
    'video-downloader-local-secret-v1',
    user,
    os.hostname(),
    pluginRoot || ''
  ].join('|');
  return crypto.createHash('sha256').update(seed).digest();
}

function encryptWithLocalAes(text, pluginRoot) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', localKey(pluginRoot), iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return [
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    encrypted.toString('base64')
  ].join(':');
}

function decryptWithLocalAes(payload, pluginRoot) {
  const parts = String(payload || '').split(':');
  if (parts.length !== 3) throw new Error('Invalid local secret payload');
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv('aes-256-gcm', localKey(pluginRoot), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

function encryptText(text, pluginRoot, options = {}) {
  if (process.platform === 'win32' && options.provider !== 'node-local-aes-gcm') {
    try {
      return { provider: 'win32-dpapi', payload: encryptWithDpapi(text) };
    } catch {
      // Fall back to local AES so settings are not forced back to plaintext.
    }
  }
  return { provider: 'node-local-aes-gcm', payload: encryptWithLocalAes(text, pluginRoot) };
}

function decryptText(provider, payload, pluginRoot) {
  if (provider === 'win32-dpapi') return decryptWithDpapi(payload);
  if (provider === 'node-local-aes-gcm') return decryptWithLocalAes(payload, pluginRoot);
  throw new Error(`Unsupported secure-store provider: ${provider}`);
}

function writeEncryptedJson(filePath, value, pluginRoot, options = {}) {
  const encrypted = encryptText(JSON.stringify(value || {}), pluginRoot, options);
  persistence.atomicWriteJson(filePath, {
    schemaVersion: 1,
    encrypted: true,
    provider: encrypted.provider,
    payload: encrypted.payload
  });
}

function readEncryptedJson(filePath, pluginRoot) {
  const read = persistence.readJsonFile(filePath, null);
  if (!read.found || !read.value) return { value: {}, error: read.error, backupPath: read.backupPath };
  if (read.value.encrypted === true) {
    try {
      return {
        value: JSON.parse(decryptText(read.value.provider, read.value.payload, pluginRoot)),
        error: null,
        backupPath: null
      };
    } catch (error) {
      return { value: {}, error, backupPath: null };
    }
  }
  return { value: read.value, error: read.error, backupPath: read.backupPath };
}

function saveSensitiveSettings(settings, pluginRoot, options = {}) {
  const filePath = path.join(pluginRoot, 'secrets.local.json');
  const secrets = extractSensitiveValues(settings || {});
  if (Object.keys(secrets).length === 0) {
    if (options.preserveExistingOnEmpty) return;
    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}
    return;
  }
  writeEncryptedJson(filePath, secrets, pluginRoot, options);
}

function deleteSensitiveSettings(pluginRoot) {
  const filePath = path.join(pluginRoot, 'secrets.local.json');
  try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}
}

function loadSensitiveSettings(pluginRoot) {
  return readEncryptedJson(path.join(pluginRoot, 'secrets.local.json'), pluginRoot);
}

function migrateSettingsSecrets(settings, pluginRoot, options = {}) {
  const loadedSecrets = loadSensitiveSettings(pluginRoot);
  const inlineSecrets = extractSensitiveValues(settings || {});
  const mergedSecrets = { ...(loadedSecrets.value || {}), ...inlineSecrets };
  if (Object.keys(inlineSecrets).length > 0) {
    saveSensitiveSettings(mergeSecretsIntoSettings({}, mergedSecrets), pluginRoot, options);
  }
  return {
    settings: mergeSecretsIntoSettings(sanitizeSettings(settings || {}), mergedSecrets),
    migrated: Object.keys(inlineSecrets).length > 0,
    error: loadedSecrets.error,
    backupPath: loadedSecrets.backupPath
  };
}

module.exports = {
  SENSITIVE_FIELDS,
  extractSensitiveValues,
  loadSensitiveSettings,
  mergeSecretsIntoSettings,
  migrateSettingsSecrets,
  readEncryptedJson,
  sanitizeSettings,
  deleteSensitiveSettings,
  saveSensitiveSettings,
  writeEncryptedJson
};
