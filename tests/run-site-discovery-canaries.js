#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const { assert, equal, writeJson, createRunner } = require('./helpers/test-runner');
const { ROOT, loadCanaryFixtures } = require('./helpers/canary-fixtures');

const siteProfiles = require(path.join(ROOT, 'modules', 'site-profiles'));
const siteResolver = require(path.join(ROOT, 'modules', 'site-resolver'));
const state = require(path.join(ROOT, 'modules', 'state'));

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
      if (Object.prototype.hasOwnProperty.call(args, key)) {
        args[key] = Array.isArray(args[key]) ? args[key].concat(next) : [args[key], next];
      } else {
        args[key] = next;
      }
      i += 1;
    }
  }
  return args;
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function actualMethodFromResult(result) {
  if (!result) return null;
  if (result.fallback && result.fallback.ok && result.fallback.method) return result.fallback.method;
  if (result.validation && result.validation.valid) {
    const extractor = String(result.extractor || '').toLowerCase();
    if (extractor === 'generic' || extractor === 'html5') return 'ytdlp-generic';
    if (extractor) return 'ytdlp-native';
    return 'ytdlp';
  }
  return null;
}

function indexDownloadReport(report) {
  const byId = {};
  if (!report || !Array.isArray(report.fixtures)) return byId;
  report.fixtures.forEach((item) => {
    if (!item || !item.id) return;
    byId[item.id] = {
      method: actualMethodFromResult(item.result),
      extractor: item.result && item.result.extractor || null,
      ok: !!(item.result && item.result.validation && item.result.validation.valid)
    };
  });
  return byId;
}

function routeCompatible(route, actualMethod) {
  if (!route || !actualMethod) return null;
  if (route === actualMethod) return true;
  if (route === 'page-scrape' || route === 'headless') {
    return actualMethod === 'page-scrape' || actualMethod === 'headless';
  }
  if (route === 'ytdlp' || route === 'ytdlp-generic' || route === 'ytdlp-impersonate') {
    return actualMethod.indexOf('ytdlp') === 0;
  }
  if (route === 'direct') return actualMethod === 'direct-http';
  return false;
}

function routeExact(route, actualMethod) {
  if (!route || !actualMethod) return null;
  if (route === actualMethod) return true;
  if ((route === 'ytdlp' || route === 'ytdlp-generic' || route === 'ytdlp-impersonate') && actualMethod.indexOf('ytdlp') === 0) return true;
  return false;
}

function increment(map, key) {
  if (!key) return;
  map[key] = (map[key] || 0) + 1;
}

(async () => {
  const cli = parseArgs(process.argv.slice(2));
  const ignoreKnownProfiles = !!cli['ignore-known-profiles'];
  const strictFirstTime = !!cli['strict-first-time'];
  const timeoutMs = Number(cli.timeout || cli['timeout-ms'] || 7000);
  const maxBytes = Number(cli['max-bytes'] || 256 * 1024);
  const fixtureLoad = loadCanaryFixtures(cli);
  const fixtures = fixtureLoad.fixtures;
  const runner = createRunner();

  try { siteProfiles.load(); } catch (_) {}

  const comparePath = cli['no-compare']
    ? null
    : path.resolve(ROOT, String(cli['compare-report'] || path.join('.test-output', 'download-canary-report.json')));
  const actualById = comparePath && fs.existsSync(comparePath)
    ? indexDownloadReport(readJson(comparePath, null))
    : {};

  const report = {
    ignoreKnownProfiles,
    strictFirstTime,
    timeoutMs,
    maxBytes,
    compareReport: comparePath,
    files: fixtureLoad.files,
    skipped: fixtureLoad.skipped,
    summary: {
      total: 0,
      routeCounts: {},
      typeCounts: {},
      exactCompared: 0,
      exactMatches: 0,
      compatibleCompared: 0,
      compatibleMatches: 0
    },
    fixtures: []
  };

  fixtures.forEach((fixture) => {
    runner.test('site discovery: ' + fixture.id, async () => {
      const resolution = await siteResolver.resolveSite(fixture.url, {
        siteProfiles,
        ignoreKnownProfile: ignoreKnownProfiles,
        timeoutMs,
        maxBytes,
        userAgent: state.USER_AGENT
      });
      const actual = actualById[fixture.id] || null;
      const exact = actual ? routeExact(resolution.route, actual.method) : null;
      const compatible = actual ? routeCompatible(resolution.route, actual.method) : null;

      report.summary.total += 1;
      increment(report.summary.routeCounts, resolution.route);
      increment(report.summary.typeCounts, resolution.type);
      if (exact != null) {
        report.summary.exactCompared += 1;
        if (exact) report.summary.exactMatches += 1;
      }
      if (compatible != null) {
        report.summary.compatibleCompared += 1;
        if (compatible) report.summary.compatibleMatches += 1;
      }

      report.fixtures.push({
        id: fixture.id,
        site: fixture.site,
        group: fixture.group,
        url: fixture.url,
        resolution,
        actual,
        exact,
        compatible
      });

      assert(resolution.route, 'resolver returned no route');
      assert(resolution.type, 'resolver returned no type');
      if (strictFirstTime) {
        assert(resolution.type !== 'known-profile', 'first-time discovery used a known profile');
        assert(
          fixture.expectFailure || fixture.allowGenericDiscovery || resolution.type !== 'generic-page',
          'first-time discovery only found a weak generic page route'
        );
      }
      if (fixture.expectedDiscoveryRoute) equal(resolution.route, fixture.expectedDiscoveryRoute, 'unexpected discovery route');
      if (Array.isArray(fixture.expectedDiscoveryRoutes) && fixture.expectedDiscoveryRoutes.length) {
        assert(fixture.expectedDiscoveryRoutes.includes(resolution.route), 'route ' + resolution.route + ' not in expected set');
      }
    });
  });

  const summary = await runner.run();
  report.ok = summary.ok;
  report.ms = summary.ms;
  const reportPath = path.join(ROOT, '.test-output', 'site-discovery-report.json');
  writeJson(reportPath, report);
  console.log('Wrote ' + reportPath);
  if (report.summary.compatibleCompared > 0) {
    console.log(
      'Discovery compatibility: '
      + report.summary.compatibleMatches + '/'
      + report.summary.compatibleCompared
      + ' compatible, '
      + report.summary.exactMatches + '/'
      + report.summary.exactCompared
      + ' exact'
    );
  }
})().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
