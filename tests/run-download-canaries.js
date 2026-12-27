#!/usr/bin/env node
const fs = require('fs');
const os = require('os');
const path = require('path');

const { assert, createRunner, writeJson } = require('./helpers/test-runner');
const { runCommand } = require('./helpers/process');
const { ROOT, loadCanaryFixtures, fixtureNeedsDeno } = require('./helpers/canary-fixtures');
const { loadPluginSettings } = require('./helpers/settings');

global.eagle = global.eagle || { log: { info() {}, warn() {}, error() {} } };
const engine = require(path.join(ROOT, 'modules', 'download-engine'));
const headless = require(path.join(ROOT, 'modules', 'headless-extractor'));
const state = require(path.join(ROOT, 'modules', 'state'));
const xMediaResolver = require(path.join(ROOT, 'modules', 'x-media-resolver'));

const MEDIA_EXTS = new Set(['.mp4', '.webm', '.mkv', '.mov', '.avi', '.flv', '.mp3', '.m4a', '.wav', '.ogg', '.aac']);

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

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
  return 'deno';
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

async function denoReady(denoPath) {
  const result = await runCommand(denoPath, ['--version'], { cwd: ROOT, timeoutMs: 8000 });
  return result.code === 0 && /deno\s+\d+\./i.test(result.stdout);
}

function addCookieArgs(args, fixture, cookieConfig) {
  const cookieFile = fixture.cookiesFile || process.env.YTDLP_COOKIES_FILE || cookieConfig.cookiesFile;
  const cookieBrowser = fixture.cookieBrowser || process.env.YTDLP_COOKIE_BROWSER || cookieConfig.cookieBrowser;
  if (cookieFile) args.push('--cookies', cookieFile);
  if (cookieBrowser) args.push('--cookies-from-browser', cookieBrowser);
}

function safePathSegment(value) {
  return String(value || 'canary')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .substring(0, 120) || 'canary';
}

function makeRunId() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function resolveKeepRunRoot(cli) {
  const outputRoot = path.resolve(ROOT, String(cli['output-dir'] || path.join('tests', '.downloads')));
  const runId = safePathSegment(cli['run-id'] || makeRunId());
  return path.join(outputRoot, runId);
}

function getBrowserDefinitions() {
  return [
    { id: 'chrome', paths: [
      path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
    ]},
    { id: 'edge', paths: [
      path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    ]},
    { id: 'brave', paths: [
      path.join(process.env.PROGRAMFILES || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
    ]},
    { id: 'opera', paths: [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Opera', 'opera.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Opera GX', 'opera.exe'),
      path.join(process.env.APPDATA || '', 'Opera Software', 'Opera Stable', 'opera.exe'),
      path.join(process.env.APPDATA || '', 'Opera Software', 'Opera GX Stable', 'opera.exe')
    ]}
  ];
}

function listDownloadedFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => !name.endsWith('.part') && !name.endsWith('.ytdl'))
    .map((name) => path.join(dir, name))
    .filter((filePath) => fs.statSync(filePath).isFile() && MEDIA_EXTS.has(path.extname(filePath).toLowerCase()));
}

function readDownloadInfo(dir) {
  if (!fs.existsSync(dir)) return null;
  const infoFile = fs.readdirSync(dir)
    .filter((name) => /\.info\.json$/i.test(name))
    .sort()[0];
  if (!infoFile) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, infoFile), 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    return null;
  }
}

