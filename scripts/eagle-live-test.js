#!/usr/bin/env node
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_TIMEOUT_MS = 10000;
const EAGLE_API_BASE = process.env.EAGLE_API_BASE || 'http://127.0.0.1:41595';
const EAGLE_INJECT_URL = process.env.EAGLE_INJECT_URL || `${EAGLE_API_BASE}/api/script/inject`;
const EAGLE_MCP_BASE = process.env.EAGLE_MCP_BASE || 'http://127.0.0.1:41596';

const REDACT_KEY = /token|secret|password|apikey|api_key|authorization|cookie|credential/i;

function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function getManifest() {
  return readJson(path.join(ROOT, 'manifest.json'), {});
}

function getDefaultPluginName() {
  const manifest = getManifest();
  return manifest.name || path.basename(ROOT);
}

function getPluginUrl() {
  const manifest = getManifest();
  const main = manifest.main || {};
  const entry = main.url || 'index.html';
  const entryPath = path.resolve(ROOT, entry).replace(/\\/g, '/');
  return `eagleplugin://${manifest.id}//${encodeURI(entryPath)}?theme=BLUE&locale=en`;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      args._.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    let value;
    if (!next || next.startsWith('--')) {
      value = true;
    } else {
      value = next;
      i += 1;
    }
    if (Object.prototype.hasOwnProperty.call(args, key)) {
      args[key] = Array.isArray(args[key]) ? args[key].concat(value) : [args[key], value];
    } else {
      args[key] = value;
    }
  }
  return args;
}

