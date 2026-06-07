const CONTENT_FILTER_VERSION = 2;

const ADULT_DOMAINS = new Set([
  'pornhub.com', 'xvideos.com', 'xnxx.com', 'xhamster.com', 'redtube.com',
  'youporn.com', 'tube8.com', 'spankbang.com', 'eporner.com', 'tnaflix.com',
  'hqporner.com', 'thumbzilla.com', 'beeg.com', 'porn.com', 'ixxx.com',
  'porntrex.com', 'fapello.com', 'rule34video.com', 'rule34.xxx', 'e621.net',
  'nhentai.net', 'hanime.tv', 'hentaihaven.xxx', 'fakku.net', 'hitomi.la',
  'gelbooru.com', 'danbooru.donmai.us', 'sankakucomplex.com',
  'javlibrary.com', 'javdb.com', 'missav.com', 'supjav.com',
  'onlyfans.com', 'fansly.com', 'manyvids.com', 'chaturbate.com',
  'stripchat.com', 'cam4.com', 'bongacams.com',
  'motherless.com', 'heavy-r.com', 'efukt.com', 'redgifs.com',
  'erome.com', 'thisvid.com', 'hclips.com', 'drtuber.com', 'xgroovy.com',
  'sex.com', 'brazzers.com', 'bellesa.co', 'faphouse.com', 'xhamsterlive.com',
  'pmvhaven.com'
]);

const EXPLICIT_ACTION_PATTERN = /\b(blowjob|handjob|cumshot|gangbang|bdsm)\b/i;
const STRONG_TEXT_PATTERN = /\b(porn(?:o|star|ographic)?|xxx|nsfw|hentai|blowjob|handjob|cumshot|gangbang|masturbat\w*|orgasm|bdsm|onlyfans|fansly)\b/i;
const SAFE_METAPHOR_PATTERN = /\b(food|earth|nature|room|design|architecture|map|chart|data|history|space|car|bike|guitar|audio|gear|shoe|plant|wallpaper|organization|productivity|book|tech)\s+porn\b|\bearthporn|foodporn|roomporn|designporn|architectureporn|mapporn|dataporn|spaceporn\b/i;
const SAFE_CONTEXT_PATTERN = /\b(education|educational|explained|documentary|history|news|policy|law|lawsuit|ban|economy|creator economy|interview|podcast|therapy|addiction|recovery|medical|health|cancer|anatomy|biology|research|study)\b/i;
const URL_PATH_PATTERN = /(?:^|[\/_.-])(porn|xxx|nsfw|hentai|onlyfans|fansly|cumshot|gangbang)(?:$|[\/_.-])/i;
const TAG_KEYWORDS = new Set(['porn', 'porno', 'xxx', 'nsfw', 'hentai', '18+', 'r18', 'r-18']);

function normalizeScore(value) {
  const number = Number(value || 0);
  if (!Number.isFinite(number) || number < 0) return 0;
  return number > 1 ? 1 : number;
}

function normalizeScores(scores) {
  const source = scores || {};
  return {
    drawing: normalizeScore(source.drawing),
    hentai: normalizeScore(source.hentai),
    neutral: normalizeScore(source.neutral),
    porn: normalizeScore(source.porn),
    sexy: normalizeScore(source.sexy)
  };
}

function classifyScores(scores) {
  const normalized = normalizeScores(scores);
  const porn = normalized.porn;
  const hentai = normalized.hentai;
  const sexy = normalized.sexy;
  const explicit = porn + hentai;
  const safe = normalized.neutral + normalized.drawing;

  if (porn >= 0.35) return { nsfw: true, reason: 'image:porn', confidence: porn, scores: normalized };
  if (hentai >= 0.35) return { nsfw: true, reason: 'image:hentai', confidence: hentai, scores: normalized };
  if (explicit >= 0.45) return { nsfw: true, reason: 'image:explicit', confidence: explicit, scores: normalized };
  if (sexy >= 0.85 && explicit >= 0.12) return { nsfw: true, reason: 'image:sexual', confidence: sexy + explicit, scores: normalized };
  if (sexy >= 0.92 && safe < 0.25) return { nsfw: true, reason: 'image:sexual', confidence: sexy, scores: normalized };

  return { nsfw: false, reason: 'image:clear', confidence: Math.max(safe, 1 - explicit - sexy), scores: normalized };
}

