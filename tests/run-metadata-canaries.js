#!/usr/bin/env node
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const { assert, includes, createRunner, writeJson, ensureDir } = require('./helpers/test-runner');
const { runCommand } = require('./helpers/process');
const { ROOT, loadCanaryFixtures, fixtureNeedsDeno, matchesText } = require('./helpers/canary-fixtures');
const { probeUrl } = require('./helpers/http-probe');
const { loadPluginSettings } = require('./helpers/settings');

const BASELINE_PATH = path.join(ROOT, '.test-output', 'metadata-canary-baseline.json');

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

function resolveBrowserCookieArg(browserId) {
  if (browserId === 'opera') {
    const gxProfile = path.join(process.env.APPDATA || '', 'Opera Software', 'Opera GX Stable');
    if (fs.existsSync(gxProfile)) return 'opera:' + gxProfile;
  }
  return browserId;
}

function getSettingsCookieConfig(cli) {
  if (!cli['use-settings-cookies']) return {};
  const settings = loadPluginSettings(ROOT);
  if (settings.cookieMethod === 'browser' && settings.cookieBrowser) {
    return { cookieBrowser: resolveBrowserCookieArg(settings.cookieBrowser), source: 'settings-browser' };
  }
  if (settings.cookieMethod === 'file' && settings.cookiesPath) {
    return { cookiesFile: settings.cookiesPath, source: 'settings-file' };
  }
  return {};
}

function findYtDlp() {
  if (process.env.YTDLP_PATH && fs.existsSync(process.env.YTDLP_PATH)) return process.env.YTDLP_PATH;
  const localExe = path.join(ROOT, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  if (fs.existsSync(localExe)) return localExe;
  return 'yt-dlp';
}

function findDeno() {
  if (process.env.DENO_PATH && fs.existsSync(process.env.DENO_PATH)) return process.env.DENO_PATH;
  const managed = path.join(ROOT, '.test-tools', 'bin', process.platform === 'win32' ? 'deno.exe' : 'deno');
  if (fs.existsSync(managed)) return managed;
  const userDeno = path.join(process.env.USERPROFILE || process.env.HOME || '', '.deno', 'bin', process.platform === 'win32' ? 'deno.exe' : 'deno');
  if (fs.existsSync(userDeno)) return userDeno;
  return 'deno';
}

async function getDenoInfo(denoPath) {
  const result = await runCommand(denoPath, ['--version'], { cwd: ROOT, timeoutMs: 8000 });
  const ready = result.code === 0 && /deno\s+\d+\./i.test(result.stdout);
  return {
    ready,
    version: ready ? result.stdout.trim().split(/\r?\n/)[0] : null
  };
}

function extractPrintedFields(stdout) {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return {
    title: lines[0] || '',
    thumbnail: lines[1] || '',
    duration: lines[2] || '',
    domain: lines[3] || '',
    extractor: lines[4] || '',
    id: lines[5] || ''
  };
}

function addCookieArgs(args, fixture, cookieConfig) {
  const cookieFile = fixture.cookiesFile || process.env.YTDLP_COOKIES_FILE || cookieConfig.cookiesFile;
  const cookieBrowser = fixture.cookieBrowser || process.env.YTDLP_COOKIE_BROWSER || cookieConfig.cookieBrowser;
  if (cookieFile) args.push('--cookies', cookieFile);
  if (cookieBrowser) args.push('--cookies-from-browser', cookieBrowser);
}

function hasAuthConfigured(fixture, cookieConfig) {
  return !!(fixture.cookiesFile || fixture.cookieBrowser || process.env.YTDLP_COOKIES_FILE || process.env.YTDLP_COOKIE_BROWSER || cookieConfig.cookiesFile || cookieConfig.cookieBrowser);
}

function addOptionalArgs(args, fixture) {
  if (fixture.referer) args.push('--referer', fixture.referer);
  if (fixture.userAgent) args.push('--user-agent', fixture.userAgent);
  if (fixture.proxy || process.env.YTDLP_PROXY) args.push('--proxy', fixture.proxy || process.env.YTDLP_PROXY);
  if (Array.isArray(fixture.extraArgs)) {
    fixture.extraArgs.forEach((arg) => args.push(String(arg)));
  }
}

function getOEmbedEndpoint(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    if (host === 'vimeo.com' || host.endsWith('.vimeo.com')) {
      return 'https://vimeo.com/api/oembed.json?url=' + encodeURIComponent(rawUrl);
    }
  } catch (_) {}
  return null;
}

