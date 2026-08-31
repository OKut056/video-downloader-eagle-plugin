const http = require('http');
const https = require('https');

const DEFAULT_TIMEOUT_MS = 4500;
const DEFAULT_MAX_BYTES = 256 * 1024;
const MAX_REDIRECTS = 3;

const MEDIA_EXTS = [
  '.m3u8',
  '.mpd',
  '.mp4',
  '.webm',
  '.mov',
  '.m4v',
  '.mkv',
  '.avi',
  '.flv',
  '.wmv',
  '.mp3',
  '.m4a',
  '.wav',
  '.ogg'
];

const MEDIA_CONTENT_TYPES = [
  'video/',
  'audio/',
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'application/dash+xml',
  'application/octet-stream'
];

const YTDLP_FIRST_HOSTS = [
  'youtube.com',
  'youtu.be',
  'music.youtube.com',
  'x.com',
  'twitter.com',
  'katestube.com',
  'pornhub.com',
  'pinterest.com',
  'tik.porn',
  'xhamster.com'
];

const YTDLP_IMPERSONATE_HOSTS = [
  'faperoni.com'
];

function normalizeHost(urlOrHost) {
  let host = String(urlOrHost || '');
  try {
    host = new URL(host).hostname;
  } catch (_) {}
  return host.toLowerCase().replace(/^www\./, '');
}

function routeFromRecommendation(recommendation) {
  const route = String(recommendation || '').toLowerCase();
  if (route === 'page-scrape') return route;
  if (route === 'headless') return route;
  if (route === 'ytdlp-generic') return route;
  if (route === 'ytdlp-impersonate') return route;
  if (route === 'ytdlp') return route;
  return null;
}

function hostMatches(host, rootHost) {
  return host === rootHost || host.endsWith('.' + rootHost);
}

function shouldPreferYtDlpFirst(url) {
  const host = normalizeHost(url);
  return YTDLP_FIRST_HOSTS.some((rootHost) => hostMatches(host, rootHost));
}

function shouldPreferYtDlpImpersonate(url) {
  const host = normalizeHost(url);
  return YTDLP_IMPERSONATE_HOSTS.some((rootHost) => hostMatches(host, rootHost));
}

function isDirectMediaUrl(url) {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.toLowerCase();
    return MEDIA_EXTS.some((ext) => pathname.endsWith(ext));
  } catch (_) {
    return false;
  }
}

function isMediaContentType(contentType) {
  const lower = String(contentType || '').toLowerCase();
  return MEDIA_CONTENT_TYPES.some((needle) => lower.includes(needle));
}

function isHtmlLikeContentType(contentType) {
  const lower = String(contentType || '').toLowerCase();
  if (!lower) return true;
  return lower.includes('text/html')
    || lower.includes('application/xhtml')
    || lower.includes('application/json')
    || lower.includes('text/plain')
    || lower.includes('javascript');
}

