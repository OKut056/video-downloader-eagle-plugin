const https = require('https');
const http = require('http');
const path = require('path');
const { execFile } = require('child_process');
const processRegistry = require('./process-registry');

const DEFAULT_TIMEOUT_MS = 15000;
const FALLBACK_API_HOSTS = ['api.fxtwitter.com', 'api.vxtwitter.com'];

function isXPostUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    return (host === 'x.com' || host === 'twitter.com') && /\/status\/\d+/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function getXPostId(url) {
  try {
    const match = new URL(url).pathname.match(/\/status\/(\d+)/i);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

function getXPostSyndicationUrl(url) {
  const id = getXPostId(url);
  if (!id) return '';
  // Split the integer so tweet IDs remain precise instead of losing digits as Number.
  const tweetId = BigInt(id);
  const divisor = 1000000000000000n;
  const hi = Number(tweetId / divisor);
  const lo = Number(tweetId % divisor) / 1e15;
  const token = ((hi + lo) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  return 'https://cdn.syndication.twimg.com/tweet-result?id=' + encodeURIComponent(id)
    + '&lang=en&token=' + encodeURIComponent(token);
}

function getXFallbackApiUrls(url) {
  const id = getXPostId(url);
  if (!id) return [];
  // The screen name is optional and ignored by both APIs. Sending only the
  // public post ID minimizes the data shared with a fallback provider.
  return FALLBACK_API_HOSTS.map(host => 'https://' + host + '/i/status/' + encodeURIComponent(id));
}

function getOriginalXImageUrl(value) {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'pbs.twimg.com') return value;
    parsed.searchParams.set('name', 'orig');
    if (!parsed.searchParams.get('format')) {
      const ext = path.extname(parsed.pathname).slice(1).toLowerCase();
      if (/^(?:jpe?g|png|webp|gif|avif)$/.test(ext)) {
        parsed.searchParams.set('format', ext === 'jpeg' ? 'jpg' : ext);
      }
    }
    return parsed.toString();
  } catch {
    return value;
  }
}

function isTrustedXImageUrl(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'pbs.twimg.com') return false;
    const ext = path.extname(parsed.pathname).toLowerCase();
    const format = String(parsed.searchParams.get('format') || '').toLowerCase();
    return /^\.(?:jpe?g|png|webp|gif|avif|bmp)$/.test(ext)
      || /^(?:jpe?g|png|webp|gif|avif|bmp)$/.test(format);
  } catch {
    return false;
  }
}

function isTrustedXVideoUrl(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'video.twimg.com') return false;
    return /\.(?:mp4|m3u8|webm)(?:$|[?#])/i.test(parsed.pathname + parsed.search);
  } catch {
    return false;
  }
}

function fetchJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const protocol = parsed.protocol === 'https:' ? https : http;
    const request = protocol.get({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      timeout: Number(options.timeoutMs || DEFAULT_TIMEOUT_MS),
      headers: {
        'User-Agent': options.userAgent || 'Eagle-Video-Downloader',
        'Accept': 'application/json'
      }
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error('HTTP ' + response.statusCode));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(new Error('Invalid JSON response: ' + err.message)); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('Timeout')));
    request.on('error', reject);
  });
}

function chooseSyndicationVideoUrl(media) {
  const variants = media && media.video_info && Array.isArray(media.video_info.variants)
    ? media.video_info.variants
    : [];
  return variants
    .filter(item => item && isTrustedXVideoUrl(item.url))
    .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0];
}

