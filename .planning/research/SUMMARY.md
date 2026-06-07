# Project Research Summary

**Project:** Eagle Video Downloader — Stabilization Milestone
**Domain:** yt-dlp integration / Node.js child process management / Eagle plugin runtime
**Researched:** 2026-02-20
**Confidence:** HIGH

## Executive Summary

The Eagle Video Downloader plugin is a functioning but unreliable yt-dlp wrapper operating inside a locked Eagle plugin runtime (Node.js 16, Chromium 107, no bundlers, no npm). The plugin has the right conceptual structure and a strong feature set — Eagle library integration, duplicate detection, clipboard polling, thumbnail preview — but three foundational implementation defects corrupt its behavior: an active-download counter that drifts from reality on any unhandled code path, a process kill strategy that leaves zombie yt-dlp and ffmpeg processes on Windows, and 27+ silent catch blocks that make failures invisible for debugging and user feedback. These three defects compound each other: the counter drift causes downloads to stall, the zombie processes consume resources, and the silent catches hide both symptoms.

The recommended approach is a targeted stabilization pass — not a rewrite. The architecture is sound; the monolithic `script.js` should stay monolithic (Eagle plugin constraint). The fix order is prescribed by dependency: first unify process killing into a single `killProcess()` helper (taskkill /T /F on Windows), then replace the drifting counter with a derived `getActiveCount()`, then introduce explicit state transition functions, then audit the silent catches. This order matters because later fixes depend on earlier primitives being correct. Additionally, yt-dlp 2025.11.12 activated the External JavaScript Scripts (EJS) system — YouTube downloads now require Deno, and the current PATH-manipulation approach for Deno detection is unreliable. The `--js-runtimes deno:{path}` flag must be passed explicitly.

The primary risks are regression and scope creep. Converting silent catches incorrectly can make optional side effects (thumbnail fetch, folder validation) fatal to downloads that would otherwise succeed. The mitigation is a `safeRun()` helper that logs without rethrowing, and a strict classification of which catches are optional cleanup vs. control flow. All v2 features (resume, format picker, playlist browser, speed limiter) are explicitly out of scope and should not be touched during stabilization.

---

## Key Findings

### Recommended Stack

The stack is locked by the Eagle plugin runtime and should not change. All recommendations are patterns, not new dependencies. The core tools — `child_process.spawn`, `StringDecoder`, `fs.writeFileSync` — are used correctly. The two critical deviations from correct usage are: (1) `proc.kill()` on Windows does not terminate yt-dlp (a Python binary), requiring `taskkill /PID {pid} /T /F` instead; and (2) the two-step metadata approach (`--print %(title)s` in a separate pre-flight call) fails intermittently and should be replaced with `--dump-json --no-simulate --skip-download` for metadata, or simply letting yt-dlp name the output file directly via `-o %(title)s.%(ext)s`.

**Core technologies:**
- `yt-dlp.exe` (2026.02.04): video extraction — the only maintained youtube-dl fork; must be >= 2025.11.12 for YouTube support
- `child_process.spawn`: process spawning — correct over exec (streaming stdout, no shell injection, no buffer limit)
- `StringDecoder`: UTF-8 stream decoding — handles multi-byte chars across chunks; current usage is correct
- `deno.exe` (bundled): YouTube JS challenge solver — required since yt-dlp 2025.11.12; must be referenced via `--js-runtimes` flag, not just PATH manipulation
- `fs.writeFileSync`: JSON persistence — appropriate for settings/queue in single-user context

### Expected Features

This is a stabilization milestone. The plugin is not missing features; it is delivering broken versions of expected features. The distinction matters for roadmap structure: no new feature work should be scheduled until the broken table stakes are repaired.

**Must fix (actively broken, users experiencing now):**
- Correct video title on file — `--print %(title)s` in a separate call fails intermittently; fallback to video ID filename is the visible failure
- Remove cancelled/error items from queue — "cancelled" state has no remove button; users cannot clear the queue
- Downloads complete on retry-able failures — no `--retries`, `--fragment-retries`, or `--throttled-rate` configured; YouTube throttles to unusable speeds
- Temp file cleanup on all error paths — cleanup runs on cancel but not verified on all error paths in `processNextDownload`