function parseJsonLike(raw, label) {
  if (raw === true || raw === undefined || raw === null || raw === '') return {};
  const source = String(raw).trim();
  try {
    return JSON.parse(source);
  } catch (firstError) {
    const relaxed = source
      .replace(/([{,]\s*)([A-Za-z_$][\w$-]*)(\s*:)/g, '$1"$2"$3')
      .replace(/'/g, '"');
    try {
      return JSON.parse(relaxed);
    } catch (_) {
      throw new Error(
        `${label} must be a JSON object. PowerShell-safe examples: --args '{limit:1,fullDetails:false}' or --arg limit=1 --arg fullDetails=false. Original error: ${firstError.message}`
      );
    }
  }
}

function coerceArgValue(value) {
  if (value === true) return true;
  const source = String(value).trim();
  if (!source) return '';
  if (/^(true|false|null)$/i.test(source)) return JSON.parse(source.toLowerCase());
  if (/^-?\d+(\.\d+)?$/.test(source)) return Number(source);
  if ((source.startsWith('{') && source.endsWith('}')) || (source.startsWith('[') && source.endsWith(']'))) {
    return parseJsonLike(source, '--arg value');
  }
  return source;
}

function parseToolArgs(args) {
  let toolArgs = {};
  if (args['args-file']) {
    toolArgs = parseJsonLike(fs.readFileSync(path.resolve(String(args['args-file'])), 'utf8'), '--args-file');
  } else if (args.args) {
    toolArgs = parseJsonLike(args.args, '--args');
  }

  const pairs = args.arg ? (Array.isArray(args.arg) ? args.arg : [args.arg]) : [];
  pairs.forEach((pair) => {
    const text = String(pair);
    const index = text.indexOf('=');
    if (index === -1) throw new Error(`--arg must be key=value, got: ${text}`);
    const key = text.slice(0, index).trim();
    if (!key) throw new Error(`--arg key cannot be empty, got: ${text}`);
    toolArgs[key] = coerceArgValue(text.slice(index + 1));
  });

  if (!toolArgs || Array.isArray(toolArgs) || typeof toolArgs !== 'object') {
    throw new Error('MCP tool arguments must resolve to a JSON object.');
  }
  return toolArgs;
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  Object.keys(value).forEach((key) => {
    out[key] = REDACT_KEY.test(key) ? '[REDACTED]' : redact(value[key]);
  });
  return out;
}

function summarizeAppInfo(payload) {
  const data = payload && payload.data ? payload.data : {};
  return {
    status: payload && payload.status,
    data: {
      version: data.version,
      prereleaseVersion: data.prereleaseVersion,
      buildVersion: data.buildVersion,
      platform: data.platform,
      showCollectModal: data.showCollectModal
    }
  };
}

function countNestedFolders(folders) {
  if (!Array.isArray(folders)) return 0;
  return folders.reduce((total, folder) => total + 1 + countNestedFolders(folder.children), 0);
}

function summarizeLibraryInfo(payload) {
  if (!payload || payload.error) return payload;
  const data = payload.data || {};
  return {
    status: payload.status,
    data: {
      library: data.library ? { name: data.library.name, path: data.library.path } : null,
      applicationVersion: data.applicationVersion,
      topFolderCount: Array.isArray(data.folders) ? data.folders.length : null,
      folderCount: countNestedFolders(data.folders),
      smartFolderCount: Array.isArray(data.smartFolders) ? data.smartFolders.length : null,
      tagGroupCount: Array.isArray(data.tagsGroups) ? data.tagsGroups.length : null,
      quickAccessCount: Array.isArray(data.quickAccess) ? data.quickAccess.length : null,
      modificationTime: data.modificationTime
    }
  };
}

function normalizeError(error) {
  return {
    message: error && error.message ? error.message : String(error),
    stack: error && error.stack ? error.stack.split('\n').slice(0, 6).join('\n') : ''
  };
}

function requestText(urlString, body = null, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: payload ? 'POST' : 'GET',
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': payload.length
            }
          : undefined,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
            return;
          }
          resolve(text);
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function requestJson(urlString, body = null, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const text = await requestText(urlString, body, timeoutMs);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (_) {
    return { text };
  }
}

async function isReachable(urlString, timeoutMs = 1500) {
  try {
    await requestText(urlString, null, timeoutMs);
    return true;
  } catch (_) {
    return false;
  }
}

function findEagleExecutable() {
  const candidates = [
    process.env.EAGLE_EXE,
    'C:\\Program Files\\Eagle\\Eagle.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Eagle', 'Eagle.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Eagle App', 'Eagle.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Eagle', 'Eagle.exe')
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

async function waitForEagle(timeoutMs = 30000) {
  const startedAt = Date.now();
  const endpoint = `${EAGLE_API_BASE}/api/application/info`;
  let lastError = null;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      return redact(await requestJson(endpoint, null, 2000));
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 750));
    }
  }
  throw new Error(`Eagle API did not become ready: ${lastError ? lastError.message : 'timeout'}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function launchEagle(options) {
  const alreadyReady = await isReachable(`${EAGLE_API_BASE}/api/application/info`, 1200);
  if (alreadyReady) {
    const app = await waitForEagle(3000);
    return { launched: false, app: options.full ? app : summarizeAppInfo(app) };
  }

  const exe = findEagleExecutable();
  if (!exe) throw new Error('Eagle.exe not found. Set EAGLE_EXE to the installed Eagle executable.');
  const child = childProcess.spawn(exe, [], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();
  return {
    launched: true,
    executable: exe,
    app: options.full ? await waitForEagle(Number(options.wait || 45000)) : summarizeAppInfo(await waitForEagle(Number(options.wait || 45000)))
  };
}

async function injectAndReceive(source, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const token = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(204);
        res.end();
        clearTimeout(timer);
        server.close();
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (payload.token !== token) {
            reject(new Error('Callback token mismatch'));
            return;
          }
          if (!payload.ok) {
            const detail = payload.error && (payload.error.stack || payload.error.message);
            reject(new Error(detail || 'Injected script failed'));
            return;
          }
          resolve(payload.result);
        } catch (error) {
          reject(error);
        }
      });
    });

    const timer = setTimeout(() => {
      server.close();
      reject(new Error(`Timed out waiting for Eagle callback after ${timeoutMs}ms`));
    }, timeoutMs);

    server.listen(0, '127.0.0.1', async () => {
      const callbackUrl = `http://127.0.0.1:${server.address().port}/`;
      const script = `
(() => {
  const token = ${JSON.stringify(token)};
  const callbackUrl = ${JSON.stringify(callbackUrl)};
  async function postResult(payload) {
    payload.token = token;
    const body = JSON.stringify(payload);
    await new Promise((resolve) => {
      const http = require('http');
      const url = new URL(callbackUrl);
      const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
      }, (res) => {
        res.on('data', () => {});
        res.on('end', resolve);
      });
      req.on('error', resolve);
      req.write(body);
      req.end();
    });
  }
  Promise.resolve()
    .then(async () => {
${source}
    })
    .then((result) => postResult({ ok: true, result }))
    .catch((error) => postResult({
      ok: false,
      error: { message: error && error.message ? error.message : String(error), stack: error && error.stack ? error.stack : '' }
    }));
})();
`;
      try {
        await requestJson(EAGLE_INJECT_URL, { script }, timeoutMs);
      } catch (error) {
        clearTimeout(timer);
        server.close();
        reject(error);
      }
    });
  });
}

