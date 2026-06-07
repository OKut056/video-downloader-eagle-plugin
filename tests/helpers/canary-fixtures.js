const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE_DIR = path.join(ROOT, 'tests', 'fixtures');
const PUBLIC_FIXTURE = path.join(FIXTURE_DIR, 'metadata-canaries.json');
const PRIVATE_FIXTURE = path.join(FIXTURE_DIR, 'metadata-canaries.private.local.json');

function parseCsv(value) {
  if (!value || value === true) return [];
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

function valuesFor(args, key) {
  const raw = args[key];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function normalizeFixture(fixture, source) {
  const normalized = Object.assign({}, fixture);
  normalized.source = source;
  normalized.group = normalized.group || (source.private ? 'private' : 'public');
  normalized.site = normalized.site || inferSite(normalized.url);
  normalized.enabled = normalized.enabled !== false;
  normalized.thumbnailRequired = normalized.thumbnailRequired !== false;
  normalized.titleRequired = normalized.titleRequired !== false;
  normalized.probeThumbnail = normalized.probeThumbnail !== false;
  normalized.timeoutMs = Number(normalized.timeoutMs || process.env.CANARY_TIMEOUT_MS || 60000);
  normalized.maxMetadataMs = normalized.maxMetadataMs ? Number(normalized.maxMetadataMs) : null;
  normalized.maxThumbnailMs = normalized.maxThumbnailMs ? Number(normalized.maxThumbnailMs) : null;
  normalized.maxPreviewUiMs = normalized.maxPreviewUiMs ? Number(normalized.maxPreviewUiMs) : null;
  if (!normalized.id) {
    normalized.id = [normalized.site || 'site', normalized.group || 'canary', source.index].join('-');
  }
  return normalized;
}

function inferSite(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
    if (host.includes('youtube.com') || host === 'youtu.be') return 'youtube';
    if (host.includes('vimeo.com')) return 'vimeo';
    if (host.includes('archive.org')) return 'archive';
    if (host.includes('twitter.com') || host.includes('x.com')) return 'x';
    if (host.includes('pinterest.')) return 'pinterest';
    if (host.includes('instagram.com')) return 'instagram';
    if (host.includes('tiktok.com')) return 'tiktok';
    if (host.includes('reddit.com')) return 'reddit';
    return host.split('.')[0] || 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

function readFixtureFile(filePath, privateFile) {
  if (!fs.existsSync(filePath)) return { fixtures: [], missing: true, filePath, private: !!privateFile };
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  const list = Array.isArray(parsed) ? parsed : parsed.fixtures;
  if (!Array.isArray(list)) throw new Error(filePath + ' must contain an array or { "fixtures": [...] }');
  return {
    filePath,
    private: !!privateFile,
    fixtures: list.map((fixture, index) => normalizeFixture(fixture, { filePath, private: !!privateFile, index }))
  };
}

function shouldIncludeFixture(fixture, options) {
  if (!fixture.enabled && !options.includeDisabled) return { ok: false, reason: 'disabled' };
  if (fixture.source.private && !options.includePrivate && !options.all) return { ok: false, reason: 'private' };
  if (fixture.requiresAuth && !options.includeAuth && !options.all) return { ok: false, reason: 'auth' };
  if (fixture.volatile && !options.includeVolatile && !options.all) return { ok: false, reason: 'volatile' };
  if (options.sites.length && !options.sites.includes(String(fixture.site || '').toLowerCase())) return { ok: false, reason: 'site-filter' };
  if (options.ids.length && !options.ids.includes(String(fixture.id || '').toLowerCase())) return { ok: false, reason: 'id-filter' };
  if (options.groups.length && !options.groups.includes(String(fixture.group || '').toLowerCase())) return { ok: false, reason: 'group-filter' };
  return { ok: true };
}

function loadCanaryFixtures(cli) {
  const options = {
    all: !!cli.all,
    includePrivate: !!cli['include-private'],
    includeAuth: !!cli['include-auth'],
    includeVolatile: !!cli['include-volatile'],
    includeDisabled: !!cli['include-disabled'],
    sites: parseCsv(cli.site || cli.sites).map((item) => item.toLowerCase()),
    ids: parseCsv(cli.id || cli.ids).map((item) => item.toLowerCase()),
    groups: parseCsv(cli.group || cli.groups).map((item) => item.toLowerCase())
  };

  const files = [readFixtureFile(PUBLIC_FIXTURE, false)];
  if (options.includePrivate || options.all) {
    files.push(readFixtureFile(PRIVATE_FIXTURE, true));
  }

  valuesFor(cli, 'fixture').forEach((filePath) => {
    files.push(readFixtureFile(path.resolve(String(filePath)), false));
  });

  const fixtures = [];
  const skipped = [];
  files.forEach((file) => {
    if (file.missing) {
      skipped.push({ filePath: file.filePath, reason: 'missing-file', private: file.private });
      return;
    }
    file.fixtures.forEach((fixture) => {
      const decision = shouldIncludeFixture(fixture, options);
      if (decision.ok) fixtures.push(fixture);
      else skipped.push({ id: fixture.id, site: fixture.site, group: fixture.group, reason: decision.reason });
    });
  });

  return { fixtures, skipped, files: files.map((file) => ({ filePath: file.filePath, missing: !!file.missing, private: !!file.private })) };
}

function fixtureNeedsDeno(fixture) {
  return !!fixture.youtube || String(fixture.site || '').toLowerCase() === 'youtube';
}

function matchesText(value, expected) {
  if (!expected) return true;
  return String(value || '').toLowerCase().includes(String(expected).toLowerCase());
}

module.exports = {
  ROOT,
  PUBLIC_FIXTURE,
  PRIVATE_FIXTURE,
  loadCanaryFixtures,
  fixtureNeedsDeno,
  matchesText
};
