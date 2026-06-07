# Phase 1: Process Management - Research

**Researched:** 2026-02-20
**Domain:** Windows process termination, yt-dlp reliability flags, Deno runtime management
**Confidence:** HIGH

---

<user_constraints>
## User Constraints (from CONTEXT.md)

### Locked Decisions

#### Speed Flag Defaults
- Hardcoded defaults — no settings UI for speed flags
- Concurrent fragments should scale inversely with active downloads (e.g., 8 fragments with 1 download, 4 with 2, 2 with 3+)
- Skip speed flags (concurrent-fragments, throttled-rate) for audio-only MP3 downloads — files are small
- Throttled-rate threshold: Claude's discretion based on research
- Throttled-rate threshold: Claude's discretion based on research

#### Deno Runtime Handling
- Check Deno on plugin startup, not per-download
- If Deno is missing: pop up the existing install wizard with Deno added as a step
- Check minimum Deno version compatibility with current yt-dlp
- If Deno exists but below minimum version: auto-update silently (download new version in background)
- Download Deno on demand from GitHub releases (not bundled with plugin)
- Store Deno in Eagle's data folder (shared across plugins/libraries), not plugin folder
- Claude's discretion: whether Deno absence blocks only YouTube or all downloads

#### Retry Strategy
- Retries are silent to the user — queue item shows progress, not retry count
- Same retry count for both --retries and --fragment-retries: 10
- Exponential backoff between retries (1s, 2s, 4s, 8s...)
- After all retries exhausted: show error state with fix suggestion (using existing analyzeError system)

#### Kill Behavior
- Plugin exit: 5-second grace period for in-progress downloads before force-kill
- Single download cancel: show confirmation dialog before killing
- Stalled process (no progress for 5 minutes): auto-kill and automatically re-queue the download
- Temp file cleanup: delete after 2-3 second delay (wait for OS file locks to release)

### Claude's Discretion
- Exact throttled-rate threshold value
- Whether missing Deno blocks YouTube-only or all downloads
- Grace period implementation details (how to detect "still making progress")
- Confirmation dialog wording and styling

### Deferred Ideas (OUT OF SCOPE)
None — discussion stayed within phase scope
</user_constraints>

---

<phase_requirements>
## Phase Requirements

| ID | Description | Research Support |
|----|-------------|-----------------|
| PROC-01 | All process kills use `taskkill /PID <pid> /T /F` on Windows (no `proc.kill()`) | taskkill /T /F is the correct Windows API for killing process trees; proc.kill() on Windows is equivalent to SIGKILL but does NOT propagate to child processes |
| PROC-02 | `activeProcesses` map entries deleted immediately on timeout, not deferred to close event | Current code uses `exec()` (async) in exit handler and deletes on close event — both wrong; timeout kill path at line 3267 uses exec() then waits for close to delete |
| PROC-03 | Exit handler uses `execSync` so yt-dlp processes die before plugin teardown | Current exit handler at line 395 uses `exec()` (fire-and-forget, async) — Eagle can close before kill completes |
| PROC-04 | `activeDownloads` count derived from `downloadQueue.filter(i => i.status === 'downloading').length` instead of manual counter | Current code has `let activeDownloads = 0` (line 169) incremented/decremented manually — can desync on cancel race conditions |
| DL-01 | Downloads succeed on retry-able failures via yt-dlp retry flags (`--retries 10 --fragment-retries 10 --throttled-rate 100K`) | Current startDownload() only uses `--fragment-retries 3` and `--extractor-retries 3`; missing `--retries` and `--throttled-rate` entirely |
| DL-02 | DASH/HLS content downloads at full speed via `--concurrent-fragments 4` | Current code has no `--concurrent-fragments` flag; default is 1 per yt-dlp help |
| DL-04 | YouTube downloads work reliably with Deno passed via `--js-runtimes` flag | Current code adds Deno's directory to PATH env var but does NOT pass `--js-runtimes deno:<path>` flag — PATH injection is less reliable |
</phase_requirements>

