const childProcess = require('child_process');
const dns = require('dns');
const fs = require('fs');

const DEFAULT_EAGLE_EXE = 'C:\\Program Files\\Eagle\\Eagle.exe';
const MULLVAD_CLI_CANDIDATES = [
  'C:\\Program Files\\Mullvad VPN\\resources\\mullvad.exe',
  'C:\\Program Files (x86)\\Mullvad VPN\\resources\\mullvad.exe'
];

const NETWORK_ERROR_RE = /timeout|timed out|etimedout|enotfound|getaddrinfo|econnreset|econnrefused|network error|socket hang up|eai_again/i;

function isNetworkError(message) {
  return NETWORK_ERROR_RE.test(String(message || ''));
}

function normalizePath(value) {
  return String(value || '').trim().replace(/\//g, '\\').toLowerCase();
}

function findMullvadCli() {
  for (var i = 0; i < MULLVAD_CLI_CANDIDATES.length; i++) {
    if (fs.existsSync(MULLVAD_CLI_CANDIDATES[i])) return MULLVAD_CLI_CANDIDATES[i];
  }
  return null;
}

function execText(file, args, timeoutMs) {
  return new Promise(function(resolve) {
    childProcess.execFile(file, args, {
      timeout: timeoutMs || 5000,
      windowsHide: true
    }, function(error, stdout, stderr) {
      resolve({
        ok: !error,
        text: String(stdout || stderr || '').trim(),
        error: error ? String(error.message || error) : null
      });
    });
  });
}

function lookupHost(host, timeoutMs) {
  return new Promise(function(resolve) {
    var done = false;
    var timer = setTimeout(function() {
      if (done) return;
      done = true;
      resolve({ ok: false, host: host, error: 'DNS timeout' });
    }, timeoutMs || 4000);

    dns.lookup(host, function(error, address) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        ok: !error,
        host: host,
        address: address || null,
        error: error ? String(error.message || error) : null
      });
    });
  });
}

function parseMullvadStatus(text) {
  var value = String(text || '');
  return {
    connected: /^Connected\b/i.test(value),
    disconnected: /^Disconnected\b/i.test(value),
    relay: ((value.match(/Relay:\s*([^\r\n]+)/i) || [])[1] || '').trim(),
    features: ((value.match(/Features:\s*([^\r\n]+)/i) || [])[1] || '').trim(),
    raw: value
  };
}

function parseLan(text) {
  var value = String(text || '');
  return {
    allowed: /local network sharing setting:\s*allow/i.test(value),
    blocked: /local network sharing setting:\s*block/i.test(value),
    raw: value
  };
}

function parseSplitTunnel(text, appPath) {
  var value = String(text || '');
  var apps = [];
  var inApps = false;
  value.split(/\r?\n/).forEach(function(line) {
    var trimmed = line.trim();
    if (!trimmed) return;
    if (/^Excluded applications:/i.test(trimmed)) {
      inApps = true;
      return;
    }
    if (inApps) apps.push(trimmed);
  });

  var normalizedAppPath = normalizePath(appPath || DEFAULT_EAGLE_EXE);
  return {
    enabled: /split tunneling state:\s*on/i.test(value),
    disabled: /split tunneling state:\s*off/i.test(value),
    excludedApps: apps,
    appExcluded: apps.some(function(app) { return normalizePath(app) === normalizedAppPath; }),
    raw: value
  };
}

function buildSummary(diag) {
  if (!diag.mullvad.installed) {
    return {
      suspectedVpnIssue: false,
      severity: 'info',
      title: 'Network error detected',
      detail: 'Mullvad was not found by the detector. DNS and internet access should be checked normally.',
      action: 'Retry after the connection is stable.'
    };
  }

  if (diag.mullvad.connected && diag.mullvad.splitTunnelOn && !diag.mullvad.appExcluded) {
    return {
      suspectedVpnIssue: true,
      severity: 'warning',
      title: 'Mullvad may be blocking bot sync',
      detail: 'Mullvad is connected, but Eagle is not excluded from the VPN tunnel.',
      action: 'Add Eagle.exe to Mullvad split tunneling, then restart Eagle.'
    };
  }

  if (diag.mullvad.connected && diag.mullvad.splitTunnelOn && diag.mullvad.appExcluded) {
    return {
      suspectedVpnIssue: true,
      severity: 'info',
      title: 'Mullvad split tunneling is enabled',
      detail: 'Eagle is excluded from the VPN tunnel. If this was just changed, running Eagle windows may still need a restart.',
      action: 'Restart Eagle, reopen the plugin, then test Discord and Telegram again.'
    };
  }

  if (diag.mullvad.connected && !diag.mullvad.splitTunnelOn) {
    return {
      suspectedVpnIssue: true,
      severity: 'warning',
      title: 'Mullvad may be blocking bot sync',
      detail: 'Mullvad is connected and split tunneling is off.',
      action: 'Enable Mullvad split tunneling for Eagle.exe or reconnect without VPN.'
    };
  }

  return {
    suspectedVpnIssue: false,
    severity: 'info',
    title: 'Network error detected',
    detail: 'Mullvad is not connected. The last bot error looks like a normal DNS or internet timeout.',
    action: 'Retry after the connection is stable.'
  };
}

async function collectBotSyncDiagnostics(options) {
  options = options || {};
  var appPath = options.appPath || DEFAULT_EAGLE_EXE;
  var cliPath = findMullvadCli();
  var status = { ok: false, text: '', error: null };
  var lan = { ok: false, text: '', error: null };
  var split = { ok: false, text: '', error: null };

  if (cliPath) {
    var cliResults = await Promise.all([
      execText(cliPath, ['status'], 5000),
      execText(cliPath, ['lan', 'get'], 5000),
      execText(cliPath, ['split-tunnel', 'get'], 5000)
    ]);
    status = cliResults[0];
    lan = cliResults[1];
    split = cliResults[2];
  }

  var dnsResults = await Promise.all([
    lookupHost('discord.com', 4000),
    lookupHost('api.telegram.org', 4000)
  ]);

  var parsedStatus = parseMullvadStatus(status.text);
  var parsedLan = parseLan(lan.text);
  var parsedSplit = parseSplitTunnel(split.text, appPath);
  var diag = {
    checkedAt: new Date().toISOString(),
    appPath: appPath,
    mullvad: {
      installed: !!cliPath,
      cliPath: cliPath,
      connected: parsedStatus.connected,
      disconnected: parsedStatus.disconnected,
      relay: parsedStatus.relay,
      features: parsedStatus.features,
      lanAllowed: parsedLan.allowed,
      lanBlocked: parsedLan.blocked,
      splitTunnelOn: parsedSplit.enabled,
      splitTunnelOff: parsedSplit.disabled,
      appExcluded: parsedSplit.appExcluded,
      excludedAppsCount: parsedSplit.excludedApps.length,
      statusError: status.error,
      lanError: lan.error,
      splitTunnelError: split.error
    },
    dns: {
      discord: dnsResults[0],
      telegram: dnsResults[1]
    }
  };

  return Object.assign(diag, buildSummary(diag));
}

module.exports = {
  DEFAULT_EAGLE_EXE,
  isNetworkError,
  parseLan,
  parseMullvadStatus,
  parseSplitTunnel,
  collectBotSyncDiagnostics
};