function fetchTextUrl(rawUrl, timeoutMs, redirects) {
  return new Promise((resolve, reject) => {
    if ((redirects || 0) > 5) return reject(new Error('Too many redirects'));
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (error) {
      reject(error);
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const request = client.get({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      timeout: timeoutMs || 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 VideoDownloaderCanary/1.0',
        'Accept': 'application/json,text/html,*/*'
      }
    }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const location = response.headers.location;
        response.resume();
        if (!location) return reject(new Error('Redirect missing location'));
        const nextUrl = location.startsWith('http') ? location : new URL(location, rawUrl).toString();
        fetchTextUrl(nextUrl, timeoutMs, (redirects || 0) + 1).then(resolve).catch(reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error('HTTP ' + response.statusCode));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
        if (body.length > 2 * 1024 * 1024) request.destroy(new Error('Response too large'));
      });
      response.on('end', () => resolve(body));
    });
    request.on('timeout', () => request.destroy(new Error('Timeout')));
    request.on('error', reject);
  });
}

async function applyMetadataFallback(fixture, result) {
  const endpoint = getOEmbedEndpoint(fixture.url);
  if (!endpoint) return result;

  const startedAt = Date.now();
  try {
    const body = await fetchTextUrl(endpoint, Number(fixture.timeoutMs || 15000));
    const json = JSON.parse(body);
    const thumbnail = String(json.thumbnail_url || json.thumbnail_url_with_play_button || '').trim();
    const title = String(json.title || '').trim();
    if (!title && !thumbnail) return result;
    const host = new URL(fixture.url).hostname.replace(/^www\./i, '').toLowerCase();
    return {
      code: 0,
      fields: {
        title,
        thumbnail,
        duration: json.duration ? String(json.duration) : '',
        domain: host,
        extractor: 'oembed',
        id: ''
      },
      timing: {
        metadataMs: result.timing.metadataMs + Date.now() - startedAt
      },
      stderrTail: result.stderrTail,
      hasJsRuntimeWarning: result.hasJsRuntimeWarning,
      metadataFallback: {
        source: endpoint,
        reason: result.stderrTail
      }
    };
  } catch (_) {
    return result;
  }
}

async function runCanary(ytdlp, denoPath, denoReady, fixture, cookieConfig) {
  const args = [
    '--no-playlist',
    '--playlist-items', '1',
    '--skip-download',
    '--encoding', 'utf-8',
    '--no-colors',
    '--print', '%(title)s',
    '--print', '%(thumbnail)s',
    '--print', '%(duration)s',
    '--print', '%(webpage_url_domain)s',
    '--print', '%(extractor)s',
    '--print', '%(id)s'
  ];
  if (fixtureNeedsDeno(fixture) && denoReady) {
    const runtimeArg = denoPath === 'deno' ? 'deno' : 'deno:' + denoPath;
    args.push('--js-runtimes', runtimeArg);
  }
  addCookieArgs(args, fixture, cookieConfig);
  addOptionalArgs(args, fixture);
  args.push(fixture.url);

  const startedAt = Date.now();
  const result = await runCommand(ytdlp, args, { cwd: ROOT, timeoutMs: Number(fixture.timeoutMs || 60000) });
  const metadataMs = Date.now() - startedAt;
  const output = result.stdout + '\n' + result.stderr;
  return {
    code: result.code,
    fields: extractPrintedFields(result.stdout),
    timing: { metadataMs },
    stderrTail: result.stderr.trim().split(/\r?\n/).slice(-8).join('\n'),
    hasJsRuntimeWarning: /No supported JavaScript runtime could be found/i.test(output)
  };
}

