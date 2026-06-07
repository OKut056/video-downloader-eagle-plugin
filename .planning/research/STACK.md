# Stack Research

**Domain:** yt-dlp integration — Node.js child process wrapper in Eagle plugin context
**Researched:** 2026-02-20
**Confidence:** MEDIUM-HIGH (yt-dlp flags verified via official man page; process management verified via Node.js docs + community sources; EJS runtime status verified via GitHub issue #15012)

---

## Context Constraints

This is a stabilization pass on an existing plugin. The stack is locked:

- **Node.js 16 / Chromium 107** — Eagle plugin runtime, no upgrading
- **Plain JS, no bundlers** — Eagle plugin architecture requirement
- **No npm packages** — no `node_modules` available in Eagle renderer context
- **yt-dlp.exe bundled** — Windows-first, but cross-platform code exists

Recommendations below are patterns and flags — not new dependencies.

---

## Recommended Stack

### Core Technologies (existing, confirmed appropriate)

| Technology | Version | Purpose | Why Recommended |
|------------|---------|---------|-----------------|
| yt-dlp | 2026.02.04 (latest) | Video extraction | The only maintained youtube-dl fork with active extractor updates; most sites break on older versions within weeks |
| Node.js child_process.spawn | built-in | Process spawning | `spawn` is correct over `exec` — streaming stdout, no shell injection risk, no 200KB buffer limit |
| StringDecoder | built-in | UTF-8 stream decode | Handles multi-byte characters split across chunks; current code uses this correctly |
| fs (sync writes) | built-in | JSON persistence | `writeFileSync` is appropriate for settings/queue — atomic enough for single-user plugin context |

### Deno / EJS Runtime (critical — status changed in late 2025)

| Technology | Version | Purpose | Why |
|------------|---------|---------|-----|
| Deno | 1.x+ (bundled as deno.exe) | YouTube JS challenge solver | As of yt-dlp 2025.11.12, external JS runtime is **required** for full YouTube format availability. Without Deno, format selection is severely limited and will worsen over time. The plugin already bundles `deno.exe` — this is the right call. |

**What changed:** yt-dlp 2025.11.12 activated the EJS (External JavaScript Scripts) system. YouTube downloads without a JS runtime are now classified as "deprecated" by yt-dlp maintainers. The bundled `deno.exe` must be discoverable on the PATH passed to yt-dlp spawns (which the plugin already does via `PATH: denoPath ? path.dirname(denoPath) + delimiter + PATH : PATH`). Verify `yt-dlp --js-runtimes` resolves correctly with the current bundled deno.exe.

**Confidence:** HIGH — verified via GitHub issue #15012 and EJS wiki page.

---

## Prescriptive Flag Patterns

### 1. Metadata Extraction (title/thumbnail fetch before download)

**Current problem:** `--print title` returns `NA` or video IDs when extraction partially fails.

**Root cause:** `--print %(title)s` with `--skip-download` runs the extractor but title can be `NA` if the extractor doesn't populate the field before the print stage. Single-field `--print` also lacks fallback.

**Recommended approach — use `--dump-json` + parse in JS:**

```bash
yt-dlp \
  --dump-json \
  --no-playlist \
  --skip-download \
  --no-simulate \
  --encoding utf-8 \
  --no-colors \
  --quiet \
  <URL>
```

Parse stdout as JSON. Access `json.title`, `json.thumbnail`, `json.duration`, `json.id` directly.

**Why `--dump-json` over `--print`:**
- Returns structured JSON — no line-position parsing fragility
- `title` field in `info_dict` is guaranteed non-null by yt-dlp's extractor contract (may be empty string but not NA)
- Single parse handles all metadata fields at once — no need for multiple `--print` lines
- Fallback: if `json.title` is empty or equals `json.id`, use `json.fulltitle` or `json.alt_title`

**Why `--no-simulate` with `--skip-download`:**
- `--dump-json` implies `--simulate` by default, which skips post-processors
- `--no-simulate` ensures the full extraction pipeline runs, giving more complete metadata
- Without it, some extractors return partial data

**Validation chain in JS (replace current single-check pattern):**
```javascript
function extractTitle(json) {
  const candidates = [
    json.title,
    json.fulltitle,
    json.alt_title,
    json.track,           // for music videos
    json.episode,         // for series
  ].filter(t => t && t.length > 0 && t !== json.id && t !== 'NA');
  return candidates[0] || null;
}
```

**Confidence:** MEDIUM-HIGH — `--dump-json` reliability over `--print` verified via yt-dlp issue #5701 and DeepWiki pipeline docs; JS fallback chain is a pattern recommendation based on info_dict field docs.

---

### 2. Progress Tracking

**Current problem:** Progress percentage jumps backward during video+audio merge (DASH streams). This is a yt-dlp behavior issue, not a parsing bug.

**Root cause:** yt-dlp downloads video stream then audio stream separately for DASH formats. Each stream starts at 0%. The existing guard at line ~3507 only prevents backward jumps reactively.

**Recommended approach — use `--progress-template` for structured progress output:**

```bash
yt-dlp \
  --newline \
  --progress-template "download:YTDLP_PROGRESS|%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes,progress.total_bytes_estimate)s|%(progress._speed_str)s|%(progress._eta_str)s" \
  <other flags> \
  <URL>
```

Parse stderr lines starting with `YTDLP_PROGRESS|` as structured data. The sentinel prefix prevents collisions with yt-dlp's other stderr output.

**Why this matters:**
- `--newline` outputs one progress line per update (not carriage returns) — compatible with line-buffered `data` events on Node.js streams
- Using raw `downloaded_bytes` + `total_bytes` instead of `_percent_str` avoids the N/A issue when total size is unknown early in the download (verified via issue #6555)
- Prefix sentinel makes parsing unambiguous — no regex guessing needed

**For the backward-progress problem specifically:**
Track `fragmentIndex` from progress output. When `downloaded_bytes` resets to a value much lower than previous maximum, you're in a new fragment/stream. Weight the displayed percentage as `(videoProgress * 0.6) + (audioProgress * 0.4)` or simply clamp at the previous maximum until the new stream catches up.

**Confidence:** MEDIUM — `--newline` behavior and `--progress-template` fields verified via official man page; N/A workaround verified via issue #6555; fragment weighting is a recommended pattern, not official guidance.

---

### 3. Process Spawning — Correct Pattern

**Current state:** Two spawn implementations exist (preview at ~line 900, title fetch at ~line 3318) with inconsistent timeout cleanup and kill behavior.

**Recommended canonical spawn wrapper:**

```javascript
function spawnYtDlp(args, { timeout = 30000, onStdout, onStderr } = {}) {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let settled = false;

    const proc = spawn(ytDlpPath, args, {
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PATH: denoPath
          ? `${path.dirname(denoPath)}${path.delimiter}${process.env.PATH || ''}`
          : process.env.PATH
      }
    });

    // Track for cleanup
    const procId = proc.pid;
    activeProcesses.set(procId, proc);

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        killProcess(proc);            // see kill pattern below
        activeProcesses.delete(procId);
        reject(new Error('yt-dlp timeout'));
      }
    }, timeout);

    proc.stdout.on('data', (data) => {
      const chunk = decoder.write(data);
      stdout += chunk;
      if (onStdout) onStdout(chunk);
    });

    proc.stderr.on('data', (data) => {
      const chunk = errDecoder.write(data);
      stderr += chunk;
      if (onStderr) onStderr(chunk);
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeProcesses.delete(procId);
      stdout += decoder.end();
      stderr += errDecoder.end();
      resolve({ code, stdout, stderr });
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeProcesses.delete(procId);
      reject(err);
    });
  });
}
```

Key design decisions:
- `settled` flag prevents double-resolve/reject from timeout + close race
- `activeProcesses.delete(procId)` on **every** exit path — this is what the current code misses on timeout
- Returns `{ code, stdout, stderr }` — caller decides what's an error vs success
- `decoder.end()` flushed on close — current code does this in title fetch but not preview fetch

**Confidence:** HIGH — settled flag pattern is standard Promise hygiene; activeProcesses cleanup gap is documented in CONCERNS.md and verified in code.

---

### 4. Process Killing — Windows-Correct Pattern

**Current problem:** `.kill()` on Windows sends SIGTERM which yt-dlp does not honor. `proc.kill()` at line 910 (preview timeout) always uses this. Line 3267 uses taskkill but only for explicit cancel, not timeout.

**Root cause:** On Windows, Node.js `child.kill()` / `proc.kill()` does **not** force-kill. yt-dlp (a Python process) ignores SIGTERM on Windows in many cases. Result: zombie yt-dlp processes.

**Recommended cross-platform kill function:**

```javascript
function killProcess(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === 'win32') {
      // /T = kill process tree (yt-dlp may spawn ffmpeg children)
      // /F = force kill, don't wait for graceful exit
      require('child_process').exec(
        `taskkill /PID ${proc.pid} /T /F`,
        () => {} // ignore callback errors — process may already be gone
      );
    } else {
      // On Unix, kill the process group (negative PID)
      // Requires spawn with { detached: true } OR just kill the process directly
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch (e) {
        proc.kill('SIGKILL');
      }
    }
  } catch (e) {
    eagle.log.warn('killProcess failed for PID', proc.pid, e.message);
  }
}
```

**Why `/T /F` on Windows:**
- `/T` kills the entire process tree — yt-dlp spawns ffmpeg as a child during merging; killing only yt-dlp leaves ffmpeg running
- `/F` force-terminates — no waiting for graceful shutdown that will never happen
- The `() => {}` callback on exec handles the case where the process already exited (exec returns error but that's fine)

**Why NOT `shell: true` in spawn:**
- `spawn` with `shell: true` creates a cmd.exe wrapper + the actual process; `proc.kill()` only kills cmd.exe, leaving yt-dlp as a zombie. Current code correctly uses `spawn` without `shell: true` — preserve this.

**Confidence:** HIGH — taskkill /T /F pattern verified via multiple Node.js community sources and npm `taskkill` package documentation; SIGTERM Windows behavior verified via Node.js issue #12378.

---

### 5. Error Recovery — Queue State

**Current problem:** After crash or cancel, queue items can be stuck in `'downloading'` state with no live process.

**Recommended startup reconciliation pattern:**

```javascript
function reconcileQueueOnStartup(queue) {
  const orphaned = queue.filter(item =>
    item.status === 'downloading' || item.status === 'pending'
  );
  for (const item of orphaned) {
    item.status = 'queued';  // reset to retryable state
    item.progress = 0;
    item.error = null;
    eagle.log.warn('Reconciled orphaned queue item:', item.id, item.url);
  }
  return queue;
}
```

Call during `loadQueue()` before rendering. This makes crash-recovery automatic without retry logic.

**Confidence:** MEDIUM — pattern recommendation based on queue state analysis in CONCERNS.md; no official source needed.

---

### 6. Metadata Extraction — `pendingPreviews` Leak Fix

**Current problem:** `pendingPreviews` Map grows without bound (documented in CONCERNS.md).

**Pattern:** Always clean up in both success and error paths:

```javascript
pendingPreviews.set(url, true);
try {
  const result = await spawnYtDlp(args, { timeout: 30000 });
  // ... process result
} finally {
  pendingPreviews.delete(url);  // runs on both success and error
}
```

Using `finally` is simpler and more reliable than adding `delete` to every exit path.

**Confidence:** HIGH — standard JS pattern, directly addresses CONCERNS.md bug.

---

## What NOT to Use

| Avoid | Why | Use Instead |
|-------|-----|-------------|
| `proc.kill()` on Windows | SIGTERM is not honored by Python/yt-dlp processes; leaves zombies | `taskkill /PID <pid> /T /F` via exec |
| `spawn` with `shell: true` | Creates intermediate shell process; `proc.kill()` kills shell, not yt-dlp | `spawn` without `shell: true` (current code already does this correctly — don't change it) |
| `--print title` alone for metadata | Returns `NA` when extractor doesn't populate title field; single string parsing is fragile | `--dump-json` + parse JSON.title with fallback chain |
| `%(progress._total_bytes_str)s` in progress templates | May return N/A for DASH streams where total size is unknown early; includes color codes | `%(progress.total_bytes,progress.total_bytes_estimate)s` for raw numbers |
| `exec()` for yt-dlp calls | 200KB stdout buffer limit; binary corruption risk; shell injection vectors | `spawn()` with stream-based output (current approach is correct) |
| `execSync()` for any download operation | Blocks the entire renderer thread; UI freezes completely | `spawn()` with async Promise wrapper |
| Regex parsing of yt-dlp's default progress output | Fragile to version changes in output format; color codes interfere | `--progress-template` with sentinel prefix |
| Adding `node_modules` packages (tree-kill, etc.) | Not available in Eagle renderer; no bundler | Inline `taskkill` exec pattern shown above |

---

## Stack Patterns by Scenario

**If cancelling a download mid-stream:**
- Call `killProcess(proc)` — uses taskkill on Windows, kills process tree
- Set item status to `'cancelled'`
- Run `cleanupTempFiles(item)` immediately (don't defer)
- Remove from `activeProcesses` map

**If metadata fetch fails (title returns null):**
- Fall through to `generateFallbackName(url)` — current behavior is correct
- Do NOT retry the metadata fetch during download start — it already failed once and adds latency
- Log the failure with the URL so it's debuggable

**If queue.json / history.json is corrupt on load:**
- Log the parse error with `eagle.log.warn`
- Fall back to empty array (current behavior) — acceptable
- Consider writing a backup: `fs.writeFileSync('queue.json.bak', corruptContent)` before overwriting

**If yt-dlp exits with non-zero code:**
- `code === 1`: yt-dlp error (network, extractor failure, format unavailable)
- `code === 2`: yt-dlp usage error (bad args — should not happen in production)
- `code === null`: process was killed (via timeout or user cancel) — distinguish from error

---

## Version Compatibility

| Component | Current | Minimum | Notes |
|-----------|---------|---------|-------|
| yt-dlp | 2026.02.04 (bundled) | 2025.11.12 | 2025.11.12 activated EJS; older versions have degraded YouTube format support |
| Deno | bundled (version unknown) | 1.x | Must resolve correctly via PATH env in spawns; run `yt-dlp --js-runtimes` to verify |
| Node.js | 16 (Eagle constraint) | 16 | No changes needed; `child_process.spawn` API stable across all relevant versions |
| StringDecoder | built-in | any | API stable; current usage is correct |

---

## Sources

- yt-dlp man page (Arch Linux) — `--print` WHEN prefixes, `--dump-json` behavior, `--progress-template` fields, `--newline`, retry flags — MEDIUM confidence (official but may lag latest release)
  https://man.archlinux.org/man/extra/yt-dlp/yt-dlp.1.en

- yt-dlp GitHub releases — version 2026.02.04 confirmed as latest — HIGH confidence
  https://github.com/yt-dlp/yt-dlp/releases

- yt-dlp GitHub issue #15012 — EJS runtime now required for full YouTube support as of 2025.11.12 — HIGH confidence
  https://github.com/yt-dlp/yt-dlp/issues/15012

- yt-dlp GitHub issue #14404 — Advance announcement of EJS requirement, supported runtime list — HIGH confidence
  https://github.com/yt-dlp/yt-dlp/issues/14404

- yt-dlp EJS wiki page — `--js-runtimes` flag, Deno path configuration, `--remote-components` — HIGH confidence
  https://github.com/yt-dlp/yt-dlp/wiki/EJS

- yt-dlp GitHub issue #6555 — `_total_bytes_str` N/A for DASH streams, raw field workaround — MEDIUM confidence
  https://github.com/yt-dlp/yt-dlp/issues/6555

- yt-dlp GitHub issue #5701 — `--dump-json` vs selective field extraction discussion — MEDIUM confidence
  https://github.com/yt-dlp/yt-dlp/issues/5701

- DeepWiki yt-dlp extraction pipeline — info_dict structure, title field contract — MEDIUM confidence
  https://deepwiki.com/yt-dlp/yt-dlp/2.2-information-extraction-pipeline

- Node.js issue #12378 — SIGTERM behavior on Windows (ignored by non-Node processes) — HIGH confidence
  https://github.com/nodejs/node/issues/12378

- Node.js child_process docs — spawn options, signal behavior — HIGH confidence
  https://nodejs.org/api/child_process.html

- npm taskkill package — Windows tree-kill pattern via `/T /F` — MEDIUM confidence
  https://www.npmjs.com/package/taskkill

- yt-dlp-wrap GitHub — Node.js wrapper patterns (AbortController, getVideoInfo) — MEDIUM confidence (community library, not official)
  https://github.com/foxesdocode/yt-dlp-wrap

---

*Stack research for: yt-dlp integration stabilization — Eagle Video Downloader plugin*
*Researched: 2026-02-20*
