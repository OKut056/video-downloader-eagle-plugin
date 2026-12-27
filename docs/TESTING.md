# Video Downloader Testing Checklist

## Smoke
- [ ] Plugin opens without console errors.
- [ ] Title bar controls work (`minimize`, `close`, settings, history).
- [ ] Settings persist after plugin reload.

## Dependencies
- [ ] Missing dependency flow shows install modal.
- [ ] Install all dependencies completes and plugin continues to initialize.
- [ ] `Check for Updates` works for yt-dlp.
- [ ] `Uninstall Dependencies` removes files and reloads cleanly.
- [ ] `Uninstall Dependencies` does not remove system/package-manager installs outside plugin-managed paths.

## URL + Queue
- [ ] Valid URL shows valid state.
- [ ] Invalid URL shows invalid state.
- [ ] Duplicate URL is blocked for active/failed/cancelled items.
- [ ] Queue add/remove/retry/cancel work.
- [ ] `Clear Completed` removes only completed/failed items as expected.

## Download Paths
- [ ] YouTube MP4 download succeeds.
- [ ] YouTube MP3 download succeeds.
- [ ] Non-YouTube supported site download succeeds (for example Vimeo).
- [ ] Direct media URL download succeeds.
- [ ] Thumbnail attaches when available.

## Thumbnail Reliability
- [ ] `npm run test:thumbnail` passes for public known-site metadata thumbnail canaries.
- [ ] `npm run test:thumbnail:all` is used before release or after extractor changes to cover private/volatile fixtures available on the machine.
- [ ] `npm run eagle:preview` passes for the live plugin preview thumbnail path.
- [ ] `npm run eagle:thumbnail` passes for the live selected-item thumbnail fetch core path.
- [ ] `npm run test:thumbnail:history -- --dry-run --limit 20` generates local history-derived thumbnail canaries without committing private URLs.
- [ ] For a reported site with missing thumbnails, add a fixture and verify both metadata thumbnail probing and the live preview path.
- [ ] If history shows repeated failures for a domain, promote one sanitized/local URL into a canary fixture before changing resolver or thumbnail logic.

Standard commands:
```powershell
npm run test:thumbnail
npm run eagle:preview
npm run eagle:thumbnail
npm run test:thumbnail:history -- --dry-run --limit 20
npm run test:thumbnail:history -- --limit 20 --include-auth
```

## New / Failed Website Standard
- [ ] Any user-provided website that fails must become a canary fixture before the fix is considered done.
- [ ] First run `test:site-discovery` with known profiles disabled to prove the resolver can classify the site as a first-time domain.
- [ ] If discovery chooses the wrong route or takes too long, strengthen `modules/site-resolver.js` or `modules/site-profiles.js` instead of only adding a one-off workaround.
- [ ] Then run the download canary for that fixture to prove the selected route produces a valid file, title, and thumbnail behavior.
- [ ] Keep the failing URL in a local/private fixture when it is private, authenticated, adult, or volatile. Do not commit private URLs, cookies, tokens, or screenshots.
- [ ] A site is not "fixed" until both the resolver decision and the real download path are covered by repeatable tests.

Standard commands:
```powershell
npm run test:site-discovery -- --fixture .\.test-output\<site>-download-canaries.json --include-auth --include-volatile --group <group> --ignore-known-profiles
node .\tests\run-download-canaries.js --fixture .\.test-output\<site>-download-canaries.json --include-auth --include-volatile --use-settings-cookies --group <group>
```

## Title + Metadata
- [ ] Title is fetched and applied when available.
- [ ] Fallback name is used when title fetch fails.
- [ ] Repeated extractor-like failures trigger background yt-dlp update check (no crash).

## Auth / Cookies
- [ ] Enable cookies toggle updates UI correctly.
- [ ] Valid cookies file path is accepted.
- [ ] Invalid cookies file path is rejected with clear status.
- [ ] Age-restricted/private test URL behavior is correct with/without cookies.
- [ ] Authenticated problem videos that users care about are kept in `tests/fixtures/metadata-canaries.private.local.json` with `group: "problem-auth"`, `requiresAuth: true`, `downloadCanary: true`, and clipped downloads when possible.
- [ ] Before rerunning saved problem downloads, reset the local kept-download folder and the Eagle test folder so duplicates cannot hide import/download regressions.

