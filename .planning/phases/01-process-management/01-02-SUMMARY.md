---
phase: 01-process-management
plan: 02
subsystem: download-reliability
tags: [yt-dlp, deno, fragments, retries, js-runtimes, shared-bin, exponential-backoff]

requires:
  - phase: 01-process-management/01-01
    provides: "getActiveDownloadCount() for inverse fragment scaling"

provides:
  - "getConcurrentFragments() with 8/4/2 inverse scaling"
  - "Retry flags: --retries 10, --fragment-retries 10, exponential backoff"
  - "Speed flags: --throttled-rate 100K, --concurrent-fragments (non-audio only)"
  - "resolvedDenoPath module variable set in checkDependencies()"
  - "getSharedBinDir() persisting Deno across plugin reinstalls"
  - "updateDeno() silent background auto-update"
  - "--js-runtimes deno:<dir> explicit flag in startDownload()"
  - "YouTube-only Deno gate (non-YouTube sites unblocked)"
  - "Deno version check on startup (minimum 2.0.0)"

affects: [03-eagle-import, download-reliability]

tech-stack:
  added: []
  patterns:
    - "getConcurrentFragments() called at spawn time — always reflects current active download count"
    - "resolvedDenoPath set once in checkDependencies(), read everywhere else — no repeat detection"
    - "updateDeno() fire-and-forget (catches own errors) — never blocks startup or downloads"
    - "YouTube detection uses hostname string match (youtube.com, youtu.be, music.youtube.com)"

key-files:
  created: []
  modified:
    - script.js

key-decisions:
  - "Concurrent fragments scale inversely: 8 for 1 active download, 4 for 2, 2 for 3+"
  - "Audio-only (MP3) downloads skip --throttled-rate and --concurrent-fragments (small files, no DASH)"
  - "Deno stored in Eagle userData/shared-bin (survives plugin reinstall/update)"
  - "Legacy deno.exe in __dirname migrated to shared-bin on first run, then deleted"
  - "Missing Deno blocks only YouTube URLs at download time, not plugin startup"
  - "Plugin startup no longer gated on missing Deno — only ytdlp and ffmpeg are hard blockers"
  - "--js-runtimes deno:<dir> replaces PATH injection at all 4 spawn() call sites"

patterns-established:
  - "Pattern: resolvedDenoPath — single module-level var; checkDependencies() sets it, startDownload() reads it"
  - "Pattern: YouTube gate — isYouTube check in downloadWithYtDlp() before Promise, throws clear error message"
  - "Pattern: getSharedBinDir() — async, creates dir if missing, used by checkDependencies + installDeno + updateDeno"

requirements-completed: [DL-01, DL-02, DL-04]

duration: 6min
completed: 2026-02-20
---

# Phase 1 Plan 2: Download Reliability and Deno Integration Summary

**Exponential-backoff retries (10x), concurrent DASH fragments (8/4/2 inverse scaling), shared-bin Deno with explicit --js-runtimes flag, YouTube-only blocking when Deno is absent**

## Performance

- **Duration:** 6 min
- **Started:** 2026-02-20T17:34:57Z
- **Completed:** 2026-02-20T17:40:57Z
- **Tasks:** 2
- **Files modified:** 1

## Accomplishments

- All downloads now retry up to 10 times with exponential backoff (`--retries 10`, `--fragment-retries 10`, `--retry-sleep fragment:exp=1:8`) — replaces old linear 1::2 sleep and fragment-retries 3
- Non-audio downloads use concurrent DASH/HLS fragments (8 for sole download, 4 for 2 concurrent, 2 for 3+) plus `--throttled-rate 100K` to defeat YouTube throttling
- Deno stored in Eagle's `userData/shared-bin` — survives plugin reinstalls and updates; legacy `__dirname/deno.exe` auto-migrated on first run
- `--js-runtimes deno:<dir>` passed explicitly to yt-dlp (no more PATH injection); all 4 spawn() call sites cleaned up
- Deno version checked at startup; if below 2.0.0 triggers silent background `updateDeno()`
- Missing Deno no longer blocks plugin startup or non-YouTube downloads — only YouTube URLs are gated

## Task Commits

1. **Task 1: Add yt-dlp reliability and speed flags** - `4c322e9` (feat)
2. **Task 2: Deno runtime management and --js-runtimes flag** - `3c80162` (feat)

## Files Created/Modified

- `script.js` - getConcurrentFragments(), getSharedBinDir(), updateDeno(), updated checkDependencies() Deno section, YouTube-only gate in downloadWithYtDlp(), --js-runtimes in startDownload(), removed PATH injection from all spawn() calls

## Decisions Made

- Kept `--extractor-retries 3` and `--file-access-retries 3` (separate concerns from network retries)
- Version check wraps `execSync` in try/catch — failure logs warning but doesn't block startup
- `updateDeno()` never called with `await` at startup — fully fire-and-forget to preserve startup speed
- Uninstall handler updated to include `resolvedDenoPath` in deletion list and clear the module var after

## Deviations from Plan

None — plan executed exactly as written.

## Issues Encountered

None — script.js structure matched plan's expected locations for all edit targets.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- Retry and DASH fragment infrastructure is in place; Phase 3 (Eagle import) can rely on downloads completing reliably
- `resolvedDenoPath` is set during checkDependencies() and available to any future code that needs the Deno path
- The `shared-bin` directory pattern established here can be reused for other shared binaries if needed

---
*Phase: 01-process-management*
*Completed: 2026-02-20*