**Should add after core fixes (low risk, high value):**
- Speed + ETA display — parse from yt-dlp output, apply EMA smoothing; purely additive
- Fix suggestion shown in queue — `analyzeError()` and `fixSuggestion` already exist in history view; surface them in the queue item on error state

**Defer to v2+:**
- Resume interrupted downloads — requires fundamental architecture change; fix root cause (retries) instead
- Download speed limiter UI — not a stability feature
- Format picker beyond MP4/MP3 — adds error surface; out of scope
- Playlist selection UI — existing First Only / All modal is sufficient
- Auto-retry with backoff — manual retry is sufficient once remove works

### Architecture Approach

The plugin's architecture is a single monolithic renderer process managing a download queue backed by JSON files. The conceptual structure is correct (queue array as source of truth, activeProcesses Map for lifecycle tracking, spawn-based child process management). The defects are implementation-level, not structural. The fix strategy is to introduce three small abstractions — `killProcess()`, `getActiveCount()`, and `transitionItem()` — that enforce correct behavior at every call site without restructuring the file.

**Major components:**
1. `downloadQueue[]` — single source of truth for item state; must only be mutated via transition functions
2. `activeProcesses` Map — id-to-ChildProcess reference; must be cleared on every exit path without exception
3. `processNextDownload()` — scheduler; reads queue state, starts next eligible item using derived count
4. `downloadWithYtDlp()` — manages one yt-dlp process lifecycle; owns proc cleanup, timeout, and rejection
5. `cancelDownload()` — transitions item to cancelled, kills process via standardized helper
6. Persistence layer — settings.json, queue.json, history.json via synchronous writes; startup reconciliation needed for orphaned "downloading" items

### Critical Pitfalls

