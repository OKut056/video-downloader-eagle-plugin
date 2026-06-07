# Pitfalls Research

**Domain:** yt-dlp Node.js integration / Eagle plugin reliability stabilization
**Researched:** 2026-02-20
**Confidence:** HIGH (code directly inspected; external claims verified against yt-dlp GitHub issues and official announcements)

---

## Critical Pitfalls

### Pitfall 1: Silent Catches Masking Real Failures

**What goes wrong:**
`catch(e) {}` swallows exceptions with no logging, no state correction, and no user feedback. The codebase has 27 of these (confirmed by grep). When critical paths fail silently — folder validation, Eagle API calls, thumbnail cleanup, antivirus blocks on yt-dlp — there is no way to diagnose the problem from user reports. Fixes applied to "the wrong thing" because the actual failure is invisible.

**Why it happens:**
Defensive coding against async Eagle API calls that can throw unpredictably. The pattern spread because it "felt safe" to swallow cleanup errors. It is appropriate for truly optional cleanup (e.g., `fs.unlinkSync` on a temp file that may not exist) but was copy-pasted into paths where the outcome matters.

**How to avoid:**
Classify catches by intent before touching them:
- **Optional cleanup** (file delete, temp dir): `catch(e) {}` is acceptable — leave it.
- **State mutations** (folder validation, Eagle API calls, process kill): Replace with `catch(e) { eagle.log.warn('...', e.message) }` minimum.
- **Control flow** (title fetch, queue processing): Must surface errors — `catch(e) { reject(e) }` or rethrow.

Do not convert all 27 at once. Converting a legitimate cleanup catch to a rethrow will break things.

**Warning signs:**
- A feature "silently does nothing" with no user feedback
- Queue item stuck on 'downloading' with no error shown
- Eagle import appears to succeed but item is missing from library
- Title shows "Fetching..." permanently

**Phase to address:**
Phase 1 (audit) — classify all 27; Phase 2 (fix) — convert only non-cleanup catches.

---

### Pitfall 2: yt-dlp Spawns Two Processes on Windows; taskkill Without /T Leaves ffmpeg Orphaned

