# Phase 1: Process Management - Context

**Gathered:** 2026-02-20
**Status:** Ready for planning

<domain>
## Phase Boundary

Correct process termination on Windows and reliable YouTube/DASH downloads via Deno and retry flags. Covers: killProcess helper, activeProcesses cleanup, exit handler, activeDownloads derived count, yt-dlp retry/speed flags, and Deno runtime management. Does NOT cover: queue UI changes, title resolution, or error visibility improvements.

</domain>

<decisions>
## Implementation Decisions

### Speed Flag Defaults
- Hardcoded defaults — no settings UI for speed flags
- Concurrent fragments should scale inversely with active downloads (e.g., 8 fragments with 1 download, 4 with 2, 2 with 3+)
- Skip speed flags (concurrent-fragments, throttled-rate) for audio-only MP3 downloads — files are small
- Throttled-rate threshold: Claude's discretion based on research

### Deno Runtime Handling
- Check Deno on plugin startup, not per-download
- If Deno is missing: pop up the existing install wizard with Deno added as a step
- Check minimum Deno version compatibility with current yt-dlp
- If Deno exists but below minimum version: auto-update silently (download new version in background)
- Download Deno on demand from GitHub releases (not bundled with plugin)
- Store Deno in Eagle's data folder (shared across plugins/libraries), not plugin folder
- Claude's discretion: whether Deno absence blocks only YouTube or all downloads

### Retry Strategy
- Retries are silent to the user — queue item shows progress, not retry count
- Same retry count for both --retries and --fragment-retries: 10
- Exponential backoff between retries (1s, 2s, 4s, 8s...)
- After all retries exhausted: show error state with fix suggestion (using existing analyzeError system)

### Kill Behavior
- Plugin exit: 5-second grace period for in-progress downloads before force-kill
- Single download cancel: show confirmation dialog before killing
- Stalled process (no progress for 5 minutes): auto-kill and automatically re-queue the download
- Temp file cleanup: delete after 2-3 second delay (wait for OS file locks to release)

### Claude's Discretion
- Exact throttled-rate threshold value
- Whether missing Deno blocks YouTube-only or all downloads
- Grace period implementation details (how to detect "still making progress")
- Confirmation dialog wording and styling

</decisions>

<specifics>
## Specific Ideas

- Scale concurrent fragments inversely with active downloads — the user wants system resources balanced, not maxed out
- Deno should be part of the existing install wizard flow, not a separate experience
- Stalled downloads should auto-retry, not just error — reduce manual intervention
- Cancel confirmation exists because accidental cancels on large downloads are frustrating

</specifics>

<deferred>
## Deferred Ideas

None — discussion stayed within phase scope

</deferred>

---

*Phase: 01-process-management*
*Context gathered: 2026-02-20*
