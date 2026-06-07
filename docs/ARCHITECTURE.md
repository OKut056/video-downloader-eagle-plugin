# Video Downloader - Architecture

## File Map

```
script.js          (~9500 lines) - UI, queue management, settings, clipboard, theme
modules/state.js   (~20 lines)   - shared mutable state object
modules/installer.js (~1370 lines) - dependency auto-install (yt-dlp, Deno, FFmpeg)
modules/download-engine.js (~3050 lines) - download execution, error analysis, Eagle import
modules/persistence.js - atomic JSON reads/writes and corrupt-file backups
modules/secure-store.js - encrypted local secrets/session payload storage
modules/process-registry.js - per-queue-item process ownership and cancellation
modules/site-resolver.js - first-time site type detection and fallback routing
styles.css         (~8800 lines) - Karasuda UI, 9 themes, frameless controls
index.html         (956 lines)  - DOM structure, modals, install wizard
```

## Module Pattern

Modules use `require()` and share state through `modules/state.js`. Circular dependencies are avoided via callback injection:

```javascript
const state = require('./modules/state');
const installer = require('./modules/installer');
const engine = require('./modules/download-engine');

installer.init({ expandWindowForModal, registerModalOpen, ... });
engine.init({ updateProgressOnly, updateQueueUI, ... });
```

State primitives (`ytDlpPath`, `resolvedDenoPath`, `tempDir`) must be accessed as `state.X` - local copies break cross-module visibility. Arrays/Maps (`downloadQueue`, `activeProcesses`) are shared by reference but must be mutated in-place (never reassign).

## Key State Variables (in state.js)

| Variable | Type | Purpose |
|----------|------|---------|
| `ytDlpPath` | string | Resolved path to yt-dlp binary |
| `resolvedDenoPath` | string | Resolved path to Deno runtime |
| `tempDir` | string | OS temp directory |
| `settings` | object | Loaded from settings.json plus encrypted `secrets.local.json` values |
| `downloadQueue` | array | Active + pending downloads |
| `activeProcesses` | Map | PID tracking for kill support |
| `pendingPreviews` | Map | Deduplicates in-flight thumbnail fetches |

## Runtime Data

Settings, history, and queue files use atomic writes. Corrupt JSON is backed up as `*.corrupt-<timestamp>.json` before defaults are used.

Sensitive values are split out of `settings.json` and saved to encrypted `secrets.local.json`. Captured browser sessions are saved as encrypted JSON under `sessions/`.

## External Dependencies

- **yt-dlp.exe** - bundled in plugin root, auto-updated
- **Deno** - optional JS runtime for yt-dlp extractors, installed to shared bin dir
- **FFmpeg** - optional, for format conversion/merging, installed to shared bin dir

All dependencies auto-install via `modules/installer.js` modal on first run.
