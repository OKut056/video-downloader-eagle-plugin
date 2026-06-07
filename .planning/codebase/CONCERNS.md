# Codebase Concerns

**Analysis Date:** 2026-02-20

## Tech Debt

**Silent Error Suppression - Widespread Pattern:**
- Issue: 27+ locations with empty catch blocks `catch(e) {}` that silently swallow errors without logging
- Files: `script.js` lines 259, 269, 399, 445, 760, 1246, 1256, 1555, 1841, 1863, 1879, 1895, 2485, 3217, 3268, 3618, 3703, 3705, 3752, 3755, 3756, 3890, 3915, 4111, 4123, 4164, 4176, 4202, 4214, 4461
- Impact: Debugging is extremely difficult when operations fail. Errors during file cleanup, process termination, or UI updates are completely invisible
- Fix approach: Replace with `catch(e) { eagle.log.warn('Context:', e.message); }` to at least log the error at warn level

**Massive Monolithic Script File:**
- Issue: `script.js` is 5,139 lines in a single file covering UI rendering, process management, file I/O, downloads, error analysis, and more
- Files: `script.js`
- Impact: Difficult to test, maintain, and reason about. Single regression affects entire system. No code reuse or independent testing
- Fix approach: Refactor into modules: `downloader.js` (spawn/process logic), `ui.js` (DOM manipulation), `fileManager.js` (I/O ops), `errorHandler.js` (error analysis), `settings.js` (persistence)

**Uncontrolled Temp File Accumulation:**
- Issue: Temp files are stored in queue items' `tempFiles` arrays, but if Eagle crashes before cleanup or if cleanup fails silently, files persist indefinitely
- Files: `script.js` lines 2788-2801 (cleanupTempFiles), 3752-3756 (download error handlers)
- Impact: Disk space gradually fills with orphaned `.mp4`, `.webp`, and temporary files. User has no visibility
- Fix approach: Implement periodic cleanup task that runs every 5 minutes (not just on startup). Track temp file creation times and enforce 24-hour TTL

**Dual Download Paths Without Consolidation:**
- Issue: Two different spawn-based download implementations exist at `script.js` line 900 (preview fetch) and line 3318 (title fetch during download)
- Files: `script.js` lines 890-994 (fetchVideoPreview), 3283-3362 (fetchVideoTitle)
- Impact: Bug fixes and improvements must be applied to multiple places. Code duplication increases test surface area
- Fix approach: Extract common spawn pattern into `executeYtDlp(args, timeout, onOutput)` helper

**Unhandled Clipboard Promise Rejections:**
- Issue: `eagle.clipboard.readText()` at line 683 is called inside a setInterval without proper error handling - if clipboard API fails, entire clipboard listener thread can crash
- Files: `script.js` lines 681-710
- Impact: Clipboard monitoring can silently die, auto-download feature stops working without user notification
- Fix approach: Wrap `eagle.clipboard.readText()` in try-catch or `.catch()` chain with logging

## Known Bugs

**Memory Leak in Pending Preview Fetches:**
- Symptoms: `pendingPreviews` Map at line 177 never removes entries even after preview completes or URL is removed from queue
- Files: `script.js` lines 177, 845, 870
- Trigger: Rapidly enter and leave URLs in the input field. Map grows unbounded
- Workaround: Restart plugin to clear memory
- Fix: Add cleanup in preview success/error handlers: `pendingPreviews.delete(url)` before returning

**Process Timeout Still Rejects Without Cleanup:**
- Symptoms: When yt-dlp times out at line 910 or 3330, `proc.kill()` may succeed but process.on('close') may not fire immediately, leaving process references in `activeProcesses` Map
- Files: `script.js` lines 909-930 (preview timeout), 3328-3332 (title fetch timeout)
- Trigger: Large playlist detection or very slow network timing out
- Workaround: None - process reference leaks until next same-ID download
- Fix: Manually remove from `activeProcesses` after timeout: `activeProcesses.delete(queueItem.id)`