function eagleHelpersSource() {
  const manifest = getManifest();
  return `
      const remote = require('@electron/remote');
      const { BrowserWindow } = remote;
      const localManifest = ${JSON.stringify({ id: manifest.id, name: manifest.name })};
      function windowInfo(win) {
        const wc = win.webContents;
        return {
          id: win.id,
          title: win.getTitle(),
          url: wc.getURL(),
          visible: win.isVisible(),
          focused: win.isFocused(),
          bounds: win.getBounds()
        };
      }
      function listWindows() {
        return BrowserWindow.getAllWindows().map(windowInfo);
      }
      function findWindow(plugin) {
        const needle = String(plugin || '').toLowerCase();
        const manifestId = String(localManifest.id || '').toLowerCase();
        const manifestName = String(localManifest.name || '').toLowerCase();
        const wins = BrowserWindow.getAllWindows();
        if (!needle) {
          return wins.find((win) => win.webContents.getURL().startsWith('eagleplugin://') && win.isVisible()) || wins[0];
        }
        return wins.find((win) => {
          const info = windowInfo(win);
          const title = String(info.title || '').toLowerCase();
          const url = String(info.url || '').toLowerCase();
          const matchesLocalManifest = manifestId && (needle === manifestId || needle === manifestName) && url.includes(manifestId);
          return title.includes(needle) ||
            url.includes(needle) ||
            matchesLocalManifest ||
            String(info.id) === needle;
        });
      }
`;
}

async function listWindows(timeoutMs) {
  return injectAndReceive(
    `
${eagleHelpersSource()}
      return listWindows();
`,
    timeoutMs
  );
}

async function evalInPlugin(plugin, js, timeoutMs) {
  return injectAndReceive(
    `
${eagleHelpersSource()}
      const win = findWindow(${JSON.stringify(plugin)});
      if (!win) throw new Error('Plugin window not found: ${String(plugin).replace(/'/g, "\\'")}');
      const result = await win.webContents.executeJavaScript(${JSON.stringify(js)}, true);
      return { window: windowInfo(win), result };
`,
    timeoutMs
  );
}

async function openPluginWindow(plugin, options) {
  if (options.launch) await launchEagle(Object.assign({}, options, { wait: options.launchWait || 45000 }));
  const manifest = getManifest();
  if (!manifest.id) throw new Error('manifest.json is missing plugin id.');
  const requestedName = plugin || manifest.name || getDefaultPluginName();
  return injectAndReceive(
    `
${eagleHelpersSource()}
      const manifest = ${JSON.stringify(manifest)};
      const requestedName = ${JSON.stringify(requestedName)};
      const existing = findWindow(requestedName);
      if (existing && !${options.newWindow ? 'true' : 'false'}) {
        if (typeof existing.show === 'function') existing.show();
        if (typeof existing.focus === 'function') existing.focus();
        return { reused: true, pluginId: manifest.id, window: windowInfo(existing) };
      }
      if (typeof pluginModule === 'undefined' || !pluginModule || typeof pluginModule.openPluginById !== 'function') {
        throw new Error('Eagle pluginModule.openPluginById is not available in the injected window.');
      }
      if (!pluginModule.installedPluginMaps || !pluginModule.installedPluginMaps[manifest.id]) {
        throw new Error('Plugin is not installed in Eagle plugin registry: ' + manifest.id);
      }
      pluginModule.openPluginById(manifest.id, { source: 'eagle-live-test' });
      await new Promise((resolve) => setTimeout(resolve, Number(${JSON.stringify(options.wait || 2500)})));
      const opened = findWindow(manifest.id) || findWindow(requestedName);
      if (!opened) throw new Error('Eagle accepted open request but plugin window was not found: ' + manifest.id);
      if (typeof opened.show === 'function') opened.show();
      if (typeof opened.focus === 'function') opened.focus();
      return { reused: false, pluginId: manifest.id, window: windowInfo(opened) };
`,
    options.timeout
  );
}