function assertPerformance(fixture, result) {
  if (fixture.maxMetadataMs) {
    assert(
      result.timing.metadataMs <= fixture.maxMetadataMs,
      fixture.id + ' metadata took ' + result.timing.metadataMs + 'ms, budget is ' + fixture.maxMetadataMs + 'ms'
    );
  }
  if (fixture.maxThumbnailMs && result.thumbnailProbe) {
    assert(
      result.thumbnailProbe.ms <= fixture.maxThumbnailMs,
      fixture.id + ' thumbnail probe took ' + result.thumbnailProbe.ms + 'ms, budget is ' + fixture.maxThumbnailMs + 'ms'
    );
  }
}

function assertBaseline(cli, fixture, result, baseline) {
  if (!baseline || !baseline.fixtures || !baseline.fixtures[fixture.id]) return;
  const previous = baseline.fixtures[fixture.id];
  const multiplier = Number(cli['baseline-multiplier'] || 2);
  const floorMs = Number(cli['baseline-floor-ms'] || 5000);
  if (previous.metadataMs && result.timing.metadataMs) {
    const limit = Math.max(previous.metadataMs * multiplier, previous.metadataMs + floorMs);
    assert(result.timing.metadataMs <= limit, fixture.id + ' metadata regressed from ' + previous.metadataMs + 'ms to ' + result.timing.metadataMs + 'ms');
  }
  if (previous.thumbnailMs && result.thumbnailProbe && result.thumbnailProbe.ms) {
    const limit = Math.max(previous.thumbnailMs * multiplier, previous.thumbnailMs + floorMs);
    assert(result.thumbnailProbe.ms <= limit, fixture.id + ' thumbnail regressed from ' + previous.thumbnailMs + 'ms to ' + result.thumbnailProbe.ms + 'ms');
  }
}

async function verifyThumbnail(fixture, result) {
  const thumbnail = result.fields.thumbnail || '';
  if (!/^https?:\/\//.test(thumbnail)) return null;
  const probe = await probeUrl(thumbnail, {
    referer: fixture.url,
    timeoutMs: Number(fixture.thumbnailTimeoutMs || fixture.maxThumbnailMs || 15000),
    userAgent: fixture.userAgent
  });
  result.thumbnailProbe = probe;
  return probe;
}

function updateBaseline(filePath, report) {
  const baseline = {
    updatedAt: new Date().toISOString(),
    fixtures: {}
  };
  report.fixtures.forEach((entry) => {
    if (!entry.ok) return;
    baseline.fixtures[entry.id] = {
      site: entry.site,
      url: entry.url,
      metadataMs: entry.result && entry.result.timing ? entry.result.timing.metadataMs : null,
      thumbnailMs: entry.result && entry.result.thumbnailProbe ? entry.result.thumbnailProbe.ms : null
    };
  });
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(baseline, null, 2));
  return baseline;
}