**What goes wrong:**
The PyInstaller-packaged `yt-dlp.exe` spawns a bootloader process that creates a child Python process. When `taskkill /pid {proc.pid}` is called without `/T`, only the bootloader is killed — the inner Python process (and any ffmpeg subprocess it spawned) continues running. This is confirmed by the yt-dlp issue tracker (issue #661).

The current codebase uses `exec(\`taskkill /pid ${proc.pid} /T /F\`)` correctly in `cancelDownload()`, but uses `exec(\`taskkill /pid ${proc.pid} /T /F\`)` (async, non-awaited) in the inactivity timeout at line 3267 — meaning the kill is fire-and-forget with no confirmation.

Additionally, the `onPluginBeforeExit` handler also calls `exec(...)` (non-awaited) at line 395, so processes may not be dead before Eagle closes the plugin.

**Why it happens:**
`exec` returns immediately; the kill happens asynchronously. In the exit handler context, the plugin may be torn down before the OS processes the kill command.

**How to avoid:**
- Always use `execSync` (with timeout) for kills in synchronous exit paths.
- Use `taskkill /pid {pid} /T /F` (with `/T` for tree-kill) consistently.
- In the inactivity timeout handler, switch from `exec` to `execSync`.
- Verify kill success by checking if process is still running (e.g., `proc.exitCode !== null`).

**Warning signs:**
- `yt-dlp.exe` or `ffmpeg.exe` visible in Task Manager after cancelling a download
- Subsequent download of the same file fails with "file in use" error
- Plugin slows down over time when downloads are cancelled repeatedly
- New download starts but immediately seems sluggish

**Phase to address:**
Phase 1 (process management fix).

---

### Pitfall 3: yt-dlp 2025.11.12+ Requires External JS Runtime (Deno) for YouTube — Bundled Binary May Be Stale

**What goes wrong:**
Since November 2025, yt-dlp requires an external JavaScript runtime (Deno v2.0+ recommended) to solve YouTube's n-challenge. Without it, YouTube downloads fail with format availability severely limited or entirely broken. The bundled `yt-dlp.exe` in the plugin directory may be pre-2025.11.12.

The plugin already detects and uses `deno.exe` (variable `denoPath`), but detection is PATH-manipulation only — it prepends Deno's directory to the `PATH` env var passed to yt-dlp's spawn. If yt-dlp cannot find Deno via this mechanism, it silently falls back to degraded mode. The code at line 3569 even logs a warning "JS runtime warning detected but download should still work via HLS" — which is no longer accurate for logged-in or high-quality downloads.

**Why it happens:**
- Plugin ships a vendored `yt-dlp.exe` that may not be updated.
- yt-dlp only probes for Deno by default; other runtimes need `--js-runtimes` flag.
- The `--js-runtimes deno:/path/to/deno` flag is more reliable than PATH manipulation, but the plugin does not use it.

**How to avoid:**
- Add `--js-runtimes` flag explicitly when `denoPath` is known, rather than relying on PATH.
- Validate yt-dlp version on startup; warn if < 2025.11.12.
- Update bundled yt-dlp.exe to >= 2025.11.12.
- Treat "no JS runtime" as a user-visible warning in the status UI, not a silently-acceptable degradation.

**Warning signs:**
- YouTube downloads fail with code 1 but no clear error in the extracted ERROR: line
- `allOutput` contains `WARNING: [youtube]` with `no supported javascript runtime`
- Downloaded YouTube video is 360p/480p when user requested 1080p
- HLS-only format selected despite "best" quality setting

**Phase to address:**
Phase 1 (Deno integration fix); Phase 2 (version validation).

---

### Pitfall 4: Fixing Silent Catches Introduces Unhandled Rejections Elsewhere

**What goes wrong:**
Converting `catch(e) {}` to `catch(e) { throw e }` without tracing the call chain causes the rejection to propagate upward to a Promise that has no rejection handler — triggering `unhandledRejection` (which the plugin logs but does not handle structurally).

For example, `addToEagle()` catches and swallows a thumbnail error at line 3705. If that catch is removed, the outer `await addToEagle(...)` inside the download Promise chain will reject, cancelling what would otherwise have been a successful download.

**Why it happens:**
In a monolithic 5000-line file with no separation between optional side effects (thumbnail, folder validation) and critical path operations (file import), it is easy to accidentally make an optional step fatal.

**How to avoid:**
Before converting any catch: trace the Promise chain upward to its handler. Ask "if this throws, what happens to the download queue item?" If the item would be marked as `error` when the download actually succeeded, the catch must stay (or be restructured to separate the optional step).

Create a helper:
```js
async function safeRun(fn, label) {
  try { return await fn(); }
  catch(e) { eagle.log.warn(`[${label}] non-fatal: ${e.message}`); return null; }
}
```
Use it for optional side-effects (thumbnail, folder verify) so the pattern is explicit and not a naked `{}`.

**Warning signs:**
- A fix to error handling causes more downloads to show as "failed" even though files appear in Eagle
- `unhandledRejection` log lines appear that didn't before the fix
- Downloads succeed but queue shows error status

**Phase to address:**
Phase 2 (after catch audit is complete).

---

### Pitfall 5: Progress Parsing Assumes stdout; yt-dlp Moved Progress to stderr When `--print` Is Used

**What goes wrong:**
The plugin sends both `--progress --newline` and parses `[download]` lines. The current code handles both stdout and stderr (lines 3521-3522 correctly merge them). However, future refactors that separate stdout/stderr for clean logging could break progress tracking. Additionally, when `--print` flags are added (as they are in the title/preview fetch calls), yt-dlp routes all non-print output to stderr — meaning stdout-only parsers would see only the printed values, not progress.

This was a documented yt-dlp regression (issue #3844, 2022) that was fixed, but the behavior can reappear depending on which flags are active.

**Why it happens:**
Conflating two different spawn patterns: one for metadata extraction (`--print`, skip-download) and one for actual downloads. They have different output routing behaviors.

**How to avoid:**
- Never rely on stream identity (stdout vs. stderr) for progress parsing — always merge both.
- Keep the metadata-fetch spawns (lines 877-931, 3297-3326) and download spawns (lines 3475-3522) clearly separated in code structure so changes to one don't silently affect the other.
- Comment any stream-merging logic with the reason: "yt-dlp routes output differently depending on --print flags."

**Warning signs:**
- Progress bar stays at 0% for entire download then jumps to 100%
- ETA is never shown
- Download appears to complete but took longer than expected with no feedback

**Phase to address:**
Phase 2 (code cleanup / comment enforcement).

---

## Technical Debt Patterns

| Shortcut | Immediate Benefit | Long-term Cost | When Acceptable |
|----------|-------------------|----------------|-----------------|
| `catch(e) {}` on cleanup | Prevents crashes on missing files | Masks real failures in critical paths | Only for `fs.unlinkSync`, `fs.rmSync` on optional temp files |
| Merging stdout+stderr into `allOutput` | Simpler code, no stream distinction needed | Error messages mixed with progress, harder to grep logs | Acceptable given yt-dlp stream routing inconsistency |
| Inactivity timeout via closure | Self-contained, no global timer state | Closure captures stale `proc` reference if process restarts | Acceptable if process is not restarted within same closure |
| `execSync` for taskkill in cancel path | Synchronous, confirms kill before continuing | Blocks renderer thread for up to 3 seconds | Acceptable; 3s timeout is reasonable for a cancel action |
| Hardcoded user-agent string | Prevents bot-detection 403s | Will become stale as YouTube updates bot detection | Replace with version-pinned UA or randomize; revisit every 6 months |

---

## Integration Gotchas

| Integration | Common Mistake | Correct Approach |
|-------------|----------------|------------------|
| yt-dlp process kill | Kill only `proc.pid` (the PyInstaller bootloader) | `taskkill /pid {pid} /T /F` to kill the entire process tree |
| yt-dlp + Deno detection | Prepend Deno dir to PATH and assume yt-dlp finds it | Also pass `--js-runtimes deno:{denoPath}` explicitly |
| yt-dlp `--print` flag | Assume printed values arrive on stdout | `--print` values go to stdout; all other output (progress, warnings) goes to stderr |
| yt-dlp version pinning | Ship old .exe, assume it works forever | Validate version on startup; yt-dlp breaks frequently with YouTube changes |
| Eagle `addFromPath` | Delete temp file immediately after call returns | Eagle copies asynchronously; wait 2+ seconds before deleting (per CLAUDE.md) |
| Eagle `setCustomThumbnail` | Call immediately after `addFromPath` | Wait for item to stabilize; getById after addFromPath, then setCustomThumbnail |
| `execSync` in plugin exit handler | Use async `exec` which may not complete before teardown | Use `execSync` with timeout for any cleanup in `onPluginBeforeExit` |

---

## Performance Traps

| Trap | Symptoms | Prevention | When It Breaks |
|------|----------|------------|----------------|
| Unbounded `allOutput` string | Memory grows unbounded for large file downloads with verbose output | Cap `allOutput` at N chars (keep only last 2000 chars for error analysis, which the code already does on logging but not accumulation) | Long downloads (1GB+) with verbose yt-dlp output |
| `pendingPreviews` Map never cleared on error | Map entry stays if `fetchPromise.finally()` isn't reached due to unhandled rejection | Ensure `.finally()` always runs; it currently does (line 844) — do not break this when refactoring | Any path that throws before `.finally()` |
| Concurrent preview fetches for same URL | Multiple yt-dlp processes launched for same URL | Dedup is correctly implemented (pendingPreviews Map) — preserve this logic during refactors | If URL normalization changes and two "same" URLs compare as different |
| `activeProcesses` Map not cleaned on timeout | Process removed from Map but OS process still alive | After taskkill in timeout handler, still call `activeProcesses.delete()` — currently done at line 2940 | Inactivity timeout path diverges from cancel path |

---

## Security Mistakes

| Mistake | Risk | Prevention |
|---------|------|------------|
| Antivirus blocking yt-dlp execution | `spawn` fails with "Access is denied" or "Error creating child process"; silently resolved by `catch(e) {}` | Surface these errors explicitly; add AV whitelist guidance to user-facing error messages |
| Cookie file path passed directly to `--cookies` flag | Cookie file could be on a network share or contain auth for unintended sites | Validate cookies path is within expected directories before passing; warn if path is unusual |
| User-supplied URL passed directly to spawn args | Malformed URLs crash yt-dlp but cannot execute arbitrary code (args array, not shell) | Current `spawn(ytDlpPath, args)` pattern is already safe — do not switch to `exec` with string interpolation |

---

## UX Pitfalls

| Pitfall | User Impact | Better Approach |
|---------|-------------|-----------------|
| "Download stalled - no progress for 5 minutes" with no actionable guidance | User doesn't know if it's a network issue, AV block, or yt-dlp bug | Include suggestion: "Check Task Manager for yt-dlp.exe; if present, AV may be blocking it" |
| Title shows "Fetching..." permanently when title fetch silently fails | User queues download with no idea what it is | Set a URL-derived placeholder name as soon as URL is entered; replace with real title when available |
| No warning when Deno is missing before YouTube download starts | Download fails at the last second after waiting | Check Deno availability as part of yt-dlp validation on startup, warn in UI if missing |
| Progress bar jumps backwards when yt-dlp downloads video+audio streams separately | Confusing — looks like download regressed | Current code already prevents this (lines 3506-3510) — preserve this logic in any refactor |

---

## "Looks Done But Isn't" Checklist

- [ ] **Process Kill:** Verify `taskkill /T /F` is used (tree kill) not just `/F` — check all four call sites (lines 395, 2928, 3267, and any new ones).
- [ ] **Exit Handler:** Confirm `onPluginBeforeExit` uses `execSync` not `exec` — async kills do not complete before plugin teardown.
- [ ] **Deno Path:** Confirm `--js-runtimes deno:{denoPath}` is passed to spawn args when denoPath is set — PATH manipulation alone is insufficient.
- [ ] **Silent Catch Audit:** After converting any `catch(e) {}`, run a download end-to-end and verify queue state is correct (not stuck, not falsely errored).
- [ ] **yt-dlp Version:** Run `yt-dlp.exe --version` and confirm output is >= 2025.11.12; update bundled binary if not.
- [ ] **pendingPreviews cleanup:** Confirm `.finally()` on fetchPromise still present after any preview code refactor.
- [ ] **Progress on both streams:** Confirm both `ytdlp.stdout.on` and `ytdlp.stderr.on` both route to the same progress parser after any output handling changes.

---

## Recovery Strategies

| Pitfall | Recovery Cost | Recovery Steps |
|---------|---------------|----------------|
| Silent catch hides critical failure | MEDIUM | Add logging to the catch, reproduce the failure, fix root cause; no data loss |
| Zombie yt-dlp/ffmpeg processes | LOW | `taskkill /im yt-dlp.exe /F` and `taskkill /im ffmpeg.exe /F` from terminal; restart plugin |
| Stale yt-dlp binary (pre-2025.11.12) | LOW | Download latest from github.com/yt-dlp/yt-dlp/releases; replace bundled .exe |
| Deno not detected | LOW | Pass explicit `--js-runtimes` arg; no code changes needed beyond that |
| Unhandled rejection from converted catch | MEDIUM | Revert the catch conversion, wrap with `safeRun()` helper instead |
| Queue item permanently stuck in "downloading" | LOW | `removeFromQueue(itemId)` via UI; identify which catch was swallowing the state-reset |

---

## Pitfall-to-Phase Mapping

| Pitfall | Prevention Phase | Verification |
|---------|------------------|--------------|
| Silent catches masking failures | Phase 1: Audit all 27; Phase 2: Convert non-cleanup catches | Run each download path and confirm errors surface in UI |
| yt-dlp double-process / orphan ffmpeg | Phase 1: Fix taskkill in exit handler and timeout | Task Manager shows no yt-dlp.exe after cancel |
| Deno not detected by yt-dlp | Phase 1: Add `--js-runtimes` flag to spawn args | YouTube 1080p download succeeds without manual PATH setup |
| Stale yt-dlp binary | Phase 1: Update bundled binary | `yt-dlp.exe --version` reports >= 2025.11.12 |
| Regression from catch conversion | Phase 2: Use `safeRun()` helper, trace call chains | Full queue cycle (queue, download, complete, retry, cancel) all work |
| Progress stream assumption | Phase 2: Comment stream-merge rationale | Progress bar animates throughout download |
| "Looks done but isn't" Eagle import | Phase 3: Verify 2s delay before temp cleanup | Eagle library shows correct item with thumbnail after download |

---

## Sources

- [yt-dlp issue #661 — Why does yt-dlp spawn 2 processes?](https://github.com/yt-dlp/yt-dlp/issues/661) (HIGH confidence — maintainer explanation)
- [yt-dlp issue #15012 — External JavaScript runtime now required for YouTube](https://github.com/yt-dlp/yt-dlp/issues/15012) (HIGH confidence — official announcement)
- [yt-dlp issue #14861 — Deno location path detection](https://github.com/yt-dlp/yt-dlp/issues/14861) (HIGH confidence — maintainer response)
- [yt-dlp issue #3844 — [download] messages on stderr vs stdout](https://github.com/yt-dlp/yt-dlp/issues/3844) (HIGH confidence — confirmed regression/fix history)
- [yt-dlp issue #10949 — "Error creating child process. Access is denied"](https://github.com/yt-dlp/yt-dlp/issues/10949) (MEDIUM confidence — AV interference pattern)
- [yt-dlp EJS Wiki](https://github.com/yt-dlp/yt-dlp/wiki/EJS) (HIGH confidence — official documentation)
- Direct code inspection of `script.js` — lines 395, 844, 900, 2473, 2928, 3267, 3318, 3475, 3521-3522, 3569 (HIGH confidence — source of truth)
- [nodejs/node issue #40189 — child process zombies](https://github.com/nodejs/node/issues/40189) (MEDIUM confidence)

---
*Pitfalls research for: yt-dlp Eagle plugin reliability stabilization*
*Researched: 2026-02-20*
