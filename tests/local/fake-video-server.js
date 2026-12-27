const childProcess = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ONE_PIXEL_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAH/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAEFAqf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/ASP/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/ASP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAY/Al//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/IV//2gAMAwEAAgADAAAAEP/EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQMBAT8QH//EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQIBAT8QH//EABQQAQAAAAAAAAAAAAAAAAAAABD/2gAIAQEAAT8QH//Z',
  'base64'
);

function makeFallbackMp4() {
  const buf = Buffer.alloc(64 * 1024, 0);
  Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]).copy(buf, 0);
  return buf;
}

function tryGenerateMp4(outPath) {
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 'lavfi',
    '-i', 'testsrc=size=320x180:rate=15:duration=1',
    '-f', 'lavfi',
    '-i', 'sine=frequency=880:duration=1',
    '-shortest',
    '-pix_fmt', 'yuv420p',
    '-c:v', 'libx264',
    '-c:a', 'aac',
    '-movflags', '+faststart',
    '-y',
    outPath
  ];
  const result = childProcess.spawnSync('ffmpeg', args, { encoding: 'utf8', windowsHide: true });
  return result.status === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 10000;
}

function createFixtureVideo(tmpDir) {
  const videoPath = path.join(tmpDir, 'fixture.mp4');
  if (!tryGenerateMp4(videoPath)) {
    fs.writeFileSync(videoPath, makeFallbackMp4());
  }
  return fs.readFileSync(videoPath);
}

function startFakeVideoServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-downloader-fake-source-'));
  const video = createFixtureVideo(tmpDir);
  const routes = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    routes.push(url.pathname);

    if (url.pathname === '/ok/video.mp4' || url.pathname === '/ok/video.v1.mp4.mp4') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': video.length,
        'Cache-Control': 'no-store'
      });
      res.end(video);
      return;
    }

    if (url.pathname === '/ok/thumb.jpg' || url.pathname === '/ok/thumb.v1.jpg') {
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': ONE_PIXEL_JPEG.length,
        'Cache-Control': 'no-store'
      });
      res.end(ONE_PIXEL_JPEG);
      return;
    }

    if (url.pathname === '/page/og-video') {
      const body = [
        '<!doctype html><html><head>',
        '<meta property="og:title" content="Local Fixture Video">',
        '<meta property="og:image" content="/ok/thumb.jpg">',
        '<meta property="og:video" content="/ok/video.mp4">',
        '<meta name="keywords" content="fixture,local,video">',
        '</head><body>Fixture</body></html>'
      ].join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    if (url.pathname === '/bad/html-video.mp4') {
      const body = '<!doctype html><title>Access denied</title>' + ' '.repeat(16000);
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    if (url.pathname === '/bad/json-video.mp4') {
      const body = '{"error":"forbidden","padding":"' + 'x'.repeat(16000) + '"}';
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    if (url.pathname === '/error/403') {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('forbidden');
      return;
    }

    if (url.pathname === '/slow/video.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': video.length });
      let offset = 0;
      const timer = setInterval(() => {
        if (offset >= video.length) {
          clearInterval(timer);
          res.end();
          return;
        }
        const next = Math.min(video.length, offset + 4096);
        res.write(video.slice(offset, next));
        offset = next;
      }, 20);
      return;
    }

    if (url.pathname === '/stall/video.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.write(video.slice(0, 8));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        baseUrl: 'http://127.0.0.1:' + address.port,
        routes,
        close() {
          return new Promise((done) => {
            server.close(() => {
              try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
              done();
            });
          });
        }
      });
    });
  });
}

module.exports = { startFakeVideoServer };
