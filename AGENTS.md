# Video Downloader - Developer Instructions

Download videos from YouTube, Vimeo, and 1000+ sites into Eagle via yt-dlp. Frameless window, auto-installer, queue system, clipboard listener.

## Related Guides

- Home router: `C:\Users\popco\AGENTS.md`
- Eagle plugin guide: `C:\Users\popco\AGENTS.d\eagle-plugins.md`
- Video Downloader guide: `C:\Users\popco\AGENTS.d\video-downloader.md`
- This file is still the closest and most authoritative guide for this plugin.

## Publishing

- Push changes and open pull requests only in the maintainer's fork, [OKut056/video-downloader-eagle-plugin](https://github.com/OKut056/video-downloader-eagle-plugin). In the local development checkout, use the `fork` remote for pushes and keep `origin` for reading upstream.
- Keep source, tests, and documentation on the fork's `main` branch. Publish the installable `Video-Downloader-Eagle.zip` as a GitHub Release asset in the fork. Package the plugin runtime, README, and license from the matching version tag.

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

- `__dirname` in modules resolves to `modules/` - use `path.join(__dirname, '..')` for plugin root
- `downloadQueue` array must be mutated in-place (`splice`, `push`) - never `= newArray`
- Installer's `updateInstallStatus` param is named `statusType` (not `state`) to avoid shadowing the state module
- `eagle.item.addFromPath()` needs 2+ second delay before temp file cleanup
- Clipboard listener initializes `lastClipboardContent` on start to avoid stale-paste triggers
- yt-dlp StringDecoder pattern: use `new StringDecoder('utf8')` on stdout/stderr for proper multi-byte handling
- Failed/new website rule: if a user reports a site that does not work, add it to a canary fixture, run `test:site-discovery` with `--ignore-known-profiles`, strengthen `modules/site-resolver.js` or `modules/site-profiles.js` until first-time discovery picks the right route, then prove the real download path with `tests/run-download-canaries.js`.
- Wrong-media/ad rule: if a site downloads an ad, trailer, preview, or unrelated video, treat it as a passing-bytes regression. Add a focused canary with `mediaUrlContains`/`mediaHostContains` for the expected stream when known, `mediaUrlNotContains`/`mediaHostNotContains` for ad hosts, use clipped downloads where possible, and strengthen generic headless ad rejection before adding one-off host rules.
- Auth/problem-video rule: keep repeatable age-restricted, account-required, cookie-required, or otherwise fragile videos in `tests/fixtures/metadata-canaries.private.local.json` under `group: "problem-auth"` with `downloadCanary: true`; rerun them with `npm run test:download:problem:reset` so local kept files and the Eagle test folder are cleaned before import.
