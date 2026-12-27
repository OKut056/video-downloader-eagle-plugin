#!/usr/bin/env node
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');

const { assert, equal, includes, ensureDir, createRunner } = require('./helpers/test-runner');

const ROOT = path.resolve(__dirname, '..');
const aiSort = require(path.join(ROOT, 'modules', 'ai-sort'));
const engine = require(path.join(ROOT, 'modules', 'download-engine'));
const contentFilter = require(path.join(ROOT, 'modules', 'content-filter'));
const downloadTemp = require(path.join(ROOT, 'modules', 'download-temp'));
const cookieSourceResolver = require(path.join(ROOT, 'modules', 'cookie-source-resolver'));
const headlessExtractor = require(path.join(ROOT, 'modules', 'headless-extractor'));
const historyDedupe = require(path.join(ROOT, 'modules', 'history-dedupe'));
const historyThumbnails = require(path.join(ROOT, 'modules', 'history-thumbnails'));
const libraryIndex = require(path.join(ROOT, 'modules', 'library-index'));
const networkDiagnostics = require(path.join(ROOT, 'modules', 'network-diagnostics'));
const persistence = require(path.join(ROOT, 'modules', 'persistence'));
const processRegistry = require(path.join(ROOT, 'modules', 'process-registry'));
const secureStore = require(path.join(ROOT, 'modules', 'secure-store'));
const sessionStore = require(path.join(ROOT, 'modules', 'session-store'));
const siteProfiles = require(path.join(ROOT, 'modules', 'site-profiles'));
const siteResolver = require(path.join(ROOT, 'modules', 'site-resolver'));
const smartSort = require(path.join(ROOT, 'modules', 'smart-sort'));
const smartSortView = require(path.join(ROOT, 'modules', 'smart-sort-view-model'));
const state = require(path.join(ROOT, 'modules', 'state'));
const xMediaResolver = require(path.join(ROOT, 'modules', 'x-media-resolver'));

state.settings = {
  cookieMethod: 'none',
  cookiesPath: '',
  customCookieSites: [],
  proxyUrl: '',
  autoTag: true
};

const tmpRoot = path.join(os.tmpdir(), 'video-downloader-unit-tests');
ensureDir(tmpRoot);

function writeFileWithHeader(fileName, header, size = Buffer.byteLength(header)) {
  const target = path.join(tmpRoot, fileName);
  const buf = Buffer.alloc(size, 0);
  Buffer.from(header).copy(buf, 0);
  fs.writeFileSync(target, buf);
  return target;
}

function writeBytes(fileName, bytes, size) {
  const target = path.join(tmpRoot, fileName);
  const buf = Buffer.alloc(size, 0);
  Buffer.from(bytes).copy(buf, 0);
  fs.writeFileSync(target, buf);
  return target;
}

const runner = createRunner();

runner.test('history thumbnails persist local cache paths across reload normalization', () => {
  const cacheDir = path.join(tmpRoot, 'thumb-cache');
  ensureDir(cacheDir);
  const source = writeBytes('source-thumb.jpg', [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10], 2048);
  const item = {
    id: 'hist-1',
    url: 'https://example.com/video/1',
    thumbnailPreview: source
  };

  const fields = historyThumbnails.buildHistoryThumbnailFields(item, cacheDir);
  assert(fields.thumbnailCachePath, 'expected local thumbnail to be copied into cache');
  assert(fields.thumbnailCachePath !== source, 'expected cache copy instead of temp source path');
  assert(fs.existsSync(fields.thumbnailCachePath), 'expected cached thumbnail file to exist');

  const historyItem = { thumbnailCachePath: fields.thumbnailCachePath, thumbnail: fields.thumbnail };
  const changed = historyThumbnails.normalizeHistoryItemThumbnail(historyItem, cacheDir);
  equal(changed, false, 'expected valid cache path to survive normalization unchanged');
  equal(historyThumbnails.resolveHistoryThumbnail(historyItem, cacheDir).localPath, fields.thumbnailCachePath);
});

runner.test('history thumbnails resolve Eagle sidecar thumbnail by current item file path', () => {
  const cacheDir = path.join(tmpRoot, 'eagle-thumb-cache');
  const itemDir = path.join(tmpRoot, 'ABC123.info');
  ensureDir(itemDir);
  const videoPath = path.join(itemDir, 'Moved Video.mp4');
  fs.writeFileSync(videoPath, Buffer.alloc(2048, 0));
  const sidecar = path.join(itemDir, 'Moved Video_thumbnail.png');
  fs.writeFileSync(sidecar, Buffer.alloc(2048, 1));

  const historyItem = { id: 'hist-2', eagleItemId: 'ABC123' };
  const cachePath = historyThumbnails.cacheEagleThumbnailForHistory(historyItem, {
    id: 'ABC123',
    filePath: videoPath,
    modificationTime: 123
  }, cacheDir);

  assert(cachePath, 'expected Eagle sidecar thumbnail to be cached');
  assert(fs.existsSync(cachePath), 'expected cached Eagle thumbnail to exist');
  equal(historyThumbnails.findEagleSidecarThumbnail(videoPath), sidecar);
});

runner.test('history URL normalization removes tracking without dropping video identity', () => {
  equal(
    historyDedupe.normalizeHistoryUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&si=abc'),
    'youtube:dQw4w9WgXcQ'
  );
  equal(
    historyDedupe.normalizeHistoryUrl('https://www.pornhub.com/view_video.php?utm_source=x&viewkey=abc&from=search#1'),
    'https://pornhub.com/view_video.php?viewkey=abc'
  );
  equal(
    historyDedupe.normalizeHistoryUrl('https://example.com/video?id=9&b=2&a=1&utm_campaign=x'),
    'https://example.com/video?a=1&b=2&id=9'
  );
});

runner.test('history dedupe keeps a successful record when a later retry fails', () => {
  const success = {
    id: 1,
    url: 'https://example.com/video/1?utm_source=old',
    name: 'Saved Video',
    failed: false,
    date: '2026-05-20T10:00:00.000Z',
    thumbnailCachePath: 'cache/thumbs/saved.jpg',
    eagleItemId: 'EAGLE1'
  };
  const failedRetry = {
    id: 2,
    url: 'https://www.example.com/video/1?from=history',
    name: 'Retry Failed',
    failed: true,
    date: '2026-05-21T10:00:00.000Z',
    error: 'HTTP Error 403'
  };

  const merged = historyDedupe.mergeHistoryItems(failedRetry, success);
  equal(merged.failed, false, 'successful history record should remain the visible result');
  equal(merged.name, 'Saved Video');
  equal(merged.thumbnailCachePath, 'cache/thumbs/saved.jpg');
  equal(merged.eagleItemId, 'EAGLE1');
  equal(merged.attemptCount, 2);
  equal(merged.duplicateCount, 1);
  equal(merged.failedAttemptCount, 1);
  equal(merged.lastError, 'HTTP Error 403');
  equal(merged.lastAttemptAt, '2026-05-21T10:00:00.000Z');
});

runner.test('history dedupe collapses redundant URL rows while preserving attempts', () => {
  const deduped = historyDedupe.dedupeHistoryItems([
    { id: 3, url: 'https://example.com/watch?id=2', name: 'Other', failed: false, date: '2026-05-22T00:00:00.000Z' },
    { id: 2, url: 'https://example.com/video/1?from=search', name: 'Retry', failed: true, date: '2026-05-21T00:00:00.000Z' },
    { id: 1, url: 'https://www.example.com/video/1?utm_medium=cpc', name: 'Original', failed: false, date: '2026-05-20T00:00:00.000Z' }
  ]);

  equal(deduped.removed, 1);
  equal(deduped.items.length, 2);
  const merged = deduped.items.find(item => historyDedupe.isSameHistoryUrl(item.url, 'https://example.com/video/1'));
  assert(merged, 'expected merged duplicate entry');
  equal(merged.failed, false);
  equal(merged.attemptCount, 2);
});

