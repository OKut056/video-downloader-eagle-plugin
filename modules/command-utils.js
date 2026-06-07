const { execFile, execFileSync } = require('child_process');

function execFileChecked(command, args, options) {
  return execFileSync(command, args || [], {
    windowsHide: true,
    ...(options || {})
  });
}

function runPowerShellCommand(command, args, options) {
  const exe = process.platform === 'win32' ? 'powershell.exe' : 'powershell';
  const env = { ...process.env };
  (args || []).forEach((arg, index) => {
    env[`VIDEODL_COMMAND_ARG${index}`] = String(arg);
  });
  return execFileChecked(exe, ['-NoProfile', '-NonInteractive', '-Command', command], {
    ...(options || {}),
    env
  });
}

function copyFileViaPowerShell(sourcePath, destinationPath, options) {
  return runPowerShellCommand(
    'Copy-Item -LiteralPath $env:VIDEODL_COMMAND_ARG0 -Destination $env:VIDEODL_COMMAND_ARG1 -Force',
    [sourcePath, destinationPath],
    options
  );
}

function extractArchive(zipPath, extractDir, options) {
  const opts = options || {};
  const timeout = opts.timeout || 60000;
  if (process.platform === 'win32') {
    try {
      return execFileChecked('tar', ['-xf', zipPath, '-C', extractDir], { timeout, encoding: opts.encoding });
    } catch (tarErr) {
      return runPowerShellCommand(
        'Expand-Archive -LiteralPath $env:VIDEODL_COMMAND_ARG0 -DestinationPath $env:VIDEODL_COMMAND_ARG1 -Force',
        [zipPath, extractDir],
        { timeout, encoding: opts.encoding }
      );
    }
  }
  return execFileChecked('unzip', ['-o', zipPath, '-d', extractDir], { timeout, encoding: opts.encoding });
}

function openPathInFileManager(targetPath) {
  if (process.platform === 'win32') {
    execFile('explorer.exe', [targetPath], { windowsHide: true }, () => {});
    return;
  }
  if (process.platform === 'darwin') {
    execFile('open', [targetPath], { windowsHide: true }, () => {});
    return;
  }
  execFile('xdg-open', [targetPath], { windowsHide: true }, () => {});
}

module.exports = {
  copyFileViaPowerShell,
  execFileChecked,
  extractArchive,
  openPathInFileManager,
  runPowerShellCommand
};