**Platform-Specific Process Killing Inconsistency:**
- Symptoms: Line 3267 uses platform-specific taskkill vs SIGTERM, but line 910 always uses `.kill()`. Windows SIGTERM doesn't force-kill yt-dlp
- Files: `script.js` lines 910, 3267, 2485
- Trigger: Download stalls on Windows - process may not terminate
- Workaround: Close and restart Eagle
- Fix: Standardize to always use `exec('taskkill /pid ... /T /F')` on Windows for hard kills

**History/Queue File Parsing Fails Silently:**
- Symptoms: If `history.json` or `queue.json` contains invalid JSON, loadHistory/loadQueue catch the error but continue with empty arrays
- Files: `script.js` lines 492-499 (loadHistory), 1618-1650 (loadQueue)
- Trigger: Manual editing of JSON files or crash during write leaving partial JSON
- Workaround: Delete corrupted files to reset
- Fix: Log parsed error and attempt recovery from backup or fallback structure

**Queue Item Progress Jumps Backward:**
- Symptoms: When yt-dlp downloads video+audio separately, the progress percentage resets. Code at line 3507 guards against this but only for increases
- Files: `script.js` lines 3500-3518
- Trigger: Any download requiring separate video/audio merge (most modern YouTube videos)
- Workaround: None - visual only, doesn't affect completion
- Fix: Code already has guards but they're reactive. Consider better progress reporting that handles yt-dlp's multi-stage downloads