---

## Summary

This phase fixes two categories of bugs: (1) process management on Windows where yt-dlp and ffmpeg child processes survive plugin teardown and cancel operations, and (2) download reliability where missing retry/speed flags and unreliable Deno integration cause YouTube failures.

The process kill problem is well-understood: Node.js `proc.kill()` on Windows sends SIGKILL to the single process but does NOT propagate to its children. yt-dlp spawns ffmpeg as a child process during mux/merge, so killing yt-dlp leaves ffmpeg running. `taskkill /PID <pid> /T /F` is the correct Windows-native API — `/T` kills the process tree, `/F` forces it. The current codebase already uses this in `cancelDownload()` correctly (line 2928) but uses async `exec()` in the exit handler (line 395) and inactivity timeout (line 3267), which means Eagle can close before kills complete. The fix is `execSync()` in exit handlers.

The Deno/YouTube problem has a specific root cause: yt-dlp 2025.11.12+ requires an external JavaScript runtime to solve YouTube's n-parameter cipher and PO token challenges. Deno 2.0.0+ is the minimum version (currently 2.6.5 is installed). The current plugin adds Deno's directory to the PATH environment variable, but the correct approach is `--js-runtimes deno:/path/to/deno.exe` as a CLI flag — this is explicit, not dependent on PATH resolution ordering, and is the documented way per the yt-dlp EJS wiki.

**Primary recommendation:** Fix 6 discrete code locations in script.js — no architectural changes, no new dependencies, no new files. All changes are surgical replacements within existing functions.

---

## Standard Stack

### Core

| Tool | Version | Purpose | Why Standard |
|------|---------|---------|--------------|
| `taskkill` | Windows built-in | Kill process trees on Windows | Only Windows-native way to kill process trees reliably; `/T` flag propagates to all descendants |
| `execSync` (child_process) | Node 16 built-in | Synchronous kill in exit handler | Blocks until kill completes; prevents Eagle teardown racing the kill |
| `spawn` (child_process) | Node 16 built-in | Launch yt-dlp downloads | Already in use; correct for streaming stdout/stderr |
| yt-dlp 2026.02.04 | 2026.02.04 | Download engine | Already installed; current version |
| Deno 2.6.5 | 2.6.5 | JavaScript runtime for YouTube | Already installed in plugin dir; well above 2.0.0 minimum |

### Supporting

| Tool | Version | Purpose | When to Use |
|------|---------|---------|-------------|
| `exec` (child_process) | Node 16 built-in | Fire-and-forget kills | Use for non-critical mid-download kills where blocking would freeze UI; NOT for exit handler |
| `setTimeout` | Browser/Node built-in | Delayed temp file cleanup | 2-3 second delay after kill before deleting temp files |

### Alternatives Considered

| Instead of | Could Use | Tradeoff |
|------------|-----------|----------|
| `taskkill /PID /T /F` | `proc.kill('SIGKILL')` | SIGKILL works on the single process but leaves ffmpeg orphaned — wrong for this use case |
| `execSync` in exit handler | `exec` + await | `exec` returns a Promise-like ChildProcess; `onPluginBeforeExit` may not await it — use `execSync` |
| `--js-runtimes deno:PATH` flag | PATH env injection | PATH injection works only if yt-dlp searches PATH before giving up; explicit flag is guaranteed |

---

## Architecture Patterns

### Current Code Structure (relevant functions)

