// HTTP Bridge — runs Discord API calls via standalone Node.js https
// to bypass Eagle's Chromium TLS fingerprint (Cloudflare blocks it as 40333)
//
// Usage: node http-bridge.js <method> <url> [headerJSON] [bodyJSON]
// Writes JSON result to stdout: { ok: true, status, body } or { ok: false, error }

var https = require('https');

var method = process.argv[2];
var url = process.argv[3];
var headers = {};
var postBody = null;

try { headers = JSON.parse(process.argv[4] || '{}'); } catch (e) {}
try { postBody = (process.argv[5] && process.argv[5] !== '') ? process.argv[5] : null; } catch (e) {}

function out(obj) {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
}

var u = new URL(url);
var opts = {
  method: method,
  hostname: u.hostname,
  path: u.pathname + u.search,
  port: 443,
  timeout: 15000,
  headers: Object.assign({
    'User-Agent': 'DiscordBot (EagleVideoDownloader, 3.0)',
    'Content-Type': 'application/json'
  }, headers)
};

var req = https.request(opts, function(res) {
  var chunks = [];
  res.on('data', function(c) { chunks.push(c); });
  res.on('end', function() {
    var text = Buffer.concat(chunks).toString();
    out({ ok: true, status: res.statusCode, body: text });
  });
});

req.on('timeout', function() { req.destroy(); out({ ok: false, error: 'Timeout' }); });
req.on('error', function(e) { out({ ok: false, error: e.message }); });

if (postBody) req.write(postBody);
req.end();