function listValue(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function getInfoThumbnail(info) {
  if (!info) return '';
  if (info.thumbnail) return String(info.thumbnail);
  if (Array.isArray(info.thumbnails)) {
    const usable = info.thumbnails
      .map((item) => item && item.url)
      .filter(Boolean);
    return String(usable[usable.length - 1] || '');
  }
  return '';
}

function getInfoMediaUrl(info) {
  if (!info) return '';
  if (info.url) return String(info.url);
  if (Array.isArray(info.requested_downloads) && info.requested_downloads.length > 0) {
    const item = info.requested_downloads[0] || {};
    if (item.url) return String(item.url);
    if (item.fragment_base_url) return String(item.fragment_base_url);
  }
  if (Array.isArray(info.formats) && info.formats.length > 0) {
    const format = info.formats.find((item) => item && item.url) || {};
    if (format.url) return String(format.url);
  }
  return '';
}

function getUrlHost(value) {
  try {
    return new URL(value).hostname.replace(/^www\./, '').toLowerCase();
  } catch (_) {
    return '';
  }
}

function textIncludes(value, expected) {
  return String(value || '').toLowerCase().includes(String(expected || '').toLowerCase());
}

function resultErrorText(result) {
  const parts = [
    result && result.stderrTail,
    result && result.validation && result.validation.reason,
    result && result.fallback && result.fallback.reason,
    result && result.originalAttempt && result.originalAttempt.stderrTail,
    result && result.originalAttempt && result.originalAttempt.fallback && result.originalAttempt.fallback.reason
  ];
  return parts.filter(Boolean).join('\n');
}

function createDownloadTiming(startedAt) {
  const timing = {
    startedAtIso: new Date(startedAt).toISOString(),
    firstOutputMs: null,
    firstDownloadLineMs: null,
    firstProgressMs: null,
    progressEvents: 0,
    lastProgressLine: null
  };

  function markOutput(text) {
    const now = Date.now();
    if (timing.firstOutputMs == null && String(text || '').trim()) {
      timing.firstOutputMs = now - startedAt;
    }
    String(text || '').split(/\r?\n/).forEach((line) => {
      if (!line.includes('[download]')) return;
      if (timing.firstDownloadLineMs == null) timing.firstDownloadLineMs = now - startedAt;
      if (/\b\d+(?:\.\d+)?%/.test(line)) {
        timing.progressEvents += 1;
        timing.lastProgressLine = line.trim().replace(/\s+/g, ' ').slice(0, 240);
        if (timing.firstProgressMs == null) timing.firstProgressMs = now - startedAt;
      }
    });
  }

  return { timing, markOutput };
}

async function runExtractedFallbackDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, options, originalResult, method, extracted, startedAt) {
  const extraArgs = Array.isArray(fixture.extraArgs) ? fixture.extraArgs.map(String) : [];
  if (extracted.isHls && !extraArgs.includes('--downloader-args')) {
    extraArgs.push(
      '--downloader-args',
      'ffmpeg_i1:-allowed_extensions ALL -allowed_segment_extensions ALL -extension_picky 0'
    );
  }
  const fallbackFixture = Object.assign({}, fixture, {
    id: fixture.id + '-' + method,
    url: extracted.videoUrl,
    referer: extracted.referer || fixture.url,
    headlessFallback: false,
    pageScrapeFallback: false,
    xMediaFallback: false,
    extraArgs,
    titleRequired: false,
    thumbnailRequired: false
  });
  const fallbackResult = await runDownload(ytdlp, denoPath, hasDeno, fallbackFixture, cookieConfig, options);
  fallbackResult.fallback = {
    method,
    ok: fallbackResult.code === 0 && fallbackResult.validation && fallbackResult.validation.valid,
    ms: Date.now() - startedAt,
    sourceUrl: fixture.url,
    extractedTitle: extracted.title || null,
    extractedThumbnail: extracted.thumbnail || null
  };
  fallbackResult.title = extracted.title || fallbackResult.title;
  fallbackResult.cleanTitle = engine.selectBestVideoTitle(extracted, fallbackResult.cleanTitle || fallbackResult.title);
  fallbackResult.thumbnail = extracted.thumbnail || fallbackResult.thumbnail;
  fallbackResult.webpageUrl = fixture.url;
  fallbackResult.originalAttempt = {
    code: originalResult.code,
    ms: originalResult.ms,
    stderrTail: originalResult.stderrTail,
    validation: originalResult.validation,
    fallback: originalResult.fallback || null
  };
  return fallbackResult;
}

async function runPageScrapeFallbackDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, options, originalResult) {
  const startedAt = Date.now();
  const pageUrls = engine.getPageFallbackUrls ? engine.getPageFallbackUrls(fixture.url) : [fixture.url];
  let lastReason = 'no media URL found';
  for (const pageUrl of pageUrls) {
    let html = null;
    try {
      html = await engine.fetchPageHtml(pageUrl);
    } catch (err) {
      lastReason = err.message;
      continue;
    }
    const extracted = engine.extractVideoFromPage(html);
    if (!extracted || !extracted.videoUrl) {
      const accessBlock = engine.detectPageAccessBlock ? engine.detectPageAccessBlock(html, pageUrl) : null;
      if (accessBlock && accessBlock.message) lastReason = accessBlock.message;
      continue;
    }
    if (!extracted.referer) extracted.referer = pageUrl;
    return runExtractedFallbackDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, options, originalResult, 'page-scrape', extracted, startedAt);
  }
  originalResult.fallback = { method: 'page-scrape', ok: false, ms: Date.now() - startedAt, reason: lastReason };
  return originalResult;
}