async function reloadPlugin(plugin, waitMs, timeoutMs) {
  return injectAndReceive(
    `
${eagleHelpersSource()}
      const win = findWindow(${JSON.stringify(plugin)});
      if (!win) throw new Error('Plugin window not found: ${String(plugin).replace(/'/g, "\\'")}');
      win.webContents.reloadIgnoringCache();
      await new Promise((resolve) => setTimeout(resolve, ${Number(waitMs) || 1200}));
      return windowInfo(win);
`,
    timeoutMs
  );
}

async function snapshotPlugin(plugin, timeoutMs) {
  const js = `
(() => {
  const pick = (selector) => Array.from(document.querySelectorAll(selector)).slice(0, 100).map((el) => ({
    tag: el.tagName.toLowerCase(),
    id: el.id || '',
    className: typeof el.className === 'string' ? el.className : '',
    text: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 180),
    disabled: !!el.disabled,
    hidden: el.hidden || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden'
  }));
  return {
    title: document.title,
    href: location.href,
    readyState: document.readyState,
    bodyText: (document.body && document.body.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 4000),
    buttons: pick('button, [role="button"]'),
    inputs: pick('input, textarea, select'),
    diagnostics: {
      dashboardSelfCheck: window.dashboardSelfCheck || null,
      mobileSelfCheck: window.AppState && window.AppState.selfCheck || null
    }
  };
})()
`;
  return evalInPlugin(plugin, js, timeoutMs);
}