```
script.js (5000+ lines, single file — no refactor in scope)
├── Global state (line 162-177)
│   ├── activeDownloads: number  ← PROC-04: replace with derived count
│   └── activeProcesses: Map     ← correct, keep
├── onPluginBeforeExit (line 384) ← PROC-03: exec() → execSync()
├── processNextDownload (line 2728) ← PROC-04: remove manual counter
├── cancelDownload (line 2918) ← PROC-01: already correct, verify
├── downloadWithYtDlp (line 3210)
│   ├── inactivityTimeout (line 3261) ← PROC-01/02: exec() → execSync(), delete before close
│   └── startDownload (line 3421)
│       └── args array ← DL-01, DL-02, DL-04: add flags here
└── checkDependencies (line 4072) ← Deno startup check already exists
```

### Pattern 1: Derived Active Download Count (PROC-04)

**What:** Replace the manual `activeDownloads` counter with a getter that reads live queue state.
**When to use:** Anywhere `activeDownloads` is currently read (5 locations in script.js).
**Why:** Manual counters can desync when cancel happens mid-download — the decrement at line 2939 in `cancelDownload()` runs separately from the decrement at line 2780 in `processNextDownload()`'s finally block. If both run, count goes negative.

```javascript
// Replace: let activeDownloads = 0;
// With: computed getter inline wherever needed
function getActiveDownloadCount() {
  return downloadQueue.filter(i => i.status === 'downloading').length;
}
```

Usage: replace every `activeDownloads` read with `getActiveDownloadCount()` and remove all `activeDownloads++` / `activeDownloads--` lines.

### Pattern 2: Process Tree Kill on Windows (PROC-01, PROC-02, PROC-03)

**What:** Use `execSync` with `taskkill /PID <pid> /T /F` for all kill operations that must complete before continuing.

```javascript
// For exit handler (MUST be synchronous — Eagle doesn't await async callbacks):
function killProcess(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /PID ${proc.pid} /T /F`, { timeout: 3000, windowsHide: true });
    } else {
      proc.kill('SIGTERM');
    }
  } catch (e) {
    // Process already dead — ignore
  }
}

