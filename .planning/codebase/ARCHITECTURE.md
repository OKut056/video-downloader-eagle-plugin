# Architecture

**Analysis Date:** 2025-02-20

## Pattern Overview

**Overall:** Single-Page Application (SPA) using event-driven architecture with a queue-based processing system

**Key Characteristics:**
- Main script (`script.js`) orchestrates all functionality via event listeners
- Asynchronous queue-based download processing with concurrent job limiting
- Multi-layer modal UI for settings, history, playlists, and legal agreements
- Persistent state stored in JSON files (`settings.json`, `queue.json`, `history.json`)
- Heavy integration with Eagle's plugin API for library management and file import

## Layers

**Initialization & Lifecycle:**
- Purpose: Plugin startup, dependency checking, settings loading, legal acceptance
- Location: `script.js` lines 273-381 (`eagle.onPluginCreate`, `initializePlugin()`)
- Contains: Startup sequence, theme initialization, folder loading, clipboard listener setup
- Depends on: File system (settings/queue/history), Eagle API
- Used by: Main application flow

**UI & Event Handling:**
- Purpose: User interaction, form submission, settings changes, modal management
- Location: `script.js` lines 1370-2200 (setupEventListeners and related)
- Contains: Event listeners for buttons, form inputs, settings tabs, modal controls
- Depends on: DOM elements, settings state
- Used by: User actions

**Download Processing:**
- Purpose: Queue management, yt-dlp execution, file conversion, Eagle import
- Location: `script.js` lines 2688-3500+ (addToQueue, processNextDownload, downloadVideo, downloadWithYtDlp)
- Contains: Queue state management, concurrent download limiting, yt-dlp spawning, error handling
- Depends on: Child processes, temp file system, Eagle API, FFmpeg
- Used by: Form submission, clipboard listener, history retry

**Data Management:**
- Purpose: Persistent storage of settings, download history, queue state
- Location: `script.js` lines 456-650 (loadSettings, saveSettings, loadHistory, saveHistory, loadQueue, saveQueue)
- Contains: JSON file I/O for settings, history, and queue
- Depends on: File system
- Used by: All layers

**URL & Preview Fetching:**
- Purpose: URL validation, video metadata (title, thumbnail), duplicate detection
- Location: `script.js` lines 2200-2600+ (validateUrl, fetchThumbnailPreview, checkDuplicates)
- Contains: URL parsing, yt-dlp metadata extraction, HTTP thumbnail fetching
- Depends on: Network, yt-dlp, pending preview tracking
- Used by: Form submission, auto-download flow

**Clipboard Listener:**
- Purpose: Auto-detect video URLs from clipboard, trigger auto-download
- Location: `script.js` lines 668-720+ (startClipboardListener, stopClipboardListener)
- Contains: Clipboard polling, format/quality auto-selection
- Depends on: Clipboard state, URL validation
- Used by: Smart features (optional)

**Dependency Management:**
- Purpose: Check/install yt-dlp, FFmpeg, Deno; handle version updates
- Location: `script.js` lines 800-1200+ (checkDependencies, checkYtDlp, installDependencies)
- Contains: Binary detection, downloader spawning, installation UI
- Depends on: File system, network, child processes
- Used by: Plugin initialization, maintenance actions

## Data Flow

**Download Submission Flow:**

1. User enters URL in form (or clipboard auto-populates)
2. `validateUrl()` checks format, fetches metadata (title, thumbnail)
3. `checkDuplicates()` queries Eagle library for existing videos
4. `addToQueue()` creates queue item with `status: 'pending'`
5. `processNextDownload()` pops next pending item, checks concurrent limit
6. `downloadVideo()` spawns yt-dlp process, monitors progress
7. `downloadWithYtDlp()` builds yt-dlp command, parses output
8. Video file found in temp dir, added to Eagle via `addToEagle()`
9. Queue item marked `status: 'completed'`, added to history
10. Next pending item processes (or completes if queue empty)

**Settings & State Flow:**

1. Plugin startup: `loadSettings()` → `applySettings()` syncs UI to saved state
2. User changes setting (toggle, dropdown): Event listener fires
3. Setting updated in memory (`settings.theme = ...`)
4. `saveSettings()` persists to `settings.json`
5. Changes applied to UI immediately (e.g., theme CSS class)

**Error Handling Flow:**

1. Download or fetch fails → Error thrown
2. `analyzeError()` maps error message to user-friendly message + fix suggestion
3. Queue item marked `status: 'error'`, error stored in `item.error`
4. `addToHistory()` records failed download with error details
5. UI shows red status, user can retry from history panel

## Key Abstractions