runner.test('validateDownloadedFile accepts mp4 ftyp signature', () => {
  const file = writeBytes('valid.mp4', [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 16000);
  const result = engine.validateDownloadedFile(file);
  assert(result.valid, 'expected mp4 fixture to be valid: ' + JSON.stringify(result));
});

runner.test('validateDownloadedFile rejects tiny files', () => {
  const file = writeBytes('tiny.mp4', [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 512);
  const result = engine.validateDownloadedFile(file);
  equal(result.valid, false, 'expected tiny file to be invalid');
  includes(result.reason, 'File too small');
});

runner.test('validateDownloadedFile rejects html saved as video', () => {
  const file = writeFileWithHeader('html.mp4', '<!doctype html><title>403</title>', 16000);
  const result = engine.validateDownloadedFile(file);
  equal(result.valid, false, 'expected html file to be invalid');
  includes(result.reason, 'HTML error page');
});

runner.test('validateDownloadedFile rejects json saved as video', () => {
  const file = writeFileWithHeader('json.mp4', '{"error":"forbidden"}', 16000);
  const result = engine.validateDownloadedFile(file);
  equal(result.valid, false, 'expected json file to be invalid');
  includes(result.reason, 'JSON error response');
});

runner.test('validateDownloadedFile rejects images saved as video', () => {
  const file = writeBytes('image.mp4', [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10], 16000);
  const result = engine.validateDownloadedFile(file);
  equal(result.valid, false, 'expected jpeg bytes to be invalid');
  includes(result.reason, 'JPEG image');
});

runner.test('prepareImportableVideoPath copies finalized mp4 part files for import', () => {
  const file = writeBytes('recoverable.mp4.part', [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 16000);
  const result = engine.prepareImportableVideoPath(file);
  const recovered = path.join(tmpRoot, 'recoverable.mp4');

  equal(result.videoPath, recovered);
  assert(fs.existsSync(recovered), 'expected recovered mp4 copy to exist');
  equal(fs.statSync(recovered).size, fs.statSync(file).size);
  assert(result.extraTempFiles.includes(file), 'expected original part file to be tracked for cleanup');
});

runner.test('findDownloadedFiles prefers finalized files over matching part files', () => {
  const hash = 'unitprefersfinal';
  const part = writeBytes(`eagle_ytdlp_${hash}.mp4.part`, [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 16000);
  const final = writeBytes(`eagle_ytdlp_${hash}.mp4`, [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 16000);
  const result = engine.findDownloadedFiles(tmpRoot, hash);

  equal(result.videoPath, final);
  assert(result.videoPath !== part, 'expected finalized file to win over .part file');
});

runner.test('download cleanup removes sidecars from only the finished attempt', () => {
  for (const prefix of ['eagle_ytdlp_', 'eagle_hls_']) {
    const files = [];
    const stem = downloadTemp.trackDownloadStem(tmpRoot, prefix, files);
    const nextFiles = [];
    const nextStem = downloadTemp.trackDownloadStem(tmpRoot, prefix, nextFiles);
    assert(stem !== nextStem, 'expected a new stem on retry');

    const part = writeFileWithHeader(`${stem}.mp4.part`, 'partial');
    const fragment = writeFileWithHeader(`${stem}.mp4.part-Frag1`, 'fragment');
    const stateFile = writeFileWithHeader(`${stem}.ytdl`, 'state');
    const thumb = writeFileWithHeader(`${stem}.webp`, 'thumbnail');
    const retry = writeFileWithHeader(`${nextStem}.mp4.part`, 'retry');
    const unrelated = writeFileWithHeader(`${stem}-other.mp4`, 'unrelated');

    equal(engine.findDownloadedFiles(tmpRoot, stem, '').videoPath, part);
    downloadTemp.cleanupTempFiles(files);
    downloadTemp.cleanupTempFiles(files);

    for (const file of [part, fragment, stateFile, thumb]) {
      assert(!fs.existsSync(file), 'expected attempt file to be removed: ' + file);
    }
    assert(fs.existsSync(retry), 'expected retry files to survive');
    assert(fs.existsSync(unrelated), 'expected similarly named files to survive');
    downloadTemp.cleanupTempFiles([...nextFiles, unrelated]);
  }
});

runner.test('startup cleanup removes old HLS partials and keeps recent or unrelated files', () => {
  const oldPartial = writeFileWithHeader('eagle_hls_abc123def456.mp4.part', 'partial');
  const recentFiles = [];
  const recentStem = downloadTemp.trackDownloadStem(tmpRoot, 'eagle_hls_', recentFiles);
  const recentPartial = writeFileWithHeader(`${recentStem}.mp4.part`, 'recent');
  const unrelated = writeFileWithHeader('eagle_hls_notes.txt', 'unrelated');
  const old = new Date(Date.now() - 2 * 3600000);
  fs.utimesSync(oldPartial, old, old);
  fs.utimesSync(unrelated, old, old);

  downloadTemp.cleanupOldTempFiles(tmpRoot);

  assert(!fs.existsSync(oldPartial), 'expected old HLS partial to be removed');
  assert(fs.existsSync(recentPartial), 'expected recent partial to survive');
  assert(fs.existsSync(unrelated), 'expected unrelated file to survive');
  downloadTemp.cleanupTempFiles([...recentFiles, unrelated]);
});

runner.test('cleanVideoTitle strips platform and quality junk from download titles', () => {
  equal(
    engine.cleanVideoTitle('Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)'),
    'Rick Astley - Never Gonna Give You Up'
  );
  equal(
    engine.cleanVideoTitle('Real College Sex Party - FreePublicPorn.com (1)'),
    'Real College Sex Party'
  );
  equal(
    engine.cleanVideoTitle('Streamable-moo.mp4'),
    'Streamable-moo'
  );
  equal(
    engine.cleanVideoTitle('Tag 1 Friend reverse this Video and look what happens \u{1F929}\u{1F631} @skyandtami ...'),
    'Tag 1 Friend reverse this Video and look what happens'
  );
});

runner.test('selectBestVideoTitle replaces generic Instagram titles with caption titles', () => {
  equal(
    engine.selectBestVideoTitle({
      title: 'Video by instagram',
      fulltitle: 'Video by instagram',
      description: '"Gingerton"\n\n@august_thegingercat loves dressing up.\n\n#WeeklyFluff\n\nReel by @august_thegingercat',
      uploader: 'Instagram',
      id: 'Chunk8-jurw',
      display_id: 'Chunk8-jurw'
    }),
    'Gingerton'
  );
  equal(engine.isGenericVideoTitle('Video by instagram'), true);
});

runner.test('selectBestVideoTitle prefers existing clean title over generic raw metadata', () => {
  equal(
    engine.selectBestVideoTitle({ title: 'Video by instagram', cleanTitle: 'Gingerton' }, 'Video by instagram'),
    'Gingerton'
  );
});

runner.test('direct image detection supports X CDN format query URLs', () => {
  equal(engine.isDirectImageUrl('https://pbs.twimg.com/media/HPXqtF3akAAwBgZ?format=jpg&name=large'), true);
  equal(engine.isDirectImageUrl('https://cdn.example.test/images/photo.webp'), true);
  equal(engine.isDirectImageUrl('https://x.com/waiduidui/status/2086832072212279682?s=20'), false);
});

runner.test('X post syndication URL preserves full tweet IDs and includes a token', () => {
  const url = engine.getXPostSyndicationUrl('https://x.com/waiduidui/status/2086832072212279682?s=20');
  includes(url, 'id=2086832072212279682');
  includes(url, 'lang=en');
  includes(url, 'token=');
});

runner.test('X fallback API URLs share only the public post ID', () => {
  const urls = xMediaResolver.getXFallbackApiUrls('https://x.com/private_handle/status/2086832072212279682?s=20');
  equal(urls.length, 2);
  equal(urls.every(url => url.includes('/i/status/2086832072212279682')), true);
  equal(urls.every(url => !url.includes('private_handle')), true);
});

runner.test('X fallback metadata accepts only official X media CDNs', () => {
  const post = xMediaResolver.normalizeFallbackApiResponse({
    code: 200,
    tweet: {
      text: 'Test post',
      created_at: '2026-08-31T10:00:00Z',
      author: { name: 'Tester', screen_name: 'tester' },
      media: {
        all: [
          { type: 'video', url: 'https://video.twimg.com/ext_tw_video/123/pu/vid/720x720/test.mp4', thumbnail_url: 'https://pbs.twimg.com/ext_tw_video_thumb/123/test.jpg' },
          { type: 'photo', url: 'https://pbs.twimg.com/media/test.jpg' },
          { type: 'video', url: 'https://attacker.example/video.mp4' }
        ]
      }
    }
  }, 'api.fxtwitter.com');
  equal(post.videos.length, 1);
  equal(post.images.length, 1);
  equal(new URL(post.videos[0].url).hostname, 'video.twimg.com');
  equal(new URL(post.images[0].url).hostname, 'pbs.twimg.com');
  equal(new URL(post.images[0].url).searchParams.get('name'), 'orig');
});

runner.test('X fallback metadata supports vxTwitter response fields', () => {
  const post = xMediaResolver.normalizeFallbackApiResponse({
    text: 'Test vx post',
    date: 'Sun Aug 31 10:00:00 +0000 2026',
    user_name: 'Tester',
    user_screen_name: 'tester',
    media_extended: [{
      type: 'video',
      url: 'https://video.twimg.com/amplify_video/123/vid/avc1/720x720/test.mp4',
      thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/123/img/test.jpg',
      duration_millis: 5000,
      size: { width: 720, height: 720 }
    }]
  }, 'api.vxtwitter.com');
  equal(post.videos.length, 1);
  equal(post.videos[0].duration, 5000);
  equal(post.videos[0].width, 720);
  equal(post.account, 'tester');
});

runner.test('X media trust checks reject lookalike and non-HTTPS hosts', () => {
  equal(xMediaResolver.isTrustedXVideoUrl('https://video.twimg.com/ext_tw_video/1/test.mp4'), true);
  equal(xMediaResolver.isTrustedXVideoUrl('https://video.twimg.com.attacker.example/test.mp4'), false);
  equal(xMediaResolver.isTrustedXVideoUrl('http://video.twimg.com/ext_tw_video/1/test.mp4'), false);
  equal(xMediaResolver.isTrustedXImageUrl('https://pbs.twimg.com/media/test?format=jpg&name=large'), true);
  equal(xMediaResolver.isTrustedXImageUrl('https://pbs.twimg.com.attacker.example/media/test.jpg'), false);
});

runner.test('X authenticated photo lookup only accepts photos attached to the requested post', () => {
  const url = 'https://x.com/account/status/123';
  const image = 'https://pbs.twimg.com/media/example.jpg';
  const response = (id, type) => Buffer.from(JSON.stringify({
    data: { tweetResult: { result: { tweet: {
      rest_id: id,
      legacy: { extended_entities: { media: [{ type, media_url_https: image }] } }
    } } } }
  })).toString('base64');
  equal(xMediaResolver.parseXPhotoResponse(response('123', 'photo'), url).images[0].url, image + '?name=orig&format=jpg');
  equal(xMediaResolver.parseXPhotoResponse(response('456', 'photo'), url).images.length, 0);
  equal(xMediaResolver.parseXPhotoResponse(response('123', 'video'), url).images.length, 0);
  const error = engine.analyzeError(new Error('Twitter: no video found in this tweet (may be age-restricted — enable cookies)'), url);
  equal(error.message, 'No video found in post');
  equal(error.cookieDomain, undefined);
  equal(engine.analyzeError(new Error('You are not authorized to view this protected tweet'), url).message, 'Authentication required');
});

runner.test('formatXImageName uses author, account, post content, and local post time', () => {
  const timestamp = new Date(2026, 7, 9, 11, 5).toISOString();
  equal(
    engine.formatXImageName({
      displayName: '歪', account: 'waiduidui', content: '咦 https://t.co/DucxrA1KWg', createdAt: timestamp
    }),
    'x_歪_(@waiduidui)_咦_202608091105'
  );
});

runner.test('X post image URLs request the original image size', () => {
  equal(
    engine.getOriginalXImageUrl('https://pbs.twimg.com/media/HPXqtF3akAAwBgZ.jpg'),
    'https://pbs.twimg.com/media/HPXqtF3akAAwBgZ.jpg?name=orig&format=jpg'
  );
});

runner.test('X photo download tries the same image at large size after both original URLs return 500', async () => {
  const originalGet = https.get;
  const requests = [];
  const base = 'https://pbs.twimg.com/media/example';
  const downloadUrl = base + '.jpg?name=orig&format=jpg';
  const largeUrl = base + '?format=jpg&name=large';
  const filePath = path.join(tmpRoot, 'x-photo-retry.jpg');
  const image = Buffer.alloc(256);
  image.set([0xFF, 0xD8, 0xFF]);

  https.get = (options, callback) => {
    const url = 'https://' + options.hostname + options.path;
    requests.push(url);
    const response = Readable.from(url === largeUrl ? [image] : []);
    response.statusCode = url === largeUrl ? 200 : 500;
    response.headers = {};
    process.nextTick(() => callback(response));
    return new EventEmitter();
  };

  try {
    equal(await engine.downloadImageFile(downloadUrl, filePath), largeUrl);
    equal(requests.join('\n'), [downloadUrl, base + '?format=jpg&name=orig', largeUrl].join('\n'));
    assert(fs.readFileSync(filePath).equals(image), 'expected the downloaded image bytes');
  } finally {
    https.get = originalGet;
    fs.rmSync(filePath, { force: true });
  }
});

runner.test('formatAutoVideoName includes X display name and handle', () => {
  equal(
    engine.formatAutoVideoName({
      title: 'Another Howl in real life 🐺 #ZenlessZoneZero',
      uploader: 'ZenlessWorld',
      uploader_id: 'ZenlessWorld',
      extractor_key: 'Twitter'
    }),
    'x_ZenlessWorld_(@ZenlessWorld) - Another Howl in real life #ZenlessZoneZero'
  );
});

runner.test('createDownloadContext initializes retry flags', () => {
  const context = engine.createDownloadContext();
  equal(context.attempts, 0);
  equal(context.triedGeneric, false);
  equal(context.triedHeadless, false);
  assert(Array.isArray(context.triedUrls), 'expected triedUrls to be an array');
});

runner.test('pre-import metadata waits for smart sort before Eagle import selection', async () => {
  const previousSettings = state.settings;
  let calls = 0;
  try {
    state.settings = Object.assign({}, state.settings, {
      smartSort: true,
      aiAutoTags: false,
      aiTitleCleanup: false,
      aiAnnotation: false,
      aiSmartRename: false
    });
    engine.init({
      async onMetadataReady(item) {
        calls += 1;
        await new Promise(resolve => setTimeout(resolve, 5));
        item.folderIds = ['folder-smart'];
        item.sortFolderName = 'Smart Folder';
      }
    });

    const item = { id: 'metadata-sort', status: 'downloading', folderIds: [], tags: [] };
    const waited = await engine.waitForPreImportMetadata(item, { timeoutMs: 100 });
    equal(waited, true);
    equal(calls, 1);
    equal(item.folderIds[0], 'folder-smart');

    const waitedAgain = await engine.waitForPreImportMetadata(item, { timeoutMs: 100 });
    equal(waitedAgain, true);
    equal(calls, 1, 'expected metadata hook to run once per queue item');
  } finally {
    state.settings = previousSettings;
    engine.init({});
  }
});

runner.test('smart sort falls back to obvious media folders when history is empty', async () => {
  try {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(false);
    smartSort.init({});

    const result = await smartSort.suggest(
      {
        name: 'How We Turn Dangerous Apartments Into Safe Communities',
        url: 'https://youtu.be/37FRS_LeZjo',
        format: 'mp4'
      },
      [
        { id: 'root-work', name: 'Work & Development' },
        { id: 'video-tests', name: 'Video Tests', parent: 'root-work' },
        { id: 'root-media', name: 'Media Library' },
        { id: 'videos', name: 'Videos', parent: 'root-media' },
        { id: 'audio', name: 'Audio', parent: 'root-media' }
      ],
      ''
    );

    equal(result.suggestions[0].folderId, 'videos');
    assert(result.suggestions[0].confidence >= 70, 'expected Videos fallback to be auto-sortable');
  } finally {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(true);
  }
});

function makeAdultTaxonomyFolders() {
  return [
    { id: 'content', name: 'Content Type', children: [
      { id: 'music-videos', name: 'Music Videos', children: [
        { id: 'mv-3d', name: '3D', children: [
          { id: 'mv-3d-anime', name: 'Anime', children: [] }
        ] },
        { id: 'mv-edits', name: 'Edits', children: [] },
        { id: 'mv-hmv', name: 'HMV', children: [] },
        { id: 'mv-pmv', name: 'PMV', children: [
          { id: 'mv-pmv-asian', name: 'Asian', children: [] }
        ] }
      ] },
      { id: 'hentai', name: 'Hentai', children: [] }
    ] },
    { id: 'creators', name: 'Creators', children: [
      { id: 'two-d-animators', name: '2D Animators', children: [] },
      { id: 'two-d-artists', name: '2D Artists', children: [] },
      { id: 'three-d-animators', name: '3D Animators', children: [] }
    ] },
    { id: 'jav', name: 'JAV', children: [] },
    { id: 'onlyfans', name: 'OnlyFans', children: [] }
  ];
}

runner.test('library index flattens nested Eagle folder trees for deep folder matching', () => {
  const flat = libraryIndex.flattenFolders(makeAdultTaxonomyFolders());
  assert(flat.some(folder => folder.id === 'mv-hmv' && folder.path === 'Content Type / Music Videos / HMV'));
  assert(flat.some(folder => folder.id === 'mv-3d-anime' && folder.path === 'Content Type / Music Videos / 3D / Anime'));
});

runner.test('smart sort routes HMV and PMV from active-library taxonomy before Gemini', async () => {
  try {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(false);
    const folders = makeAdultTaxonomyFolders();
    smartSort.setActiveLibrary('C:\\Synthetic\\Library.library');
    smartSort.setLibraryIndex(libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders));
    smartSort.init({});

    const hmv = await smartSort.suggest({
      name: 'neon HMV edit.mp4',
      ext: 'mp4',
      url: 'https://pmvhaven.example/video/123',
      meta: { tags: ['HMV'] }
    }, libraryIndex.flattenFolders(folders), '');
    equal(hmv.suggestions[0].folderId, 'mv-hmv');
    equal(hmv.suggestions[0].mode, 'suggest');
    equal(hmv.suggestions[0].autoEligible, false);

    const hmv3d = await smartSort.suggest({
      name: 'anime SFM HMV mix.mp4',
      ext: 'mp4',
      url: 'https://rule34video.example/video/123',
      meta: { tags: ['HMV', 'anime'] }
    }, libraryIndex.flattenFolders(folders), '');
    equal(hmv3d.suggestions[0].folderId, 'mv-3d-anime');

    const pmv = await smartSort.suggest({
      name: 'PMV asian mix.mp4',
      ext: 'mp4',
      url: 'https://pmvtube.example/video/123',
      meta: { tags: ['PMV', 'Asian'] }
    }, libraryIndex.flattenFolders(folders), '');
    equal(pmv.suggestions[0].folderId, 'mv-pmv-asian');
  } finally {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(true);
  }
});

runner.test('smart sort routes standalone 2D and 3D videos to creator taxonomy', async () => {
  try {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(false);
    const folders = makeAdultTaxonomyFolders();
    smartSort.setActiveLibrary('C:\\Synthetic\\Library.library');
    smartSort.setLibraryIndex(libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders));
    smartSort.init({});

    const twoD = await smartSort.suggest({
      name: '2D anime animation sample.mp4',
      ext: 'mp4',
      url: 'https://kemono.example/post/1',
      meta: { tags: ['2D', 'animation'] }
    }, libraryIndex.flattenFolders(folders), '');
    equal(twoD.suggestions[0].folderId, 'two-d-animators');

    const threeD = await smartSort.suggest({
      name: 'Blender 3D animation sample.mp4',
      ext: 'mp4',
      url: 'https://example.test/video/1',
      meta: { tags: ['3D', 'animation'] }
    }, libraryIndex.flattenFolders(folders), '');
    equal(threeD.suggestions[0].folderId, 'three-d-animators');
  } finally {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(true);
  }
});

runner.test('library taxonomy uses shallow creator roots for broad 2D and 3D signals', () => {
  const folders = [
    { id: 'creators', name: 'Creators', children: [
      { id: 'three-d-animators', name: '3D Animators', children: [
        { id: 'three-d-maker', name: 'Specific 3D Maker', children: [
          { id: 'three-d-video', name: 'Video', children: [] }
        ] }
      ] },
      { id: 'two-d-animators', name: '2D Animators', children: [
        { id: 'two-d-maker', name: 'Specific 2D Maker', children: [
          { id: 'two-d-video', name: 'Video', children: [] }
        ] }
      ] }
    ] }
  ];
  const index = libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders);

  const threeD = libraryIndex.getCategorySuggestions({ name: 'Blender 3D animation.mp4', ext: 'mp4' }, index);
  equal(threeD[0].folderId, 'three-d-animators');

  const twoD = libraryIndex.getCategorySuggestions({ name: '2D anime animation.mp4', ext: 'mp4' }, index);
  equal(twoD[0].folderId, 'two-d-animators');
});

runner.test('library index does not treat ordinary word of as OnlyFans evidence', () => {
  const title = 'Wild petite gal takes to riding the cock of her boyfriend while driving (1)';
  const url = 'https://xgroovy.com/videos/580959/wild-petite-gal-takes-to-riding-the-cock-of-her-boyfriend-while-driving/?utm_source=pbw&utm_medium=anw&utm_campaign=pbw';
  const cls = libraryIndex.classifyItem({ name: title, title, url, ext: 'mp4' });

  equal(cls.onlyFans, false);
});

runner.test('library index uses site resolver host and media URL as source metadata', () => {
  const cls = libraryIndex.classifyItem({
    name: 'creator clip.mp4',
    siteResolution: {
      host: 'onlyfans.com',
      signals: {
        mediaUrl: 'https://cdn.onlyfans.com/files/creator/clip.mp4'
      }
    }
  });

  equal(cls.onlyFans, true);
});

runner.test('library taxonomy keeps platform-only OnlyFans evidence at shallow parent', () => {
  const folders = [
    { id: 'onlyfans', name: 'OnlyFans', children: [
      { id: 'asian', name: 'Asian', children: [
        { id: 'bunni', name: 'Bunni Emmie', children: [
          { id: 'longer', name: 'Longer', children: [] }
        ] }
      ] }
    ] }
  ];
  const index = libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders);
  const suggestions = libraryIndex.getCategorySuggestions({ name: '[OF] creator clip.mp4', ext: 'mp4' }, index);

  equal(suggestions[0].folderId, 'onlyfans');
  equal(suggestions[0].confidence, 72);
});

runner.test('smart sort does not suggest OnlyFans creator folders from an xGroovy title with of', async () => {
  try {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(false);
    const folders = [
      { id: 'onlyfans', name: 'OnlyFans', children: [
        { id: 'asian', name: 'Asian', children: [
          { id: 'bunni', name: 'Bunni Emmie', children: [
            { id: 'longer', name: 'Longer', children: [] }
          ] }
        ] }
      ] },
      { id: 'jav', name: 'JAV', children: [
        { id: 'downloaded', name: 'Downloaded', children: [] }
      ] },
      { id: 'videos', name: 'Videos', children: [] }
    ];
    const index = libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders);

    smartSort.setActiveLibrary('C:\\Synthetic\\Library.library');
    smartSort.setLibraryIndex(index);
    smartSort.init({});

    const result = await smartSort.suggest({
      name: 'Wild petite gal takes to riding the cock of her boyfriend while driving (1)',
      ext: 'mp4',
      url: 'https://xgroovy.com/videos/580959/wild-petite-gal-takes-to-riding-the-cock-of-her-boyfriend-while-driving/?utm_source=pbw&utm_medium=anw&utm_campaign=pbw'
    }, libraryIndex.flattenFolders(folders), '');

    assert(!result.suggestions.some(suggestion => /OnlyFans|Bunni Emmie/i.test(suggestion.folderPath || suggestion.proposedFolderPath || '')), 'expected no OnlyFans or Bunni Emmie suggestion');
  } finally {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(true);
  }
});

