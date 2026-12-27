# Stress Testing Environment

This plugin now has a layered harness that runs on top of the existing Eagle live tools.

## Layers

1. `npm run check:node16`
   - Syntax-checks `script.js`, `modules/`, `scripts/`, and `tests/` with Node 16.
   - This matches Eagle's plugin runtime more closely than the system Node.

2. `npm test`
   - Runs pure unit checks and the deterministic local fake-source server.
   - Does not call Eagle and does not hit real websites.

3. `npm run test:canary`
   - Hits real public URLs through `yt-dlp`.
   - Verifies title, thumbnail URL, thumbnail fetchability, and timing budgets.
   - Current default public gate: YouTube, Vimeo, Archive.org, Pinterest, TikTok, X, Reddit auth-required failure, and generic 404 failure.
   - Instagram is included as a volatile fixture and only runs with `--include-volatile` or `--all` because it can flip into login/rate-limit mode without a code change.
   - Writes `.test-output/metadata-canary-report.json`.

4. `npm run eagle:stress`
   - Uses `scripts/eagle-live-test.js` against the live Eagle plugin window.
   - Requires Eagle to be running and the `Video Downloader - dev` plugin window to be open.
   - Runs preflight, smoke, and a self-check eval.

5. `npm run test:stress:real`
   - Runs syntax, unit, local fake-source tests, and real-site metadata canaries.

6. `npm run eagle:preview`
   - Calls the live plugin's `window.runPreviewTimingSelfCheck()` for real URLs.
   - Measures the full renderer path from URL input to title/thumbnail data ready.
   - Requires Eagle and the `Video Downloader - dev` plugin window to be open.

7. `npm run test:download`
   - Runs only fixtures marked with `downloadCanary: true`.
   - Downloads to a temporary folder, validates the file, records bytes/time/speed, then deletes the file.
   - This is intentionally separate from the default stress run to avoid surprise bandwidth use.

8. `node tests/run-stress.js --real-sites --downloads --eagle --eagle-preview`
   - Full local + real-site + live Eagle suite.

## Real-Site Fixture Modes

The public fixture file is `tests/fixtures/metadata-canaries.json`.

Useful commands:

```powershell
npm run test:canary -- --strict-js-runtime
npm run test:canary:volatile
npm run test:canary -- --strict-js-runtime --site youtube,pinterest,tiktok,x
npm run test:canary -- --strict-js-runtime --update-baseline
npm run test:canary -- --strict-js-runtime --compare-baseline
npm run test:download
```

`test:canary:volatile`, `test:canary:private`, and `test:download:private` pass `--use-settings-cookies`, so they mirror the plugin's `settings.json` cookie method. For Opera GX, the runner resolves the browser arg to the actual Opera GX profile path because plain `opera` can point at the wrong profile.

Private/auth/NSFW URLs stay local. Copy:

```text
tests/fixtures/metadata-canaries.private.local.example.json
```

to:

```text
tests/fixtures/metadata-canaries.private.local.json
```

That `.local.json` file is ignored by git. Run it with:

```powershell
npm run test:canary:private
npm run test:download:private
npm run eagle:preview:private
```

For cookie-backed sources, set one of these before running the canary:

```powershell
$env:YTDLP_COOKIE_BROWSER = "chrome"
$env:YTDLP_COOKIES_FILE = "C:\path\to\cookies.txt"
```

## Performance Regression Checks

Each fixture can define:

- `maxMetadataMs`
- `maxThumbnailMs`
- `maxPreviewUiMs`

`--update-baseline` writes a local timing baseline to `.test-output/metadata-canary-baseline.json`.

`--compare-baseline` fails when a fixture gets much slower than that baseline, even if it is still under the hard max.

## Safety

The default tests do not use the live plugin queue, history, settings, cookies, bot tokens, or Eagle library writes.

Live Eagle tests are read-only by default. Download/import tests should use a disposable Eagle library or a disposable selected folder before enabling write scenarios.

## Current Required Environment

- Eagle running for `eagle:*` scripts.
- Node 16 for runtime compatibility checks: `npm run check:node16`.
- `yt-dlp.exe` for metadata canaries.
- FFmpeg for local fake video generation. If FFmpeg is missing, the fake server falls back to a signature-valid fixture for validation tests.
- Deno 2+ for strict YouTube testing.

Install the test-managed Deno copy without touching system PATH:

```powershell
npm run tools:deno
```

Run strict YouTube mode after Deno is installed:

```powershell
npm run test:canary -- --strict-js-runtime
```

## Reports

All generated reports go under `.test-output/`:

- `local-source-report.json`
- `metadata-canary-report.json`
- `metadata-canary-baseline.json`
- `download-canary-report.json`
- `eagle-preview-canary-report.json`
- `eagle-live-report.json`
- `stress-report.json`