**Queue Item:**
- Purpose: Represents a single download task with metadata
- Examples: `script.js` lines 2703-2719
- Pattern: Plain JavaScript object with properties: `id`, `url`, `status`, `progress`, `format`, `quality`, `folderIds`, `tags`, `error`, `tempFiles`
- Lifecycle: `pending` → `downloading` → `completed|error|cancelled`

**Settings Object:**
- Purpose: Centralized configuration with sensible defaults
- Examples: `script.js` lines 180-215
- Pattern: Global `settings` object, persisted to `settings.json`, applied via `applySettings()`
- Sections: Appearance (theme, alwaysOnTop), Smart Features (clipboard, autoDownload, duplicateDetection), Advanced (cookies, concurrent downloads)

**Error Analysis:**
- Purpose: Normalize error messages to actionable user guidance
- Examples: `script.js` lines 2807-2916 (analyzeError function)
- Pattern: Regex pattern matching on error messages, returns `{ message, fix }` object
- Covers: Network (timeout, refused), HTTP (403, 404, 429), Video (private, geo-restricted, members-only), DRM, File errors

**Pending Previews Map:**
- Purpose: Deduplicate concurrent thumbnail/metadata fetches
- Examples: `script.js` line 177 (`pendingPreviews`)
- Pattern: `Map<url, Promise>` tracks in-flight requests, prevents duplicate fetches
- Used by: `fetchThumbnailPreview()` to return cached promise if already fetching

## Entry Points

**Plugin Creation:**
- Location: `script.js` line 273 (`eagle.onPluginCreate`)
- Triggers: Eagle plugin system on window load
- Responsibilities: Check dependencies, prompt install/legal, initialize state, setup UI

**Library Change:**
- Location: `script.js` line 411 (`eagle.onLibraryChanged`)
- Triggers: User switches Eagle library in main app
- Responsibilities: Reload folders, clear folder selection, reset folder ID cache

**Plugin Before Exit:**
- Location: `script.js` line 384 (`eagle.onPluginBeforeExit`)
- Triggers: Plugin window closing or Eagle app shutting down
- Responsibilities: Stop clipboard listener, kill active yt-dlp processes, cleanup temp files

**Form Submission:**
- Location: `index.html` line 74 (`<form id="downloadForm">`)
- Handler: `script.js` setupEventListeners (form submit)
- Triggers: Download button click or form Enter key
- Responsibilities: Validate, add to queue, reset form

## Error Handling

**Strategy:** Multi-layered error classification with user-facing recovery guidance

**Patterns:**

1. **Network Errors** (timeout, connection refused): Suggest checking internet, retrying, lowering quality
2. **HTTP Errors** (403 Forbidden, 404 Not Found): Provide specific guidance (enable cookies for 403, content removed for 404)
3. **Video Restrictions** (private, age-restricted, geo-blocked, members-only): Clear explanation + remediation (cookies, VPN, permissions)
4. **Tool Errors** (yt-dlp missing, FFmpeg unavailable): Direct user to update/install
5. **File Errors** (no space, permission denied): Actionable remediation
6. **Silent Failures** (empty files, missing output): Validation and re-attempt logic

**Error Recovery:**
- Failed items stay in queue, user can retry via history panel
- Error message + fix suggestion shown in history item
- Errors logged to Eagle logs for debugging

## Cross-Cutting Concerns

**Logging:**
- Approach: `eagle.log.info()`, `.warn()`, `.error()` for structured logging
- Pattern: Log major events (download start, dependency check, theme change)
- Location: Throughout `script.js`, prefixed with emoji indicators (✓, ✗, ⚠)

**Validation:**
- URL: `validateUrl()` checks for valid URL format and supported domains
- Video title: `fetchVideoTitle()` ensures non-empty, reasonable length (< 500 chars), no error text
- File size: Downloaded files checked against zero bytes
- Folder IDs: Persist to queue, reload on library change to prevent orphaned references

**Theme Management:**
- Approach: CSS data-theme attributes, mapped from Eagle theme names to plugin themes
- Pattern: `EAGLE_THEME_MAP` object normalizes Eagle's inconsistent theme naming
- Applied: On startup via `initializeTheme()`, on user change via `setTheme()`, on Eagle change via listener

**User Notifications:**
- Framework: `eagle.notification.show()` for system notifications + status messages in UI
- Pattern: Throttled via `NOTIFICATION_DELAY` (2000ms) to prevent spam
- Used for: Download complete, error alerts, installation progress, clipboard detection

**Process Management:**
- All spawned child processes tracked in `activeProcesses` Map by item ID
- On cancel/error: Kill via `taskkill` (Windows) or SIGKILL (Unix)
- Cleanup: Temp files deleted after download, old temp files auto-cleaned on startup
- Timeout: 5-minute inactivity timeout kills stalled yt-dlp processes

---

*Architecture analysis: 2025-02-20*