runner.test('smart sort scores site resolver source fields as domain and account evidence', () => {
  const scored = smartSort.__test.scoreProfile({
    name: 'new clip.mp4',
    siteResolution: {
      host: 'xgroovy.com',
      signals: {
        mediaUrl: 'https://xgroovy.com/model/abc/video/777.mp4'
      }
    }
  }, {
    itemCount: 10,
    domains: { 'xgroovy.com': 10 },
    uploaders: {},
    titleWords: {},
    tags: {},
    durationBucket: {},
    extensions: {},
    urlTokens: { 'account:model:abc': 10 },
    nsfwClass: {}
  });

  assert(scored.evidence.includes('domain'), 'expected siteResolution.host to count as domain evidence');
  assert(scored.evidence.includes('source-token:1'), 'expected siteResolution.signals.mediaUrl to count as source-token evidence');
});

runner.test('smart sort matches source-account URL tokens to creator folders', async () => {
  try {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(false);
    const folders = [
      { id: 'creators', name: 'Creators', children: [
        { id: 'three-d-animators', name: '3D Animators', children: [
          { id: 'creator-a', name: 'Creator A', children: [
            { id: 'creator-a-video', name: 'Video', children: [] }
          ] },
          { id: 'creator-b', name: 'Creator B', children: [
            { id: 'creator-b-video', name: 'Video', children: [] }
          ] }
        ] }
      ] }
    ];
    const index = libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders);
    index.source = 'library-cache';
    index.profiles = {
      'creator-a-video': {
        name: 'Video',
        path: 'Creators / 3D Animators / Creator A / Video',
        domains: { 'kemono.su': 8 },
        uploaders: {},
        titleWords: {},
        tags: {},
        durationBucket: {},
        extensions: { mp4: 8 },
        urlTokens: { 'account:user:1234': 8, 'account:patreon:user:1234': 8 },
        nsfwClass: {},
        itemCount: 8,
        sampleItems: []
      },
      'creator-b-video': {
        name: 'Video',
        path: 'Creators / 3D Animators / Creator B / Video',
        domains: { 'kemono.su': 12 },
        uploaders: {},
        titleWords: {},
        tags: {},
        durationBucket: {},
        extensions: { mp4: 12 },
        urlTokens: { 'account:user:9999': 12, 'account:patreon:user:9999': 12 },
        nsfwClass: {},
        itemCount: 12,
        sampleItems: []
      }
    };

    smartSort.setActiveLibrary('C:\\Synthetic\\Library.library');
    smartSort.setLibraryIndex(index);
    smartSort.init({});

    const result = await smartSort.suggest({
      name: 'new creator post.mp4',
      ext: 'mp4',
      url: 'https://kemono.su/patreon/user/1234/post/777'
    }, libraryIndex.flattenFolders(folders), '');

    equal(result.suggestions[0].folderId, 'creator-a-video');
    includes(result.suggestions[0].reason, 'same source');
    assert(result.suggestions[0].source === 'folder-signature' || result.suggestions[0].source === 'source-cluster', 'expected a source-based suggestion');
    equal(result.suggestions[0].mode, 'suggest');
    equal(result.suggestions[0].autoEligible, false);
  } finally {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(true);
  }
});

