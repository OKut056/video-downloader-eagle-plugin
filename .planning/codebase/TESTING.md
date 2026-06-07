# Testing Patterns

**Analysis Date:** 2025-02-20

## Test Framework

**Status:** Custom Node test harness plus live Eagle validation

- Unit and local-source tests run through `tests/helpers/test-runner.js`.
- Site discovery coverage runs through `tests/run-site-discovery-canaries.js`.
- Download regression coverage runs through `tests/run-download-canaries.js`.
- Eagle integration checks run through `scripts/eagle-live-test.js`.
- The plugin still needs live Eagle validation for user-visible plugin changes.

## Manual Testing Strategy

**Pre-Release Testing:**
Based on `CLAUDE.md` plugin instructions, developers must:
1. Use `eagle-plugin-testing` skill to validate before release
2. Test in Eagle application before committing
3. Set `devTools: false` before release (currently true in dev, false in manifest)

**Testing Approach:**
- Functional testing: manually trigger workflows
- Integration testing: verify Eagle API calls work correctly
- User acceptance testing: test UI/UX in actual Eagle application

## New / Failed Website Standard

When a user enters a website that does not work, strengthen the generic resolver system instead of treating the report as a one-off site patch.

Required flow:
1. Add the failed URL to a canary fixture. Use local/private fixture files for private, authenticated, adult, volatile, or user-specific URLs.
2. Run first-time discovery with known profiles disabled:
   ```powershell
   npm run test:site-discovery -- --fixture .\.test-output\<site>-download-canaries.json --include-auth --include-volatile --group <group> --ignore-known-profiles
   ```
3. If discovery picks the wrong route or spends too long probing, improve `modules/site-resolver.js` and/or `modules/site-profiles.js` so similar new sites benefit too.
4. Run the real download canary:
   ```powershell
   node .\tests\run-download-canaries.js --fixture .\.test-output\<site>-download-canaries.json --include-auth --include-volatile --use-settings-cookies --group <group>
   ```
5. Do not call the site fixed until both the resolver decision and the actual download path pass. The download proof must cover valid media output, title cleanup, thumbnail behavior when relevant, and auth/cookie handling when relevant.

## Thumbnail Reliability Standard

Thumbnail fixes must cover both the extractor-level URL and the renderer path that users see.

Required flow:
1. Run public thumbnail metadata canaries:
   ```powershell
   npm run test:thumbnail
   ```
2. Use `npm run test:thumbnail:all` before release or after extractor/thumbnail changes when private and volatile fixtures are available locally.
3. Run live Eagle preview canaries for the plugin UI thumbnail path:
   ```powershell
   npm run eagle:preview
   ```
4. Run the live selected-item thumbnail fetch core path:
   ```powershell
   npm run eagle:thumbnail
   ```
5. For real user history, generate local-only canaries from `history.json`:
   ```powershell
   npm run test:thumbnail:history -- --dry-run --limit 20
   npm run test:thumbnail:history -- --limit 20 --include-auth
   ```
6. Keep generated history canaries under `.test-output/`; do not commit private history URLs.
7. When a new site has missing thumbnails, add or generate a canary before changing code, then keep the fixture if it is safe to commit.

## Key Integration Points Requiring Testing

**Eagle API Interactions:**
- `eagle.log.info/warn/error()` - logging must work throughout initialization
- `eagle.app.getPath('temp')` - temp directory detection for downloads
- `eagle.app.theme` - theme detection and switching
- `eagle.clipboard.readText()` - clipboard listener functionality
- `eagle.notification.show()` - notification display
- `eagle.shell.openExternal()` - opening external URLs
- `eagle.item.get()` - duplicate detection query
- `eagle.item.addFromPath()` - importing files into Eagle

**Critical Error Paths Requiring Testing:**
1. Initialization without yt-dlp installed (should show install modal)
2. Legal disclaimer acceptance flow
3. Settings persistence across restarts
4. Secret persistence split: `settings.json` must stay redacted while `secrets.local.json` and `sessions/*.json` stay encrypted and ignored
5. Corrupt settings/history/queue JSON backup before fallback defaults
6. Queue persistence and resume on startup, filling up to `maxConcurrentDownloads`
7. Cancel kills every queue-owned subprocess, including title/metadata fetches
8. Clipboard listener on/off toggling
9. Theme switching between all 8 themes
10. Download with various quality/format combinations
11. Playlist detection and modal flow
12. Duplicate detection (should prevent re-downloads)
13. File cleanup in temp directory