async function screenshotPlugin(plugin, outPath, timeoutMs, options = {}) {
  const result = await injectAndReceive(
    `
${eagleHelpersSource()}
      const win = findWindow(${JSON.stringify(plugin)});
      if (!win) throw new Error('Plugin window not found: ${String(plugin).replace(/'/g, "\\'")}');
      const before = windowInfo(win);
      if (!before.visible && !${JSON.stringify(!!options.showForScreenshot)}) {
        return {
          skipped: true,
          reason: 'Plugin window is hidden. Open it in Eagle or pass --show-for-screenshot to reveal it before capture.',
          window: before
        };
      }
      if (!before.visible) {
        if (typeof win.showInactive === 'function') win.showInactive();
        else win.show();
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      const image = win.webContents && win.webContents.capturePage
        ? await win.webContents.capturePage()
        : await win.capturePage();
      return { window: windowInfo(win), pngBase64: image.toPNG().toString('base64') };
`,
    timeoutMs
  );
  if (result.skipped) return { ok: false, skipped: true, reason: result.reason, window: result.window };
  const target = path.resolve(ROOT, outPath || path.join('.playwright-mcp', 'eagle-live', 'plugin.png'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.from(result.pngBase64, 'base64'));
  return { ok: true, window: result.window, file: target };
}

async function selfCheck(plugin, timeoutMs) {
  const selfCheckJs = `
(() => {
  const dashboard = typeof window.runDashboardSelfCheck === 'function' ? window.runDashboardSelfCheck() : null;
  const mobile = typeof window.runMobileSelfCheck === 'function' ? window.runMobileSelfCheck() : null;
  const loading = document.getElementById('loadingScreen');
  return {
    dashboard,
    mobile,
    readyState: document.readyState,
    title: document.title,
    href: location.href,
    loadingVisible: !!loading && !loading.classList.contains('hidden') && getComputedStyle(loading).display !== 'none',
    bodyText: (document.body && document.body.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 1600)
  };
})()
`;
  return evalInPlugin(plugin, selfCheckJs, timeoutMs);
}

function selfCheckReady(result) {
  if (!result) return false;
  const hasSelfCheck = !!result.dashboard || !!result.mobile;
  const dashboardOk = !result.dashboard || result.dashboard.ok;
  const mobileOk = !result.mobile || result.mobile.ok;
  return hasSelfCheck && dashboardOk && mobileOk && !result.loadingVisible;
}

async function waitForSelfCheck(plugin, options) {
  const startedAt = Date.now();
  const readyTimeout = Number(options.readyTimeout || Math.min(options.timeout, 10000));
  const pollInterval = Number(options.pollInterval || 500);
  let attempts = 0;
  let last = null;
  let lastError = null;

  while (Date.now() - startedAt <= readyTimeout) {
    attempts += 1;
    try {
      last = await selfCheck(plugin, Math.min(options.timeout, 5000));
      lastError = null;
      if (selfCheckReady(last.result)) break;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() - startedAt >= readyTimeout) break;
    await sleep(pollInterval);
  }

  if (!last && lastError) throw lastError;
  return {
    check: last,
    attempts,
    waitedMs: Date.now() - startedAt,
    lastError: lastError ? normalizeError(lastError) : null
  };
}

async function smoke(plugin, options) {
  if (options.reload) {
    await reloadPlugin(plugin, options.wait || 1500, options.timeout);
  }
  const readiness = await waitForSelfCheck(plugin, options);
  const check = readiness.check;
  const failures = [];
  if (check.result.dashboard && !check.result.dashboard.ok) {
    failures.push(`Dashboard self-check missing: ${check.result.dashboard.missing.join(', ')}`);
  }
  if (check.result.mobile && !check.result.mobile.ok) {
    failures.push(`Mobile self-check missing: ${check.result.mobile.missing.join(', ')}`);
  }
  if (!check.result.dashboard && !check.result.mobile) failures.push('No dashboard or mobile self-check function found');
  if (check.result.loadingVisible) failures.push('Loading screen is still visible');

  let screenshot = null;
  if (options.screenshot || options.requireScreenshot) {
    try {
      screenshot = await screenshotPlugin(plugin, options.out, options.screenshotTimeout, {
        showForScreenshot: options.showForScreenshot
      });
      if (options.requireScreenshot && !screenshot.ok) {
        failures.push(`Screenshot failed: ${screenshot.reason || 'No image captured'}`);
      }
    } catch (error) {
      screenshot = { ok: false, error: normalizeError(error) };
      if (options.requireScreenshot) failures.push(`Screenshot failed: ${error.message}`);
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    readiness: {
      attempts: readiness.attempts,
      waitedMs: readiness.waitedMs,
      lastError: readiness.lastError
    },
    window: check.window,
    check: check.result,
    screenshot
  };
}

function parseMcpToolResult(result) {
  const content = result && result.content;
  if (!Array.isArray(content)) return result;
  return content.map((entry) => {
    if (!entry || entry.type !== 'text' || typeof entry.text !== 'string') return entry;
    try {
      return JSON.parse(entry.text);
    } catch (_) {
      return entry.text;
    }
  });
}

async function mcpRequest(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const session = await openMcpSession(timeoutMs);
  try {
    if (!session.initialized) {
      await session.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'eagle-live-test', version: '1.0.0' }
      });
      await session.notify('notifications/initialized', {});
      session.initialized = true;
    }
    return await session.request(method, params || {});
  } finally {
    session.close();
  }
}