(async () => {
  const cli = parseArgs(process.argv.slice(2));
  const strictJsRuntime = !!cli['strict-js-runtime'];
  const strictPerformance = !!cli['strict-performance'];
  const compareBaseline = !!cli['compare-baseline'];
  const baselinePath = path.resolve(String(cli.baseline || BASELINE_PATH));
  const baseline = compareBaseline ? readJson(baselinePath, null) : null;
  const cookieConfig = getSettingsCookieConfig(cli);
  const fixtureLoad = loadCanaryFixtures(cli);
  const ytdlp = findYtDlp();
  const denoPath = findDeno();
  const denoInfo = await getDenoInfo(denoPath);
  const runner = createRunner();
  const report = {
    ytdlp,
    denoPath,
    denoReady: denoInfo.ready,
    denoVersion: denoInfo.version,
    strictJsRuntime,
    strictPerformance,
    compareBaseline,
    cookieSource: cookieConfig.source || (process.env.YTDLP_COOKIE_BROWSER ? 'env-browser' : process.env.YTDLP_COOKIES_FILE ? 'env-file' : null),
    baselinePath,
    files: fixtureLoad.files,
    skipped: fixtureLoad.skipped,
    fixtures: []
  };

  fixtureLoad.fixtures.forEach((fixture) => {
    if (fixture.metadataCanary === false) {
      report.skipped.push({ id: fixture.id, site: fixture.site, group: fixture.group, reason: 'metadata-disabled' });
      return;
    }
    runner.test('metadata canary: ' + fixture.id, async () => {
      let result = await runCanary(ytdlp, denoPath, denoInfo.ready, fixture, cookieConfig);
      if (!fixture.expectFailure && result.code !== 0) {
        result = await applyMetadataFallback(fixture, result);
      }
      const entry = { id: fixture.id, site: fixture.site, group: fixture.group, url: fixture.url, ok: false, result };
      report.fixtures.push(entry);

      if (fixture.expectFailure) {
        if (result.code === 0 && fixture.allowSuccessWithAuth && hasAuthConfigured(fixture, cookieConfig)) {
          if (fixture.authSuccessTitleContains) includes(result.fields.title, fixture.authSuccessTitleContains, 'auth success title mismatch for ' + fixture.id);
          if (fixture.authSuccessThumbnailContains) includes(result.fields.thumbnail, fixture.authSuccessThumbnailContains, 'auth success thumbnail mismatch for ' + fixture.id);
          entry.ok = true;
          assertPerformance(fixture, result);
          return;
        }
        assert(result.code !== 0, 'expected fixture to fail, but it succeeded');
        includes(result.stderrTail || '', fixture.errorContains || 'ERROR');
        entry.ok = true;
        assertPerformance(fixture, result);
        return;
      }

      assert(result.code === 0, 'yt-dlp failed: ' + (result.stderrTail || 'exit ' + result.code));
      if (fixture.titleRequired) assert(result.fields.title && result.fields.title !== 'NA', 'missing title for ' + fixture.id);
      if (fixture.titleContains) includes(result.fields.title, fixture.titleContains, 'title mismatch for ' + fixture.id);
      if (fixture.titleMatches) assert(new RegExp(fixture.titleMatches).test(result.fields.title), 'title regex mismatch for ' + fixture.id + ': ' + result.fields.title);
      if (fixture.thumbnailRequired) assert(/^https?:\/\//.test(result.fields.thumbnail), 'thumbnail is not an absolute URL: ' + result.fields.thumbnail);
      if (fixture.thumbnailContains) includes(result.fields.thumbnail, fixture.thumbnailContains, 'thumbnail mismatch for ' + fixture.id);
      if (fixture.domainContains) includes(result.fields.domain, fixture.domainContains, 'domain mismatch for ' + fixture.id);
      if (fixture.extractorContains) includes(result.fields.extractor, fixture.extractorContains, 'extractor mismatch for ' + fixture.id);
      if (fixture.titleContainsCaseInsensitive) {
        assert(matchesText(result.fields.title, fixture.titleContainsCaseInsensitive), 'title mismatch for ' + fixture.id + ': ' + result.fields.title);
      }

      if (fixture.probeThumbnail && /^https?:\/\//.test(result.fields.thumbnail)) {
        const probe = await verifyThumbnail(fixture, result);
        assert(probe && probe.ok, 'thumbnail probe failed for ' + fixture.id + ': ' + JSON.stringify(probe));
        if (fixture.thumbnailContentTypeContains) includes(probe.contentType, fixture.thumbnailContentTypeContains, 'thumbnail content type mismatch');
      }

      if (fixtureNeedsDeno(fixture) && strictJsRuntime) {
        assert(denoInfo.ready, 'Deno is required for strict YouTube canary mode');
        assert(!result.hasJsRuntimeWarning, 'YouTube canary emitted missing JS runtime warning');
      }

      assertPerformance(fixture, result);
      if (strictPerformance || compareBaseline) assertBaseline(cli, fixture, result, baseline);
      entry.ok = true;
    });
  });

  const summary = await runner.run();
  report.summary = summary;
  if (!denoInfo.ready) {
    console.warn('\nwarning Deno was not found. YouTube canaries are allowed by default but strict mode will fail.');
  }
  if (cli['update-baseline'] && summary.ok) {
    report.updatedBaseline = updateBaseline(baselinePath, report);
  }
  writeJson(path.join(ROOT, '.test-output', 'metadata-canary-report.json'), report);
})();
