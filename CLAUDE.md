# Video Downloader - Developer Instructions

Download videos from YouTube, Vimeo, and 1000+ sites into Eagle via yt-dlp. Frameless window, auto-installer, queue system, clipboard listener.

## Critical Rules

1. Use `eagle-api` skill for API reference.
2. Runtime: Chromium 107 + Node.js 16. No bundlers. Plain HTML/CSS/JS + `require()` for modules.
3. Use Karasuda design system. Theme via CSS classes (`.theme-dark`, `.theme-gray`, etc.), blue is `:root` default.
4. Settings persist in `settings.json` via `fs`. Never use `localStorage`.
5. Version alignment required: `manifest.json` version, `PLUGIN_VERSION` in `script.js`, header in `styles.css`.
6. `devTools: false` in manifest before release.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for file map, module pattern, state variables, and dependencies.

## Gotchas

- `__dirname` in modules resolves to `modules/` — use `path.join(__dirname, '..')` for plugin root
- `downloadQueue` array must be mutated in-place (`splice`, `push`) — never `= newArray`
- Installer's `updateInstallStatus` param is named `statusType` (not `state`) to avoid shadowing the state module
- `eagle.item.addFromPath()` needs 2+ second delay before temp file cleanup
- Clipboard listener initializes `lastClipboardContent` on start to avoid stale-paste triggers
- yt-dlp StringDecoder pattern: use `new StringDecoder('utf8')` on stdout/stderr for proper multi-byte handling