runner.test('smart sort source-cluster suggests the video leaf under a matched creator branch', async () => {
  try {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(false);
    const folders = [
      { id: 'creators', name: 'Creators', children: [
        { id: 'two-d-animators', name: '2D Animators', children: [
          { id: 'creator-a', name: 'Creator A', children: [
            { id: 'creator-a-images', name: 'Images', children: [] },
            { id: 'creator-a-video', name: 'Video', children: [] }
          ] }
        ] }
      ] }
    ];
    const index = libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders);
    index.source = 'library-cache';
    index.profiles = {
      'creator-a-images': {
        name: 'Images',
        path: 'Creators / 2D Animators / Creator A / Images',
        domains: { 'kemono.su': 12 },
        uploaders: {},
        titleWords: { creator: 6, post: 6 },
        tags: { '2d': 12 },
        durationBucket: {},
        extensions: { jpg: 12 },
        urlTokens: { 'account:user:1234': 12, 'account:patreon:user:1234': 12 },
        nsfwClass: {},
        itemCount: 12,
        sampleItems: []
      }
    };

    smartSort.setActiveLibrary('C:\\Synthetic\\Library.library');
    smartSort.setLibraryIndex(index);
    smartSort.init({});

    const result = await smartSort.suggest({
      name: 'creator post 2D animation.mp4',
      ext: 'mp4',
      url: 'https://kemono.su/patreon/user/1234/post/777',
      meta: { tags: ['2D', 'animation'] }
    }, libraryIndex.flattenFolders(folders), '');

    equal(result.suggestions[0].folderId, 'creator-a-video');
    equal(result.suggestions[0].source, 'source-cluster');
    equal(result.suggestions[0].mode, 'suggest');
    equal(result.suggestions[0].autoEligible, false);
    assert(result.suggestions[0].evidence.includes('source-cluster'), 'expected source-cluster evidence');
    assert(result.suggestions[0].evidence.includes('video-leaf'), 'expected video-leaf evidence');
  } finally {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(true);
  }
});