1. **Silent catches masking failures** — 27 `catch(e) {}` blocks make failures invisible; classify each as optional cleanup (leave it) vs. state mutation or control flow (add `eagle.log.warn` minimum); never batch-convert without tracing call chains upstream or optional side effects become fatal to downloads
2. **taskkill without /T leaves ffmpeg orphaned** — yt-dlp (PyInstaller) spawns two processes; killing only the parent PID leaves the inner Python process and any ffmpeg child running; always use `taskkill /pid {pid} /T /F`; in synchronous exit handlers use `execSync` not `exec` (async kills don't complete before plugin teardown)
3. **Deno detection via PATH is unreliable** — since yt-dlp 2025.11.12, Deno is required for YouTube; PATH manipulation alone is insufficient; pass `--js-runtimes deno:{denoPath}` explicitly in spawn args; the plugin's current fallback comment ("download should still work via HLS") is no longer accurate
4. **Counter drift makes concurrency limit wrong** — `activeDownloads++/--` can drift on any unhandled exit path; replace with `getActiveCount()` derived from `downloadQueue.filter(i => i.status === 'downloading').length`; this is the foundation fix that everything else depends on
5. **Converting catches introduces unhandled rejections** — removing a catch inside `addToEagle()` that was silently handling a thumbnail error will propagate up and fail a successful download; use a `safeRun(fn, label)` helper for optional side effects so the pattern is explicit and safe

---

## Implications for Roadmap

Based on combined research, the fix dependency graph prescribes the phase structure. Phases are not arbitrary groupings — each phase is a prerequisite for the next.

### Phase 1: Process Management Foundations

**Rationale:** The kill helper and Deno fix are independent of everything else and unblock all downstream work. Zombie processes and YouTube failures are the most severe user-facing bugs. These fixes have no dependencies and low regression risk.

**Delivers:** Correct process termination on Windows (no zombies after cancel/timeout); YouTube downloads succeeding at full quality; yt-dlp version validated on startup.

**Addresses:** Table stakes — "downloads complete reliably", "cancel cleans up immediately"

**Implements:**
- `killProcess(proc)` helper with taskkill /T /F on Windows, SIGKILL on Unix
- Replace `proc.kill()` at all three call sites (lines 395, 910, 3267) with the helper
- Pass `--js-runtimes deno:{denoPath}` in spawn args when denoPath is known
- Add `--retries 10 --fragment-retries 10 --retry-sleep 5 --throttled-rate 100K` to download invocations
- Update bundled yt-dlp.exe to >= 2025.11.12 if not already
- Use `execSync` (not `exec`) in `onPluginBeforeExit` kill path

**Avoids:** Pitfall 2 (orphaned ffmpeg), Pitfall 3 (Deno not detected)

**Research flag:** Standard patterns — no additional research needed.

---

### Phase 2: Queue State Integrity

**Rationale:** With the kill helper in place, the derived count and state transition functions can be introduced without risk. These are the foundation for all error handling and UI consistency fixes. Must come before catch audit because transition functions will surface the errors that catches were hiding.

**Delivers:** Accurate concurrency limiting, consistent UI state after all transitions, startup reconciliation for orphaned items, remove button available for all queue states.

**Addresses:** Table stakes — "remove any queue item at any time", "queue persists across restarts" (recovery behavior)

**Implements:**
- Replace `activeDownloads` counter with `getActiveCount()` derived from queue state
- Introduce `transitionItem(item, newStatus, extraProps)` FSM with valid transition table
- Apply `transitionItem` to all 12+ direct `item.status =` assignment sites
- Add startup reconciliation in `loadQueue()` — reset orphaned "downloading" items to "queued"
- Show Remove button alongside Retry for `error` and `cancelled` states in queue UI
- `removeFromQueue()` guard: check `activeProcesses.has(id)` before deleting; defer with retry if process still alive

**Avoids:** Pitfall 4 (counter drift), Architecture anti-patterns 1 and 3

**Research flag:** Standard patterns — no additional research needed.

---

### Phase 3: Title Resolution and Metadata Fix

**Rationale:** Title resolution is the most visible user-facing failure (video ID filenames in Eagle library). It can only be fixed cleanly after Phase 2 establishes stable state transitions, because the fix changes how download invocations are structured.

**Delivers:** Correct video titles in Eagle library, reliable thumbnail preview before download, accurate duplicate detection.

**Addresses:** Table stakes — "correct video title on file" (top P1 feature)

**Implements:**
- Switch metadata fetch from `--print %(title)s` (separate pre-flight call) to `--dump-json --no-simulate --skip-download`; parse JSON for title, fulltitle, alt_title, track, episode with fallback chain
- For downloads: pass `-o %(title)s.%(ext)s` directly to the download invocation; let yt-dlp handle naming
- Set URL-derived placeholder name immediately on URL entry; replace with real title when metadata resolves
- Fix `pendingPreviews` cleanup — confirm `finally` block runs in all refactored preview paths

**Avoids:** Pitfall 5 (stdout/stderr stream assumption when using --print flags), STACK flag #1 (--print %(title)s unreliability)

**Research flag:** Standard patterns — no additional research needed.

---

### Phase 4: Error Visibility and QoL

**Rationale:** With foundations stable and title fixed, the catch audit can proceed safely. Doing it last means errors from Phases 1–3 surface visibly. The QoL additions (speed display, fix suggestion in queue) are low-risk additions after core stability is proven.

**Delivers:** Debuggable failures, user-actionable error messages in queue UI, speed and ETA display, temp file cleanup verified on all paths.

**Addresses:** Table stakes — "error message tells user what happened", "temp file cleanup on failure"; QoL — "speed + ETA display", "fix suggestion in queue"

**Implements:**
- Audit all 27 silent catches: classify as optional cleanup (leave) vs. state mutation/control flow (add `eagle.log.warn`)
- Introduce `safeRun(fn, label)` helper for optional side effects (thumbnail, folder validation)
- Verify `cleanupTempFiles(item.tempFiles)` called in catch block of `processNextDownload` for all failure modes
- Parse speed + ETA from yt-dlp progress output; apply EMA smoothing (alpha=0.3); display in queue item
- Surface `fixSuggestion` text on failed queue items (currently only shown in history)
- Add comment on stream-merging logic explaining yt-dlp output routing behavior

**Avoids:** Pitfall 1 (silent catches masking failures), Pitfall 4 (regression from catch conversion), Pitfall 5 (progress stream assumption)

**Research flag:** Standard patterns — no additional research needed.

---

### Phase Ordering Rationale

- Phase 1 before Phase 2: The kill helper is a dependency of Phase 2's `removeFromQueue` guard. Process integrity must come before state integrity.
- Phase 2 before Phase 3: State transition functions must be in place before restructuring how downloads are initiated (Phase 3 changes spawn args and result handling).
- Phase 3 before Phase 4: Title fix changes the metadata fetch pattern; the catch audit (Phase 4) should happen on stabilized code, not mid-refactor code.
- Phase 4 last: Silent catch conversion surfaces errors from all prior fixes; doing it last gives the most useful diagnostic signal.

### Research Flags

Phases needing deeper research during planning: None. All four phases work from well-documented Node.js patterns, official yt-dlp documentation, and direct code audit findings. The research is complete.

Phases with standard patterns (skip research-phase):
- **All phases** — patterns are established, sources are high confidence, implementation is incremental repair not novel design.

---

## Confidence Assessment

| Area | Confidence | Notes |
|------|------------|-------|
| Stack | HIGH | yt-dlp flags verified via official man page and GitHub issues; Node.js process behavior verified via official docs; EJS/Deno requirement verified via issue #15012 and EJS wiki |
| Features | HIGH | Current state assessed via direct code audit; competitor comparison adds context; yt-dlp retry/throttle flags verified via man page |
| Architecture | HIGH | Patterns derived from direct code audit of script.js; Node.js documentation confirms all behavioral claims; CONCERNS.md (prior audit) corroborates findings |
| Pitfalls | HIGH | All critical pitfalls verified against yt-dlp GitHub issues; code line references confirmed; Windows SIGTERM behavior verified via Node.js issue #12378 |

**Overall confidence:** HIGH

### Gaps to Address

- **Deno version in bundle unknown:** The bundled `deno.exe` version is not documented. During Phase 1, run `deno.exe --version` and confirm it meets yt-dlp's minimum requirement. If it predates v2.0, update it alongside yt-dlp.exe.
- **`--js-runtimes` flag exact syntax:** The EJS wiki shows `deno:/path/to/deno` format. Confirm the exact flag syntax against current yt-dlp version behavior during Phase 1 implementation — the colon-separated path format may differ from what STACK.md documents.
- **Exit handler kill timing:** Whether `execSync('taskkill ...')` in `onPluginBeforeExit` is guaranteed to complete before Eagle tears down the plugin window is untested. If it doesn't, processes may still orphan on forced close. This is acceptable risk — flag for manual verification during Phase 1.
- **allOutput string cap:** The research notes `allOutput` grows unbounded for large downloads but the existing code already caps at 2000 chars for logging. Confirm whether the accumulation variable itself is capped or only the log output. If not capped, add a trim in Phase 4.

---

## Sources

### Primary (HIGH confidence)
- yt-dlp GitHub issue #15012 — EJS runtime required for YouTube as of 2025.11.12
- yt-dlp GitHub issue #661 — PyInstaller double-process on Windows; /T required for tree kill
- yt-dlp EJS Wiki — `--js-runtimes` flag syntax and Deno path configuration
- Node.js issue #12378 — SIGTERM not honored by non-Node processes on Windows
- Node.js child_process official documentation — spawn options, signal behavior, stream events
- Direct code audit of script.js — all line references in architecture and pitfalls research
- yt-dlp GitHub releases — 2026.02.04 confirmed latest; 2025.11.12 as minimum

### Secondary (MEDIUM confidence)
- yt-dlp man page (Arch Linux) — `--dump-json`, `--progress-template`, `--newline`, retry flags
- yt-dlp issue #6555 — `_total_bytes_str` N/A for DASH streams; raw field workaround
- yt-dlp issue #5701 — `--dump-json` vs selective field extraction
- yt-dlp issue #3844 — `[download]` messages on stderr vs stdout routing
- DeepWiki yt-dlp extraction pipeline — info_dict structure, title field contract
- npm taskkill package — Windows tree-kill pattern confirmation
- Node.js race conditions blog — counter-drift pattern in async contexts
- 4K Video Downloader Plus review — competitor feature baseline
- YTDLnis download settings — competitor feature baseline

### Tertiary (LOW confidence)
- yt-dlp-wrap GitHub — community Node.js wrapper patterns (reference only, not used)
- tree-kill npm package — cross-platform process tree approach (reference only, not applicable)
- UX of Waiting (Medium article) — download manager UX patterns for ETA display

---
*Research completed: 2026-02-20*
*Ready for roadmap: yes*