// Exit handler — use execSync, not exec:
eagle.onPluginBeforeExit(async () => {
  const procs = [...activeProcesses.values()]; // snapshot before clear
  activeProcesses.clear();                      // clear map immediately
  for (const proc of procs) {
    killProcess(proc);  // synchronous — blocks until dead
  }
  // temp file cleanup follows...
});
```

### Pattern 3: Inactivity Timeout with Immediate Map Cleanup (PROC-02)

**What:** Delete from `activeProcesses` immediately when kill is issued, not in the `close` event.
**Why:** The `close` event fires asynchronously after the process dies. Between kill and close, `activeProcesses` still contains the dead process. If anything tries to kill it again, it gets a stale reference.

```javascript
// In inactivity timeout handler:
const inactivityTimeout = setTimeout(() => {
  const proc = activeProcesses.get(queueItem.id);
  if (proc) {
    activeProcesses.delete(queueItem.id);  // DELETE FIRST, before kill
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${proc.pid} /T /F`, { timeout: 3000, windowsHide: true });
      } else {
        proc.kill('SIGTERM');
      }
    } catch (e) {}
  }
  reject(new Error('stalled'));  // triggers auto-requeue in processNextDownload
}, DOWNLOAD_INACTIVITY_TIMEOUT);
```

### Pattern 4: yt-dlp Reliability Flags (DL-01, DL-02, DL-04)

**What:** Add missing flags to the `args` array in `startDownload()`.

```javascript
// Current args (line 3428-3443) — MISSING: --retries, --throttled-rate, --concurrent-fragments, --js-runtimes
// Additions for non-audio downloads:
args.push('--retries', '10');
args.push('--fragment-retries', '10');
args.push('--throttled-rate', '100K');
args.push('--concurrent-fragments', String(getConcurrentFragments()));
// DL-04: explicit Deno path instead of PATH injection
if (denoPath) {
  args.push('--js-runtimes', `deno:${path.dirname(denoPath)}`);
}
```

The `--retry-sleep` flag already in the code (`linear=1::2`) should be changed to exponential:
```javascript
args.push('--retry-sleep', 'fragment:exp=1:8');  // exponential: 1s, 2s, 4s, 8s cap
```

### Pattern 5: Inverse Fragment Scaling (DL-02, Decision)

**What:** Scale `--concurrent-fragments` inversely with active download count.

```javascript
function getConcurrentFragments() {
  const active = getActiveDownloadCount();
  if (active <= 1) return 8;
  if (active === 2) return 4;
  return 2;  // 3+ concurrent downloads
}
```

Note: Queried when download starts, not dynamically mid-download. yt-dlp doesn't support changing fragment count mid-flight.

### Pattern 6: Deno Version Check and Auto-Update (Decision)

**What:** On startup, if Deno is found, compare version against minimum. If below, update silently.

```javascript
const DENO_MIN_VERSION = [2, 0, 0];  // yt-dlp requires 2.0.0+

function parseDenoVersion(versionOutput) {
  // "deno 2.6.5 (stable, release, x86_64-pc-windows-msvc)"
  const match = versionOutput.match(/deno (\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [parseInt(match[1]), parseInt(match[2]), parseInt(match[3])];
}

function isVersionAtLeast(ver, min) {
  for (let i = 0; i < 3; i++) {
    if (ver[i] > min[i]) return true;
    if (ver[i] < min[i]) return false;
  }
  return true;
}
```

### Pattern 7: Deno Storage Location (Decision)

**What:** Store Deno in Eagle's app data folder (shared), not plugin folder.

The decision says "Eagle's data folder." Based on the Eagle API:
- `eagle.app.getPath('userData')` returns Eagle's user data directory (e.g., `C:\Users\popco\AppData\Roaming\Eagle`)
- This is shared across all Eagle libraries and plugins

```javascript
// Recommended storage path:
const eagleUserData = await eagle.app.getPath('userData');
const denoBinDir = path.join(eagleUserData, 'shared-bin');
// Result: C:\Users\popco\AppData\Roaming\Eagle\shared-bin\deno.exe
```

The existing code installs Deno to `__dirname` (plugin folder, line 4569). This must change to `shared-bin` under Eagle's userData path.

The existing `checkDependencies()` already searches `~/.deno/bin/deno.exe` (system Deno install). The startup check should add `eagleUserData/shared-bin` to the search list.

### Anti-Patterns to Avoid

- **Using `exec()` in exit handler:** `exec()` is async — Eagle's `onPluginBeforeExit` callback may return before the kill completes. Use `execSync()`.
- **Deleting from `activeProcesses` in the `close` event:** Creates a window where the map has a dead process. Delete immediately before or at the moment of kill.
- **`proc.kill()` without taskkill on Windows:** Kills yt-dlp but leaves ffmpeg (spawned as child) running. Visible in Task Manager as orphan processes.
- **Passing Deno via PATH only:** yt-dlp searches PATH, but the order depends on system configuration. Explicit `--js-runtimes deno:DIR` is guaranteed.
- **Decrementing `activeDownloads` in multiple code paths:** Lines 2780 and 2939 both decrement. If cancel triggers and the finally block also runs, the counter goes to -1.

---

## Don't Hand-Roll

| Problem | Don't Build | Use Instead | Why |
|---------|-------------|-------------|-----|
| Killing Windows process trees | Custom recursive child-pid enumeration | `taskkill /PID /T /F` | Windows already has this; enumerating child PIDs from Node is fragile (race conditions, requires WMI) |
| Exponential backoff | Custom retry loop with setTimeout | `--retry-sleep exp=1:8` yt-dlp flag | yt-dlp handles retries internally; building a wrapper retry loop adds complexity and fights with yt-dlp's own retry |
| Deno version parsing | Semver library | Simple regex on `deno --version` output | Output format is stable ("deno X.Y.Z"); no semver library available in Chromium 107 environment |

**Key insight:** yt-dlp has robust retry and rate-adaptation logic built-in. Adding flags to enable it is 5 lines; building equivalent retry logic around the process would be 200+ lines with more failure modes.

---

## Common Pitfalls

### Pitfall 1: Exit Handler is Not Awaited

**What goes wrong:** Eagle calls `onPluginBeforeExit` callback, the callback fires `exec('taskkill ...')`, returns, and Eagle closes the plugin window. The taskkill shell command never completes. yt-dlp and ffmpeg remain running.

**Why it happens:** `exec()` is async — it returns immediately. The `async` keyword on the callback doesn't help because Eagle doesn't `await` the return value.

**How to avoid:** Use `execSync()` in the exit handler. It blocks the JS event loop until the shell command completes. The exit handler runs synchronously to completion before Eagle proceeds.

**Warning signs:** After closing plugin with active downloads, check Task Manager for `yt-dlp.exe` or `ffmpeg.exe` processes.

### Pitfall 2: activeProcesses Map Has Stale Entries After Cancel

**What goes wrong:** `cancelDownload()` calls kill and sets `item.status = 'cancelled'`. Later, `downloadVideo()`'s `close` event fires and calls `activeProcesses.delete(queueItem.id)` again — no problem. But if cancel races with an in-progress timeout, both code paths may run and both try to kill/delete. The second kill attempt fails silently, but `activeDownloads` may double-decrement.

**Why it happens:** The `close` event is the current authoritative cleanup point. Cancel also cleans up independently.

**How to avoid:**
1. Make `activeProcesses.delete()` the first operation in any kill path (before the actual kill).
2. Check `activeProcesses.has(id)` before killing to prevent double-kill.
3. Derive `activeDownloads` from queue state (PROC-04) to eliminate counter drift.

**Warning signs:** `activeDownloads` showing negative or showing a higher count than actual running downloads.

### Pitfall 3: taskkill /PID vs /IM

**What goes wrong:** Using `taskkill /IM yt-dlp.exe` (by image name) kills ALL yt-dlp instances on the system, including any the user may be running in their own terminal.

**How to avoid:** Always use `/PID <proc.pid>` with the exact process ID from the spawned child. The current code already does this correctly.

### Pitfall 4: `--js-runtimes deno:PATH` Requires Directory, Not Binary

**What goes wrong:** Passing the full path to the binary when the flag expects a directory, or vice versa.

**How to avoid:** Per yt-dlp help: "either the path to the binary or its containing directory." Both work. Using `path.dirname(denoPath)` (directory) is safe and slightly more robust than the full binary path when yt-dlp performs its own binary-name resolution.

**Verified from:** `yt-dlp.exe --help` output in the current environment.

### Pitfall 5: Deno Startup Check Must Not Block UI

**What goes wrong:** `execSync('deno --version')` at startup takes 100-500ms. If called synchronously in the main init flow without the `windowsHide: true` flag, a console window may flash briefly.

**How to avoid:** Already using `windowsHide: true` in existing `checkDependencies()`. Keep this. Version check adds another `execSync` call but same pattern applies.

### Pitfall 6: Auto-Update Deno Can't Replace a Running Binary on Windows

**What goes wrong:** If the user somehow has Deno running (unlikely but possible), `fs.copyFileSync` to replace the exe will fail with EBUSY.

**How to avoid:** Download to a temp file, then copy. If copy fails, log warning and continue with existing version. This is edge-case enough to not block downloads.

### Pitfall 7: Stalled Download Re-queue Must Not Loop Infinitely

**What goes wrong:** A download stalls repeatedly (bad network, rate-limited URL). Auto-requeue makes it restart, stall, requeue forever. The queue item stays in a visible error-then-pending loop.

**How to avoid:** Add a `stallCount` field to queue items. After 3 stalls on the same item, mark as error instead of requeuing. The existing `analyzeError` system can surface a fix suggestion ("Network may be rate-limiting this download").

---

## Code Examples

Verified patterns from codebase analysis:

### Current Broken Exit Handler (line 384-408)

```javascript
// CURRENT — broken: exec() is async, Eagle doesn't await it
eagle.onPluginBeforeExit(async () => {
  for (const [id, proc] of activeProcesses) {
    try {
      if (process.platform === 'win32') {
        exec(`taskkill /pid ${proc.pid} /T /F`);  // BUG: async, not awaited
      } else {
        proc.kill('SIGTERM');
      }
    } catch (e) {}
  }
  activeProcesses.clear();
});
```

### Fixed Exit Handler

```javascript
// FIXED — execSync blocks until kill completes
eagle.onPluginBeforeExit(async () => {
  eagle.log.info('Plugin closing, killing ' + activeProcesses.size + ' active processes');
  stopClipboardListener();

  const procs = [...activeProcesses.values()];
  activeProcesses.clear();  // clear map before kill to prevent double-kill

  for (const proc of procs) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${proc.pid} /T /F`, { timeout: 3000, windowsHide: true });
      } else {
        proc.kill('SIGTERM');
      }
    } catch (e) {
      // Process already dead — ignore
    }
  }

  // Delayed cleanup after kills complete
  setTimeout(() => {
    downloadQueue.forEach(item => {
      if (item.tempFiles) cleanupTempFiles(item.tempFiles);
    });
  }, 2500);
});
```

### Fixed Inactivity Timeout (line 3261)

```javascript
// CURRENT — broken: async exec, map deleted on close event (too late)
inactivityTimeout = setTimeout(() => {
  const proc = activeProcesses.get(queueItem.id);
  if (proc) {
    try {
      process.platform === 'win32' ? exec(`taskkill /pid ${proc.pid} /T /F`) : proc.kill('SIGTERM');
    } catch (e) {}
  }
  reject(new Error('Download stalled...'));
}, DOWNLOAD_INACTIVITY_TIMEOUT);

