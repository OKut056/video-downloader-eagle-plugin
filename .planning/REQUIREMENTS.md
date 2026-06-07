# Requirements: Video Downloader Stabilization

**Defined:** 2026-02-20
**Core Value:** Downloads must complete reliably and import into Eagle with correct metadata

## v1 Requirements

Requirements for stabilization release. Each maps to roadmap phases.

### Download Reliability

- [x] **DL-01**: Downloads succeed on retry-able failures via yt-dlp retry flags (`--retries 10 --fragment-retries 10 --throttled-rate 100K`)
- [x] **DL-02**: DASH/HLS content downloads at full speed via `--concurrent-fragments 4`
- [ ] **DL-03**: Temp files are cleaned up on all error paths, not just cancel
- [x] **DL-04**: YouTube downloads work reliably with Deno passed via `--js-runtimes` flag

### Process Management

- [x] **PROC-01**: All process kills use `taskkill /PID <pid> /T /F` on Windows (no `proc.kill()`)
- [x] **PROC-02**: `activeProcesses` map entries are deleted immediately on timeout, not deferred to close event
- [x] **PROC-03**: Exit handler uses `execSync` so yt-dlp processes die before plugin teardown
- [x] **PROC-04**: `activeDownloads` count derived from `downloadQueue.filter(i => i.status === 'downloading').length` instead of manual counter

### Queue Management

- [ ] **QUEUE-01**: Remove button shown for cancelled and error queue items alongside Retry
- [ ] **QUEUE-02**: All status transitions go through `transitionItem(item, newStatus, extraProps)` FSM wrapper ensuring `saveQueue()` + `updateQueueUI()` + indicator update

### Title & Metadata

- [ ] **META-01**: Video title extracted via `--dump-json` instead of separate `--print %(title)s` pre-flight call
- [ ] **META-02**: Title uses fallback chain: `title || fulltitle || alt_title || track || video_id`
- [ ] **META-03**: `pendingPreviews` map entries cleaned up via `try/finally` pattern (no memory leak)

### Error Visibility

- [ ] **ERR-01**: All 27 silent catch blocks classified as intentional (file cleanup) or bug (queue state, Eagle API)
- [ ] **ERR-02**: Critical-path silent catches replaced with `eagle.log.warn('context:', e.message)`
- [ ] **ERR-03**: Fix suggestion text shown on failed queue items in queue UI (not just history)

### Performance QoL

- [ ] **PERF-01**: Download speed and ETA displayed in queue items, parsed from yt-dlp output with EMA smoothing (alpha=0.3)
- [ ] **PERF-02**: Queue UI DOM updates capped at 2/sec to prevent lag with multiple concurrent downloads

## v2 Requirements

Deferred to future release. Tracked but not in current roadmap.

### Reliability Enhancements

- **DL-05**: Auto-retry failed downloads with exponential backoff (1 attempt, 5s wait, max 3 retries)
- **DL-06**: Download resume for interrupted transfers

### Features

- **FEAT-01**: Selective playlist item picking (checkboxes in playlist modal)
- **FEAT-02**: Download speed limiter setting via `--rate-limit`
- **FEAT-03**: Incremental queue UI updates (only re-render changed items)

## Out of Scope

| Feature | Reason |
|---------|--------|
| Module refactoring of script.js | Too large for stability pass; address incrementally |
| Resume interrupted downloads | Requires fundamental architecture change |
| Browser extension integration | Outside Eagle plugin runtime model |
| Cloud/remote download queue | Local tool by design |
| Auto-update yt-dlp on launch | Degrades startup, risks breaking compatibility |
| Format picker beyond MP4/MP3 | Expands error surface; not a stability fix |

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| DL-01 | Phase 1 | Complete |
| DL-02 | Phase 1 | Complete |
| DL-04 | Phase 1 | Complete |
| PROC-01 | Phase 1 | Pending |
| PROC-02 | Phase 1 | Pending |
| PROC-03 | Phase 1 | Pending |
| PROC-04 | Phase 1 | Pending |
| QUEUE-01 | Phase 2 | Pending |
| QUEUE-02 | Phase 2 | Pending |
| DL-03 | Phase 3 | Pending |
| META-01 | Phase 3 | Pending |
| META-02 | Phase 3 | Pending |
| META-03 | Phase 3 | Pending |
| ERR-01 | Phase 4 | Pending |
| ERR-02 | Phase 4 | Pending |
| ERR-03 | Phase 4 | Pending |
| PERF-01 | Phase 4 | Pending |
| PERF-02 | Phase 4 | Pending |

**Coverage:**
- v1 requirements: 18 total
- Mapped to phases: 18
- Unmapped: 0

---
*Requirements defined: 2026-02-20*
*Last updated: 2026-02-20 after roadmap creation*