function openMcpSession(timeoutMs) {
  return new Promise((resolve, reject) => {
    let sessionId = null;
    let buffer = '';
    let nextId = 1;
    let ready = false;
    const pending = new Map();
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`Timed out connecting to Eagle MCP after ${timeoutMs}ms`));
    }, timeoutMs);

    function post(message) {
      const body = JSON.stringify(message);
      return new Promise((postResolve, postReject) => {
        const url = new URL(`${EAGLE_MCP_BASE}/message?sessionId=${encodeURIComponent(sessionId)}`);
        const postReq = http.request(
          {
            hostname: url.hostname,
            port: url.port,
            path: `${url.pathname}${url.search}`,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body)
            },
            timeout: timeoutMs
          },
          (res) => {
            res.resume();
            res.on('end', postResolve);
          }
        );
        postReq.on('error', postReject);
        postReq.on('timeout', () => postReq.destroy(new Error(`Timed out posting MCP request after ${timeoutMs}ms`)));
        postReq.write(body);
        postReq.end();
      });
    }

    const session = {
      initialized: false,
      request(method, params) {
        const id = nextId;
        nextId += 1;
        const message = { jsonrpc: '2.0', id, method, params: params || {} };
        const responsePromise = new Promise((res, rej) => pending.set(id, { res, rej }));
        return post(message).then(() => responsePromise);
      },
      notify(method, params) {
        return post({ jsonrpc: '2.0', method, params: params || {} });
      },
      close() {
        clearTimeout(timer);
        req.destroy();
        pending.forEach(({ rej }) => rej(new Error('MCP session closed')));
        pending.clear();
      }
    };

    const url = new URL(`${EAGLE_MCP_BASE}/sse`);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'GET',
        headers: { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' },
        timeout: timeoutMs
      },
      (res) => {
        if (res.statusCode !== 200) {
          clearTimeout(timer);
          reject(new Error(`Eagle MCP SSE returned HTTP ${res.statusCode}`));
          return;
        }
        res.on('data', (chunk) => {
          buffer += chunk.toString();
          let index;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const event = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const dataLine = event.split(/\r?\n/).find((line) => line.startsWith('data: '));
            if (!dataLine) continue;
            const data = dataLine.slice(6);
            if (data.includes('sessionId=')) {
              const match = data.match(/sessionId=([^&\s]+)/);
              sessionId = match && match[1];
              if (sessionId && !ready) {
                ready = true;
                clearTimeout(timer);
                resolve(session);
              }
              continue;
            }
            try {
              const message = JSON.parse(data);
              if (message.id !== undefined && pending.has(message.id)) {
                const waiter = pending.get(message.id);
                pending.delete(message.id);
                if (message.error) waiter.rej(new Error(message.error.message || JSON.stringify(message.error)));
                else waiter.res(message.result);
              }
            } catch (_) {}
          }
        });
      }
    );
    req.on('error', (error) => {
      clearTimeout(timer);
      if (!ready) reject(error);
    });
    req.on('timeout', () => req.destroy(new Error(`Timed out connecting to Eagle MCP after ${timeoutMs}ms`)));
    req.end();
  });
}

async function callMcpTool(tool, toolArgs, timeoutMs) {
  const result = await mcpRequest('tools/call', { name: tool, arguments: toolArgs || {} }, timeoutMs);
  return parseMcpToolResult(result);
}

function extractMcpItems(result) {
  const payloads = Array.isArray(result) ? result : [result];
  for (const payload of payloads) {
    if (payload && payload.data && Array.isArray(payload.data)) return payload.data;
    if (Array.isArray(payload)) return payload;
  }
  return [];
}

function getItemTags(item) {
  if (!item || typeof item !== 'object') return null;
  if (Array.isArray(item.tags)) return item.tags;
  if (Array.isArray(item.tag)) return item.tag;
  return null;
}

async function readMcpItem(itemId, timeoutMs) {
  const result = await callMcpTool('item_get', { ids: [itemId], fullDetails: true }, timeoutMs);
  return extractMcpItems(result)[0] || null;
}

async function dataRead(plugin, timeoutMs) {
  const pluginApi = await evalInPlugin(
    plugin,
    `(() => Promise.resolve().then(async () => ({
      hasEagle: !!window.eagle,
      selectedItems: window.eagle && eagle.item && eagle.item.getSelected ? (await eagle.item.getSelected()).length : null,
      selectedFolders: window.eagle && eagle.folder && eagle.folder.getSelected ? (await eagle.folder.getSelected()).length : null,
      hasLibraryInfo: !!(window.eagle && eagle.library && eagle.library.info)
    })))()`,
    timeoutMs
  );

  const mcp = {};
  try {
    mcp.itemCount = await callMcpTool('item_count', {}, timeoutMs);
    mcp.selectedItems = await callMcpTool('item_get_selected', { fullDetails: false }, timeoutMs);
  } catch (error) {
    mcp.error = normalizeError(error);
  }

  let libraryInfo = null;
  try {
    libraryInfo = summarizeLibraryInfo(await requestJson(`${EAGLE_API_BASE}/api/library/info`, null, timeoutMs));
  } catch (error) {
    libraryInfo = { error: normalizeError(error) };
  }

  return redact({ pluginApi, mcp, libraryInfo });
}

