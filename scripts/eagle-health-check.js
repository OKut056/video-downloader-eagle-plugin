#!/usr/bin/env node
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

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
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    return fallback;
  }
}

function resolveInside(root, relOrAbs) {
  return path.isAbsolute(String(relOrAbs))
    ? String(relOrAbs)
    : path.resolve(root, String(relOrAbs));
}

function addIssue(issues, severity, code, message, detail) {
  issues.push({ severity, code, message, detail: detail || null });
}

function runCommand(command, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const proc = childProcess.spawn(command, args || [], {
      cwd,
      env: Object.assign({}, process.env),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill(); } catch (_) {}
    }, timeoutMs || 15000);
    proc.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    proc.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: error.message, timedOut });
    });
  });
}

function getPathValue(object, dottedPath) {
  if (!object || !dottedPath) return undefined;
  return String(dottedPath).split('.').reduce((current, part) => {
    if (current && Object.prototype.hasOwnProperty.call(current, part)) return current[part];
    return undefined;
  }, object);
}

function loadConfig(pluginDir, args) {
  const configPath = resolveInside(pluginDir, args.config || 'tests/fixtures/eagle-health-checks.json');
  const config = readJson(configPath, null);
  return {
    path: configPath,
    exists: !!config,
    data: config || {}
  };
}

function checkStatic(pluginDir, manifest, pkg, config, issues, checks, releaseMode) {
  const staticChecks = [];
  function pass(id, detail) { staticChecks.push({ id, ok: true, detail: detail || null }); }
  function fail(id, severity, code, message, detail) {
    staticChecks.push({ id, ok: false, severity, code, message, detail: detail || null });
    addIssue(issues, severity, code, message, detail);
  }

  if (!manifest) {
    fail('manifest', 'error', 'manifest-missing', 'manifest.json is missing or invalid');
  } else {
    pass('manifest', { id: manifest.id || null, name: manifest.name || null, version: manifest.version || null });
    if (!manifest.id) fail('manifest-id', 'error', 'manifest-id-missing', 'manifest.json is missing id');
    if (!manifest.name) fail('manifest-name', 'error', 'manifest-name-missing', 'manifest.json is missing name');
    if (!manifest.version) fail('manifest-version', 'error', 'manifest-version-missing', 'manifest.json is missing version');
    if (releaseMode && manifest.devTools === true) fail('manifest-devtools', 'error', 'devtools-enabled', 'manifest.devTools must be false for release');
    const mainUrl = manifest.main && manifest.main.url;
    if (!mainUrl) {
      fail('manifest-main', 'error', 'manifest-main-missing', 'manifest.main.url is missing');
    } else {
      const mainPath = resolveInside(pluginDir, mainUrl);
      if (fs.existsSync(mainPath)) pass('manifest-main', { path: mainUrl });
      else fail('manifest-main', 'error', 'manifest-main-missing-file', 'manifest.main.url file does not exist', mainUrl);
    }
    if (manifest.logo) {
      const logoPath = resolveInside(pluginDir, String(manifest.logo).replace(/^[/\\]/, ''));
      if (!fs.existsSync(logoPath)) fail('manifest-logo', 'warning', 'manifest-logo-missing-file', 'manifest.logo file does not exist', manifest.logo);
      else pass('manifest-logo', { path: manifest.logo });
    }
  }

  if (pkg) {
    pass('package', { scripts: pkg.scripts ? Object.keys(pkg.scripts).length : 0 });
    const expectedScripts = config.expectedScripts || ['eagle:open', 'eagle:preflight', 'eagle:smoke', 'eagle:suite'];
    expectedScripts.forEach((scriptName) => {
      if (pkg.scripts && pkg.scripts[scriptName]) pass('package-script:' + scriptName);
      else fail('package-script:' + scriptName, 'warning', 'package-script-missing', 'package.json missing expected script', scriptName);
    });
    const nodeEngine = pkg.engines && pkg.engines.node;
    if (!nodeEngine) fail('package-node-engine', 'warning', 'node-engine-missing', 'package.json engines.node should declare Node 16 compatibility');
    else if (!/16|>=\s*16|<=\s*16|\^16|~16/i.test(String(nodeEngine))) fail('package-node-engine', 'warning', 'node-engine-not-node16', 'Eagle runtime is Node 16; verify engines.node compatibility', nodeEngine);
    else pass('package-node-engine', { node: nodeEngine });
  } else {
    fail('package', 'warning', 'package-missing', 'package.json is missing; npm scripts cannot be used');
  }

  (config.requiredFiles || []).forEach((filePath) => {
    const fullPath = resolveInside(pluginDir, filePath);
    if (fs.existsSync(fullPath)) pass('required-file:' + filePath);
    else fail('required-file:' + filePath, 'error', 'required-file-missing', 'Required file is missing', filePath);
  });

  (config.forbiddenFiles || []).forEach((entryConfig) => {
    const filePath = typeof entryConfig === 'string' ? entryConfig : entryConfig.path;
    const releaseOnly = !!(entryConfig && typeof entryConfig === 'object' && entryConfig.releaseOnly);
    if (releaseOnly && !releaseMode) {
      pass('forbidden-file:' + filePath, { releaseOnly: true });
      return;
    }
    const fullPath = resolveInside(pluginDir, filePath);
    if (fs.existsSync(fullPath)) fail('forbidden-file:' + filePath, 'error', 'forbidden-file-present', 'Forbidden file is present', filePath);
    else pass('forbidden-file:' + filePath);
  });

  checks.static = staticChecks;
}

