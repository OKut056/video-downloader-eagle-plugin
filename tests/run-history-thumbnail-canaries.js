#!/usr/bin/env node
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { ensureDir, writeJson } = require('./helpers/test-runner');
const { runNodeScript } = require('./helpers/process');
const { ROOT } = require('./helpers/canary-fixtures');
const historyDedupe = require(path.join(ROOT, 'modules', 'history-dedupe'));

const HISTORY_PATH = path.join(ROOT, 'history.json');
const OUTPUT_PATH = path.join(ROOT, '.test-output', 'history-thumbnail-canaries.json');
const METADATA_SCRIPT = path.join(ROOT, 'tests', 'run-metadata-canaries.js');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function readHistoryItems() {
  if (!fs.existsSync(HISTORY_PATH)) return [];
  const parsed = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8'));
  if (Array.isArray(parsed)) return parsed;
  return Array.isArray(parsed.items) ? parsed.items : [];
}

function inferDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').replace(/^m\./i, '').toLowerCase();
  } catch {
    return 'unknown';
  }
}

function hashUrl(url) {
  return crypto.createHash('sha1').update(String(url || '')).digest('hex').slice(0, 10);
}

function isRecent(item, cutoffMs) {
  if (!cutoffMs) return true;
  const ms = Date.parse(item.date || item.lastAttemptAt || '');
  return Number.isFinite(ms) && ms >= cutoffMs;
}

function buildFixtures(items, options) {
  const limit = Number(options.limit || 20);
  const days = Number(options.days || 180);
  const cutoffMs = days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : 0;
  const seenUrls = new Set();
  const seenDomains = new Set();
  const fixtures = [];

  items
    .filter(item => item && item.url && /^https?:\/\//i.test(item.url))
    .filter(item => options['include-failed'] || item.failed !== true)
    .filter(item => isRecent(item, cutoffMs))
    .sort((a, b) => Date.parse(b.date || b.lastAttemptAt || '') - Date.parse(a.date || a.lastAttemptAt || ''))
    .forEach((item) => {
      const normalizedUrl = historyDedupe.normalizeHistoryUrl(item.url);
      if (!normalizedUrl || seenUrls.has(normalizedUrl)) return;

      const domain = inferDomain(item.url);
      if (!options['all-per-domain'] && seenDomains.has(domain)) return;
      if (fixtures.length >= limit) return;

      seenUrls.add(normalizedUrl);
      seenDomains.add(domain);
      fixtures.push({
        id: 'history-thumb-' + domain.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + hashUrl(normalizedUrl),
        site: domain,
        group: 'history-thumbnail',
        url: item.url,
        titleRequired: false,
        thumbnailRequired: true,
        probeThumbnail: true,
        volatile: true,
        maxMetadataMs: Number(options['max-metadata-ms'] || 60000),
        maxThumbnailMs: Number(options['max-thumbnail-ms'] || 20000)
      });
    });

  return fixtures;
}

function metadataArgs(cli) {
  const args = ['--fixture', OUTPUT_PATH, '--include-volatile'];
  if (cli['use-settings-cookies'] !== false && cli['no-settings-cookies'] !== true) args.push('--use-settings-cookies');
  if (cli['strict-js-runtime']) args.push('--strict-js-runtime');
  if (cli['strict-performance']) args.push('--strict-performance');
  if (cli['include-auth']) args.push('--include-auth');
  return args;
}

(async () => {
  const cli = parseArgs(process.argv.slice(2));
  const historyItems = readHistoryItems();
  const fixtures = buildFixtures(historyItems, cli);
  ensureDir(path.dirname(OUTPUT_PATH));
  writeJson(OUTPUT_PATH, fixtures);

  console.log('Generated ' + fixtures.length + ' history thumbnail canar' + (fixtures.length === 1 ? 'y' : 'ies') + ': ' + OUTPUT_PATH);
  fixtures.forEach(fixture => console.log('- ' + fixture.id + ' ' + fixture.url));

  if (cli['dry-run'] || fixtures.length === 0) return;

  const result = await runNodeScript(METADATA_SCRIPT, metadataArgs(cli), {
    cwd: ROOT,
    onOutput: (text, stream) => {
      if (stream === 'stderr') process.stderr.write(text);
      else process.stdout.write(text);
    }
  });
  process.exitCode = result.code;
})();