runner.test('smart sort suggests creating a missing video leaf under a same-source creator branch', async () => {
  try {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(false);
    const folders = [
      { id: 'creators', name: 'Creators', children: [
        { id: 'two-d-animators', name: '2D Animators', children: [
          { id: 'creator-a', name: 'Creator A', children: [
            { id: 'creator-a-images', name: 'Images', children: [] }
          ] }
        ] }
      ] }
    ];
    const index = libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders);
    index.source = 'library-cache';
    index.profiles = {
      'creator-a-images': {
        name: 'Images',
        path: 'Creators / 2D Animators / Creator A / Images',
        domains: { 'kemono.su': 12 },
        uploaders: {},
        titleWords: { creator: 6, post: 6 },
        tags: { '2d': 12 },
        durationBucket: {},
        extensions: { jpg: 12 },
        urlTokens: { 'account:user:1234': 12, 'account:patreon:user:1234': 12 },
        nsfwClass: {},
        itemCount: 12,
        sampleItems: []
      }
    };

    smartSort.setActiveLibrary('C:\\Synthetic\\Library.library');
    smartSort.setLibraryIndex(index);
    smartSort.init({});

    const result = await smartSort.suggest({
      name: 'creator post 2D animation.mp4',
      ext: 'mp4',
      url: 'https://kemono.su/patreon/user/1234/post/777',
      meta: { tags: ['2D', 'animation'] }
    }, libraryIndex.flattenFolders(folders), '');

    equal(result.suggestions[0].isNew, true);
    equal(result.suggestions[0].folderName, 'Video');
    equal(result.suggestions[0].parentFolderId, 'creator-a');
    equal(result.suggestions[0].proposedFolderPath, 'Creators / 2D Animators / Creator A / Video');
    equal(result.suggestions[0].source, 'new-folder-plan');
    equal(result.suggestions[0].autoEligible, false);
    assert(result.suggestions[0].evidence.includes('source-cluster'), 'expected source-cluster evidence');
  } finally {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(true);
  }
});

runner.test('smart sort suggests creating missing HMV child under Music Videos parent', async () => {
  try {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(false);
    const folders = [
      { id: 'content', name: 'Content Type', children: [
        { id: 'music-videos', name: 'Music Videos', children: [
          { id: 'pmv', name: 'PMV', children: [] }
        ] }
      ] }
    ];
    const index = libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders);
    smartSort.setActiveLibrary('C:\\Synthetic\\Library.library');
    smartSort.setLibraryIndex(index);
    smartSort.init({});

    const result = await smartSort.suggest({
      name: 'neon HMV edit.mp4',
      ext: 'mp4',
      url: 'https://example.test/video/1',
      meta: { tags: ['HMV'] }
    }, libraryIndex.flattenFolders(folders), '');

    equal(result.suggestions[0].isNew, true);
    equal(result.suggestions[0].folderName, 'HMV');
    equal(result.suggestions[0].parentFolderId, 'music-videos');
    equal(result.suggestions[0].proposedFolderPath, 'Content Type / Music Videos / HMV');
    equal(result.suggestions[0].pathQuality, 'new-plan');
    equal(result.suggestions[0].autoEligible, false);
  } finally {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(true);
  }
});

runner.test('smart sort does not invent noisy title folders without a strong parent', () => {
  try {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(false);
    const folders = [{ id: 'misc', name: 'Misc', children: [] }];
    const index = libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders);
    smartSort.setActiveLibrary('C:\\Synthetic\\Library.library');
    smartSort.setLibraryIndex(index);

    const suggestions = smartSort.__test.buildNewFolderSuggestions({
      name: 'download_0001847 random clip 1080p final.mp4',
      ext: 'mp4',
      url: 'https://example.test/video/1'
    }, index, {});

    equal(suggestions.length, 0);
  } finally {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(true);
  }
});

runner.test('smart sort signature evidence outranks broad taxonomy and carries review metadata', async () => {
  try {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(false);
    const folders = makeAdultTaxonomyFolders();
    const index = libraryIndex.createFolderOnlyIndex('C:\\Synthetic\\Library.library', folders);
    index.source = 'library-cache';
    index.profiles = {
      'mv-pmv-asian': {
        name: 'Asian',
        path: 'Content Type / Music Videos / PMV / Asian',
        domains: { 'pmvtube.example': 20 },
        uploaders: {},
        titleWords: { asian: 18, mix: 14 },
        tags: { pmv: 20, asian: 20, compilation: 8 },
        durationBucket: { medium: 18 },
        extensions: { mp4: 20 },
        urlTokens: {},
        nsfwClass: {},
        itemCount: 20,
        sampleItems: []
      }
    };

    smartSort.setActiveLibrary('C:\\Synthetic\\Library.library');
    smartSort.setLibraryIndex(index);
    smartSort.init({});

    const result = await smartSort.suggest({
      name: 'PMV asian compilation mix.mp4',
      ext: 'mp4',
      url: 'https://pmvtube.example/video/123',
      meta: { tags: ['PMV', 'Asian', 'compilation'], duration: 840 }
    }, libraryIndex.flattenFolders(folders), '');

    equal(result.suggestions[0].folderId, 'mv-pmv-asian');
    equal(result.suggestions[0].source, 'folder-signature');
    equal(result.suggestions[0].pathQuality, 'signature');
    assert(result.suggestions[0].evidence.includes('domain'), 'expected domain evidence');
    assert(result.suggestions[0].evidence.some(part => part.indexOf('tags:') === 0), 'expected tag evidence');
    assert(result.suggestions[0].mode === 'auto' || result.suggestions[0].mode === 'suggest', 'expected explicit mode');
  } finally {
    smartSort.__test.reset();
    smartSort.__test.setPersistenceEnabled(true);
  }
});

runner.test('smart sort marks close folder-signature matches as suggested instead of auto', () => {
  const ranked = smartSort.__test.finalizeSuggestions([
    {
      folderId: 'a',
      folderName: 'A',
      folderPath: 'A',
      confidence: 88,
      score: 104,
      source: 'folder-signature',
      evidence: ['source-token:1', 'domain']
    },
    {
      folderId: 'b',
      folderName: 'B',
      folderPath: 'B',
      confidence: 86,
      score: 98,
      source: 'folder-signature',
      evidence: ['source-token:1', 'domain']
    }
  ]);

  equal(ranked[0].ambiguous, true);
  equal(ranked[0].mode, 'suggest');
  equal(ranked[0].autoEligible, false);
  assert(ranked[0].margin < 12, 'expected low-margin ambiguity metadata');
});

