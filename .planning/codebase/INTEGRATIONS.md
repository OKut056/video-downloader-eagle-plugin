# External Integrations

**Analysis Date:** 2026-02-20

## APIs & External Services

**Video Extraction Platforms:**
- YouTube - via yt-dlp
- Vimeo - via yt-dlp
- Twitter/X - via yt-dlp
- TikTok - via yt-dlp
- Instagram - via yt-dlp
- Facebook - via yt-dlp
- Twitch - via yt-dlp
- Dailymotion - via yt-dlp
- Reddit - via yt-dlp (r/videos, v.redd.it)
- Streamable - via yt-dlp
- Gfycat - via yt-dlp
- Imgur - via yt-dlp
- Bilibili - via yt-dlp
- NicoNico - via yt-dlp
- SoundCloud - via yt-dlp
- Bandcamp - via yt-dlp

**Direct Video Downloads:**
- HTTP/HTTPS video files (`.mp4`, `.webm`, `.mkv`, `.mov`, `.avi`, `.flv`, `.wmv`, `.m4v`)
- HTTP/HTTPS audio files (`.mp3`, `.m4a`, `.wav`, `.ogg`)
- Native implementation: `downloadFile()` function using Node's `http`/`https` modules
- Supports HTTP redirects (301, 302, 303, 307, 308)
- Automatic Content-Length parsing for progress tracking

**Thumbnail Fetching:**
- yt-dlp metadata extraction: `--print thumbnail` option
- Direct HTTP downloads for thumbnail URLs from `https://` sources
- Implementation: Uses native Node `https` module with timeout and error handling

## Data Storage

**Local File System:**
- **Settings:** `settings.json` (user preferences, theme, quality defaults)
- **Download History:** `history.json` (last 500 items, stores URL, title, thumbnail URL, quality, format, error info)
- **Queue Persistence:** `queue.json` (up to 100 items for auto-resume across restarts)
- **Temporary Storage:**
  - Video files: `eagle_ytdlp_${timestamp}.${ext}` (yt-dlp downloads)
  - Direct downloads: `eagle_video_${timestamp}.${ext}` (HTTP downloads)
  - Thumbnails: `eagle_thumb_${timestamp}.jpg` (downloaded from URLs)
  - Auto-cleanup: Removes files older than 1 hour on startup

**No External Databases:**
- All persistence is local file-based
- No network data synchronization

## Authentication & Identity

**Cookie-Based Authentication:**
- Optional cookie support for age-restricted, membership-only, and region-locked content
- Format: Netscape cookie jar (browser export format)
- Implementation: User specifies `cookiesPath` in settings → passed to yt-dlp via `--cookies <path>` argument
- Use case: YouTube members-only, age-restricted videos, region-locked content

**No Cloud Authentication:**
- No OAuth, API keys, or cloud service logins required
- Purely client-side download orchestration
- Authentication is handled by yt-dlp internally (cookie injection)

## Monitoring & Observability

**Error Tracking:**
- Console-based logging via `eagle.log.info()`, `eagle.log.error()`, `eagle.log.warn()`
- Structured error analysis in `analyzeError()` function:
  - Network errors: ENOTFOUND, ETIMEDOUT, ECONNREFUSED, ECONNRESET, socket hang up
  - HTTP errors: 403 (forbidden), 404 (not found), 429 (rate limited), 5xx (server errors)
  - Video errors: Private, age-restricted, members-only, geo-blocked, copyright blocked, live streams
  - Tool errors: yt-dlp not found, unsupported sites, no formats available
  - File errors: ENOENT, EACCES (permissions), ENOSPC (disk full), empty files
- Error messages with user-friendly fixes stored in download history

**Logs:**
- Real-time UI status messages (4-second auto-dismiss)
- Download queue progress tracking (0-100% per item)
- Concurrent download counter in status indicator
- Toast-style notifications for download start/complete/failure

**No External Monitoring:**
- No Sentry, DataDog, or telemetry services
- No crash reporting upstream

## CI/CD & Deployment

**Hosting:**
- Eagle Plugin ecosystem (digital asset manager plugin)
- Plugin directory: `${EAGLE_LIBRARY}/Plugins/Video Downloader/`
- No remote server or cloud deployment

**Release Process:**
- Manual version sync: `manifest.json` version field must match `script.js` version constant
- DevTools flag in manifest: set `devTools: false` before release (production-only)
- Plugin testing via `eagle-plugin-testing` skill before release

**No CI/CD Pipeline:**
- No GitHub Actions, Jenkins, or automated deployment
- Manual testing and versioning

## Environment Configuration

**Required Environment Variables:**
- None (plugin is self-contained)

**Optional Environment Variables (for system-wide yt-dlp):**
- `PATH` - System PATH used to discover yt-dlp binary
- `USERPROFILE` - Windows home directory (checks `%USERPROFILE%\scoop\...` for yt-dlp)
- `LOCALAPPDATA` - Windows local app data (checks for WinGet, Python installations)
- `ProgramData` - Windows program data (checks Chocolatey)

**Secrets Location:**
- Cookies file (optional): User-specified path via `settings.cookiesPath`
- No API keys, credentials, or tokens stored in plugin
- Settings.json contains only user preferences (non-sensitive)

## Webhooks & Callbacks

**Incoming Webhooks:**
- None (plugin is pull-only, no server endpoints)

**Outgoing Webhooks:**
- None (plugin does not POST to external services)

**Event Subscriptions:**
- Eagle-level only:
  - `eagle.onPluginCreate()` - Plugin startup
  - `eagle.onPluginBeforeExit()` - Plugin shutdown (cleanup)
  - `eagle.onLibraryChanged()` - User switches Eagle library
  - `eagle.onThemeChanged()` - User changes Eagle theme

## External HTTP Calls

**Direct HTTP Usage:**
- **Video File Downloads:** Node `https.get()` / `http.get()` from direct URLs
- **Thumbnail Fetching:** Node `https.get()` for thumbnail image downloads
- **User-Agent Header:** `Mozilla/5.0` (generic, mimics browser)
- **Timeout:** 120 seconds (120000ms) for socket timeout on direct downloads
- **Progress Tracking:** Parses `Content-Length` header, throttles updates to 10/sec (100ms minimum)
- **Redirect Handling:** Follows redirects (301, 302, 303, 307, 308) recursively

**No External APIs:**
- No calls to YouTube API, Vimeo API, etc.
- All platform integration via yt-dlp subprocess spawning
- No authentication tokens or API keys required

## yt-dlp Process Integration

**Subprocess Management:**
- `spawn()` for streaming large JSON metadata + video data
- `execSync()` with timeout for quick version checks and tool verification
- Process environment PATH manipulation: prepends Deno directory if found
- Process tracking: `activeProcesses` Map stores running yt-dlp PIDs for cancellation
- Windows termination: `taskkill /pid ${pid} /T /F` (tree kill, force)
- Unix termination: SIGKILL signal for immediate termination
- Inactivity timeout: 5 minutes (300000ms) of no progress before killing process

**yt-dlp Arguments:**
- Format selection: `--format <string>` (bestvideo+bestaudio/best with height limits)
- Audio-only: `--extract-audio --audio-format mp3` for MP3 extraction
- Quality presets: 1080p, 720p, 480p, 360p, best
- Cookie authentication: `--cookies <path>`
- Output template: `--output eagle_ytdlp_${timestamp}.%(ext)s`
- Metadata extraction: `--dump-json` for title/thumbnail preview
- Progress: `--progress` with per-line updates for UI sync
- Post-processing: Uses Eagle's FFmpeg if available, falls back to system FFmpeg

---

*Integration audit: 2026-02-20*