async function checkDependencies(pluginDir, config, issues, checks) {
  const dependencyChecks = [];
  const dependencies = config.dependencies || [];
  for (let i = 0; i < dependencies.length; i += 1) {
    const dep = dependencies[i];
    const id = dep.id || dep.path || dep.command || ('dependency-' + i);
    const severity = dep.required === false ? 'warning' : 'error';
    const entry = { id, ok: false, type: dep.type || (dep.command ? 'command' : 'file') };

    if (dep.path) {
      const fullPath = resolveInside(pluginDir, dep.path);
      entry.path = dep.path;
      entry.exists = fs.existsSync(fullPath);
      if (!entry.exists) {
        addIssue(issues, severity, 'dependency-file-missing', 'Dependency file is missing: ' + id, dep.path);
        dependencyChecks.push(entry);
        continue;
      }
      if (dep.minBytes) {
        const size = fs.statSync(fullPath).size;
        entry.bytes = size;
        if (size < Number(dep.minBytes)) {
          addIssue(issues, severity, 'dependency-file-too-small', 'Dependency file is smaller than expected: ' + id, { path: dep.path, bytes: size });
          dependencyChecks.push(entry);
          continue;
        }
      }
      if (!dep.args) {
        entry.ok = true;
        dependencyChecks.push(entry);
        continue;
      }
      dep.command = fullPath;
    }

    if (dep.command) {
      const result = await runCommand(resolveInside(pluginDir, dep.command), dep.args || [], pluginDir, Number(dep.timeoutMs || 15000));
      entry.code = result.code;
      entry.stdout = result.stdout.trim().slice(0, 500);
      entry.stderr = result.stderr.trim().slice(0, 500);
      entry.timedOut = result.timedOut;
      const output = (result.stdout + '\n' + result.stderr).trim();
      if (result.code !== 0 || result.timedOut) {
        addIssue(issues, severity, 'dependency-command-failed', 'Dependency command failed: ' + id, { code: result.code, timedOut: result.timedOut });
      } else if (dep.versionPattern && !(new RegExp(dep.versionPattern, 'i').test(output))) {
        addIssue(issues, severity, 'dependency-version-mismatch', 'Dependency output did not match expected pattern: ' + id, dep.versionPattern);
      } else {
        entry.ok = true;
      }
      dependencyChecks.push(entry);
    }
  }
  checks.dependencies = dependencyChecks;
}

function checkOnboarding(pluginDir, config, issues, checks) {
  const onboardingChecks = [];
  const onboarding = config.onboarding || {};

  (onboarding.requiredSettings || []).forEach((item) => {
    const filePath = resolveInside(pluginDir, item.file || 'settings.json');
    const id = item.id || item.path || item.file;
    const data = readJson(filePath, null);
    const entry = { id, file: path.relative(pluginDir, filePath), ok: false };
    if (!data) {
      addIssue(issues, item.required === false ? 'warning' : 'error', 'onboarding-settings-missing', 'Settings/defaults file missing or invalid', entry.file);
    } else {
      const value = getPathValue(data, item.path);
      entry.value = value === undefined ? null : value;
      if (value === undefined) {
        addIssue(issues, item.required === false ? 'warning' : 'error', 'onboarding-setting-missing', 'Required onboarding setting is missing', { file: entry.file, path: item.path });
      } else {
        entry.ok = true;
      }
    }
    onboardingChecks.push(entry);
  });

  (onboarding.firstRunForbiddenFiles || []).forEach((filePath) => {
    const fullPath = resolveInside(pluginDir, filePath);
    const entry = { id: 'first-run-forbidden:' + filePath, file: filePath, ok: !fs.existsSync(fullPath) };
    if (!entry.ok) addIssue(issues, 'warning', 'first-run-runtime-file-present', 'Runtime/user file may mask first-run onboarding', filePath);
    onboardingChecks.push(entry);
  });

  checks.onboarding = onboardingChecks;
}