function uniqueMedia(items) {
  const seen = new Set();
  return items.filter(item => {
    if (!item || !item.url || seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });
}

function emptyPost(source) {
  return {
    source: source || '',
    images: [],
    videos: [],
    displayName: '',
    account: '',
    content: '',
    createdAt: '',
    thumbnail: ''
  };
}

function parseXPhotoResponse(output, url) {
  const post = emptyPost('x-graphql');
  const id = getXPostId(url);
  if (!id) return post;

  for (const line of output.split(/\r?\n/)) {
    // yt-dlp --dump-pages prints response bodies as standalone base64 lines.
    if (!/^[A-Za-z0-9+/]{32,}={0,2}$/.test(line)) continue;
    let data;
    try { data = JSON.parse(Buffer.from(line, 'base64').toString('utf8')); } catch { continue; }
    const result = data?.data?.tweetResult?.result;
    const tweet = result?.tweet || result;
    if (tweet?.rest_id !== id) continue;

    const media = tweet.legacy?.extended_entities?.media;
    // Only accept explicitly attached photos. Video posters, quoted posts,
    // and thumbnails from the account or timeline are separate objects.
    if (!Array.isArray(media) || media.some(item => item?.type !== 'photo')) return post;
    post.images = uniqueMedia(media
      .map(item => item.media_url_https)
      .filter(isTrustedXImageUrl)
      .map(url => ({ url: getOriginalXImageUrl(url), type: 'image' })));
    const author = tweet.core?.user_results?.result;
    post.displayName = author?.core?.name || author?.legacy?.name || '';
    post.account = author?.core?.screen_name || author?.legacy?.screen_name || '';
    post.content = tweet.legacy?.full_text || '';
    post.createdAt = tweet.legacy?.created_at || '';
    post.thumbnail = post.images[0]?.url || '';
    return post;
  }
  return post;
}

function resolveAuthenticatedXPhotos(url, options) {
  if (!isXPostUrl(url) || !options.cookieArgs.length) return Promise.resolve(emptyPost('x-graphql'));

  const args = [
    '--ignore-config', '--no-playlist', '--skip-download', '--dump-pages',
    '--socket-timeout', '8', '--retries', '0', '--extractor-retries', '0',
    '--encoding', 'utf-8', '--user-agent', options.userAgent,
    ...options.cookieArgs
  ];
  if (options.proxyUrl) args.push('--proxy', options.proxyUrl);
  args.push('https://x.com/i/status/' + getXPostId(url));

  return new Promise(resolve => {
    const key = options.queueItem ? 'x-photos-' + options.queueItem.id : null;
    const proc = execFile(options.ytDlpPath, args, {
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024
    }, (error, stdout) => {
      if (key) processRegistry.unregisterQueueProcess(options.queueItem, key);
      // Photo posts produce an expected nonzero exit. Never log the raw
      // response, which can contain data visible only to the signed-in account.
      resolve(error?.killed || error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        ? emptyPost('x-graphql')
        : parseXPhotoResponse(stdout, url));
    });
    if (key) processRegistry.registerQueueProcess(options.queueItem, key, proc);
  });
}

function normalizeSyndicationResponse(data) {
  const result = emptyPost('x-syndication');
  const images = [];
  const videos = [];
  const mediaDetails = Array.isArray(data && data.mediaDetails) ? data.mediaDetails : [];
  mediaDetails.forEach(media => {
    if (!media) return;
    if (media.type === 'photo' && media.media_url_https) {
      const url = getOriginalXImageUrl(media.media_url_https);
      if (isTrustedXImageUrl(url)) images.push({ url, type: 'image' });
      return;
    }
    if (media.type === 'video' || media.type === 'animated_gif') {
      const variant = chooseSyndicationVideoUrl(media);
      if (!variant) return;
      videos.push({
        url: variant.url,
        type: 'video',
        thumbnailUrl: isTrustedXImageUrl(media.media_url_https) ? media.media_url_https : '',
        duration: Number(media.video_info && media.video_info.duration_millis) || null,
        width: Number(media.original_info && media.original_info.width) || null,
        height: Number(media.original_info && media.original_info.height) || null
      });
    }
  });
  (Array.isArray(data && data.photos) ? data.photos : []).forEach(photo => {
    const url = getOriginalXImageUrl(photo && photo.url);
    if (isTrustedXImageUrl(url)) images.push({ url, type: 'image' });
  });
  const user = (data && data.user) || {};
  result.images = uniqueMedia(images);
  result.videos = uniqueMedia(videos);
  result.displayName = String(user.name || user.screen_name || '').trim();
  result.account = String(user.screen_name || '').trim();
  result.content = String((data && data.text) || '').trim();
  result.createdAt = String((data && data.created_at) || '').trim();
  result.thumbnail = (result.videos[0] && result.videos[0].thumbnailUrl)
    || (result.images[0] && result.images[0].url)
    || '';
  return result;
}

function normalizeApiMediaItem(item) {
  if (!item) return null;
  const url = String(item.url || '').trim();
  const rawType = String(item.type || '').toLowerCase();
  if ((rawType === 'image' || rawType === 'photo') && isTrustedXImageUrl(url)) {
    return { url: getOriginalXImageUrl(url), type: 'image' };
  }
  if ((rawType === 'video' || rawType === 'gif' || rawType === 'animated_gif' || !rawType) && isTrustedXVideoUrl(url)) {
    const size = item.size || {};
    return {
      url,
      type: 'video',
      thumbnailUrl: isTrustedXImageUrl(item.thumbnail_url) ? item.thumbnail_url : '',
      duration: Number(item.duration_millis != null ? item.duration_millis : item.duration) || null,
      width: Number(item.width != null ? item.width : size.width) || null,
      height: Number(item.height != null ? item.height : size.height) || null
    };
  }
  return null;
}

function normalizeFallbackApiResponse(data, source) {
  const result = emptyPost(source);
  let media = [];
  let author = {};
  if (data && data.tweet) {
    const tweet = data.tweet;
    author = tweet.author || {};
    const mediaGroup = tweet.media || {};
    media = Array.isArray(mediaGroup.all)
      ? mediaGroup.all
      : [].concat(Array.isArray(mediaGroup.videos) ? mediaGroup.videos : [], Array.isArray(mediaGroup.photos) ? mediaGroup.photos : []);
    result.content = String(tweet.text || '').trim();
    result.createdAt = String(tweet.created_at || '').trim();
    result.displayName = String(author.name || author.screen_name || '').trim();
    result.account = String(author.screen_name || '').trim();
  } else if (data) {
    media = Array.isArray(data.media_extended)
      ? data.media_extended
      : (Array.isArray(data.mediaURLs) ? data.mediaURLs.map(url => ({ url })) : []);
    result.content = String(data.text || '').trim();
    result.createdAt = String(data.date || '').trim();
    result.displayName = String(data.user_name || data.user_screen_name || '').trim();
    result.account = String(data.user_screen_name || '').trim();
  }
  const normalized = media.map(normalizeApiMediaItem).filter(Boolean);
  result.images = uniqueMedia(normalized.filter(item => item.type === 'image'));
  result.videos = uniqueMedia(normalized.filter(item => item.type === 'video'));
  result.thumbnail = (result.videos[0] && result.videos[0].thumbnailUrl)
    || (result.images[0] && result.images[0].url)
    || '';
  return result;
}

function hasMedia(post) {
  return !!(post && ((post.images && post.images.length) || (post.videos && post.videos.length)));
}

async function resolveXPost(url, options = {}) {
  if (!isXPostUrl(url)) return emptyPost('invalid');
  const errors = [];
  if (options.skipSyndication !== true) {
    try {
      const data = await fetchJson(getXPostSyndicationUrl(url), options);
      const post = normalizeSyndicationResponse(data);
      if (hasMedia(post) || !options.includeThirdParty) return post;
    } catch (err) {
      errors.push('x-syndication: ' + err.message);
      if (!options.includeThirdParty) {
        const post = emptyPost('x-syndication');
        post.errors = errors;
        return post;
      }
    }
  }
  if (options.includeThirdParty) {
    const endpoints = getXFallbackApiUrls(url);
    for (const endpoint of endpoints) {
      try {
        const data = await fetchJson(endpoint, options);
        const source = new URL(endpoint).hostname;
        const post = normalizeFallbackApiResponse(data, source);
        if (hasMedia(post)) return post;
        errors.push(source + ': no media');
      } catch (err) {
        errors.push(new URL(endpoint).hostname + ': ' + err.message);
      }
    }
  }
  const post = emptyPost('none');
  post.errors = errors;
  return post;
}

module.exports = {
  FALLBACK_API_HOSTS,
  isXPostUrl,
  getXPostId,
  getXPostSyndicationUrl,
  getXFallbackApiUrls,
  getOriginalXImageUrl,
  isTrustedXImageUrl,
  isTrustedXVideoUrl,
  normalizeSyndicationResponse,
  normalizeFallbackApiResponse,
  parseXPhotoResponse,
  resolveAuthenticatedXPhotos,
  resolveXPost
};