**XSS Risk in Duplicate Warning:**
- Symptoms: Line 999 constructs HTML with `innerHTML` using `duplicate.name` - if name comes from external source, could execute scripts
- Files: `script.js` line 999
- Trigger: Theoretically if duplicate detection mixes in untrusted names
- Workaround: Currently safe because duplicate.name comes from internal Eagle items, but fragile
- Fix: Replace `innerHTML` with `textContent` for the name value: `warning.textContent = `... "${duplicate.name}"`, or use `escapeHtml(duplicate.name)`

## Security Considerations

**User Agent String Contains Version Info:**
- Risk: Hard-coded User-Agent at line 3303 and similar locations leaks specific Chrome/OS info to tracked services
- Files: `script.js` lines 3303, 3721
- Current mitigation: None
- Recommendations: Use generic User-Agent or make configurable in settings

**Cookies File Not Validated Beyond Size:**
- Risk: User can point to any `.txt` file, including system files or files with sensitive data. No verification it's actually a valid cookies export
- Files: `script.js` lines 2411-2439 (validateCookiesFile)
- Current mitigation: Basic file size check (50MB max) and extension check
- Recommendations: Add content validation - check for standard cookie format signatures (e.g., "Netscape HTTP Cookie File" header or key=value pairs)

**Manifest DevTools Flag Not Enforced:**
- Risk: `devTools: false` in manifest should prevent console access, but if user manually edits manifest or settings, can enable dev tools
- Files: `manifest.json` line 20, `script.js` line 472
- Current mitigation: Settings synced from manifest on startup but can be overridden
- Recommendations: Prevent user from toggling DevTools UI if manifest says false

**No Secrets Sanitization in Error Messages:**
- Risk: If cookies file path or URLs with auth tokens appear in error messages, they could be logged to Eagle console
- Files: `script.js` lines 2763-2771 (error handling)
- Current mitigation: Error messages are user-friendly transformations of yt-dlp output, not direct pass-through
- Recommendations: Continue sanitizing error messages before logging

## Performance Bottlenecks

**Synchronous History/Queue File Reads on Startup:**
- Problem: `loadHistory()` and `loadQueue()` use `fs.readFileSync()` blocking the main thread
- Files: `script.js` lines 494-499 (history), 1618-1650 (queue)
- Cause: Plugin startup waits for these I/O operations. If files are large (thousands of items), visible delay
- Improvement path: Use `fs.promises.readFile()` or `fs.readFile()` async versions to avoid blocking. Change `await loadHistory()` to not await the parse, or implement background loading

**Unbounded History Array:**
- Problem: `downloadHistory` array grows forever with no size limit. Every load reads entire history
- Files: `script.js` lines 174, 492-499
- Cause: No cap on array size, no pagination
- Improvement path: Implement cap (e.g., max 500 items) with oldest auto-deletion. Or paginate history and load on-demand

**All Queue Items Rendered in Single updateQueueUI Call:**
- Problem: Line 3050 builds HTML string for entire queue, even if only 1-2 items changed. With 100+ items, noticeable lag
- Files: `script.js` lines 2988-3050 (updateQueueUI)
- Cause: No incremental updates - always rebuilds DOM from scratch
- Improvement path: Add targeted update method that only refreshes changed items. Use data attributes to identify which element to update

**No Request Deduplication for Duplicate Checks:**
- Problem: If user pastes same URL 5 times before clicking download, 5 separate yt-dlp calls check duplicates
- Files: `script.js` lines 973-976 (duplicate check during preview)
- Cause: Each URL input triggers new preview fetch and duplicate check independently
- Improvement path: Debounce preview fetch (wait 500ms for user to stop typing), cache results by URL for 1 minute

**Playlist Check Always Uses Spawn (No Caching):**
- Problem: Line 2450-2540 - every time user enters a YouTube URL, playlist check spawns yt-dlp process, even for URL we checked 2 minutes ago
- Files: `script.js` lines 2450-2540
- Cause: No caching of playlist detection results
- Improvement path: Add URL-based cache with 10-minute TTL. Clear when downloading completes

## Fragile Areas

**Download Process Management:**
- Files: `script.js` lines 2700-2800 (processNextDownload), 3200-3700 (downloadVideo)
- Why fragile: Complex state machine with multiple async operations (preview fetch, title fetch, download, thumbnail download, Eagle import) where any step can fail and leave partial state
- Safe modification: All state changes should use transaction-like pattern - either all succeed or all are rolled back. Add comprehensive test for each failure scenario
- Test coverage: Only happy path is tested implicitly. No tests for: cancel mid-download, network timeout during thumbnail fetch, Eagle item creation failing, etc.

**Theme Application:**
- Files: `script.js` lines 50-160 (theme system)
- Why fragile: Complex theme name normalization with case handling needed because "eagle.app.theme returns inconsistent case" (line 112). Heavy reliance on EAGLE_THEME_MAP at lines 55-84
- Safe modification: Add unit test for theme name mapping. Ensure all new Eagle theme additions are immediately added to EAGLE_THEME_MAP or code breaks
- Test coverage: Manual testing only. No regression tests if Eagle changes theme naming

**Temp File Tracking:**
- Files: `script.js` lines 3122-3180 (findDownloadedFiles), 2788-2801 (cleanup)
- Why fragile: Relies on filename pattern matching (`eagle_ytdlp_*`, `eagle_video_*`) to find files. If yt-dlp changes output naming, file detection breaks and orphan files accumulate
- Safe modification: Store exact file paths in tempFiles array at creation time instead of searching by pattern
- Test coverage: No tests for file detection. Fragile to yt-dlp version changes

**Clipboard Listener Integration:**
- Files: `script.js` lines 669-725 (startClipboardListener, stopClipboardListener)
- Why fragile: Uses `setInterval` with async `eagle.clipboard.readText()` without debouncing. If clipboard changes rapidly, multiple overlapping async operations can occur
- Safe modification: Use promise queue or debounce with trailing edge to ensure operations complete before next check
- Test coverage: None. Manual verification only

## Scaling Limits

**Download Queue Memory:**
- Current capacity: Tested with ~50 queue items
- Limit: With full download history + queue tracking + preview data, 1000+ items will cause noticeable UI lag and memory pressure
- Scaling path: Implement item pagination, lazy-load previews, use virtual scrolling for list rendering

**Temp Directory Accumulation:**
- Current capacity: ~1-10GB depending on video formats (full 4K downloads = 10GB+ each)
- Limit: No automatic cleanup except old files >1 hour at startup. Long-running Eagle sessions accumulate files
- Scaling path: Implement aggressive cleanup (delete temp files immediately after Eagle import succeeds), or use separate temp pool with size limits

**Concurrent Download Processes:**
- Current capacity: Limited to `maxConcurrentDownloads` (default 3) via activeDownloads counter
- Limit: No system resource limits. Could spawn 3 yt-dlp + 3 ffmpeg processes = heavy CPU/disk load
- Scaling path: Monitor system resources (CPU, memory) and auto-reduce concurrent downloads if system is under stress

## Dependencies at Risk

**yt-dlp Auto-Update Dependency:**
- Risk: Plugin includes bundled `yt-dlp.exe` (18MB file) but relies on GitHub API for version checking (line 5038-5058). If GitHub API goes down or changes, update check fails silently
- Impact: Users stuck on stale yt-dlp version unable to detect updates
- Migration plan: Add fallback update URL, implement exponential backoff for API calls, cache last-known version locally

**Deno Runtime Dependency:**
- Risk: Bundled `deno.exe` (120MB) only used for YouTube JavaScript processing. If Deno becomes incompatible with yt-dlp version, YouTube downloads fail
- Impact: Complete YouTube download failure without clear error message
- Migration plan: Make JavaScript runtime optional - fail gracefully if Deno missing, guide user to update yt-dlp instead. Monitor yt-dlp-Deno compatibility

**Platform-Specific Tool Paths:**
- Risk: Windows uses `taskkill`, Unix uses `kill`. If process manager not found, process termination fails
- Impact: Zombie processes and stalled downloads on systems with missing tools
- Migration plan: Add fallback mechanisms - if taskkill fails, try alternative methods

## Missing Critical Features

**No Download Queue Persistence Across Crashes:**
- Problem: Queue is saved to `queue.json` but if Eagle crashes during download, queue state may be inconsistent (status shows "downloading" but process is dead)
- Blocks: User can't resume downloads after crash without manual recovery
- Solution: Implement download resume - on startup, detect incomplete downloads and automatically restart them

**No Per-Download Error Recovery:**
- Problem: Failed downloads don't retry. User must manually re-add URL to queue
- Blocks: Transient network errors require manual intervention
- Solution: Add exponential backoff retry (1 attempt, 5 min wait, 2 attempts, 10 min wait, max 3 retries)

**No Support for Selective Playlist Download:**
- Problem: Playlist detection shows count but downloading downloads entire playlist or nothing. No "select items 3-10"
- Blocks: Users can't download specific videos from large playlists
- Solution: Extend playlist modal to show item list with checkboxes for selection

**No Bandwidth Limiting:**
- Problem: Download can saturate user's entire internet connection, blocking other applications
- Blocks: Users on limited connections can't use Eagle while downloading
- Solution: Add speed limit setting (e.g., 5MB/s max)

## Test Coverage Gaps

**Download Process State Machine:**
- What's not tested: Cancellation mid-download, network timeout during file transfer, Eagle import API failure, thumbnail fetch failure not blocking main download
- Files: `script.js` lines 2700-3700
- Risk: Regressions in error handling leave partial files or orphaned processes
- Priority: High - core functionality

**Theme System:**
- What's not tested: Theme change while plugin window is hidden, Eagle theme change while auto-mode is disabled, invalid theme values
- Files: `script.js` lines 50-160
- Risk: Theme switching breaks UI or becomes unresponsive
- Priority: Medium - affects UX but not core download

**URL Normalization:**
- What's not tested: URLs with unusual query params, non-ASCII characters in titles, very long URLs, URLs from different platforms
- Files: `script.js` lines 2010-2120 (cleanupUrl), 2350-2410 (detectPlaylist)
- Risk: Unhandled URL formats fail silently or cause yt-dlp errors
- Priority: High - affects reliability

**Clipboard Integration:**
- What's not tested: Rapid clipboard changes, clipboard containing invalid URLs, clipboard read errors, clipboard listener stopping unexpectedly
- Files: `script.js` lines 669-725
- Risk: Auto-download triggers on invalid data or becomes unreliable
- Priority: Medium - smart feature

**File Cleanup:**
- What's not tested: Permission denied on temp file deletion, files locked by other processes, cleanup with missing files
- Files: `script.js` lines 2788-2801
- Risk: Orphaned temp files accumulate over time
- Priority: High - affects disk usage

---

*Concerns audit: 2026-02-20*