async function dataWrite(plugin, options) {
  if (!options.allowWrite) {
    return {
      ok: false,
      skipped: true,
      reason: 'Write probe skipped. Re-run with --allow-write and select one disposable item, pass --item-id, or use --use-first-item.'
    };
  }

  let itemId = options.itemId;
  let itemSource = itemId ? 'argument' : null;
  if (!itemId) {
    const selected = await callMcpTool('item_get_selected', { fullDetails: false }, options.timeout);
    const items = extractMcpItems(selected);
    itemId = items[0] && items[0].id;
    itemSource = itemId ? 'selected' : null;
  }

  if (!itemId && options.useFirstItem) {
    const first = await callMcpTool('item_get', { limit: 1, fullDetails: false }, options.timeout);
    const items = extractMcpItems(first);
    itemId = items[0] && items[0].id;
    itemSource = itemId ? 'first-library-item' : null;
  }

  if (!itemId) {
    return {
      ok: false,
      skipped: true,
      reason: 'No selected item, no --item-id provided, and --use-first-item was not set.'
    };
  }

  const tag = options.tag || `codex-live-test-${Date.now()}`;
  const add = await callMcpTool('item_add_tags', { ids: [itemId], tags: [tag] }, options.timeout);
  let afterAdd = null;
  try {
    const item = await readMcpItem(itemId, options.timeout);
    const tags = getItemTags(item);
    afterAdd = { checked: !!tags, hasTag: tags ? tags.includes(tag) : null };
  } catch (error) {
    afterAdd = { checked: false, error: normalizeError(error) };
  }
  const remove = await callMcpTool('item_remove_tags', { ids: [itemId], tags: [tag] }, options.timeout);
  let afterRemove = null;
  try {
    const item = await readMcpItem(itemId, options.timeout);
    const tags = getItemTags(item);
    afterRemove = { checked: !!tags, hasTag: tags ? tags.includes(tag) : null };
  } catch (error) {
    afterRemove = { checked: false, error: normalizeError(error) };
  }

  const verified = afterAdd && afterAdd.checked && afterRemove && afterRemove.checked
    ? afterAdd.hasTag === true && afterRemove.hasTag === false
    : null;
  return redact({ ok: true, verified, itemId, itemSource, tag, add, afterAdd, remove, afterRemove });
}

async function preflight(plugin, options) {
  if (options.launch) await launchEagle(options);
  const manifest = getManifest();
  const appPayload = await requestJson(`${EAGLE_API_BASE}/api/application/info`, null, options.timeout);
  const app = options.full ? appPayload : summarizeAppInfo(appPayload);
  const windows = await listWindows(options.timeout);
  const pluginWindow = windows.find((win) => {
    const needle = String(plugin || '').toLowerCase();
    const manifestId = String(manifest.id || '').toLowerCase();
    const manifestName = String(manifest.name || '').toLowerCase();
    const title = String(win.title || '').toLowerCase();
    const url = String(win.url || '').toLowerCase();
    const matchesLocalManifest = manifestId && (needle === manifestId || needle === manifestName) && url.includes(manifestId);
    return title.includes(needle) ||
      url.includes(needle) ||
      matchesLocalManifest ||
      String(win.id) === needle;
  });
  const runtime = pluginWindow
    ? await evalInPlugin(
        plugin,
        `(() => ({
          node: process.versions.node,
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          platform: process.platform,
          title: document.title,
          readyState: document.readyState
        }))()`,
        options.timeout
      )
    : null;

  const failures = [];
  if (!pluginWindow) failures.push(`Plugin window not found: ${plugin}`);
  if (pluginWindow && manifest.id && !String(pluginWindow.url || '').includes(manifest.id)) {
    failures.push(`Plugin URL does not include manifest id ${manifest.id}`);
  }

  return redact({
    ok: failures.length === 0,
    failures,
    manifest: { id: manifest.id, name: manifest.name, version: manifest.version, devTools: manifest.devTools },
    app,
    pluginWindow,
    runtime: runtime && runtime.result
  });
}