## Error Handling Tests

**Async Error Handling:**
```javascript
// Pattern: Global error handlers for unhandled exceptions
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err.message, err.stack);
  if (typeof eagle !== 'undefined' && eagle.log) {
    try {
      eagle.log.error('Uncaught exception:', err.message, err.stack);
    } catch(e) {}
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
  if (typeof eagle !== 'undefined' && eagle.log) {
    try {
      eagle.log.error('Unhandled rejection:', reason);
    } catch(e) {}
  }
});
```

**Manual Test Cases:**
- Verify uncaught exceptions are logged to Eagle console
- Verify unhandled promise rejections are logged to Eagle console

**Try-Catch Pattern Validation:**
All async operations wrap in try-catch (lines 276-327, 333-381, 456-478, 601-646, 668-719)

```javascript
// Example: Settings initialization
async function loadSettings() {
  try {
    const settingsPath = path.join(__dirname, 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const data = fs.readFileSync(settingsPath, 'utf8');
      const loaded = JSON.parse(data);
      settings = { ...settings, ...loaded };
    }
  } catch(e) {
    eagle.log.error('Could not load settings:', e);
  }
}
```

**Test: Corrupted JSON files should fall back to defaults**

## State Management Tests

**Settings Persistence:**
```javascript
// Test: Save and reload settings
1. Change theme from 'dark' to 'blue'
2. Reload plugin
3. Verify theme is 'blue'

// Test: Partial settings load
1. Manually edit settings.json with only { "theme": "purple" }
2. Reload plugin
3. Verify theme is 'purple' and other fields are defaults
```

**Queue Persistence:**
```javascript
// Test: Queue survives plugin restart
1. Add 3 items to download queue
2. Close plugin
3. Reopen plugin
4. Verify all 3 items in queue with status 'pending'

// Test: Completed items cleared on startup
1. Add 3 items, mark 1 as completed, 2 as pending
2. Set clearCompletedOnStartup: true
3. Reload plugin
4. Verify only 2 items remain
```

**History Management:**
```javascript
// Test: History persists across sessions
1. Download 3 videos
2. Check history.json has 3 entries
3. Reload plugin
4. Verify history shows 3 items

// Test: History limit (max 500 items)
// Not directly testable without 500 downloads, but logic verifiable:
// saveHistory() trims array if > 500 items (line 510-512)
```

## Test Data and Fixtures

**Predefined Test URLs:**
- YouTube: `https://www.youtube.com/watch?v=dQw4w9WgXcQ`
- Vimeo: `https://vimeo.com/90509568`
- Twitter: `https://x.com/user/status/123...`
- Direct MP4: Use any direct `.mp4` URL

**Test Settings Objects:**
```javascript
// settings.json with testing defaults
{
  "devTools": true,  // Enable for testing
  "notifications": false,  // Reduce noise
  "clipboardListener": false,  // Don't interfere with test environment
  "autoDownload": false,
  "persistQueue": true,
  "clearCompletedOnStartup": true
}
```

## Validation Functions Tests

**URL Validation:**
Function: `isValidUrl(url)` - returns true for valid URLs
- Test: Valid YouTube URL should pass
- Test: Invalid text should fail
- Test: Empty string should fail

**Video URL Detection:**
Function: `isVideoUrl(url)` - checks if URL is known video site or direct video file
- Test: YouTube URL should return true
- Test: Vimeo URL should return true
- Test: Random website should return true (allows yt-dlp to validate)
- Test: Direct `.mp4` URL should return true

**URL Normalization:**
Function: `normalizeUrl(url)` - removes tracking parameters
```javascript
// Should remove: utm_source, utm_medium, utm_campaign, ref, si, list
// YouTube URLs should normalize to: youtube:${videoId}
// Test: YouTube with playlist should normalize to just video ID
// Test: URL with tracking params should strip them
```

