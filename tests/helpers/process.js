const childProcess = require('child_process');

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    try {
      childProcess.spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      return;
    } catch (_) {}
  }
  try { proc.kill('SIGKILL'); } catch (_) {
    try { proc.kill(); } catch (__) {}
  }
}

function runNodeScript(scriptPath, args, options) {
  return new Promise((resolve) => {
    const proc = childProcess.spawn(process.execPath, [scriptPath].concat(args || []), {
      cwd: options && options.cwd,
      env: Object.assign({}, process.env, (options && options.env) || {}),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (options && typeof options.onStdout === 'function') options.onStdout(text);
      if (options && typeof options.onOutput === 'function') options.onOutput(text, 'stdout');
    });
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (options && typeof options.onStderr === 'function') options.onStderr(text);
      if (options && typeof options.onOutput === 'function') options.onOutput(text, 'stderr');
    });
    proc.on('close', (code) => resolve({ code, stdout, stderr }));
    proc.on('error', (error) => resolve({ code: 1, stdout, stderr: error.message }));
  });
}

function runCommand(command, args, options) {
  return new Promise((resolve) => {
    const proc = childProcess.spawn(command, args || [], {
      cwd: options && options.cwd,
      env: Object.assign({}, process.env, (options && options.env) || {}),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let timer = null;
    if (options && options.timeoutMs) {
      timer = setTimeout(() => {
        killProcessTree(proc);
      }, options.timeoutMs);
    }
    proc.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (options && typeof options.onStdout === 'function') options.onStdout(text);
      if (options && typeof options.onOutput === 'function') options.onOutput(text, 'stdout');
    });
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (options && typeof options.onStderr === 'function') options.onStderr(text);
      if (options && typeof options.onOutput === 'function') options.onOutput(text, 'stderr');
    });
    proc.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    proc.on('error', (error) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: error.message });
    });
  });
}

module.exports = { runNodeScript, runCommand };