runner.test('smart sort keeps library-only folder signatures as suggestions', () => {
  const ranked = smartSort.__test.finalizeSuggestions([
    {
      folderId: 'a',
      folderName: 'A',
      folderPath: 'A',
      confidence: 96,
      score: 150,
      source: 'folder-signature',
      evidence: ['source-token:2', 'domain', 'tags:4', 'title:6', 'duration'],
      profileOriginCounts: { library: 25 }
    }
  ]);

  equal(ranked[0].mode, 'suggest');
  equal(ranked[0].autoEligible, false);
});

runner.test('smart sort allows auto only after repeated history evidence', () => {
  const ranked = smartSort.__test.finalizeSuggestions([
    {
      folderId: 'a',
      folderName: 'A',
      folderPath: 'A',
      confidence: 96,
      score: 150,
      source: 'folder-signature',
      evidence: ['source-token:2', 'domain', 'tags:4', 'title:6', 'duration'],
      profileOriginCounts: { library: 25, history: 3 }
    }
  ]);

  equal(ranked[0].mode, 'auto');
  equal(ranked[0].autoEligible, true);
});

runner.test('AI sort resolver resolves nested folder paths from Eagle tree results', () => {
  const match = aiSort.__test.resolveFolderMatch({
    folderPath: 'Content Type / Music Videos / HMV',
    folder: 'HMV'
  }, makeAdultTaxonomyFolders());

  equal(match.id, 'mv-hmv');
  equal(match.path, 'Content Type / Music Videos / HMV');
});

runner.test('smart sort view model compacts deep breadcrumbs with segment limits', () => {
  const compact = smartSortView.compactBreadcrumb(
    'Root / Client With A Very Long Folder Name / Shoots / 2026 / May / Final Delivery',
    { segmentMax: 12 }
  );

  equal(compact.displaySegments.length, 5);
  equal(compact.displaySegments[0], 'Root');
  equal(compact.displaySegments[2], '...');
  equal(compact.displaySegments[3], 'May');
  equal(compact.displaySegments[4], 'Final Del...');
  includes(compact.full, 'Client With A Very Long Folder Name');
});

runner.test('smart sort view model filters and groups sorted history', () => {
  const now = Date.parse('2026-05-23T12:00:00.000Z');
  const records = smartSortView.filterSortHistory([
    {
      name: 'Recent',
      failed: false,
      date: '2026-05-22T12:00:00.000Z',
      sortDecision: { mode: 'auto', folderId: 'videos', folderName: 'Videos', folderPath: 'Media / Videos' }
    },
    {
      name: 'Old',
      failed: false,
      date: '2025-01-01T12:00:00.000Z',
      sortDecision: { mode: 'manual', folderId: 'clips', folderName: 'Clips', folderPath: 'Media / Clips' }
    },
    {
      name: 'Failed',
      failed: true,
      date: '2026-05-22T12:00:00.000Z',
      folder: 'Media / Failed',
      folderId: 'failed'
    }
  ], 'month', now);

  equal(records.length, 1);
  equal(records[0].decision.folderPath, 'Media / Videos');
  const groups = smartSortView.groupSortHistory(records);
  equal(groups.length, 1);
  equal(groups[0].key, 'Media / Videos');
});

runner.test('analyzeError maps common auth failure', () => {
  const result = engine.analyzeError(new Error('Please sign in to confirm your age'), 'https://youtube.com/watch?v=dQw4w9WgXcQ');
  includes(result.message.toLowerCase(), 'authentication');
  includes(result.fix.toLowerCase(), 'login');
});

runner.test('analyzeError preserves YouTube expired cookie failures', () => {
  state.settings.cookieMethod = 'browser';
  state.settings.cookieBrowser = 'opera';
  const result = engine.analyzeError(new Error(
    'WARNING: [youtube] The provided YouTube account cookies are no longer valid. ERROR: [youtube] 3iGW4pmPWdc: Sign in to confirm you are not a bot.'
  ), 'https://youtu.be/3iGW4pmPWdc');
  equal(result.message, 'YouTube cookies expired');
  includes(result.fix.toLowerCase(), 'sign in');
  includes(result.fix.toLowerCase(), 'fresh cookies');
  equal(result.cookieDomain || '', '');
  state.settings.cookieMethod = 'none';
  state.settings.cookieBrowser = '';
});

runner.test('analyzeError maps 403 to cookie guidance', () => {
  const result = engine.analyzeError(new Error('HTTP Error 403: Forbidden'), 'https://example.com/video/1');
  includes(result.message, 'Access forbidden');
  includes(result.fix.toLowerCase(), 'login');
});

runner.test('network diagnostics recognizes DNS and timeout failures', () => {
  equal(networkDiagnostics.isNetworkError('getaddrinfo ENOTFOUND discord.com'), true);
  equal(networkDiagnostics.isNetworkError('Poll failed: Timeout'), true);
  equal(networkDiagnostics.isNetworkError('HTTP 403 forbidden'), false);
});

