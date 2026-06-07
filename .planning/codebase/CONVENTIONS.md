# Coding Conventions

**Analysis Date:** 2025-02-20

## Naming Patterns

**Files:**
- All lowercase with dashes for multi-word: `script.js`, `styles.css`, `index.html`, `manifest.json`, `settings.json`
- Data files use `.json` extension: `queue.json`, `history.json`, `settings.json`
- Naming is descriptive but concise

**Functions:**
- `camelCase` for all functions: `loadSettings()`, `saveHistory()`, `updateQueueUI()`, `fetchThumbnailPreview()`
- Async functions prefixed with `async`: `async function loadQueue()`, `async function downloadVideo()`
- Helper functions prefixed with underscore for internal-only use: `_doFetchThumbnailPreview()`, but generally avoid this
- One-letter arrow functions acceptable for simple callbacks: `arr.forEach(f => {...})`

**Variables:**
- `camelCase` for all variables: `downloadQueue`, `selectedFolder`, `ytDlpPath`, `lastClipboardContent`
- Global state variables declared with `let` at module level (see `script.js` lines 162-176)
- Constants use `UPPER_SNAKE_CASE`: `NOTIFICATION_DELAY`, `HTTP_TIMEOUT`, `DOWNLOAD_INACTIVITY_TIMEOUT` (line 248-250)
- Object properties follow camelCase: `item.displayName`, `item.status`, `item.progress`

**Types/Objects:**
- Settings object properties: `camelCase` in JSON: `theme`, `alwaysOnTop`, `clipboardListener`, `maxConcurrentDownloads`
- DOM element IDs use camelCase: `videoUrl`, `qualitySelect`, `downloadForm`, `settingsPanel`
- CSS class names use kebab-case: `.queue-item`, `.format-option`, `.loading-screen`, `.settings-tab`
- Data attributes use kebab-case: `data-format`, `data-tab`, `data-pane`

## Code Style

**Formatting:**
- No automatic formatter configured (no `.eslintrc`, `.prettierrc`, or `biome.json`)
- Manual formatting follows:
  - 2-space indentation (evident in JSON files and script structure)
  - Semicolons at end of statements
  - Curly braces on same line: `if (condition) {`
  - Single quotes for strings (except HTML attributes which use double quotes)
  - Spaces around operators and after commas

**Linting:**
- No linting configuration present
- Code adheres to implicit guidelines through consistency:
  - Try-catch blocks for error handling
  - Consistent null/undefined checks before DOM operations
  - Safe element access with optional chaining: `document.getElementById('element')?.addEventListener(...)`

## Import Organization

**Order:**
1. Node.js built-in modules first: `const fs = require('fs');`, `const path = require('path');`, `const https = require('https');`
2. Destructured imports from built-ins: `const { spawn, exec, execSync } = require('child_process');`
3. No external dependencies (runs in Electron renderer/main process)
4. No explicit exports; functions are window-global or file-scoped

**Global APIs:**
- Eagle API accessed via global `eagle` object: `eagle.log.info()`, `eagle.app.getPath()`, `eagle.notification.show()`
- DOM accessed via global `document` object
- Process events accessed via global `process` object

## Error Handling

**Patterns:**
- Try-catch blocks for all async operations and risky synchronous code (lines 276-327, 456-478, 601-646, 682-717)
- Silent catch blocks with fallback for non-critical operations: `catch(e) { /* ignored */ }`
- Explicit error handling for critical operations: `catch (err) { eagle.log.error(...) }`
- Graceful degradation: operations fail silently or fall back to defaults

**Error Reporting:**
```javascript
// Critical errors logged to Eagle
try {
  // operation
} catch (err) {
  eagle.log.error('INITIALIZATION FAILED: ' + errorMsg);
  eagle.log.error('Stack trace: ' + stackMsg);
  updateIndicator('Init failed', 'error');
}
```

```javascript
// Non-critical errors silently fail
try {
  const clipText = await eagle.clipboard.readText();
} catch(e) {
  // Clipboard read can fail silently
}
```