Standard reset command:
```powershell
npm run test:download:problem:reset
```

Useful variants:
```powershell
node .\scripts\eagle-test-folder.js clean --launch --dry-run
node .\scripts\eagle-test-folder.js clean --launch
node .\scripts\run-download-canary-reset.js --group nsfw-history --include-downloads --launch --import-open
node .\scripts\run-download-canary-reset.js --id youtube-age-restricted-cookie-required --launch --import-open
```

The reset runner removes `tests/.downloads`, moves old canary/media items in the dedicated Eagle test folder to trash, downloads the same fixtures again using saved cookie settings, and imports successful files back into the test folder.

## Playlist
- [ ] Playlist detection modal appears for playlist URLs.
- [ ] `First only` adds one item.
- [ ] `All` adds all non-duplicate items.
- [ ] Playlist modal can be closed via cancel, overlay click, and `Escape`.

## Library / Folder
- [ ] Folder dropdown loads and is searchable.
- [ ] Folder selection persists and applies to new downloads.
- [ ] Library change clears folder selection and reloads folders.
- [ ] If folder load hits `plugin-create` race, plugin recovers without crashing.

## Persistence + Migration
- [ ] Existing legacy `history.json` array migrates to versioned object format.
- [ ] Existing legacy `queue.json` array migrates to versioned object format.
- [ ] `settings.json` includes schema and update policy fields after load.
- [ ] `settings.json` never stores bot tokens, Gemini keys, proxy credentials, captured headers, or cookies in plaintext.
- [ ] `secrets.local.json` and `sessions/*.json` are encrypted local runtime files and are ignored by Git.
- [ ] Corrupt settings/history/queue JSON is backed up as `*.corrupt-<timestamp>.json` instead of silently discarded.
- [ ] Queue resume behavior on restart fills up to `maxConcurrentDownloads`.
- [ ] Cancel kills every process owned by the queue item, including metadata/title subprocesses.
- [ ] Cancel during page-scrape/headless/HLS/direct fallback does not import into Eagle after cancellation.
- [ ] Headless extraction removes `eagle_cdp_*` temp profiles and any temporary cookie export files.

## Site Discovery Standards
- [ ] `npm run test:site-discovery` uses `--ignore-known-profiles --strict-first-time`.
- [ ] Any newly reported unsupported/problem site gets added to canary fixtures with either an expected discovery route or an explicit `allowGenericDiscovery` note.
- [ ] If a problem site passes only as `generic-page`, strengthen resolver signals before calling the site fixed.
- [ ] Auth/proxy-sensitive sites are verified with the same cookie/proxy context used by real downloads.

## UX / Accessibility
- [ ] Input focus on text/select/textarea is minimal (no heavy glow).
- [ ] Button focus remains visible for keyboard navigation.
- [ ] Settings/history panels open/close from outside click behavior works.

## Resize / Responsiveness
- [ ] Drag-resize from max width down to min width feels smooth (no heavy animation jitter).
- [ ] Main URL row stays stable while resizing (input + paste + download alignment).
- [ ] At minimum width, primary download flow remains usable without hidden critical controls.

## Release Sanity
- [ ] `manifest.json` version and plugin UI version/log message are aligned.
- [ ] `manifest.json` has `devTools: false` for release.
- [ ] `npm run eagle:audit` passes.
- [ ] No secrets/tokens/runtime files in repo or upload copy: `settings.json`, `history.json`, `queue.json`, `secrets.local.json`, `sessions/`, `bot-sync-log.json`, `site-profiles.json`, `*.corrupt-*.json`.
- [ ] Upload copy excludes dev/test/planning folders, `node_modules`, managed binaries, private fixtures, and local caches.
- [ ] First-run proof starts without preinstalled plugin-local binaries and shows dependency onboarding cleanly.