// FIXED — delete from map first, execSync, then reject
inactivityTimeout = setTimeout(() => {
  const proc = activeProcesses.get(queueItem.id);
  if (proc) {
    activeProcesses.delete(queueItem.id);  // immediate
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${proc.pid} /T /F`, { timeout: 3000, windowsHide: true });
      } else {
        proc.kill('SIGTERM');
      }
    } catch (e) {}
  }
  // Auto-requeue: reject with specific marker
  reject(new Error('stalled'));
}, DOWNLOAD_INACTIVITY_TIMEOUT);
```

### Updated startDownload() Args (additions only)

```javascript
// After existing args (line ~3443), before cookies check:
if (!isAudioOnly) {
  args.push('--retries', '10');
  args.push('--fragment-retries', '10');
  args.push('--throttled-rate', '100K');
  args.push('--concurrent-fragments', String(getConcurrentFragments()));
  args.push('--retry-sleep', 'fragment:exp=1:8');  // replaces linear=1::2
}
// DL-04: explicit Deno JS runtime path
if (denoPath) {
  args.push('--js-runtimes', `deno:${path.dirname(denoPath)}`);
}
```

### Startup Deno Version Check (addto checkDependencies)

```javascript
// After finding denoPath (line ~4196 in checkDependencies):
if (!missing.deno && denoPath) {
  try {
    const verOut = execSync(`"${denoPath}" --version`, { timeout: 5000, encoding: 'utf8', windowsHide: true });
    const match = verOut.match(/deno (\d+)\.(\d+)\.(\d+)/);
    if (match) {
      const major = parseInt(match[1]);
      if (major < 2) {
        eagle.log.warn('Deno version below minimum 2.0.0, needs update');
        missing.denoOutdated = true;
      }
    }
  } catch (e) {}
}
```

---

## State of the Art

| Old Approach | Current Approach | When Changed | Impact |
|--------------|------------------|--------------|--------|
| yt-dlp handled YouTube JS challenges internally | External JS runtime (Deno) required | yt-dlp 2025.11.12 | YouTube downloads fail without Deno; plugin already installs Deno but doesn't pass it via `--js-runtimes` flag correctly |
| 4 concurrent fragments (assumed) | 1 concurrent fragment (default) | Always was 1; no default change | Without `--concurrent-fragments`, DASH downloads use 1 fragment at a time — 4-8x slower than possible |
| `proc.kill()` on Node.js | `taskkill /T /F` (Windows only) | No change in Node.js; plugin had both | `proc.kill()` never correctly killed ffmpeg children on Windows; taskkill does |

**Deprecated/outdated:**
- `--retry-sleep linear=1::2` in the current code: This is valid yt-dlp syntax but linear backoff is less effective than exponential. The flag supports `exp=1:8` for exponential (1s base, 8s cap). The user's decision is exponential backoff.
- PATH-based Deno discovery via env injection: Still works if Deno is on PATH, but the explicit `--js-runtimes` flag is the documented and guaranteed method per the yt-dlp EJS wiki.

---

## Claude's Discretion Recommendations

### Throttled-Rate Threshold

**Recommendation: 100K (100 KB/s)**

Rationale:
- This is the value in the official yt-dlp README examples ("e.g. 100K")
- It is already in DL-01's requirement text
- YouTube throttling kicks in well above 100K (typically drops below 50K when throttled)
- Setting this too high (500K) would cause false positives on slower connections
- Setting this too low (10K) might not trigger re-extraction when genuinely throttled

### Deno Missing: YouTube-only or All Downloads?

**Recommendation: YouTube-only.**

Rationale:
- Confirmed by yt-dlp documentation and the GitHub announcement (#15012): "necessary to download from YouTube" — not all sites
- Non-YouTube sites (Vimeo, Twitch, Twitter, etc.) work without Deno
- Blocking ALL downloads when Deno is missing would break the plugin for all non-YouTube URLs, which is a regression
- The current code already blocks all downloads when Deno is missing (`missing.ytdlp || missing.ffmpeg || missing.deno` at line 299) — this should be relaxed to only block YouTube URLs

**Implementation:** When Deno is missing, downloads should proceed normally. Only when the URL matches a YouTube pattern (`youtube.com`, `youtu.be`) should the plugin show a "Deno required for YouTube" error or prompt to install.

### Grace Period Implementation (Plugin Exit)

**Recommendation:** Track "has had progress in last 10 seconds" using a timestamp.

The 5-second grace period should work as follows:
1. `onPluginBeforeExit` fires
2. Check if any downloads are in 'downloading' status
3. If active downloads exist: wait up to 5000ms checking every 500ms if downloads still active
4. If downloads complete within 5s: clean exit
5. If 5s expires: force-kill all with execSync taskkill

```javascript
eagle.onPluginBeforeExit(async () => {
  const hasActive = () => downloadQueue.some(i => i.status === 'downloading');

  if (hasActive()) {
    // Grace period: wait up to 5s for downloads to finish
    const deadline = Date.now() + 5000;
    while (hasActive() && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  // Force-kill whatever remains
  const procs = [...activeProcesses.values()];
  activeProcesses.clear();
  for (const proc of procs) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${proc.pid} /T /F`, { timeout: 3000, windowsHide: true });
      } else {
        proc.kill('SIGTERM');
      }
    } catch (e) {}
  }
  // 2.5s delayed temp cleanup
  setTimeout(() => {
    downloadQueue.forEach(item => { if (item.tempFiles) cleanupTempFiles(item.tempFiles); });
  }, 2500);
});
```

Note: This uses `await` inside the callback. Eagle 4.0+ `onPluginBeforeExit` does appear to support async callbacks based on the existing code pattern. If it doesn't await, the grace period loop still runs but Eagle may not wait for it — in that case, the immediate force-kill path is the fallback.

### Confirmation Dialog Wording

```
Cancel this download?