runner.test('network diagnostics parses Mullvad split tunnel Eagle exclusion', () => {
  const split = networkDiagnostics.parseSplitTunnel([
    'Split tunneling state: on',
    'Excluded applications:',
    'C:\\Program Files\\Eagle\\Eagle.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  ].join('\n'), 'C:\\Program Files\\Eagle\\Eagle.exe');

  equal(split.enabled, true);
  equal(split.appExcluded, true);
  equal(split.excludedApps.length, 2);
});

runner.test('network diagnostics parses Mullvad status and LAN sharing', () => {
  const status = networkDiagnostics.parseMullvadStatus([
    'Connected',
    '    Relay:                  us-nyc-wg-301',
    '    Features:               LAN Sharing, Shadowsocks, Split Tunneling'
  ].join('\n'));
  const lan = networkDiagnostics.parseLan('Local network sharing setting: allow');

  equal(status.connected, true);
  includes(status.features, 'Split Tunneling');
  equal(lan.allowed, true);
});

runner.test('persistence backs up corrupt JSON before falling back', () => {
  const dir = path.join(tmpRoot, 'persistence');
  ensureDir(dir);
  const filePath = path.join(dir, 'queue.json');
  fs.writeFileSync(filePath, '{"items": [', 'utf8');

  const result = persistence.readJsonFile(filePath, { items: [] });
  assert(result.error, 'expected corrupt JSON parse error');
  assert(result.backupPath, 'expected corrupt file backup path');
  assert(fs.existsSync(result.backupPath), 'expected corrupt backup to exist');
  equal(result.value.items.length, 0);
});

runner.test('secure store keeps secrets out of settings JSON', () => {
  const dir = path.join(tmpRoot, 'secure-store');
  ensureDir(dir);
  const settings = {
    discordBotToken: 'discord-secret',
    telegramBotToken: 'telegram-secret',
    geminiApiKey: 'gemini-secret',
    geminiApiKeys: ['gemini-a', 'gemini-b'],
    proxyUrl: 'http://user:pass@example.test:8080',
    safeSetting: true
  };

  const sanitized = secureStore.sanitizeSettings(settings);
  equal(sanitized.discordBotToken, '');
  equal(sanitized.telegramBotToken, '');
  equal(sanitized.geminiApiKey, '');
  equal(sanitized.geminiApiKeys.length, 0);
  equal(sanitized.proxyUrl, '');

  secureStore.saveSensitiveSettings(settings, dir, { provider: 'node-local-aes-gcm' });
  const stored = fs.readFileSync(path.join(dir, 'secrets.local.json'), 'utf8');
  equal(stored.includes('discord-secret'), false, 'expected encrypted secret payload');
  equal(stored.includes('gemini-a'), false, 'expected API keys to be encrypted');

  const loaded = secureStore.loadSensitiveSettings(dir).value;
  equal(loaded.discordBotToken, 'discord-secret');
  equal(loaded.telegramBotToken, 'telegram-secret');
  equal(loaded.geminiApiKeys[1], 'gemini-b');
});

runner.test('session store encrypts captured session payloads', () => {
  const dir = path.join(tmpRoot, 'session-store');
  ensureDir(dir);
  sessionStore.saveSession('example.test', {
    cookies: [{ name: 'sessionid', value: 'cookie-secret' }],
    headers: { Authorization: 'Bearer token-secret' }
  }, dir);

  const filePath = path.join(dir, 'sessions', 'example.test.json');
  const stored = fs.readFileSync(filePath, 'utf8');
  equal(stored.includes('cookie-secret'), false, 'expected cookies to be encrypted');
  equal(stored.includes('token-secret'), false, 'expected headers to be encrypted');

  const loaded = sessionStore.loadSession('example.test', dir);
  equal(loaded.cookies[0].value, 'cookie-secret');
  equal(loaded.headers.Authorization, 'Bearer token-secret');
});

runner.test('YouTube captured sessions include YouTube and Google cookie domains', () => {
  equal(engine.getPrimarySessionDomain('https://youtu.be/3iGW4pmPWdc'), 'youtube.com');
  const domains = engine.getSessionDomainsForUrl('https://youtu.be/3iGW4pmPWdc');
  includes(domains, 'youtube.com');
  includes(domains, 'google.com');
});

runner.test('captured sessions export Netscape cookies for yt-dlp', () => {
  const cookieFile = path.join(tmpRoot, 'youtube-session-cookies.txt');
  const ok = engine.writeSessionCookiesTxt({
    cookies: [
      { domain: '.youtube.com', path: '/', secure: true, expires: 1999999999, name: 'LOGIN_INFO', value: 'yt-session' },
      { domain: '.google.com', path: '/', secure: true, expires: 1999999999, name: 'SID', value: 'google-session' }
    ]
  }, cookieFile);
  equal(ok, true);
  const contents = fs.readFileSync(cookieFile, 'utf8');
  includes(contents, '.youtube.com\tTRUE\t/\tTRUE\t1999999999\tLOGIN_INFO\tyt-session');
  includes(contents, '.google.com\tTRUE\t/\tTRUE\t1999999999\tSID\tgoogle-session');
});

runner.test('headless YouTube auth cookie detection ignores visitor-only cookies', () => {
  equal(headlessExtractor.isYouTubeAuthCookie({ name: 'PREF', value: 'visitor' }), false);
  equal(headlessExtractor.isYouTubeAuthCookie({ name: 'VISITOR_INFO1_LIVE', value: 'visitor' }), false);
  equal(headlessExtractor.isYouTubeAuthCookie({ name: 'SID', value: 'google-session-secret' }), true);
  equal(headlessExtractor.isYouTubeAuthCookie({ name: 'LOGIN_INFO', value: 'youtube-session-secret' }), true);
});

runner.test('cookie source resolver scores YouTube auth cookies without decrypted values', () => {
  const cookieDb = path.join(tmpRoot, 'chrome-auth-cookies.db');
  fs.writeFileSync(cookieDb, Buffer.from('youtube.com google.com LOGIN_INFO SAPISID encrypted_value'));
  const result = cookieSourceResolver.scoreYouTubeCookieDb('chrome', {
    cookieDbPaths: { chrome: cookieDb },
    log: { warn() {} }
  });
  equal(result.hasAuthCookie, true);
  includes(result.authCookies, 'LOGIN_INFO');
  includes(result.domains, 'youtube.com');
});

runner.test('cookie source resolver enumerates signed-in non-default Chrome profiles', () => {
  const userDataRoot = path.join(tmpRoot, 'chrome-user-data-profiles');
  const defaultCookieDir = path.join(userDataRoot, 'Default', 'Network');
  const signedInCookieDir = path.join(userDataRoot, 'Profile 2', 'Network');
  ensureDir(defaultCookieDir);
  ensureDir(signedInCookieDir);
  fs.writeFileSync(path.join(userDataRoot, 'Local State'), JSON.stringify({
    profile: {
      info_cache: {
        Default: { name: 'Default Person', user_name: 'default@example.test' },
        'Profile 2': { name: 'YouTube Profile', user_name: 'youtube@example.test' }
      }
    }
  }), 'utf8');
  fs.writeFileSync(path.join(defaultCookieDir, 'Cookies'), Buffer.from('youtube.com PREF VISITOR_INFO1_LIVE'));
  fs.writeFileSync(path.join(signedInCookieDir, 'Cookies'), Buffer.from('youtube.com google.com LOGIN_INFO SID encrypted_value'));

  const candidates = cookieSourceResolver.getBrowserProfileCandidates('chrome', {
    browserProfileRoots: { chrome: [userDataRoot] }
  });
  const scored = candidates
    .map(candidate => cookieSourceResolver.scoreYouTubeCookieDb(candidate, { log: { warn() {} } }))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);

  equal(candidates.length, 2);
  equal(scored[0].profileDirectory, 'Profile 2');
  equal(scored[0].displayName, 'YouTube Profile');
  equal(scored[0].hasAuthCookie, true);
  includes(scored[0].authCookies, 'LOGIN_INFO');
  equal(cookieSourceResolver.resolveBrowserCookieArgForExport('chrome', null, scored[0]), 'chrome:Profile 2');
});

runner.test('cookie source resolver ignores YouTube visitor-only cookies', () => {
  const cookieDb = path.join(tmpRoot, 'chrome-visitor-cookies.db');
  fs.writeFileSync(cookieDb, Buffer.from('youtube.com PREF VISITOR_INFO1_LIVE YSC'));
  const result = cookieSourceResolver.scoreYouTubeCookieDb('chrome', {
    cookieDbPaths: { chrome: cookieDb },
    log: { warn() {} }
  });
  equal(result.hasAuthCookie, false);
});

runner.test('cookie source resolver recognizes exported YouTube auth cookie files', () => {
  const cookieFile = path.join(tmpRoot, 'exported-youtube-cookies.txt');
  fs.writeFileSync(cookieFile, [
    '# Netscape HTTP Cookie File',
    '.youtube.com\tTRUE\t/\tTRUE\t1999999999\tLOGIN_INFO\tyoutube-session'
  ].join('\n'), 'utf8');
  equal(cookieSourceResolver.hasYouTubeAuthCookieFile(cookieFile), true);
});

runner.test('cookie source resolver avoids copied Chrome profiles for export', () => {
  equal(cookieSourceResolver.resolveBrowserCookieArgForExport('chrome', 'C:\\Temp\\vdl_cookie_copy_chrome'), 'chrome');
  equal(cookieSourceResolver.resolveBrowserCookieArgForExport('opera', 'C:\\Temp\\vdl_cookie_copy_opera'), 'opera:C:\\Temp\\vdl_cookie_copy_opera');
});

runner.test('process registry kills every process attached to a queue item', () => {
  state.activeProcesses.clear();
  const item = { id: 123 };
  const killed = [];
  processRegistry.registerQueueProcess(item, item.id, { pid: 1 });
  processRegistry.registerQueueProcess(item, 'title-123', { pid: 2 });

  assert(state.activeProcesses.has(123), 'expected main process to be registered');
  assert(state.activeProcesses.has('title-123'), 'expected title process to be registered');
  equal(JSON.stringify(item).includes('_processKeys'), false, 'process keys should stay out of queue JSON');

  processRegistry.killQueueItemProcesses(item, (proc) => killed.push(proc.pid));
  equal(killed.length, 2);
  equal(state.activeProcesses.has(123), false);
  equal(state.activeProcesses.has('title-123'), false);
});

runner.test('content filter keeps ambiguous sexy-only thumbnails clear', () => {
  const result = contentFilter.classifyScores({ sexy: 0.62, neutral: 0.31, drawing: 0.05, porn: 0.01, hentai: 0.01 });
  equal(result.nsfw, false, 'expected ambiguous sexy-only score to stay clear');
});

runner.test('content filter flags explicit image scores', () => {
  const result = contentFilter.classifyScores({ porn: 0.41, neutral: 0.3, drawing: 0.1, sexy: 0.18, hentai: 0.01 });
  equal(result.nsfw, true, 'expected porn score to flag');
});

runner.test('content filter text and domain signals are not cleared by image score', () => {
  const item = {
    url: 'https://cdn.pornhub.com/watch/1',
    name: 'Generic title',
    nsfwDetected: false,
    nsfwScores: { neutral: 0.95, drawing: 0.02, sexy: 0.02, porn: 0.01, hentai: 0 }
  };
  equal(contentFilter.evaluateItem(item).nsfw, true, 'expected adult domain to remain flagged');

  const titleItem = {
    url: 'https://example.com/video/2',
    name: 'NSFW compilation',
    nsfwDetected: false,
    nsfwScores: { neutral: 0.97, drawing: 0.01, sexy: 0.01, porn: 0.01, hentai: 0 }
  };
  equal(contentFilter.evaluateItem(titleItem).nsfw, true, 'expected strong title signal to remain flagged');
});

runner.test('content filter allows common safe metaphor and education contexts', () => {
  const food = contentFilter.evaluateItem({
    url: 'https://youtube.com/watch?v=food',
    name: 'Street food porn compilation',
    nsfwDetected: true
  });
  equal(food.nsfw, false, 'expected safe metaphor to clear legacy false positive');

  const education = contentFilter.evaluateItem({
    url: 'https://example.edu/health/porn-addiction-recovery',
    name: 'Porn addiction recovery explained',
    meta: { categories: ['education', 'health'] },
    nsfwDetected: true
  });
  equal(education.nsfw, false, 'expected education context to avoid unnecessary blur');
});

runner.test('content filter flags adult URL paths and tag strings', () => {
  equal(contentFilter.evaluateItem({
    url: 'https://example.com/videos/hentai/clip',
    name: 'View video.php'
  }).nsfw, true, 'expected unsafe URL path to flag');

  equal(contentFilter.evaluateItem({
    url: 'https://example.com/video/3',
    name: 'Untitled',
    meta: { tags: 'travel, nsfw, clip' }
  }).nsfw, true, 'expected string tags to flag');
});

runner.test('extractVideoFromPage handles escaped media urls and ignores gif previews', () => {
  const html = [
    '<html><head><script>',
    'window.preview="https:\\/\\/cdn.example.test\\/preview.gif";',
    'window.source="https:\\/\\/cdn.example.test\\/media\\/real-video.mp4?token=abc";',
    '</script></head><body></body></html>'
  ].join('');

  const result = engine.extractVideoFromPage(html);
  equal(result.videoUrl, 'https://cdn.example.test/media/real-video.mp4?token=abc');
  equal(result.isHls, false);
});

runner.test('page fallback detects auth-only pages and 24av alternate routes', () => {
  const blocked = engine.detectPageAccessBlock(
    '<main><p>To watch a vod, please log in.</p><p>Source Video: <i>(patrons only)</i></p></main>',
    'https://futureporn.net/vods/abc'
  );
  equal(blocked.type, 'auth');
  equal(blocked.message.includes('requires login'), true);
  const fallbacks = engine.getPageFallbackUrls('https://24av.net/en/v/midv-537');
  equal(fallbacks.includes('https://javxx.com/en/v/midv-537'), true);
});

runner.test('headless extractor rejects preview/trailer media candidates', () => {
  equal(headlessExtractor.isPreviewVideoUrl('https://cdn.example.test/239844_preview.mp4?token=abc'), true);
  equal(headlessExtractor.isPreviewVideoUrl('https://cdn.example.test/media/trailer-720p.mp4'), true);
  equal(headlessExtractor.isPreviewVideoUrl('https://cdn.example.test/media/full-video-720p.mp4'), false);
  equal(headlessExtractor.isLikelyAdVideoUrl('https://vidwestxyz.com/444137220/23974346/low_640x360_1000.mp4'), true);
  equal(headlessExtractor.isLikelyAdVideoUrl('https://video-lb.faperoni.com/file/28662.m4v'), false);
});

runner.test('site profiles fast-path known fallback domains', () => {
  equal(
    siteProfiles.getRecommendation('https://bigtitstokyo.com/video/239844/kirakira-special-big-tits-santa-gal-video-7/'),
    'headless'
  );
  equal(
    siteProfiles.getRecommendation('https://missav.ws/en/ipz-275-english-subtitle'),
    'headless'
  );
  equal(
    siteProfiles.getRecommendation('https://faperoni.com/video/Hxi_Club-girls-dancing-upskirts-and-some-sex'),
    'ytdlp-impersonate'
  );
  equal(
    siteProfiles.getRecommendation('https://nl.faperoni.com/video/s3h_Lul-service'),
    'ytdlp-impersonate'
  );
  equal(
    siteProfiles.getRecommendation('https://pmvhaven.com/video/mamacita_69ada84e4f45ce5013ca68a8'),
    'page-scrape'
  );
  equal(
    siteProfiles.getRecommendation('https://www.pornlib.com/video/hairy-and-horny-amateur-babes-having-lesbian-fun-in-public-646252'),
    'page-scrape'
  );
  equal(
    siteProfiles.getRecommendation('https://m.proporn.com/video/810550/cfnm-reality-amateurs-give-blowjobs'),
    'page-scrape'
  );
  equal(
    siteProfiles.getRecommendation('https://proporn.com/video/810550/cfnm-reality-amateurs-give-blowjobs'),
    'page-scrape'
  );
  equal(
    siteProfiles.getRecommendation('https://jable.tv/videos/sgki-057/'),
    'page-scrape'
  );
  equal(
    siteProfiles.getRecommendation('https://24av.net/en/v/midv-537'),
    'headless'
  );
  equal(
    siteProfiles.getRecommendation('https://javxx.com/en/v/midv-537'),
    'headless'
  );
});

runner.test('site resolver honors known profiles without probing', async () => {
  const result = await siteResolver.resolveSite(
    'https://www.pornlib.com/video/hairy-and-horny-amateur-babes-having-lesbian-fun-in-public-646252',
    { siteProfiles, timeoutMs: 1 }
  );
  equal(result.route, 'page-scrape');
  equal(result.source, 'site-profile');
  equal(result.type, 'known-profile');
});

runner.test('site resolver recognizes direct media URLs', async () => {
  const result = await siteResolver.resolveSite('https://cdn.example.test/media/video.m3u8?token=abc', { ignoreKnownProfile: true });
  equal(result.route, 'direct');
  equal(result.type, 'direct-media');
});

runner.test('site resolver keeps known native hosts on yt-dlp first', async () => {
  const result = await siteResolver.resolveSite('https://xhamster.com/videos/example-xh123', { ignoreKnownProfile: true });
  equal(result.route, 'ytdlp');
  equal(result.type, 'known-ytdlp-host');
  const xResult = await siteResolver.resolveSite('https://x.com/example/status/2086832072212279682', { ignoreKnownProfile: true });
  equal(xResult.route, 'ytdlp');
  equal(xResult.type, 'known-ytdlp-host');
});

runner.test('site resolver keeps faperoni on yt-dlp impersonation before browser fallback', async () => {
  const result = await siteResolver.resolveSite('https://nl.faperoni.com/video/s3h_Lul-service', { ignoreKnownProfile: true });
  equal(result.route, 'ytdlp-impersonate');
  equal(result.type, 'known-ytdlp-impersonate-host');
});

runner.test('site resolver routes static media pages to page scrape', () => {
  const result = siteResolver.resolveHtml(
    'https://new.example.test/watch/123',
    '<html><head><meta property="og:video" content="https://cdn.example.test/full.mp4"></head><body><video><source src="/media/full.mp4"></video></body></html>'
  );
  equal(result.route, 'page-scrape');
  equal(result.type, 'static-media');
  equal(result.signals.hasMediaUrl, true);
});

runner.test('site resolver routes iframe-only players to page scrape', () => {
  const result = siteResolver.resolveHtml(
    'https://new.example.test/video/123',
    '<html><body><iframe src="/embed/123"></iframe></body></html>'
  );
  equal(result.route, 'page-scrape');
  equal(result.type, 'iframe-player');
  equal(result.signals.iframeSrc, 'https://new.example.test/embed/123');
});

runner.test('site resolver routes browser-rendered player shells to headless', () => {
  const result = siteResolver.resolveHtml(
    'https://new.example.test/video/123',
    '<html><body><div id="root"></div><script>window.__NEXT_DATA__={}; jwplayer("v").setup({ sources: [] });</script></body></html>'
  );
  equal(result.route, 'headless');
  equal(result.type, 'browser-player');
});

runner.test('site resolver treats bot-gated video pages as headless candidates', () => {
  const result = siteResolver.resolveHtml(
    'https://new.example.test/video/123',
    '<html><title>Forbidden</title><body>Attention required. Cloudflare check.</body></html>',
    { statusCode: 403 }
  );
  equal(result.route, 'headless');
  equal(result.type, 'browser-gated');
});

runner.test('YouTube public fast path can retry cookies only when auth is needed', () => {
  state.settings.cookieMethod = 'browser';
  state.settings.cookieBrowser = 'chrome';
  equal(engine.shouldPreferNoCookiesFirst('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
  equal(engine.looksLikeCookieRecoverableAuthError('ERROR: Please sign in to confirm your age'), true);
  equal(engine.looksLikeCookieRecoverableAuthError('ERROR: HTTP Error 404: Not Found'), false);
  state.settings.cookieMethod = 'none';
  state.settings.cookieBrowser = '';
});

runner.test('YouTube auth failures skip page-scrape and headless fallback', () => {
  equal(
    engine.shouldSkipFallbackAfterYtDlpError(
      new Error('YouTube rejected the configured cookies - refresh your browser login cookies'),
      'https://youtu.be/3iGW4pmPWdc'
    ),
    true
  );
  equal(
    engine.shouldSkipFallbackAfterYtDlpError(
      new Error('YouTube rejected the configured cookies - refresh your browser login cookies'),
      'https://vimeo.com/123'
    ),
    false
  );
});

runner.test('Pornhub uses browser impersonation on first attempt', () => {
  equal(engine.shouldUseImpersonateFirst('https://www.pornhub.com/view_video.php?viewkey=abc'), true);
  equal(engine.shouldUseImpersonateFirst('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), false);
});

runner.run().finally(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
});
