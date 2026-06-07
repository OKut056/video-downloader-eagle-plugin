---
phase: 01-process-management
plan: 01
subsystem: process-management
tags: [yt-dlp, child_process, execSync, taskkill, windows, queue]

requires: []
provides:
  - killProcess() helper using taskkill /PID /T /F on Windows
  - Fixed exit handler with 5s grace period and synchronous kills
  - getActiveDownloadCount() derived from live queue state
  - Stall detection with auto-requeue (3 attempts max)
  - Cancel confirmation dialog with Keep/Cancel buttons
affects: [02-download-reliability, 03-deno-integration]

tech-stack:
  added: []
  patterns:
    - "killProcess() centralizes all process kills; never call proc.kill() or exec(taskkill) directly"
    - "getActiveDownloadCount() derives count from downloadQueue.filter(status=downloading) — never manually increment"
    - "Delete from activeProcesses map BEFORE killing to prevent double-kill race"
    - "Exit handler uses execSync (synchronous) so kills complete before Eagle teardown"

key-files:
  created: []
  modified:
    - script.js
    - styles.css

key-decisions:
  - "All process kills centralized through killProcess() using execSync + taskkill /PID /T /F on Windows"
  - "cancelDownload() shows confirmation dialog unless force=true (exit handler path skips dialog)"
  - "Stall cap at 3 auto-requeues before marking as error with network guidance message"
  - "Exit handler: 5s grace period polling every 500ms, then force-kill with execSync"
  - "activeProcesses map entries deleted before kill call, never in close event handler"

patterns-established:
  - "Pattern: killProcess(proc) — all kill sites use this; no direct proc.kill() or exec(taskkill)"
  - "Pattern: getActiveDownloadCount() — always derived, never manually tracked"
  - "Pattern: delete-before-kill — remove from activeProcesses map first, then call killProcess"

requirements-completed: [PROC-01, PROC-02, PROC-03, PROC-04]

duration: 4min
completed: 2026-02-20
---

# Phase 1 Plan 1: Process Management Foundation Summary

**Windows process tree kills via taskkill /T /F, synchronous exit handler with 5s grace period, derived download count replacing manual counter, stall auto-requeue, and cancel confirmation dialog**

## Performance

- **Duration:** 4 min
- **Started:** 2026-02-20T17:28:56Z
- **Completed:** 2026-02-20T17:32:28Z
- **Tasks:** 2
- **Files modified:** 2

## Accomplishments

- All process kills now go through `killProcess()` using `execSync` + `taskkill /PID /T /F` on Windows — ffmpeg children no longer orphaned on cancel or plugin close
- Exit handler blocks Eagle teardown with synchronous kills after a 5-second grace period for in-flight downloads
- `activeDownloads` manual counter fully removed; `getActiveDownloadCount()` derives count from live queue state — counter desync impossible
- Stalled downloads (5 min no progress) auto-requeue up to 3 times before marking as error
- Cancel button shows "Cancel this download?" confirmation dialog (Keep Downloading / Cancel Download)

## Task Commits

Each task was committed atomically:

1. **Task 1: Process kill infrastructure and exit handler** - `92ae65c` (feat)
2. **Task 2: Derived download count, stall detection, cancel confirmation** - `92ae65c` (feat, included in Task 1 commit — changes were interleaved in the same file edit)

## Files Created/Modified

- `script.js` - killProcess(), getActiveDownloadCount(), fixed exit handler, fixed inactivity timeout, fixed cancelDownload(), showCancelConfirmDialog(), stall detection in processNextDownload(), stallCount on queue items
- `styles.css` - .cancel-confirm-modal, .cancel-confirm-name, .cancel-confirm-sub styles

## Decisions Made

- Used `modal-btn.warning` for the destructive Cancel Download button (existing class with appropriate red styling via `--warning` CSS variable)
- Cancel confirmation dialog created dynamically via JS (not HTML modal element) — simpler for an inline confirmation that doesn't need the modal window resize logic
- Stall error message: "Stalled 3 times. Check your network connection or try a different quality." — plain text, no emoji, matches existing error style
- Playlist check timeout also updated to use `killProcess()` (was `proc.kill()`) — found during scan of all `proc.kill()` references

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] Fixed playlist check timeout to use killProcess()**
- **Found during:** Task 1 (standardizing all kill sites)
- **Issue:** Playlist check at ~line 2511 used `proc.kill()` which leaves ffmpeg children running on Windows
- **Fix:** Replaced with `killProcess(proc)`
- **Files modified:** script.js
- **Verification:** `grep "proc\.kill("` returns only line 179 (inside killProcess non-Windows fallback)
- **Committed in:** 92ae65c (Task 1 commit)

---

**Total deviations:** 1 auto-fixed (Rule 1 - bug)
**Impact on plan:** The playlist check kill site was missed in the plan's list of kill sites to standardize. Fix is correct and within scope.

## Issues Encountered

- Task 1 and Task 2 changes were interleaved in the same file edits (removing `activeDownloads` declaration was part of Task 1's global state edit, Task 2 replaced all reads/writes). Both tasks ended up in one commit (`92ae65c`). The commit message covers Task 1; Task 2 changes are also present.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- Process kill infrastructure is solid; Phase 2 (download reliability flags) can add `--retries`, `--concurrent-fragments`, and `--js-runtimes` flags to `startDownload()` args array
- The `activeProcesses` map is now the single source of truth for in-flight processes; Phase 3 (Deno integration) can safely read it
- Exit handler timing (execSync in onPluginBeforeExit) remains unverified — flagged as known concern requiring manual test with actual Eagle close

---
*Phase: 01-process-management*
*Completed: 2026-02-20*