function getDomain(url) {
  try {
    return new URL(String(url || '')).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

function isAdultDomain(domain) {
  if (!domain) return false;
  if (ADULT_DOMAINS.has(domain)) return true;
  const parts = String(domain).toLowerCase().split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    if (ADULT_DOMAINS.has(parts.slice(i).join('.'))) return true;
  }
  return false;
}

function hasStrongText(value) {
  const text = String(value || '');
  if (!STRONG_TEXT_PATTERN.test(text)) return false;
  if (EXPLICIT_ACTION_PATTERN.test(text)) return true;
  if (SAFE_METAPHOR_PATTERN.test(text)) return false;
  return !SAFE_CONTEXT_PATTERN.test(text);
}

function hasTagSignal(tags) {
  const values = Array.isArray(tags) ? tags : String(tags || '').split(/[,\s]+/);
  return values.some((tag) => TAG_KEYWORDS.has(String(tag || '').replace(/^#/, '').toLowerCase()));
}

function hasUnsafeUrlPath(url) {
  try {
    const parsed = new URL(String(url || ''));
    return URL_PATH_PATTERN.test(decodeURIComponent(parsed.pathname || ''));
  } catch {
    return false;
  }
}

function hasSafeContext(item, meta) {
  const text = [
    item && (item.name || item.displayName || ''),
    item && item.metaDescription,
    meta && meta.description,
    Array.isArray(meta && meta.tags) ? meta.tags.join(' ') : meta && meta.tags,
    Array.isArray(meta && meta.categories) ? meta.categories.join(' ') : meta && meta.categories
  ].filter(Boolean).join(' ');
  return SAFE_METAPHOR_PATTERN.test(text) || (SAFE_CONTEXT_PATTERN.test(text) && !EXPLICIT_ACTION_PATTERN.test(text));
}

function evaluateItem(item) {
  if (!item) return { nsfw: false, reason: 'empty' };

  const meta = item.meta || item.richMeta || {};
  if (Number(meta.ageLimit || meta.age_limit || 0) >= 18) return { nsfw: true, reason: 'metadata:age-limit' };

  const domain = getDomain(item.url);
  if (isAdultDomain(domain)) return { nsfw: true, reason: 'domain:' + domain };

  const name = item.name || item.displayName || '';
  if (hasStrongText(name)) return { nsfw: true, reason: 'text:title' };

  const desc = meta.description || item.metaDescription || '';
  if (hasStrongText(desc)) return { nsfw: true, reason: 'text:description' };

  if (hasTagSignal(meta.tags) || hasTagSignal(meta.categories) || hasTagSignal(item.metaTags) || hasTagSignal(item.metaCategories)) {
    return { nsfw: true, reason: 'text:tag' };
  }

  if (item.nsfwScores) {
    return classifyScores(item.nsfwScores);
  }

  if (hasSafeContext(item, meta)) return { nsfw: false, reason: 'safe-context' };
  if (hasUnsafeUrlPath(item.url)) return { nsfw: true, reason: 'url:path' };
  if (item.nsfwDetected === true) return { nsfw: true, reason: 'legacy:image' };
  return { nsfw: false, reason: 'clear' };
}

module.exports = {
  ADULT_DOMAINS,
  CONTENT_FILTER_VERSION,
  TAG_KEYWORDS,
  classifyScores,
  evaluateItem,
  getDomain,
  hasStrongText,
  hasTagSignal,
  hasUnsafeUrlPath,
  isAdultDomain,
  normalizeScores
};
