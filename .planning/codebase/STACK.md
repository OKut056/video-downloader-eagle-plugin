# Technology Stack

**Analysis Date:** 2026-02-20

## Languages

**Primary:**
- JavaScript (ES2017+) - Main plugin logic and UI
- HTML5 - User interface markup in `index.html`
- CSS3 - Styling in `styles.css`

**Secondary:**
- Batch/PowerShell - Windows process management via `taskkill`
- Deno (optional runtime) - Required for YouTube/certain platform support

## Runtime

**Environment:**
- Node.js 16 (Chromium 107 context via Eagle Plugin API)
- Renderer process (main thread is blocked, use async/await patterns)
- No bundlers—plain HTML/CSS/JS with dynamic module loading

**Architecture:**
- Single-threaded async execution via `child_process.spawn` for external tools
- `localStorage` is volatile—persistence uses `fs.writeFileSync` to `settings.json`, `queue.json`, `history.json`

## Frameworks

**Core:**
- Eagle Plugin API v1.x - Digital asset management integration
  - Item management: `eagle.item.addFromPath()`, `eagle.item.get()`, `eagle.item.getById()`
  - Folder management: `eagle.folder.getAll()`, `eagle.folder.getById()`
  - App utilities: `eagle.app.getPath()`, `eagle.app.theme`
  - Clipboard: `eagle.clipboard.readText()`
  - Logging: `eagle.log.info()`, `eagle.log.error()`, `eagle.log.warn()`
  - Lifecycle: `eagle.onPluginCreate()`, `eagle.onPluginBeforeExit()`, `eagle.onLibraryChanged()`, `eagle.onThemeChanged()`

**Build/Dev:**
- None (plain HTML/CSS/JS plugin architecture)

## Key Dependencies

**Critical:**
- `yt-dlp` v2024+ (bundled as `yt-dlp.exe`, ~18.4 MB) - Video extraction from 1000+ sites
  - Executable path discovery: checks plugin root, system paths (Scoop, WinGet, Chocolatey, Python installations), `/usr/local/bin`, `/usr/bin`, `/opt/homebrew/bin`
  - Argument-based format control: quality selection (1080p, 720p, 480p, 360p, best), audio-only extraction (mp3)
  - Supports cookie authentication via `--cookies <path>` for age-restricted/membership content

**Infrastructure:**
- `ffmpeg` / `ffprobe` (optional, auto-detected via Eagle's `eagle.extraModule.ffmpeg`) - Video format conversion and compatibility
- `deno` (optional, runtime) - Required for YouTube premium/members-only authentication

**Node.js Built-ins:**
- `fs` - File I/O for settings/history/queue persistence
- `path` - Cross-platform path handling
- `https` / `http` - Direct video file downloads, thumbnail fetching, HTTP redirect handling
- `child_process` (spawn, exec, execSync) - Execute yt-dlp and platform utilities
- `string_decoder` - UTF-8 decoding for process output

## Configuration

**Environment:**
- Settings stored in `settings.json` (JSON format):
  - Theme preference: `theme` (dark, light, blue, purple, etc.)
  - Download behavior: `maxConcurrentDownloads`, `persistQueue`, `clearCompletedOnStartup`
  - Authentication: `useCookies` (boolean), `cookiesPath` (file path for Netscape format cookies)
  - UI state: `alwaysOnTop`, `notifications`, `expandOptions`, `showQueueWarning`, `tutorialShown`
  - Feature toggles: `clipboardListener`, `autoDownload`, `autoTagBySource`, `duplicateDetection`, `playlistDetection`, `showThumbnailPreview`
  - Quality/format defaults: `lastQuality`, `lastFormat`, `lastFolder`, `lastFolderName`

**Manifest:**
- `manifest.json` defines plugin metadata:
  - Version must match `script.js` version constant (currently v3.0.0)
  - Window config: 650x550 default, 200x450 min, 700x700 max, frameless/borderless
  - `devTools` flag synchronized with manifest at startup (production: false)

**Build Targets:**
- Cross-platform: Windows, macOS, Linux (via `process.platform` checks)
- Window size constraints enforced by manifest

## Platform Requirements

**Development:**
- Node.js 16+
- yt-dlp binary (bundled in plugin directory or discoverable in system PATH)
- FFmpeg (optional, for format conversion—auto-detected via Eagle or manual setup)
- Deno (optional, for certain platform support)

**Production:**
- Eagle v3.0+ (digital asset management host application)
- Windows/macOS/Linux with yt-dlp or system installation
- Temporary directory access (for download staging)
- Write permissions to Eagle library folders

---

*Stack analysis: 2026-02-20*
