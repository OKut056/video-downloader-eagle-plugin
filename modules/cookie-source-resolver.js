const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const commandUtils = require('./command-utils');
const headless = require('./headless-extractor');

const BROWSER_COOKIE_PROFILES = {
  opera: {
    roots: [
      path.join(process.env.APPDATA || '', 'Opera Software', 'Opera GX Stable'),
      path.join(process.env.APPDATA || '', 'Opera Software', 'Opera Stable')
    ],
    cookieRel: path.join('Default', 'Network', 'Cookies'),
    localStateRel: 'Local State',
    name: 'Opera'
  },
  chrome: {
    roots: [path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data')],
    cookieRel: path.join('Default', 'Network', 'Cookies'),
    localStateRel: 'Local State',
    name: 'Chrome'
  },
  edge: {
    roots: [path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data')],
    cookieRel: path.join('Default', 'Network', 'Cookies'),
    localStateRel: 'Local State',
    name: 'Edge'
  },
  brave: {
    roots: [path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware', 'Brave-Browser', 'User Data')],
    cookieRel: path.join('Default', 'Network', 'Cookies'),
    localStateRel: 'Local State',
    name: 'Brave'
  }
};

const DEFAULT_BROWSER_ORDER = ['chrome', 'edge', 'brave', 'opera'];
const CDP_COOKIE_BROWSER_IDS = ['chrome', 'edge', 'brave'];
const BROWSER_EXECUTABLES = {
  chrome: [
    path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  ],
  edge: [
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ],
  brave: [
    path.join(process.env.PROGRAMFILES || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
  ]
};
const YOUTUBE_AUTH_COOKIE_NAMES = [
  'LOGIN_INFO',
  'SID',
  'HSID',
  'SSID',
  'APISID',
  'SAPISID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
  '__Secure-1PSIDCC',
  '__Secure-3PSIDCC'
];
const YOUTUBE_COOKIE_DOMAINS = ['youtube.com', 'google.com'];
const NEGATIVE_CACHE_MS = 60 * 1000;
const negativeCache = new Map();

function getLog(opts) {
  const fallback = { info() {}, warn() {}, error() {} };
  return (opts && opts.log) || (typeof eagle !== 'undefined' && eagle.log) || fallback;
}

function isYouTubeUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    return host === 'youtube.com'
      || host === 'youtu.be'
      || host === 'music.youtube.com'
      || host.endsWith('.youtube.com');
  } catch {
    return false;
  }
}

function uniq(values) {
  return Array.from(new Set(values.filter(Boolean)));
}

function getBrowserCookiePaths(browserId) {
  return BROWSER_COOKIE_PROFILES[browserId] || null;
}

function getBrowserCookieArg(browserId) {
  if (browserId === 'opera') {
    const gxProfile = path.join(process.env.APPDATA || '', 'Opera Software', 'Opera GX Stable');
    if (fs.existsSync(gxProfile)) return 'opera:' + gxProfile;
  }
  return browserId;
}

function getBrowserDisplayName(browserId) {
  const profile = BROWSER_COOKIE_PROFILES[browserId];
  return profile ? profile.name : browserId;
}

function safeExists(filePath) {
  try { return !!filePath && fs.existsSync(filePath); } catch { return false; }
}

function sanitizeName(value) {
  return String(value || '').replace(/[^a-z0-9_-]+/gi, '_').slice(0, 60) || 'profile';
}

function getBrowserRoots(browserId, opts) {
  const config = getBrowserCookiePaths(browserId);
  if (!config) return [];
  const overrides = opts && opts.browserProfileRoots && opts.browserProfileRoots[browserId];
  const roots = Array.isArray(overrides) ? overrides : config.roots;
  return uniq(roots || []).filter(root => safeExists(root));
}

function readProfileInfoCache(root, config) {
  try {
    const localStatePath = path.join(root, config.localStateRel || 'Local State');
    if (!safeExists(localStatePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
    const cache = parsed && parsed.profile && parsed.profile.info_cache;
    return cache && typeof cache === 'object' ? cache : {};
  } catch {
    return {};
  }
}

function listSubdirectories(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name);
  } catch {
    return [];
  }
}

function isLikelyChromiumProfileDirectory(name) {
  return name === 'Default'
    || /^Profile \d+$/i.test(name)
    || name === 'Guest Profile';
}

function getProfileDirectories(root, infoCache) {
  const fromLocalState = Object.keys(infoCache || {});
  const fromDisk = listSubdirectories(root).filter(name => {
    if (name === 'System Profile') return false;
    return isLikelyChromiumProfileDirectory(name) || !!(infoCache && infoCache[name]);
  });
  return uniq(['Default', ...fromLocalState, ...fromDisk]);
}

function findProfileCookieDb(root, profileDirectory) {
  const profileRoot = path.join(root, profileDirectory);
  const candidates = [
    { filePath: path.join(profileRoot, 'Network', 'Cookies'), rel: path.join('Network', 'Cookies') },
    { filePath: path.join(profileRoot, 'Cookies'), rel: 'Cookies' }
  ];
  return candidates.find(candidate => safeExists(candidate.filePath)) || null;
}

function findRootCookieDb(root) {
  const candidates = [
    { filePath: path.join(root, 'Network', 'Cookies'), rel: path.join('Network', 'Cookies'), profileDirectory: 'Default' },
    { filePath: path.join(root, 'Cookies'), rel: 'Cookies', profileDirectory: 'Default' },
    { filePath: path.join(root, 'Default', 'Network', 'Cookies'), rel: path.join('Network', 'Cookies'), profileDirectory: 'Default' },
    { filePath: path.join(root, 'Default', 'Cookies'), rel: 'Cookies', profileDirectory: 'Default' }
  ];
  return candidates.find(candidate => safeExists(candidate.filePath)) || null;
}

function buildProfileCandidate(browserId, root, profileDirectory, cookieDbPath, profileCookieRel, info) {
  const config = getBrowserCookiePaths(browserId);
  const browserName = getBrowserDisplayName(browserId);
  const profileInfo = info || {};
  const displayName = profileInfo.name || profileInfo.gaia_name || profileInfo.shortcut_name || profileDirectory || browserName;
  const userName = profileInfo.user_name || profileInfo.gaia_name || '';
  return {
    browserId,
    browserName,
    root,
    localStatePath: root && config ? path.join(root, config.localStateRel || 'Local State') : null,
    profileDirectory: profileDirectory || 'Default',
    profileName: displayName,
    displayName,
    userName,
    cookieDbPath,
    profileCookieRel: profileCookieRel || path.join('Network', 'Cookies')
  };
}

function getBrowserProfileCandidates(browserId, opts) {
  const config = getBrowserCookiePaths(browserId);
  if (!config) return [];

  const overridePath = opts && opts.cookieDbPaths && opts.cookieDbPaths[browserId];
  if (overridePath) {
    return [
      buildProfileCandidate(
        browserId,
        path.dirname(path.dirname(path.dirname(overridePath))),
        (opts && opts.cookieProfileDirectories && opts.cookieProfileDirectories[browserId]) || 'Default',
        overridePath,
        path.join('Network', 'Cookies'),
        null
      )
    ];
  }

  const candidates = [];
  for (const root of getBrowserRoots(browserId, opts)) {
    const infoCache = readProfileInfoCache(root, config);
    if (browserId === 'opera') {
      const rootCookie = findRootCookieDb(root);
      if (rootCookie) {
        candidates.push(buildProfileCandidate(
          browserId,
          root,
          rootCookie.profileDirectory,
          rootCookie.filePath,
          rootCookie.rel,
          infoCache[rootCookie.profileDirectory] || null
        ));
      }
      continue;
    }

    for (const profileDirectory of getProfileDirectories(root, infoCache)) {
      const cookieDb = findProfileCookieDb(root, profileDirectory);
      if (!cookieDb) continue;
      candidates.push(buildProfileCandidate(
        browserId,
        root,
        profileDirectory,
        cookieDb.filePath,
        cookieDb.rel,
        infoCache[profileDirectory] || null
      ));
    }
  }

  const seen = new Set();
  return candidates.filter(candidate => {
    const key = String(candidate.cookieDbPath || '').toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function getProfileSourceLabel(source) {
  if (!source) return '';
  const name = source.displayName || source.profileName || source.profileDirectory || '';
  const directory = source.profileDirectory || '';
  if (!name || name === directory) return directory ? ` profile "${directory}"` : '';
  return ` profile "${name}" (${directory})`;
}

function findBrowserExecutable(browserId) {
  const candidates = BROWSER_EXECUTABLES[browserId] || [];
  return candidates.find(candidate => {
    try { return fs.existsSync(candidate); } catch { return false; }
  }) || null;
}

function shouldUseCopiedProfileForExport(browserId) {
  return browserId === 'opera';
}

function resolveBrowserCookieArgForExport(browserId, copyDir, source) {
  if (copyDir && shouldUseCopiedProfileForExport(browserId)) {
    return browserId + ':' + copyDir;
  }
  if (source && source.browserId === browserId) {
    if (browserId === 'opera' && source.root) return browserId + ':' + source.root;
    if (source.profileDirectory && source.profileDirectory !== 'Default') {
      return browserId + ':' + source.profileDirectory;
    }
  }
  return getBrowserCookieArg(browserId);
}

function getBrowserProfileRoot(browserId) {
  const config = getBrowserCookiePaths(browserId);
  if (!config) return null;
  for (const root of config.roots) {
    if (root && fs.existsSync(root)) return root;
  }
  return null;
}

function getBrowserCookieDbPath(browserId) {
  const candidate = getBrowserProfileCandidates(browserId)[0];
  return candidate ? candidate.cookieDbPath : null;
}

function detectInstalledBrowserIds() {
  return DEFAULT_BROWSER_ORDER.filter(browserId => getBrowserProfileCandidates(browserId).length > 0);
}

function getCandidateBrowserProfiles(settings, opts) {
  const configured = settings && settings.cookieMethod === 'browser' ? settings.cookieBrowser : '';
  const requested = opts && Array.isArray(opts.browserIds) ? opts.browserIds : DEFAULT_BROWSER_ORDER;
  const configuredProfile = settings && (settings.cookieBrowserProfile || settings.cookieProfileDirectory || '');
  const profiles = [];
  uniq([configured, ...requested]).forEach(browserId => {
    getBrowserProfileCandidates(browserId, opts).forEach(candidate => {
      profiles.push(candidate);
    });
  });
  if (!configured || !configuredProfile) return profiles;
  return profiles.sort((a, b) => {
    const aMatch = a.browserId === configured && a.profileDirectory === configuredProfile ? 1 : 0;
    const bMatch = b.browserId === configured && b.profileDirectory === configuredProfile ? 1 : 0;
    return bMatch - aMatch;
  });
}

function normalizeCookieSource(sourceOrBrowserId, opts) {
  if (sourceOrBrowserId && typeof sourceOrBrowserId === 'object') return sourceOrBrowserId;
  const browserId = sourceOrBrowserId;
  const candidates = getBrowserProfileCandidates(browserId, opts);
  return candidates[0] || null;
}

function readCookieDbBuffer(sourceOrBrowserId, opts) {
  const log = getLog(opts);
  const source = normalizeCookieSource(sourceOrBrowserId, opts);
  const browserId = source && source.browserId ? source.browserId : String(sourceOrBrowserId || 'browser');
  const dbPath = source && source.cookieDbPath;
  if (!dbPath) return null;

  const profilePart = sanitizeName(source && source.profileDirectory);
  const tempCopy = path.join(os.tmpdir(), `eagle_cookie_scan_${browserId}_${profilePart}_${Date.now()}_${Math.random().toString(36).slice(2)}.db`);
  try {
    try {
      fs.copyFileSync(dbPath, tempCopy);
    } catch (copyErr) {
      commandUtils.copyFileViaPowerShell(dbPath, tempCopy, { timeout: 2500 });
    }
    return fs.readFileSync(tempCopy);
  } catch (err) {
    log.warn('Cookie scan failed for ' + browserId + ': ' + (err.message || String(err)));
    return null;
  } finally {
    try { if (fs.existsSync(tempCopy)) fs.unlinkSync(tempCopy); } catch {}
  }
}

function bufferIncludesText(buffer, text) {
  return !!buffer && buffer.includes(Buffer.from(text));
}

function scoreOneYouTubeCookieDb(source, opts) {
  const buffer = readCookieDbBuffer(source, opts);
  if (!buffer) return null;

  const domains = YOUTUBE_COOKIE_DOMAINS.filter(domain => bufferIncludesText(buffer, domain));
  const authCookies = YOUTUBE_AUTH_COOKIE_NAMES.filter(name => bufferIncludesText(buffer, name));
  const hasYouTubeCookie = domains.includes('youtube.com');
  const hasGoogleCookie = domains.includes('google.com');
  const hasLoginInfo = authCookies.includes('LOGIN_INFO');
  const hasSecureSession = authCookies.some(name => name.startsWith('__Secure-') && name.includes('SID'));
  const hasGoogleSession = authCookies.some(name => ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID'].includes(name));

  let score = 0;
  if (hasYouTubeCookie) score += 20;
  if (hasGoogleCookie) score += 10;
  if (hasLoginInfo) score += 50;
  if (hasSecureSession) score += 35;
  if (hasGoogleSession) score += 25;
  score += authCookies.length;

  return {
    browserId: source.browserId,
    browserName: source.browserName || getBrowserDisplayName(source.browserId),
    root: source.root,
    profileDirectory: source.profileDirectory,
    profileName: source.profileName,
    displayName: source.displayName,
    userName: source.userName,
    cookieDbPath: source.cookieDbPath,
    profileCookieRel: source.profileCookieRel,
    domains,
    authCookies,
    hasAuthCookie: hasLoginInfo || hasSecureSession || hasGoogleSession,
    score
  };
}

function scoreYouTubeCookieDb(sourceOrBrowserId, opts) {
  if (sourceOrBrowserId && typeof sourceOrBrowserId === 'object') {
    return scoreOneYouTubeCookieDb(sourceOrBrowserId, opts);
  }

  const candidates = getBrowserProfileCandidates(sourceOrBrowserId, opts);
  if (candidates.length === 0) return null;
  const scored = candidates
    .map(candidate => scoreOneYouTubeCookieDb(candidate, opts))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  return scored[0] || null;
}

function hasYouTubeAuthCookieFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const text = fs.readFileSync(filePath, 'utf8');
    return YOUTUBE_AUTH_COOKIE_NAMES.some(name => text.includes('\t' + name + '\t'));
  } catch {
    return false;
  }
}

function escapeNetscapeCookieValue(value) {
  return String(value == null ? '' : value).replace(/[\r\n\t]/g, ' ');
}

function cookieMatchesDomain(cookie, domains) {
  const cookieDomain = String(cookie && cookie.domain || '').replace(/^\./, '').toLowerCase();
  return domains.some(domain => cookieDomain === domain || cookieDomain.endsWith('.' + domain));
}

function writeCookiesTxt(cookies, filePath) {
  if (!Array.isArray(cookies) || cookies.length === 0) return false;
  const lines = [
    '# Netscape HTTP Cookie File',
    '# Generated by Video Downloader'
  ];
  cookies.forEach(cookie => {
    if (!cookie || !cookie.name || !cookie.domain) return;
    const domain = String(cookie.domain);
    const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const cookiePath = cookie.path || '/';
    const secure = cookie.secure ? 'TRUE' : 'FALSE';
    const expires = Number(cookie.expires || cookie.expirationDate || 0);
    const expiryText = Number.isFinite(expires) && expires > 0 ? String(Math.floor(expires)) : '0';
    lines.push([
      domain,
      includeSubdomains,
      cookiePath,
      secure,
      expiryText,
      escapeNetscapeCookieValue(cookie.name),
      escapeNetscapeCookieValue(cookie.value)
    ].join('\t'));
  });
  if (lines.length <= 2) return false;
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
  return true;
}

function copyFileBestEffort(sourcePath, destinationPath, timeout) {
  try {
    fs.copyFileSync(sourcePath, destinationPath);
    return true;
  } catch (copyErr) {
    try {
      commandUtils.copyFileViaPowerShell(sourcePath, destinationPath, { timeout: timeout || 2500 });
      return true;
    } catch {
      return false;
    }
  }
}

function createChromiumCookieSnapshot(sourceOrBrowserId, opts) {
  const source = normalizeCookieSource(sourceOrBrowserId, opts);
  const browserId = source && source.browserId;
  const config = getBrowserCookiePaths(browserId);
  const root = source && source.root;
  const cookieDbPath = source && source.cookieDbPath;
  if (!config || !root || !cookieDbPath) return null;

  const profileDirectory = source.profileDirectory || 'Default';
  const profileCookieRel = source.profileCookieRel || path.join('Network', 'Cookies');
  const userDataDir = path.join(
    (opts && opts.tempDir) || os.tmpdir(),
    `eagle_cdp_cookie_${browserId}_${sanitizeName(profileDirectory)}_${Date.now()}_${Math.random().toString(36).slice(2)}`
  );
  const destCookiePath = path.join(userDataDir, profileDirectory, profileCookieRel);
  fs.mkdirSync(path.dirname(destCookiePath), { recursive: true });

  const localStateSrc = path.join(root, config.localStateRel || 'Local State');
  const localStateDest = path.join(userDataDir, 'Local State');
  if (fs.existsSync(localStateSrc)) copyFileBestEffort(localStateSrc, localStateDest, 2500);
  try { fs.writeFileSync(path.join(userDataDir, 'First Run'), ''); } catch {}

  if (!copyFileBestEffort(cookieDbPath, destCookiePath, 3500)) {
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    return null;
  }
  for (const ext of ['-journal', '-wal', '-shm']) {
    const src = cookieDbPath + ext;
    if (!fs.existsSync(src)) continue;
    copyFileBestEffort(src, destCookiePath + ext, 1500);
  }

  return { userDataDir, profileDirectory };
}

async function exportBrowserCookiesViaCdp(source, opts) {
  if (!CDP_COOKIE_BROWSER_IDS.includes(source.browserId)) return null;
  const browserPath = findBrowserExecutable(source.browserId);
  if (!browserPath) return { ok: false, reason: 'browser executable not found' };
  const snapshot = createChromiumCookieSnapshot(source, opts);
  if (!snapshot) return { ok: false, reason: 'cookie snapshot failed' };

  const exportPath = path.join(
    (opts && opts.tempDir) || os.tmpdir(),
    `eagle_auto_cookies_cdp_${source.browserId}_${sanitizeName(source.profileDirectory)}_${Date.now()}.txt`
  );
  try {
    const cookies = await headless.getCookiesFromChromiumUserDataDir(browserPath, snapshot.userDataDir, {
      profileDirectory: snapshot.profileDirectory,
      timeoutMs: (opts && opts.timeoutMs) || 12000,
      url: 'https://www.youtube.com/',
      settleMs: 1000
    });
    const youtubeCookies = cookies.filter(cookie => cookieMatchesDomain(cookie, YOUTUBE_COOKIE_DOMAINS));
    if (writeCookiesTxt(youtubeCookies, exportPath) && hasYouTubeAuthCookieFile(exportPath)) {
      return { ok: true, filePath: exportPath, output: 'cdp:' + youtubeCookies.length + ' cookies' };
    }
    try { if (fs.existsSync(exportPath)) fs.unlinkSync(exportPath); } catch {}
    const authNames = youtubeCookies.map(cookie => cookie && cookie.name).filter(Boolean);
    return { ok: false, reason: 'CDP found no usable YouTube auth cookies (' + youtubeCookies.length + '/' + cookies.length + ' cookies, names=' + authNames.slice(0, 8).join(',') + ')' };
  } catch (err) {
    try { if (fs.existsSync(exportPath)) fs.unlinkSync(exportPath); } catch {}
    return { ok: false, reason: 'CDP cookie export failed: ' + (err.message || String(err)) };
  } finally {
    try { fs.rmSync(snapshot.userDataDir, { recursive: true, force: true }); } catch {}
  }
}

function exportBrowserCookiesViaYtDlp(source, opts) {
  return new Promise((resolve) => {
    if (!opts || !opts.ytDlpPath) return resolve(null);

    const timeoutMs = opts.timeoutMs || 7000;
    const tempDir = opts.tempDir || os.tmpdir();
    const exportPath = path.join(tempDir, `eagle_auto_cookies_${source.browserId}_${sanitizeName(source.profileDirectory)}_${Date.now()}.txt`);
    const cookieArg = source.cookieArg || resolveBrowserCookieArgForExport(source.browserId, null, source);
    const args = [
      '--cookies-from-browser', cookieArg,
      '--cookies', exportPath,
      '--skip-download',
      '--simulate',
      '--quiet',
      '--no-warnings',
      '--no-colors',
      'https://www.youtube.com/'
    ];

    let settled = false;
    let output = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const killProcessTree = () => {
      try { if (proc.stdout) proc.stdout.destroy(); } catch {}
      try { if (proc.stderr) proc.stderr.destroy(); } catch {}
      if (process.platform === 'win32' && proc.pid) {
        try {
          execFileSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 3000
          });
        } catch {
          try { proc.kill(); } catch {}
        }
      } else {
        try { proc.kill('SIGKILL'); } catch {}
      }
      try { proc.unref(); } catch {}
    };

    const proc = spawn(opts.ytDlpPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });

    const timer = setTimeout(() => {
      killProcessTree();
      try { if (fs.existsSync(exportPath) && !hasYouTubeAuthCookieFile(exportPath)) fs.unlinkSync(exportPath); } catch {}
      finish({ ok: false, reason: 'cookie export timed out', output });
    }, timeoutMs);

    proc.stdout.on('data', data => { output += data.toString(); });
    proc.stderr.on('data', data => { output += data.toString(); });
    proc.on('error', err => {
      try { if (fs.existsSync(exportPath)) fs.unlinkSync(exportPath); } catch {}
      finish({ ok: false, reason: err.message || String(err), output });
    });
    proc.on('close', code => {
      if (hasYouTubeAuthCookieFile(exportPath)) {
        finish({ ok: true, filePath: exportPath, output, code });
        return;
      }
      try { if (fs.existsSync(exportPath)) fs.unlinkSync(exportPath); } catch {}
      finish({ ok: false, reason: code === 0 ? 'no YouTube auth cookies exported' : 'cookie export failed', output });
    });
  });
}

async function exportBrowserCookies(source, opts) {
  let ytdlpResult = null;
  if (opts && opts.ytDlpPath) {
    ytdlpResult = await exportBrowserCookiesViaYtDlp(source, opts);
    if (ytdlpResult && ytdlpResult.ok) return ytdlpResult;
  }

  const lowerOutput = String((ytdlpResult && ytdlpResult.output) || '').toLowerCase();
  const shouldTryCdp = CDP_COOKIE_BROWSER_IDS.includes(source.browserId)
    && (!ytdlpResult || !ytdlpResult.ok)
    && (lowerOutput.includes('dpapi') || lowerOutput.includes('app-bound') || lowerOutput.includes('decrypt') || lowerOutput === '');
  if (!shouldTryCdp) return ytdlpResult;

  const cdpResult = await exportBrowserCookiesViaCdp(source, opts);
  return cdpResult || ytdlpResult;
}

async function resolveCookieSourceForUrl(url, opts) {
  const options = opts || {};
  const log = getLog(options);
  if (!isYouTubeUrl(url)) return null;

  const cacheKey = 'youtube.com';
  const cachedFailureAt = negativeCache.get(cacheKey);
  if (cachedFailureAt && Date.now() - cachedFailureAt < NEGATIVE_CACHE_MS) {
    return null;
  }

  const settings = options.settings || {};
  const candidates = getCandidateBrowserProfiles(settings, options)
    .map(candidate => scoreYouTubeCookieDb(candidate, options))
    .filter(candidate => candidate && candidate.hasAuthCookie)
    .sort((a, b) => b.score - a.score);

  if (candidates.length === 0) {
    negativeCache.set(cacheKey, Date.now());
    return null;
  }

  const source = candidates[0];
  const copyDir = shouldUseCopiedProfileForExport(source.browserId) && typeof options.ensureCookieCopy === 'function'
    ? options.ensureCookieCopy(source.browserId)
    : null;
  source.cookieArg = resolveBrowserCookieArgForExport(source.browserId, copyDir, source);
  source.copiedProfile = !!copyDir;

  log.info('Detected likely YouTube auth cookies in ' + source.browserName + getProfileSourceLabel(source) + '; exporting with short timeout');
  const exported = await exportBrowserCookies(source, {
    ytDlpPath: options.ytDlpPath,
    tempDir: options.tempDir,
    timeoutMs: options.timeoutMs
  });

  if (exported && exported.ok) {
    return {
      source: 'auto-browser',
      browserId: source.browserId,
      browserName: source.browserName,
      profileDirectory: source.profileDirectory,
      profileName: source.profileName,
      args: ['--cookies', exported.filePath],
      tempFile: exported.filePath,
      authCookies: source.authCookies,
      copiedProfile: source.copiedProfile
    };
  }

  const reason = exported && exported.reason ? exported.reason : 'cookie export failed';
  log.warn('Detected ' + source.browserName + getProfileSourceLabel(source) + ' cookies but could not export usable YouTube auth cookies: ' + reason);
  negativeCache.set(cacheKey, Date.now());
  return null;
}

function clearCookieSourceCache() {
  negativeCache.clear();
}

module.exports = {
  clearCookieSourceCache,
  detectInstalledBrowserIds,
  exportBrowserCookiesViaCdp,
  findBrowserExecutable,
  getBrowserCookieArg,
  getBrowserCookieDbPath,
  getBrowserCookiePaths,
  getBrowserProfileCandidates,
  hasYouTubeAuthCookieFile,
  isYouTubeUrl,
  resolveCookieSourceForUrl,
  resolveBrowserCookieArgForExport,
  scoreYouTubeCookieDb,
  writeCookiesTxt
};