**Error Messages:**
- String concatenation over template literals for logging: `eagle.log.error('Text: ' + variable)` (see line 254, 268)
- User-facing messages via `showStatus()` function: `showStatus('Error message', 'error')`
- HTTP errors handled with timeout and inactivity detection

## Logging

**Framework:** `eagle.log` (Eagle's native logging) and `console` (fallback for initialization)

**Patterns:**
- Info level for significant operations: `eagle.log.info('Plugin initialized successfully')`
- Warning level for potential issues: `eagle.log.warn('Could not detect Eagle theme')`
- Error level for failures: `eagle.log.error('INITIALIZATION FAILED: ...')`
- Many log statements wrapped in try-catch to handle early initialization phase

**Log Commenting:**
- Debug logs often commented out for production: `// eagle.log.info('...')`
- Allows quick re-enabling during debugging without code changes

## Comments

**When to Comment:**
- Section separators for code organization: `// ============ HISTORY MANAGEMENT ============` (line 490)
- Complex multi-step operations: comments explain major phases
- HTML/CSS: large blocks have purpose comments at top

**JSDoc/TSDoc:**
- Used sparingly for public functions and complex logic
- Format: `/** description */` above function definition (see lines 51-54, 100-104)
- Parameters documented when non-obvious: `@param {string} themeName - 'auto', 'dark', 'blue', or 'purple'`
- No strict JSDoc enforcement; comments focus on intention over completeness

**Examples:**
```javascript
/**
 * Apply theme based on settings and Eagle's current theme
 * If settings.theme is 'auto', follow Eagle's theme
 * Otherwise use the manual selection
 */
function applyTheme() {
  // implementation
}
```

## Function Design

**Size:**
- Most functions 20-60 lines
- Larger functions acceptable for complex operations (e.g., `applySettings()` is ~150 lines but clearly organized by feature)
- Horizontal scroll division by feature using comments instead of extraction into separate files

**Parameters:**
- Positional parameters for simple functions: `function addToHistory(item, failed = false, errorMessage = null)`
- Options objects for complex configurations (not heavily used in this codebase)
- Default parameters used for optional values: `failed = false`

**Return Values:**
- Functions return early to avoid nesting: `if (!condition) return;`
- Async functions return Promise or void
- Data retrieval functions return objects: `{ exists, item, name }` or `{ videoPath, thumbPath }`

## Module Design

**Exports:**
- No explicit exports; all functions are implicit globals (renderer process scope)
- Functions called from HTML event listeners directly: `onclick="cancelDownload('...')"`
- No module pattern used; browser global scope

**Barrel Files:**
- Not applicable; single-file architecture
- All code in `script.js` (5139 lines) with clear section markers

**Global State:**
- Module-level `let` variables for application state:
  ```javascript
  let folders = [];
  let selectedFolder = null;
  let downloadQueue = [];
  let settings = { /* defaults */ };
  ```
- State persisted to JSON files: `settings.json`, `queue.json`, `history.json`
- No state management library; manual synchronization with `saveSettings()`, `saveQueue()`, `saveHistory()`

## Code Organization

**Structure:**
- Initialization: `eagle.onPluginCreate()` entry point (line 273)
- Theme management: lines 16-160
- Global state declarations: lines 162-216
- Settings management: lines 456-488
- History management: lines 490-597
- Queue management: lines 599-664
- Clipboard listener: lines 666-793
- UI utilities: `updateLoadingProgress()`, `hideLoadingScreen()`, `showStatus()`
- Event setup: `setupEventListeners()` function (called from initialization)
- Download logic: `downloadVideo()`, `downloadWithYtDlp()`, `downloadDirectVideo()`
- DOM manipulation: `updateQueueUI()`, `updateHistoryUI()`, `applySettings()`

**Separation of Concerns:**
- File I/O: `loadSettings()`, `saveSettings()`, `loadQueue()`, etc.
- DOM updates: `updateQueueUI()`, `updateHistoryUI()`, `updateLoadingProgress()`
- Business logic: `downloadVideo()`, `checkDuplicate()`, `normalizeUrl()`
- Event handling: inline `addEventListener()` calls in `setupEventListeners()`

---

*Convention analysis: 2025-02-20*