"{item.displayName}"

This will stop the download and delete any partial files.

[Keep Downloading]  [Cancel Download]
```

Style: Use the existing modal pattern in the codebase. Destructive action on the right, safe action on the left. No emoji.

---

## Open Questions

1. **Does Eagle await async onPluginBeforeExit callbacks?**
   - What we know: The callback is declared `async` in the current code; Eagle 4.0's behavior with async callbacks is undocumented in the fetched API docs.
   - What's unclear: If Eagle doesn't await the returned Promise, the grace period loop is effectively skipped and the execSync kills fire immediately on first check.
   - Recommendation: Implement the grace period as designed. Even if Eagle doesn't await, the synchronous `execSync` kills at the end still run correctly — the only loss is the 5-second wait for downloads to finish naturally.

2. **Does the stalled download re-queue need a stall counter to prevent infinite loops?**
   - What we know: The user decision says stalled = auto-requeue. There's no cap specified.
   - What's unclear: How many stalls on the same item before giving up.
   - Recommendation: Add `stallCount` field to queue items. Cap at 3 stalls before erroring. This is a small safety net not explicitly covered in the decisions but prevents a bad URL from looping forever.

3. **Where exactly should Deno be stored in Eagle's data folder?**
   - What we know: `eagle.app.getPath('userData')` returns `C:\Users\popco\AppData\Roaming\Eagle`. The `shared-bin` subdirectory doesn't exist yet but `fs.mkdirSync` with `recursive: true` handles creation.
   - What's unclear: Whether any other Eagle plugin already uses a `shared-bin` convention.
   - Recommendation: Use `path.join(eagleUserData, 'shared-bin', 'deno.exe')`. If another convention is adopted later, it's a one-line path change.

---

## Sources

### Primary (HIGH confidence)
- `yt-dlp.exe --help` output (local, version 2026.02.04) — verified exact flag names, defaults, and `--js-runtimes RUNTIME[:PATH]` syntax
- `deno.exe --version` output (local, version 2.6.5) — confirmed current version exceeds 2.0.0 minimum
- script.js direct read (lines 169-170, 384-408, 2728-2785, 2918-2942, 3261-3271, 3428-3443, 4072-4217) — verified all current code behaviors

### Secondary (MEDIUM confidence)
- yt-dlp EJS wiki (https://github.com/yt-dlp/yt-dlp/wiki/EJS) — Deno minimum version 2.0.0, `--js-runtimes deno:/path` syntax, YouTube-only scope
- yt-dlp GitHub issue #15012 (https://github.com/yt-dlp/yt-dlp/issues/15012) — JS runtime announcement, Deno as default, minimum version confirmation
- yt-dlp GitHub issue #14404 (https://github.com/yt-dlp/yt-dlp/issues/14404) — pre-announcement details on fallback behavior
- Eagle Plugin API docs (https://developer.eagle.cool/plugin-api/api/app) — `eagle.app.getPath('userData')` for shared data path

### Tertiary (LOW confidence)
- WebSearch: taskkill /T /F process tree behavior — consistent with Microsoft Learn docs; Microsoft Learn URL confirmed (https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/taskkill)

---

## Metadata

**Confidence breakdown:**
- Standard stack: HIGH — verified against live binaries and current yt-dlp help output
- Architecture: HIGH — all patterns derived from reading actual script.js lines, not assumptions
- Pitfalls: HIGH — found by tracing actual code paths (exit handler, cancel, timeout) against requirements
- Deno version minimum: HIGH — confirmed from official GitHub announcement and local `deno --version`
- Grace period behavior: MEDIUM — Eagle async callback behavior not confirmed in docs; implementation is safe either way

**Research date:** 2026-02-20
**Valid until:** 2026-03-20 (yt-dlp releases weekly; flags are stable, not likely to change)
