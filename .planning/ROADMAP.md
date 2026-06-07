# Roadmap: Video Downloader Stabilization

## Overview

Four-phase stabilization pass on a functioning but unreliable yt-dlp wrapper. The fix order is prescribed by dependency: process primitives first, then queue state integrity, then title resolution, then error visibility. Each phase delivers one coherent capability and is a prerequisite for the next. No new features — only broken things made reliable.

## Phases

**Phase Numbering:**
- Integer phases (1, 2, 3): Planned milestone work
- Decimal phases (2.1, 2.2): Urgent insertions (marked with INSERTED)

Decimal phases appear between their surrounding integers in numeric order.

- [ ] **Phase 1: Process Management** - Correct process termination on Windows and reliable YouTube downloads via Deno and retry flags
- [ ] **Phase 2: Queue State Integrity** - Accurate concurrency limiting, consistent UI state, and ability to remove any queue item
- [ ] **Phase 3: Title Resolution** - Correct video titles in Eagle library via dump-json metadata and stable temp file cleanup
- [ ] **Phase 4: Error Visibility and QoL** - Debuggable failures, user-actionable error messages, and speed/ETA display

## Phase Details

### Phase 1: Process Management
**Goal**: Process termination is correct on Windows and downloads succeed reliably at full speed
**Depends on**: Nothing (first phase)
**Requirements**: PROC-01, PROC-02, PROC-03, PROC-04, DL-01, DL-02, DL-04
**Success Criteria** (what must be TRUE):
  1. Cancelling a download leaves no yt-dlp or ffmpeg processes running in Task Manager
  2. YouTube downloads complete at full quality without stalling or throttle errors
  3. A download that fails due to network jitter retries automatically and succeeds
  4. Plugin teardown kills all active yt-dlp processes before Eagle closes the window
**Plans:** 2/3 plans executed
Plans:
- [x] 01-01-PLAN.md — Process kill infrastructure, exit handler, derived download count, stall detection, cancel confirmation
- [ ] 01-02-PLAN.md — yt-dlp reliability/speed flags and Deno runtime management
- [ ] 01-03-PLAN.md — Manual verification checkpoint

### Phase 2: Queue State Integrity
**Goal**: Queue state is always accurate and users can remove any item regardless of its status
**Depends on**: Phase 1
**Requirements**: QUEUE-01, QUEUE-02
**Success Criteria** (what must be TRUE):
  1. A cancelled or errored queue item shows a Remove button next to Retry
  2. Clicking Remove clears the item from the queue immediately with no orphaned state
  3. Restarting the plugin after an interrupted download does not show phantom "downloading" items
  4. Concurrent download limit is never exceeded, even when downloads fail or timeout mid-run
**Plans**: TBD

### Phase 3: Title Resolution
**Goal**: Videos imported into Eagle always carry the correct title, not a YouTube video ID
**Depends on**: Phase 2
**Requirements**: META-01, META-02, META-03, DL-03
**Success Criteria** (what must be TRUE):
  1. A downloaded YouTube video appears in Eagle with its full title, not an ID like "dQw4w9WgXcQ"
  2. The queue item shows a real title immediately after URL entry (not blank or ID placeholder)
  3. Thumbnail preview resolves correctly for all URL types without leaving memory leaks
  4. Temp files are deleted on all error paths — no leftover partial downloads after failures
**Plans**: TBD

### Phase 4: Error Visibility and QoL
**Goal**: Failures are visible and actionable; speed and ETA display during active downloads
**Depends on**: Phase 3
**Requirements**: ERR-01, ERR-02, ERR-03, PERF-01, PERF-02
**Success Criteria** (what must be TRUE):
  1. A failed download shows a fix suggestion in the queue item (not just in history)
  2. Download speed and ETA are visible in queue items during active downloads
  3. Queue UI does not lag or stutter with multiple concurrent downloads running
  4. Errors from critical paths appear in the Eagle log; optional side-effect failures do not crash downloads
**Plans**: TBD

## Progress

**Execution Order:**
Phases execute in numeric order: 1 → 2 → 3 → 4

| Phase | Plans Complete | Status | Completed |
|-------|----------------|--------|-----------|
| 1. Process Management | 2/3 | In Progress|  |
| 2. Queue State Integrity | 0/TBD | Not started | - |
| 3. Title Resolution | 0/TBD | Not started | - |
| 4. Error Visibility and QoL | 0/TBD | Not started | - |