function checkBotStatic(pluginDir, config, issues, checks) {
  const botChecks = [];
  const bots = config.botChecks || [];
  const tokenPattern = /(bot[_-]?token|discord[_-]?token|client[_-]?secret|webhook)\s*[:=]\s*['"][A-Za-z0-9_\-./+=]{16,}['"]/i;

  bots.forEach((bot, index) => {
    const id = bot.id || ('bot-' + index);
    const entry = { id, ok: true, files: [] };
    (bot.configFiles || []).forEach((filePath) => {
      const fullPath = resolveInside(pluginDir, filePath);
      const fileEntry = { path: filePath, exists: fs.existsSync(fullPath), tokenLike: false };
      if (fileEntry.exists) {
        const text = fs.readFileSync(fullPath, 'utf8');
        fileEntry.tokenLike = tokenPattern.test(text);
        if (fileEntry.tokenLike) {
          entry.ok = false;
          addIssue(issues, 'error', 'bot-secret-committed', 'Bot config appears to contain a committed token/secret', filePath);
        }
      } else if (bot.requiredConfig !== false) {
        entry.ok = false;
        addIssue(issues, 'warning', 'bot-config-missing', 'Bot config file is missing', filePath);
      }
      entry.files.push(fileEntry);
    });
    (bot.requiredEnv || []).forEach((envName) => {
      const present = !!process.env[envName];
      if (!present && bot.requireEnvNow) {
        entry.ok = false;
        addIssue(issues, 'error', 'bot-env-missing', 'Required bot environment variable is not set', envName);
      }
    });
    botChecks.push(entry);
  });
  checks.botStatic = botChecks;
}

async function checkLive(pluginDir, manifest, args, config, issues, checks) {
  const liveChecks = [];
  if (!args.live) {
    checks.live = liveChecks;
    return;
  }
  const runnerPath = path.join(pluginDir, 'scripts', 'eagle-live-test.js');
  if (!fs.existsSync(runnerPath)) {
    addIssue(issues, 'error', 'live-runner-missing', 'scripts/eagle-live-test.js is missing; install test harness first');
    checks.live = liveChecks;
    return;
  }
  const pluginName = String(args.plugin || (manifest && manifest.name) || path.basename(pluginDir));
  const liveConfig = config.liveChecks || [
    {
      id: 'renderer-self-check',
      js: '(() => window.runDashboardSelfCheck ? window.runDashboardSelfCheck() : (window.runMobileSelfCheck ? window.runMobileSelfCheck() : { ok:false, error:"self-check missing" }))()'
    }
  ];
  for (let i = 0; i < liveConfig.length; i += 1) {
    const item = liveConfig[i];
    const id = item.id || ('live-' + i);
    const evalPath = path.join(pluginDir, '.test-output', 'health-live-' + process.pid + '-' + i + '.js');
    fs.mkdirSync(path.dirname(evalPath), { recursive: true });
    fs.writeFileSync(evalPath, item.js);
    const result = await runCommand(process.execPath, [runnerPath, 'eval', '--plugin', pluginName, '--timeout', String(item.timeoutMs || args.timeout || 30000), '--file', evalPath], pluginDir, Number(item.timeoutMs || args.timeout || 30000) + 5000);
    try { fs.unlinkSync(evalPath); } catch (_) {}
    const entry = { id, ok: false, code: result.code };
    try {
      const parsed = JSON.parse(result.stdout);
      entry.result = parsed.result;
      entry.ok = !!(parsed.result && parsed.result.ok);
    } catch (_) {
      entry.stdout = result.stdout.trim().slice(0, 500);
      entry.stderr = result.stderr.trim().slice(0, 500);
    }
    if (!entry.ok) addIssue(issues, item.required === false ? 'warning' : 'error', 'live-check-failed', 'Live renderer check failed: ' + id, entry.result || entry.stderr || entry.stdout || null);
    liveChecks.push(entry);
  }
  checks.live = liveChecks;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pluginDir = path.resolve(String(args['plugin-dir'] || args._[0] || process.cwd()));
  const manifest = readJson(path.join(pluginDir, 'manifest.json'), null);
  const pkg = readJson(path.join(pluginDir, 'package.json'), null);
  const configLoad = loadConfig(pluginDir, args);
  const config = configLoad.data;
  const issues = [];
  const checks = {};

  checkStatic(pluginDir, manifest, pkg, config, issues, checks, !!args.release);
  await checkDependencies(pluginDir, config, issues, checks);
  checkOnboarding(pluginDir, config, issues, checks);
  checkBotStatic(pluginDir, config, issues, checks);
  await checkLive(pluginDir, manifest, args, config, issues, checks);

  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity === 'warning');
  const result = {
    ok: errors.length === 0,
    pluginDir,
    config: { path: configLoad.path, exists: configLoad.exists },
    counts: { errors: errors.length, warnings: warnings.length },
    issues,
    checks
  };
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