async function suite(plugin, options) {
  if (options.launch) await launchEagle(options);
  const results = {
    preflight: await preflight(plugin, options),
    smoke: await smoke(plugin, options),
    dataRead: await dataRead(plugin, options.timeout)
  };
  results.ok = results.preflight.ok && results.smoke.ok && !results.dataRead.mcp.error;
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || 'smoke';
  const plugin = args.plugin || args.p || getDefaultPluginName();
  const timeout = Number(args.timeout || DEFAULT_TIMEOUT_MS);
  const options = {
    timeout,
    readyTimeout: Number(args['ready-timeout'] || Math.min(timeout, 10000)),
    pollInterval: Number(args['poll-interval'] || 500),
    wait: Number(args.wait || 1500),
    launchWait: Number(args['launch-wait'] || 45000),
    launch: !!args.launch,
    reload: !!args.reload,
    screenshot: !!args.screenshot,
    screenshotTimeout: Number(args['screenshot-timeout'] || Math.min(timeout, 8000)),
    showForScreenshot: !!args['show-for-screenshot'],
    requireScreenshot: !!args['require-screenshot'],
    newWindow: !!args['new-window'],
    out: args.out,
    allowWrite: !!args['allow-write'],
    useFirstItem: !!args['use-first-item'],
    itemId: args['item-id'],
    tag: args.tag,
    full: !!args.full
  };

  let result;
  if (command === 'launch') {
    result = await launchEagle(options);
  } else if (command === 'open' || command === 'open-plugin') {
    result = await openPluginWindow(plugin, options);
  } else if (command === 'status') {
    const app = await requestJson(`${EAGLE_API_BASE}/api/application/info`, null, timeout);
    result = args.full ? redact(app) : summarizeAppInfo(app);
  } else if (command === 'list') {
    result = await listWindows(timeout);
  } else if (command === 'preflight') {
    result = await preflight(plugin, options);
    process.exitCode = result.ok ? 0 : 1;
  } else if (command === 'snapshot') {
    result = await snapshotPlugin(plugin, timeout);
  } else if (command === 'screenshot') {
    result = await screenshotPlugin(plugin, args.out, options.screenshotTimeout, {
      showForScreenshot: options.showForScreenshot
    });
    process.exitCode = result.ok || result.skipped ? 0 : 1;
  } else if (command === 'reload') {
    result = await reloadPlugin(plugin, args.wait || 1200, timeout);
  } else if (command === 'eval' || command === 'call') {
    const js = args.file ? fs.readFileSync(path.resolve(args.file), 'utf8') : args.js;
    if (!js) throw new Error('Provide --js "..." or --file path for eval/call');
    result = redact(await evalInPlugin(plugin, js, timeout));
  } else if (command === 'smoke') {
    result = await smoke(plugin, options);
    process.exitCode = result.ok ? 0 : 1;
  } else if (command === 'data-read') {
    result = await dataRead(plugin, timeout);
  } else if (command === 'data-write') {
    result = await dataWrite(plugin, options);
    process.exitCode = result.ok || result.skipped ? 0 : 1;
  } else if (command === 'mcp-list') {
    result = await mcpRequest('tools/list', {}, timeout);
  } else if (command === 'mcp-call') {
    if (!args.tool) throw new Error('Provide --tool for mcp-call');
    const toolArgs = parseToolArgs(args);
    result = await callMcpTool(args.tool, toolArgs, timeout);
  } else if (command === 'suite') {
    result = await suite(plugin, options);
    process.exitCode = result.ok ? 0 : 1;
  } else {
    throw new Error(`Unknown command: ${command}`);
  }

  console.log(JSON.stringify(redact(result), null, 2));
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