function cleanHtmlText(html) {
  return String(html || '')
    .replace(/\\\//g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/gi, '&')
    .replace(/&#x2F;/gi, '/')
    .replace(/&#47;/g, '/');
}

function resolveMaybeRelativeUrl(raw, pageUrl) {
  const value = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!value) return '';
  try {
    if (value.startsWith('//')) {
      const base = new URL(pageUrl);
      return base.protocol + value;
    }
    return new URL(value, pageUrl).toString();
  } catch (_) {
    return value;
  }
}

function extractFirstMediaUrl(html, pageUrl) {
  const text = cleanHtmlText(html);
  const patterns = [
    /https?:\/\/[^\s"'<>]+?\.(?:m3u8|mpd|mp4|webm|mov|m4v)(?:[?#][^\s"'<>]*)?/i,
    /<(?:video|source)\b[^>]*\bsrc=["']([^"']+?\.(?:m3u8|mpd|mp4|webm|mov|m4v)(?:[?#][^"']*)?)["']/i,
    /\b(?:file|src|source|url|content|videoUrl|video_url)["']?\s*[:=]\s*["']([^"']+?\.(?:m3u8|mpd|mp4|webm|mov|m4v)(?:[?#][^"']*)?)["']/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    return resolveMaybeRelativeUrl(match[1] || match[0], pageUrl);
  }
  return '';
}

function extractIframeSrc(html, pageUrl) {
  const text = cleanHtmlText(html);
  const match = text.match(/<iframe\b[^>]*\bsrc=["']([^"']+)["']/i);
  return match ? resolveMaybeRelativeUrl(match[1], pageUrl) : '';
}

function looksLikeVideoPage(url) {
  try {
    const parsed = new URL(url);
    const combined = (parsed.pathname + '?' + parsed.searchParams.toString()).toLowerCase();
    return /(?:^|\/)(?:video|videos|watch|view|v)(?:\/|$)/.test(parsed.pathname.toLowerCase())
      || combined.includes('viewkey=')
      || combined.includes('videoid=')
      || combined.includes('video_id=')
      || combined.includes('/embed/');
  } catch (_) {
    return false;
  }
}

function classifyHtml(html, pageUrl) {
  const text = cleanHtmlText(html);
  const lower = text.toLowerCase();
  const mediaUrl = extractFirstMediaUrl(text, pageUrl);
  const iframeSrc = extractIframeSrc(text, pageUrl);

  return {
    htmlBytes: Buffer.byteLength(String(html || ''), 'utf8'),
    hasVideoTag: /<video\b/i.test(text) || /<source\b/i.test(text),
    hasOgVideo: /property=["']og:video(?::secure_url|:url)?["']/i.test(text)
      || /name=["']twitter:player(?::stream)?["']/i.test(text),
    hasMediaUrl: !!mediaUrl,
    mediaUrl,
    hasHls: /\.m3u8(?:[?#]|$)/i.test(mediaUrl) || lower.includes('application/x-mpegurl') || lower.includes('hls.js'),
    hasDash: /\.mpd(?:[?#]|$)/i.test(mediaUrl),
    hasIframe: !!iframeSrc,
    iframeSrc,
    hasJsonLdVideo: /application\/ld\+json/i.test(text) && /VideoObject/i.test(text),
    hasPlayerConfig: /(?:jwplayer|videojs|video-js|plyr|playerConfig|mediaDefinitions|flashvars|sources\s*[:=]|videoUrl|video_url|data-video|html5player|hls\.js)/i.test(text),
    hasScriptApp: /(?:__NEXT_DATA__|__NUXT__|webpackJsonp|data-reactroot|id=["']root["']|id=["']app["'])/i.test(text),
    hasAuthText: /(?:log in|login|sign in|members only|premium only|private video|age verification|confirm your age|please verify|authentication required)/i.test(text),
    hasCloudflare: /(?:cf-chl|cloudflare|attention required|just a moment|checking your browser)/i.test(text),
    hasCaptcha: /(?:captcha|recaptcha|hcaptcha)/i.test(text),
    looksLikeVideoPage: looksLikeVideoPage(pageUrl)
  };
}

function makeResult(url, fields) {
  const finalUrl = fields.finalUrl || url;
  const result = {
    url,
    finalUrl,
    host: normalizeHost(finalUrl),
    route: fields.route || 'ytdlp',
    type: fields.type || 'unknown',
    confidence: fields.confidence == null ? 0.35 : fields.confidence,
    source: fields.source || 'resolver',
    reason: fields.reason || '',
    elapsedMs: fields.elapsedMs || 0,
    signals: fields.signals || {}
  };
  return result;
}

function resolveProbe(url, probe) {
  const finalUrl = probe.finalUrl || url;
  const statusCode = Number(probe.statusCode || 0);
  const headers = probe.headers || {};
  const contentType = String(headers['content-type'] || headers['Content-Type'] || '');
  const elapsedMs = probe.elapsedMs || 0;

  if (isDirectMediaUrl(finalUrl) || isMediaContentType(contentType)) {
    return makeResult(url, {
      finalUrl,
      route: 'direct',
      type: 'direct-media',
      confidence: 0.96,
      source: 'probe',
      reason: isDirectMediaUrl(finalUrl) ? 'URL has a direct media extension' : 'HTTP content-type is media',
      elapsedMs,
      signals: { statusCode, contentType, contentLength: headers['content-length'] || null }
    });
  }

  const signals = classifyHtml(probe.body || '', finalUrl);
  signals.statusCode = statusCode;
  signals.contentType = contentType;
  signals.contentLength = headers['content-length'] || null;

  if (probe.error) {
    return makeResult(url, {
      finalUrl,
      route: 'ytdlp',
      type: 'probe-error',
      confidence: 0.25,
      source: 'probe',
      reason: 'Cheap probe failed: ' + probe.error,
      elapsedMs,
      signals
    });
  }

  if (!isHtmlLikeContentType(contentType)) {
    return makeResult(url, {
      finalUrl,
      route: 'ytdlp',
      type: 'unknown-resource',
      confidence: 0.3,
      source: 'probe',
      reason: 'Probe returned non-media, non-HTML content',
      elapsedMs,
      signals
    });
  }

  if ((statusCode === 403 || statusCode === 429 || statusCode === 503) && (signals.hasCloudflare || signals.hasCaptcha || signals.looksLikeVideoPage)) {
    return makeResult(url, {
      finalUrl,
      route: 'headless',
      type: 'browser-gated',
      confidence: 0.68,
      source: 'probe',
      reason: 'Probe hit a browser/bot gate on a likely video page',
      elapsedMs,
      signals
    });
  }

  if ((statusCode === 401 || statusCode === 403) && signals.hasAuthText && !signals.hasPlayerConfig && !signals.hasMediaUrl) {
    return makeResult(url, {
      finalUrl,
      route: 'ytdlp',
      type: 'auth-session',
      confidence: 0.42,
      source: 'probe',
      reason: 'Page looks login-gated and no static media was visible',
      elapsedMs,
      signals
    });
  }

  if (signals.hasMediaUrl || signals.hasVideoTag || signals.hasOgVideo) {
    return makeResult(url, {
      finalUrl,
      route: 'page-scrape',
      type: 'static-media',
      confidence: 0.86,
      source: 'probe',
      reason: 'Static HTML exposes media tags or media URLs',
      elapsedMs,
      signals
    });
  }

  if (signals.hasIframe) {
    return makeResult(url, {
      finalUrl,
      route: 'page-scrape',
      type: 'iframe-player',
      confidence: 0.72,
      source: 'probe',
      reason: 'Static HTML exposes an iframe player to follow',
      elapsedMs,
      signals
    });
  }

  if (signals.hasPlayerConfig || (signals.hasScriptApp && signals.looksLikeVideoPage)) {
    return makeResult(url, {
      finalUrl,
      route: 'headless',
      type: 'browser-player',
      confidence: 0.64,
      source: 'probe',
      reason: 'Page has player/app signals but no static media URL',
      elapsedMs,
      signals
    });
  }

  if (signals.hasJsonLdVideo && signals.looksLikeVideoPage) {
    return makeResult(url, {
      finalUrl,
      route: 'ytdlp',
      type: 'metadata-only-video',
      confidence: 0.55,
      source: 'probe',
      reason: 'Page has video metadata but no direct media signal',
      elapsedMs,
      signals
    });
  }

  return makeResult(url, {
    finalUrl,
    route: 'ytdlp',
    type: 'generic-page',
    confidence: 0.4,
    source: 'probe',
    reason: 'No cheap media or browser-player signal matched',
    elapsedMs,
    signals
  });
}

function probeUrl(url, options, redirectCount) {
  const opts = options || {};
  const redirectsLeft = redirectCount == null ? MAX_REDIRECTS : redirectCount;
  const startedAt = Date.now();
  const timeoutMs = Number(opts.timeoutMs || DEFAULT_TIMEOUT_MS);
  const maxBytes = Number(opts.maxBytes || DEFAULT_MAX_BYTES);

  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      resolve({ finalUrl: url, statusCode: 0, headers: {}, body: '', error: error.message, elapsedMs: Date.now() - startedAt });
      return;
    }

    const client = parsed.protocol === 'http:' ? http : https;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      result.elapsedMs = result.elapsedMs == null ? Date.now() - startedAt : result.elapsedMs;
      resolve(result);
    };

    const request = client.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      timeout: timeoutMs,
      headers: {
        'User-Agent': opts.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
        'Connection': 'close'
      }
    }, (response) => {
      const statusCode = Number(response.statusCode || 0);
      const redirect = response.headers.location;
      if ([301, 302, 303, 307, 308].includes(statusCode) && redirect && redirectsLeft > 0) {
        settled = true;
        response.resume();
        const nextUrl = redirect.startsWith('http') ? redirect : new URL(redirect, url).toString();
        probeUrl(nextUrl, opts, redirectsLeft - 1).then(resolve);
        return;
      }

      const contentType = String(response.headers['content-type'] || '');
      if (isMediaContentType(contentType)) {
        response.resume();
        finish({ finalUrl: url, statusCode, headers: response.headers, body: '' });
        return;
      }

      const chunks = [];
      let bytes = 0;
      const collectBody = isHtmlLikeContentType(contentType) || statusCode >= 400;

      response.on('data', (chunk) => {
        if (settled) return;
        bytes += chunk.length;
        if (collectBody && bytes <= maxBytes) chunks.push(Buffer.from(chunk));
        if (bytes >= maxBytes) {
          response.destroy();
          finish({
            finalUrl: url,
            statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        }
      });
      response.on('end', () => {
        finish({
          finalUrl: url,
          statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
      response.on('error', (error) => {
        finish({
          finalUrl: url,
          statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          error: error.message
        });
      });
    });

    request.on('timeout', () => {
      request.destroy(new Error('Probe timeout after ' + timeoutMs + 'ms'));
    });
    request.on('error', (error) => {
      finish({ finalUrl: url, statusCode: 0, headers: {}, body: '', error: error.message });
    });
    request.end();
  });
}

function resolveHtml(url, html, meta) {
  const opts = meta || {};
  return resolveProbe(url, {
    finalUrl: opts.finalUrl || url,
    statusCode: opts.statusCode || 200,
    headers: opts.headers || { 'content-type': 'text/html' },
    body: html || '',
    elapsedMs: opts.elapsedMs || 0,
    error: opts.error || null
  });
}

async function resolveSite(url, options) {
  const opts = options || {};
  const startedAt = Date.now();
  const host = normalizeHost(url);

  if (isDirectMediaUrl(url)) {
    return makeResult(url, {
      route: 'direct',
      type: 'direct-media',
      confidence: 0.98,
      source: 'url',
      reason: 'URL has a direct media extension',
      elapsedMs: Date.now() - startedAt,
      signals: { directUrl: true }
    });
  }

  const profileModule = opts.siteProfiles || null;
  if (!opts.ignoreKnownProfile && profileModule && typeof profileModule.getRecommendation === 'function') {
    const recommendation = routeFromRecommendation(profileModule.getRecommendation(url));
    if (recommendation) {
      return makeResult(url, {
        route: recommendation,
        type: 'known-profile',
        confidence: 0.94,
        source: 'site-profile',
        reason: 'Learned/default profile for ' + host + ' recommends ' + recommendation,
        elapsedMs: Date.now() - startedAt,
        signals: { knownProfile: true }
      });
    }
  }

  if (shouldPreferYtDlpImpersonate(url)) {
    return makeResult(url, {
      route: 'ytdlp-impersonate',
      type: 'known-ytdlp-impersonate-host',
      confidence: 0.9,
      source: 'native-host',
      reason: 'Host works through yt-dlp impersonation and can expose ad media in browser fallback',
      elapsedMs: Date.now() - startedAt,
      signals: { nativeHost: true, impersonate: true }
    });
  }

  if (shouldPreferYtDlpFirst(url)) {
    return makeResult(url, {
      route: 'ytdlp',
      type: 'known-ytdlp-host',
      confidence: 0.88,
      source: 'native-host',
      reason: 'Host is known to work fastest through yt-dlp before page probing',
      elapsedMs: Date.now() - startedAt,
      signals: { nativeHost: true }
    });
  }

  const probe = await probeUrl(url, opts);
  const result = resolveProbe(url, probe);
  result.elapsedMs = Date.now() - startedAt;
  return result;
}

module.exports = {
  normalizeHost,
  routeFromRecommendation,
  shouldPreferYtDlpFirst,
  shouldPreferYtDlpImpersonate,
  isDirectMediaUrl,
  classifyHtml,
  resolveHtml,
  probeUrl,
  resolveSite
};