async function runHeadlessFallbackDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, options, originalResult) {
  const browser = headless.findBrowserForHeadless();
  if (!browser) {
    originalResult.fallback = { method: 'headless', ok: false, reason: 'no Chromium browser found' };
    return originalResult;
  }
  const startedAt = Date.now();
  const pageUrls = engine.getPageFallbackUrls ? engine.getPageFallbackUrls(fixture.url) : [fixture.url];
  for (const pageUrl of pageUrls) {
    const extracted = await headless.extractVideoHeadless(
      pageUrl,
      browser,
      Number(fixture.headlessTimeoutMs || 45000),
      null,
      null,
      null
    );
    if (extracted && extracted.videoUrl) {
      if (!extracted.referer) extracted.referer = pageUrl;
      return runExtractedFallbackDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, options, originalResult, 'headless', extracted, startedAt);
    }
  }
  const previousReason = originalResult.fallback && originalResult.fallback.reason;
  originalResult.fallback = {
    method: 'headless',
    ok: false,
    ms: Date.now() - startedAt,
    reason: previousReason ? previousReason + '; no media URL found' : 'no media URL found'
  };
  return originalResult;
}

async function runXMediaFallbackDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, options, originalResult) {
  const startedAt = Date.now();
  const post = await xMediaResolver.resolveXPost(fixture.url, {
    includeThirdParty: true,
    timeoutMs: Number(fixture.xMediaFallbackTimeoutMs || 20000),
    userAgent: state.USER_AGENT
  });
  const video = post && post.videos && post.videos[0];
  if (!video) {
    originalResult.fallback = {
      method: 'x-media-fallback',
      ok: false,
      ms: Date.now() - startedAt,
      reason: post && post.errors && post.errors.length ? post.errors.join('; ') : 'no trusted X video URL found'
    };
    return originalResult;
  }
  return runExtractedFallbackDownload(
    ytdlp,
    denoPath,
    hasDeno,
    fixture,
    cookieConfig,
    options,
    originalResult,
    'x-media-fallback',
    {
      videoUrl: video.url,
      isHls: /\.m3u8(?:$|[?#])/i.test(video.url),
      title: post.content || '',
      thumbnail: video.thumbnailUrl || post.thumbnail || '',
      uploader: post.displayName || '',
      uploaderId: post.account || '',
      extractorKey: 'Twitter',
      webpageUrl: fixture.url,
      referer: fixture.url
    },
    startedAt
  );
}

async function runDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, options) {
  const keepFiles = !!(options && options.keepFiles);
  const tmpDir = keepFiles
    ? path.join(options.runRoot, safePathSegment(fixture.id))
    : fs.mkdtempSync(path.join(os.tmpdir(), 'video-downloader-canary-'));
  fs.mkdirSync(tmpDir, { recursive: true });
  const outputTemplate = path.join(tmpDir, '%(extractor)s-%(id)s.%(ext)s');
  const startedAt = Date.now();
  const tracker = createDownloadTiming(startedAt);
  try {
    const args = [
      '--no-playlist',
      '--playlist-items', '1',
      '--newline',
      '--progress',
      '--encoding', 'utf-8',
      '--no-colors',
      '--write-info-json',
      '--user-agent', state.USER_AGENT,
      '--extractor-args', 'generic:impersonate',
      '-f', String(fixture.downloadFormat || 'worst[height<=480]/worst'),
      '-o', outputTemplate
    ];
    if (fixture.maxFileSize !== false && !fixture.downloadSections) {
      args.push('--max-filesize', String(fixture.maxFileSize || '75M'));
    }
    if (fixture.downloadSections) {
      args.push('--download-sections', String(fixture.downloadSections));
      if (fixture.forceKeyframesAtCuts !== false) args.push('--force-keyframes-at-cuts');
    }
    if (Array.isArray(fixture.extraArgs)) args.push.apply(args, fixture.extraArgs.map(String));
    if (fixtureNeedsDeno(fixture) && hasDeno) {
      args.push('--js-runtimes', denoPath === 'deno' ? 'deno' : 'deno:' + denoPath);
    }
    if (!fixture.skipCookies) addCookieArgs(args, fixture, cookieConfig);
    if (fixture.referer) args.push('--referer', fixture.referer);
    if (fixture.proxy || process.env.YTDLP_PROXY) args.push('--proxy', fixture.proxy || process.env.YTDLP_PROXY);
    args.push(fixture.url);

    const result = await runCommand(ytdlp, args, {
      cwd: ROOT,
      timeoutMs: Number(fixture.downloadTimeoutMs || 120000),
      onOutput: tracker.markOutput
    });
    const ms = Date.now() - startedAt;
    const files = listDownloadedFiles(tmpDir);
    const filePath = files[0] || null;
    const info = readDownloadInfo(tmpDir) || {};
    const bytes = filePath ? fs.statSync(filePath).size : 0;
    const validation = filePath ? engine.validateDownloadedFile(filePath) : { valid: false, reason: 'no downloaded file' };
    const sourceTitle = info.title || '';
    const cleanTitle = engine.selectBestVideoTitle(info, sourceTitle || (filePath ? path.basename(filePath, path.extname(filePath)) : ''));
    const thumbnail = getInfoThumbnail(info);
    const mediaUrl = getInfoMediaUrl(info);
    const completedAt = Date.now();
    const timing = Object.assign({}, tracker.timing, {
      completedAtIso: new Date(completedAt).toISOString(),
      totalMs: ms,
      preDownloadMs: tracker.timing.firstProgressMs != null
        ? tracker.timing.firstProgressMs
        : tracker.timing.firstDownloadLineMs
    });
    const code = result.code !== 0 && validation.valid && bytes > 0 ? 0 : result.code;
    const resultObject = {
      code,
      originalCode: result.code,
      nonzeroWithValidFile: result.code !== 0 && code === 0,
      ms,
      timing,
      bytes,
      bytesPerSecond: ms > 0 ? Math.round(bytes / (ms / 1000)) : 0,
      fileName: filePath ? path.basename(filePath) : null,
      filePath,
      outputDir: tmpDir,
      title: sourceTitle || null,
      cleanTitle: cleanTitle || null,
      thumbnail: thumbnail || null,
      mediaUrl: mediaUrl || null,
      mediaHost: getUrlHost(mediaUrl) || null,
      extractor: info.extractor || null,
      webpageUrl: info.webpage_url || fixture.url,
      validation,
      stderrTail: result.stderr.trim().split(/\r?\n/).slice(-8).join('\n')
    };
    if (fixture.xPhotoFallback && code !== 0 && /no video could be found/i.test(result.stderr)) {
      const cookieArgs = [];
      if (!fixture.skipCookies) addCookieArgs(cookieArgs, fixture, cookieConfig);
      const post = await xMediaResolver.resolveAuthenticatedXPhotos(fixture.url, {
        ytDlpPath: ytdlp,
        cookieArgs,
        userAgent: state.USER_AGENT,
        proxyUrl: fixture.proxy || process.env.YTDLP_PROXY
      });
      const image = post.images[0];
      if (image) {
        const imagePath = path.join(tmpDir, 'x-photo' + engine.getDirectImageExtension(image.url));
        const imageUrl = await engine.downloadImageFile(image.url, imagePath);
        const bytes = fs.statSync(imagePath).size;
        const ms = Date.now() - startedAt;
        const title = engine.formatXImageName(post) || path.parse(new URL(imageUrl).pathname).name;
        return {
          ...resultObject,
          code: 0,
          ms,
          bytes,
          bytesPerSecond: Math.round(bytes * 1000 / ms),
          fileName: path.basename(imagePath),
          filePath: imagePath,
          title,
          cleanTitle: title,
          mediaUrl: imageUrl,
          mediaHost: getUrlHost(imageUrl),
          thumbnail: imageUrl,
          validation: { valid: true },
          fallback: { method: 'x-photo-fallback', ok: true }
        };
      }
    }
    let fallbackResult = resultObject;
    if (fixture.pageScrapeFallback && (fallbackResult.code !== 0 || !fallbackResult.validation.valid)) {
      fallbackResult = await runPageScrapeFallbackDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, options, fallbackResult);
      if (fallbackResult.code === 0 && fallbackResult.validation.valid) return fallbackResult;
    }
    if (fixture.headlessFallback && (fallbackResult.code !== 0 || !fallbackResult.validation.valid)) {
      return runHeadlessFallbackDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, options, fallbackResult);
    }
    if (fixture.xMediaFallback && (fallbackResult.code !== 0 || !fallbackResult.validation.valid)) {
      return runXMediaFallbackDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, options, fallbackResult);
    }
    return fallbackResult;
  } finally {
    if (!keepFiles) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

async function importReportToEagle(reportPath, cli) {
  const args = [
    path.join(ROOT, 'scripts', 'eagle-import-download-canaries.js'),
    '--report', reportPath,
    '--timeout', String(cli['import-timeout'] || 120000)
  ];
  if (cli['import-open']) args.push('--open');
  if (cli['import-folder']) args.push('--folder', String(cli['import-folder']));
  if (cli['import-root']) args.push('--root', String(cli['import-root']));

  const result = await runCommand(process.execPath, args, { cwd: ROOT, timeoutMs: Number(cli['import-timeout'] || 120000) + 10000 });
  let parsed = null;
  try {
    parsed = result.stdout ? JSON.parse(result.stdout) : null;
  } catch (_) {}
  const importResult = parsed && parsed.result ? parsed.result : null;
  return {
    ok: result.code === 0,
    code: result.code,
    folder: importResult && importResult.folder ? importResult.folder : null,
    importedCount: importResult && Array.isArray(importResult.imported) ? importResult.imported.length : 0,
    imported: importResult && Array.isArray(importResult.imported) ? importResult.imported : [],
    stdoutTail: result.stdout.trim().split(/\r?\n/).slice(-30).join('\n'),
    stderrTail: result.stderr.trim().split(/\r?\n/).slice(-12).join('\n')
  };
}

(async () => {
  const cli = parseArgs(process.argv.slice(2));
  const fixtureLoad = loadCanaryFixtures(cli);
  const fixtures = fixtureLoad.fixtures.filter((fixture) => fixture.downloadCanary || cli['include-downloads']);
  const ytdlp = findYtDlp();
  const denoPath = findDeno();
  const hasDeno = await denoReady(denoPath);
  const cookieConfig = getSettingsCookieConfig(cli);
  state.settings = Object.assign({}, state.settings, {
    cookieMethod: cookieConfig.cookieBrowser ? 'browser' : cookieConfig.cookiesFile ? 'file' : 'none',
    cookieBrowser: cookieConfig.cookieBrowser ? String(cookieConfig.cookieBrowser).split(':')[0] : '',
    cookiesPath: cookieConfig.cookiesFile || ''
  });
  headless.init({
    killProcess(proc) { try { proc.kill(); } catch (_) {} },
    getBrowserDefinitions
  });
  const keepFiles = !!cli['keep-files'];
  const keepRunRoot = keepFiles ? resolveKeepRunRoot(cli) : null;
  if (keepRunRoot) fs.mkdirSync(keepRunRoot, { recursive: true });
  const runner = createRunner();
  const report = {
    ytdlp,
    denoPath,
    denoReady: hasDeno,
    cookieSource: cookieConfig.source || (process.env.YTDLP_COOKIE_BROWSER ? 'env-browser' : process.env.YTDLP_COOKIES_FILE ? 'env-file' : null),
    keepFiles,
    outputDir: keepRunRoot,
    files: fixtureLoad.files,
    skipped: fixtureLoad.skipped,
    fixtures: []
  };

  fixtures.forEach((fixture) => {
    runner.test('download canary: ' + fixture.id, async () => {
      if (cli['strict-js-runtime'] && fixtureNeedsDeno(fixture)) {
        assert(hasDeno, 'strict JS runtime requested but Deno was not available');
      }
      const result = await runDownload(ytdlp, denoPath, hasDeno, fixture, cookieConfig, { keepFiles, runRoot: keepRunRoot });
      report.fixtures.push({ id: fixture.id, site: fixture.site, group: fixture.group, url: fixture.url, result });
      if (fixture.expectFailure || fixture.expectDownloadFailure || fixture.knownBlockedDownload) {
        const failed = result.code !== 0 || !result.validation || !result.validation.valid;
        if (!failed && !fixture.allowSuccessWithAuth) {
          assert(false, 'expected failure but download succeeded');
        }
        if (failed && fixture.errorContains) {
          const errorText = resultErrorText(result);
          assert(textIncludes(errorText, fixture.errorContains), 'expected error containing "' + fixture.errorContains + '": ' + errorText);
        }
        if (failed) return;
      }
      assert(result.code === 0, 'yt-dlp download failed: ' + (result.stderrTail || 'exit ' + result.code));
      assert(result.validation.valid, 'download validation failed: ' + JSON.stringify(result.validation));
      if (fixture.titleRequired !== false) {
        assert(result.cleanTitle && !engine.isGenericVideoTitle(result.cleanTitle), 'clean title missing or generic: ' + result.cleanTitle);
      }
      if (fixture.titleContains) {
        assert(
          textIncludes(result.title, fixture.titleContains) || textIncludes(result.cleanTitle, fixture.titleContains),
          'title did not include "' + fixture.titleContains + '": raw=' + result.title + ', clean=' + result.cleanTitle
        );
      }
      if (fixture.previewTitleContainsCaseInsensitive) {
        assert(
          textIncludes(result.cleanTitle, fixture.previewTitleContainsCaseInsensitive),
          'clean title did not include "' + fixture.previewTitleContainsCaseInsensitive + '": ' + result.cleanTitle
        );
      }
      if (fixture.thumbnailRequired !== false && fixture.probeThumbnail !== false) {
        assert(result.thumbnail, 'thumbnail missing from download metadata');
      }
      if (fixture.thumbnailContains) {
        assert(textIncludes(result.thumbnail, fixture.thumbnailContains), 'thumbnail did not include "' + fixture.thumbnailContains + '": ' + result.thumbnail);
      }
      listValue(fixture.mediaUrlContains).forEach((expected) => {
        assert(textIncludes(result.mediaUrl, expected), 'media URL did not include "' + expected + '": ' + result.mediaUrl);
      });
      listValue(fixture.mediaUrlNotContains).forEach((blocked) => {
        assert(!textIncludes(result.mediaUrl, blocked), 'media URL included blocked text "' + blocked + '": ' + result.mediaUrl);
      });
      listValue(fixture.mediaHostContains).forEach((expected) => {
        assert(textIncludes(result.mediaHost, expected), 'media host did not include "' + expected + '": ' + result.mediaHost);
      });
      listValue(fixture.mediaHostNotContains).forEach((blocked) => {
        assert(!textIncludes(result.mediaHost, blocked), 'media host included blocked text "' + blocked + '": ' + result.mediaHost);
      });
      if (fixture.extractorContains) {
        assert(textIncludes(result.extractor, fixture.extractorContains), 'extractor did not include "' + fixture.extractorContains + '": ' + result.extractor);
      }
      if (fixture.maxFirstProgressMs) {
        assert(
          result.timing && result.timing.firstProgressMs != null && result.timing.firstProgressMs <= Number(fixture.maxFirstProgressMs),
          'first progress took ' + (result.timing && result.timing.firstProgressMs) + 'ms, budget is ' + fixture.maxFirstProgressMs + 'ms'
        );
      }
      if (fixture.minDownloadBytes) assert(result.bytes >= Number(fixture.minDownloadBytes), 'download too small: ' + result.bytes);
      if (fixture.maxDownloadMs) assert(result.ms <= Number(fixture.maxDownloadMs), 'download took ' + result.ms + 'ms, budget is ' + fixture.maxDownloadMs + 'ms');
      if (fixture.minBytesPerSecond) assert(result.bytesPerSecond >= Number(fixture.minBytesPerSecond), 'download speed too low: ' + result.bytesPerSecond + ' B/s');
    });
  });

  const reportPath = path.join(ROOT, '.test-output', 'download-canary-report.json');
  const summary = await runner.run();
  report.summary = summary;
  writeJson(reportPath, report);
  if (keepRunRoot) {
    writeJson(path.join(keepRunRoot, 'download-canary-report.json'), report);
  }

  if (cli['import-to-eagle']) {
    if (!keepFiles) {
      report.import = { ok: false, skipped: true, reason: '--import-to-eagle requires --keep-files' };
      process.exitCode = 1;
    } else {
      console.log('\nImporting successful canary downloads into Eagle test folder...');
      report.import = await importReportToEagle(reportPath, cli);
      console.log((report.import.ok ? 'ok   ' : 'fail ') + 'eagle import downloads');
      if (!report.import.ok) {
        if (report.import.stderrTail) console.error(report.import.stderrTail);
        process.exitCode = 1;
      }
    }
    writeJson(reportPath, report);
    if (keepRunRoot) {
      writeJson(path.join(keepRunRoot, 'download-canary-report.json'), report);
    }
  }
})();
