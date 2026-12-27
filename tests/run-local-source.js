#!/usr/bin/env node
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { assert, equal, includes, ensureDir, createRunner, writeJson } = require('./helpers/test-runner');
const { startFakeVideoServer } = require('./local/fake-video-server');

const ROOT = path.resolve(__dirname, '..');
const engine = require(path.join(ROOT, 'modules', 'download-engine'));
const state = require(path.join(ROOT, 'modules', 'state'));

state.settings = {
  cookieMethod: 'none',
  cookiesPath: '',
  customCookieSites: [],
  proxyUrl: '',
  autoTag: true
};

function download(url, destPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error('HTTP ' + res.statusCode));
        return;
      }
      const file = fs.createWriteStream(destPath);
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve(destPath)));
      file.on('error', reject);
    });
    req.setTimeout(timeoutMs || 10000, () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
  });
}

(async () => {
  const server = await startFakeVideoServer();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'video-downloader-local-tests-'));
  const runner = createRunner();
  const report = { baseUrl: server.baseUrl, cases: [] };

  runner.test('fake source serves a valid video fixture', async () => {
    const target = path.join(tmpRoot, 'video.mp4');
    await download(server.baseUrl + '/ok/video.mp4', target);
    const result = engine.validateDownloadedFile(target);
    report.cases.push({ id: 'valid-video', ok: result.valid, reason: result.reason || null });
    assert(result.valid, 'expected fake video to pass validation: ' + JSON.stringify(result));
  });

  runner.test('fake source catches html saved as mp4', async () => {
    const target = path.join(tmpRoot, 'html-video.mp4');
    await download(server.baseUrl + '/bad/html-video.mp4', target);
    const result = engine.validateDownloadedFile(target);
    report.cases.push({ id: 'html-as-video', ok: !result.valid, reason: result.reason || null });
    equal(result.valid, false);
    includes(result.reason, 'HTML error page');
  });

  runner.test('fake source catches json saved as mp4', async () => {
    const target = path.join(tmpRoot, 'json-video.mp4');
    await download(server.baseUrl + '/bad/json-video.mp4', target);
    const result = engine.validateDownloadedFile(target);
    report.cases.push({ id: 'json-as-video', ok: !result.valid, reason: result.reason || null });
    equal(result.valid, false);
    includes(result.reason, 'JSON error response');
  });

  runner.test('fake source exposes deterministic 403 failure', async () => {
    let message = '';
    try {
      await download(server.baseUrl + '/error/403', path.join(tmpRoot, '403.mp4'));
    } catch (error) {
      message = error.message;
    }
    report.cases.push({ id: '403', ok: message === 'HTTP 403', message });
    equal(message, 'HTTP 403');
  });

  runner.test('engine can fetch fake OG metadata page', async () => {
    const html = await engine.fetchPageHtml(server.baseUrl + '/page/og-video');
    const meta = engine.extractPageMetadata(html);
    report.cases.push({ id: 'og-page', ok: Array.isArray(meta.keywords) && meta.keywords.includes('fixture'), meta });
    assert(Array.isArray(meta.keywords), 'expected keyword metadata array');
    assert(meta.keywords.includes('fixture'), 'expected fixture keyword from fake page');
  });

  runner.test('image and video imports preserve periods in names and remove one URL extension', async () => {
    const previousEagle = global.eagle;
    let importedName;
    let importedExtension;
    global.eagle = {
      app: { getPath: async () => tmpRoot },
      item: {
        addFromPath: async (filePath, options) => {
          importedExtension = path.extname(filePath);
          importedName = options.name;
          return 'media-id';
        },
        getById: async () => ({ name: importedName })
      }
    };
    engine.init({ updateQueueUI() {}, updateProgressOnly() {} });

    try {
      const imageTitle = 'X post. Part 2. Final_202612271200';
      const videoTitle = 'Video v1.2. Final cut';
      for (const [urlPath, name, expected, extension] of [
        ['/ok/thumb.v1.jpg', imageTitle, imageTitle, '.jpg'],
        ['/ok/thumb.v1.jpg', 'Fetching...', 'thumb.v1', '.jpg'],
        ['/ok/video.v1.mp4.mp4', videoTitle, videoTitle, '.mp4'],
        ['/ok/video.v1.mp4.mp4', 'Fetching...', 'video.v1.mp4', '.mp4']
      ]) {
        const item = { id: 'media', url: server.baseUrl + urlPath, name, tempFiles: [] };
        await engine.downloadVideo(item);
        equal(item.eagleItemId, 'media-id');
        equal(item.displayName, expected);
        equal(importedName, expected);
        equal(importedExtension, extension);
      }
    } finally {
      global.eagle = previousEagle;
    }
  });

  try {
    const summary = await runner.run();
    report.summary = summary;
    writeJson(path.join(ROOT, '.test-output', 'local-source-report.json'), report);
  } finally {
    await server.close();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }
})();