**Duplicate Detection:**
Function: `checkDuplicate(url)` - prevents re-downloading
```javascript
// Test: URL already in Eagle library should return { exists: true }
// Test: URL in history should return { exists: true, fromHistory: true }
// Test: New URL should return null
// Test: Normalized YouTube URLs should match (w/ and w/o tracking params)
```

## Download Process Tests

**Direct Video Download:**
Function: `downloadDirectVideo(queueItem)` (line 3121-3155)
```javascript
// Test flow:
// 1. User provides direct .mp4 URL
// 2. File downloaded to temp directory
// 3. File validated (not empty, correct size)
// 4. File imported to Eagle with metadata
// 5. Temp file cleaned up
```

**yt-dlp Download:**
Function: `downloadWithYtDlp(queueItem)` (line 3210+)
```javascript
// Test flow:
// 1. Spawn yt-dlp process with correct arguments
// 2. Track progress via stderr parsing
// 3. Handle quality/format selection
// 4. Find downloaded file in temp directory
// 5. Extract thumbnail (optional)
// 6. Import to Eagle
// 7. Clean up temp files
```

**Progress Tracking:**
Function: `updateProgressOnly(itemId, progress)` (line 3057-3073)
- Lightweight update that doesn't re-render entire queue
- Test: Progress increments should update DOM without flickering

**Error Recovery:**
Function: `retryDownload(itemId)` - reset failed item to pending
- Test: Failed download marked as error
- Test: Clicking retry changes status back to pending
- Test: Queue processes retry automatically

## Clipboard Listener Tests

**Auto-Download Trigger:**
```javascript
// Test: Clipboard listener detects video URL
// 1. Enable clipboard listener
// 2. Copy YouTube URL to clipboard
// 3. Verify URL appears in input field
// 4. Verify preview fetches
// 5. If autoDownload enabled, verify download starts

// Test: Same URL doesn't trigger twice
// 1. Copy URL A
// 2. Verify download starts
// 3. Copy URL A again
// 4. Verify no duplicate download queued

// Test: Non-video URLs ignored
// 1. Copy random text
// 2. Verify no action taken
// 3. Copy website URL (not video site)
// 4. Verify URL detected (yt-dlp will validate)
```

**Interval Timing:**
Clipboard check runs every 2000ms (line 718) - intentionally optimized for lower CPU

## UI State Tests

**Settings Panel:**
```javascript
// Test: All toggles properly reflect settings
// Test: Changing toggle updates settings.json
// Test: Settings persist after reload

// Test: Quality selector hides for mp3
// Test: Format buttons sync between main and auto-mode
// Test: Folder dropdown populated correctly
```

**Modal Dialogs:**
```javascript
// Test: Legal disclaimer shows on first run
// Test: Install modal shows if yt-dlp missing
// Test: Playlist modal shows for multi-video URLs
// Test: Escape key closes modals
// Test: Clicking outside modal closes it
```

**Theme Switching:**
```javascript
// Test: All 8 themes render correctly
// Test: Theme persists after reload
// Test: Auto theme follows Eagle's theme
// Test: Manual theme overrides auto
```

## Performance Tests

**Clipboard Listener CPU:**
- Runs every 2000ms instead of 500ms (optimized in line 718)
- Should have minimal CPU impact
- Test: Monitor CPU usage with listener running

**Queue UI Updates:**
- `updateQueueUI()` re-renders entire list (can be expensive with many items)
- `updateProgressOnly()` updates only progress bar (lightweight)
- Test: Queue performance with 100+ items

**Thumbnail Caching:**
- `pendingPreviews` Map prevents duplicate fetches (line 177, 834-848)
- Test: Fetching same URL twice should use cached promise

## Known Limitations

**Not Tested:**
- Actual video download (requires real video URLs and network)
- Eagle API integration (requires Eagle environment)
- File system operations (requires specific directory structure)
- Process spawning (requires yt-dlp binary)
- Platform-specific code (Windows vs. Mac/Linux paths)

**Manual Testing Required For:**
- Network timeouts and retries (HTTP_TIMEOUT = 120s, line 249)
- Inactivity timeout (DOWNLOAD_INACTIVITY_TIMEOUT = 5min, line 250)
- Process cleanup on exit (line 384-408)
- Library switching and folder refresh (line 410-429)

---

*Testing analysis: 2025-02-20*
