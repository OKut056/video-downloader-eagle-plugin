const http = require('http');
const https = require('https');

function probeUrl(url, options) {
  const opts = options || {};
  const timeoutMs = Number(opts.timeoutMs || 15000);
  const maxBytes = Number(opts.maxBytes || 4096);
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    function settle(result) {
      if (settled) return;
      settled = true;
      resolve(Object.assign({ ms: Date.now() - startedAt }, result));
    }

    function request(target, redirects) {
      let parsed;
      try {
        parsed = new URL(target);
      } catch (error) {
        settle({ ok: false, error: error.message, url: target });
        return;
      }

      const mod = parsed.protocol === 'https:' ? https : http;
      const headers = {
        'User-Agent': opts.userAgent || 'Mozilla/5.0',
        Range: 'bytes=0-' + Math.max(0, maxBytes - 1)
      };
      if (opts.referer) headers.Referer = opts.referer;

      const req = mod.get({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        headers,
        timeout: timeoutMs
      }, (res) => {
        const location = res.headers.location;
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && location && redirects < 5) {
          res.resume();
          request(new URL(location, target).toString(), redirects + 1);
          return;
        }

        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes >= maxBytes) {
            req.destroy();
            settle({
              ok: res.statusCode >= 200 && res.statusCode < 400,
              statusCode: res.statusCode,
              contentType: res.headers['content-type'] || '',
              bytes,
              finalUrl: target
            });
          }
        });
        res.on('end', () => {
          settle({
            ok: res.statusCode >= 200 && res.statusCode < 400,
            statusCode: res.statusCode,
            contentType: res.headers['content-type'] || '',
            bytes,
            finalUrl: target
          });
        });
      });

      req.on('timeout', () => {
        req.destroy();
        settle({ ok: false, error: 'timeout', finalUrl: target });
      });
      req.on('error', (error) => {
        if (!settled && error.code !== 'ECONNRESET') {
          settle({ ok: false, error: error.message, finalUrl: target });
        }
      });
    }

    request(url, 0);
  });
}

module.exports = { probeUrl };
