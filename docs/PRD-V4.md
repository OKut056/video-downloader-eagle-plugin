# PRD: Video Downloader v4.0

## Status
Draft

## Owner
Karasuda

## Date
2026-02-09

## Idea Refinement Snapshot (Iteration 8)

- **Scope boundary:**
  - In-scope: AI sorting (metadata-only + patterns, dedicated tab, folder create/move/undo, chat box, hold gate), batch file API, remote link ingestion (Telegram + Discord), module split, yt-dlp auto-update, playlist/batch, audio metadata + indicator, smart format selector, ETA on hover, responsive UI, Gemini version selector + connection indicator, duplicate URL detection, subtitle download, download statistics, settings export/import
  - Out-of-scope: streaming, browser extension, video editing, re-tagging existing items, mobile, local AI inference, thumbnail/vision analysis, audio format selector, download speed indicator, general-purpose chatbot, background polling (fetch-on-open only)
- **Decisions locked:** Architecture (A: incremental refactor), yt-dlp update (A: GitHub release check), Deno (keep bundled), album art (yes), UUID (keep existing), playlist limit (none — concurrent downloads handle it), AI (opt-in, dedicated tab, metadata-only), smart format threshold (15 Mbps default), AI calls (sequential with 100ms delay), AI hold gate (hold download until AI responds, 3s timeout), duplicate detection (silent for failed URLs, prompt for successful past downloads)
- **Candidate options:** AI approach A (metadata-only MVP) → B (metadata + patterns, recommended, staged delivery)
- **Stack:** Node.js 16 / Chromium 107 / Gemini 2.0 Flash REST API / `https` module / `fs` persistence
- **Core function surface:** AI suggestion engine, pattern matcher, folder create/move, chat interpreter, hold gate, sequential call queue, undo stack, batch file processor, Telegram fetcher, Discord fetcher, duplicate checker, subtitle handler, stats aggregator, settings exporter/importer
- **Dependency impact forecast:** Gemini API (`added`), Telegram Bot API (`added`), Discord Bot API (`added`), `ai-patterns.json` (`added`), `batch-queue.json` (`added`), `modules/` ES modules (`added`), yt-dlp update mechanism (`changed`), FFmpeg detection (`changed`), Deno (`none`), `history.json` (`changed` — duplicate index + subtitle tracking)
- **Assumption checks:** Dynamic `import()` in Chromium 107 (test M1), Gemini structured output mode (test M2)
- **Feedback prompts:** AI chat box scope — just folders or also tags? Pattern export format? Batch file format preference (plain text vs JSON)?

---

## Problem Statement

Video Downloader v3.0.0 is a mature, feature-complete download plugin. It handles 1000+ sites, manages concurrent queues, persists state, and provides smart features like clipboard detection and auto-download. But three problems remain:

1. **No intelligent organization.** Downloaded videos land with minimal metadata. Manual tagging and folder selection doesn't scale for power users with deep Eagle libraries.
2. **Monolithic codebase.** All 4,900+ lines live in a single `script.js`. Adding features risks regressions, and the file is difficult to navigate.
3. **No yt-dlp update mechanism.** yt-dlp has no self-update — users get stuck on stale versions that break as sites change.

v4.0 addresses all three while adding targeted quality-of-life improvements.

---

## Goals

1. **AI-powered sorting** — auto-suggest tags and folders using Gemini API, learning from user patterns over time.
2. **Modular architecture** — split `script.js` into logical modules for maintainability.
3. **yt-dlp self-update** — keep yt-dlp current automatically with rollback support.
4. **Better batch/playlist UX** — individual progress, per-item options, bulk tagging.
5. **Audio mode improvements** — metadata embedding, format/quality indicator.
6. **UI refinements** — onboarding flow, keyboard shortcuts, queue management polish.

## Non-Goals

- Streaming/playback within the plugin (Eagle handles preview).
- Supporting downloaders other than yt-dlp.
- Browser extension or external integrations (separate project).
- Video editing/trimming (that's Chisel's domain).
- Re-tagging existing Eagle library items (out of plugin scope).
- Mobile/remote access (that's LAN Link's domain).
- Custom model training or local AI inference.
- Full video content analysis (frame extraction, scene detection) — too slow for a download plugin.
- Thumbnail/vision analysis — metadata (title, channel, description) is more useful for sorting.
- Supporting AI providers other than Gemini (initially).
- Image/non-video file sorting (out of scope for this plugin).
- General-purpose chatbot — AI chat is scoped to folder sorting only.

## Target Users and Use Cases

**Primary:** Karasuda — power user, 1000+ downloads, organized Eagle library with deep folder hierarchy.

**Secondary:** Eagle community users who download reference material, tutorials, and inspiration.

**Use Cases:**
1. **Paste-and-forget workflow:** Clipboard listener + auto-download + AI sorting = paste URL, find it organized later.
2. **Batch reference collection:** Download entire playlist of tutorials, each auto-tagged by content.
3. **Audio extraction:** Rip podcast/music with proper format and embedded metadata.
4. **Cross-platform use:** Same plugin works on Windows and macOS without manual dependency setup.
5. **Source-aware sorting:** Twitter art → "Inspiration/Art", YouTube tutorials → "References/3D", TikTok → "Social/Short-form".
6. **Channel-based organization:** Same channel always goes to the same folder — AI learns this pattern automatically.

---

## Requirements

### Functional

#### F1: AI-Powered Sorting

##### AI Suggestion Engine
- Send video metadata to Gemini API (see Metadata Extraction below).
- Receive suggested tags (3-8) and folder path as structured JSON.
- Display suggestions in the download form before queue submission.
- Allow user to accept, modify, or dismiss suggestions.
- **All AI features are opt-in.** User can disable AI entirely. Plugin works fully without it.

##### Metadata Extraction

Metadata sent to Gemini for sorting. Extracted via yt-dlp during preview fetch.

| Field | yt-dlp Flag | Sorting Value | Notes |
|---|---|---|---|
| Title | `%(title)s` | High | Primary content signal |
| URL | `%(webpage_url)s` | Medium | Domain + path structure |
| Description | `%(description)s` | High | Content context. Truncate to 500 chars for token budget. |
| Uploader | `%(uploader)s` | **Very High** | Channel/account name — strongest pattern signal |
| Channel | `%(channel)s` | **Very High** | Sometimes differs from uploader (YouTube) |
| Channel ID | `%(channel_id)s` | Pattern key | Unique, stable ID for pattern matching (better than name) |
| Categories | `%(categories)s` | High | Platform categories (YouTube: "Education", "Gaming", "Music") |
| Source Tags | `%(tags)s` | Medium | Tags set by uploader. Cap at 10 tags. |
| Extractor | `%(extractor)s` | Medium | Site identifier ("youtube", "twitter", "tiktok") — more reliable than domain parsing |
| Playlist Title | `%(playlist_title)s` | Medium | Context when downloading from a playlist |
| Duration | `%(duration)s` | Low | Short-form (<60s) vs long-form detection |
| Language | `%(language)s` | Low | May inform folder structure for multilingual libraries |

**Not sent** (not useful for sorting): `view_count`, `like_count`, `upload_date`, `resolution`, `fps`, `filesize`, `thumbnail`.

**Extraction command:** Single yt-dlp call to fetch all metadata:
```
yt-dlp --print "%(title)s\t%(uploader)s\t%(channel)s\t%(channel_id)s\t%(categories)s\t%(tags)s\t%(extractor)s\t%(playlist_title)s\t%(duration)s\t%(language)s" --print-to-file "%(description).500s" DESC_FILE URL
```
Or use `--dump-json` and parse the relevant fields from the JSON output (more robust, single call).

##### Gemini Integration

- **Structured output mode:** Use `response_mime_type: "application/json"` with a `response_schema` to guarantee valid JSON output. Schema defines `{ tags: string[], folder: string, confidence: number }`. No JSON parsing failures, no prompt engineering for format consistency.
- **Model version selector:** Dropdown in AI settings tab:
  - Gemini 2.0 Flash (default) — fast, cheap, good enough for metadata sorting.
  - Gemini 2.5 Flash — better reasoning, slightly slower.
  - Gemini 2.5 Pro — smartest, slower, higher token cost.
  - Custom model ID — advanced users can type a model string.
- **Connection status indicator:** Live badge in AI settings tab:
  - Green dot + "Connected (Gemini 2.0 Flash)" — API key valid, model responding.
  - Yellow dot + "Checking..." — connection test in progress.
  - Red dot + "Error: [reason]" — invalid key, model unavailable, quota exceeded, network error.
  - Gray dot + "Disabled" — AI features turned off.
- **Test Connection button:** Sends a sample prompt, shows response time and confirmed model name. Validates that the selected model version actually works with the user's API key.
- **Sequential call strategy:** When multiple videos are queued (batch/playlist), fire AI calls **sequentially with 100ms delay** between calls. Never simultaneous. 10 parallel calls = 10 RPM burned instantly. Sequential with delay = 10 calls over ~13 seconds, well within rate limits.

##### AI Hold Gate

New pipeline step between download completion and Eagle import:

```
Download complete → [AI Hold Gate] → Apply suggestions → Import to Eagle
```

- If AI suggestion is still pending when download finishes, **hold the item** in a staging state.
- Show "Waiting for AI..." indicator on the held item in the queue.
- Once AI responds: apply accepted suggestions (tags, folder) → import to Eagle.
- **Timeout:** If AI hasn't responded within 3 seconds of download completion, skip AI and import normally.
- **User override:** "Import Now" button on any held item to skip AI wait.
- **Disabled when AI is off:** Items import immediately as in v3.
- **Auto-apply mode:** If user has enabled auto-apply in settings, apply suggestions without confirmation prompt, then import. No hold visible to user — it's seamless.

##### Folder Matching + Creation + Move

- Query Eagle's folder tree via `eagle.folder.getAll()`.
- Fuzzy-match AI-suggested folder names against existing Eagle folders.
- **If no good match exists:** Default action is to **create a new folder** via `eagle.folder.create()` or `eagle.folder.createSubfolder()`.
- Show a secondary "Use closest match" chip displaying the best fuzzy-matched existing folder.
- **AI can move items into folders** — set `item.folders = [folderId]` and call `item.save()`. Confirmed working via Eagle API.
- User setting controls whether AI auto-moves or just suggests (default: suggest, user confirms).
- UI: Suggestion chip shows AI folder name + "Create" badge. Below it, a secondary chip shows closest existing folder + "Use existing" badge. User picks one.

##### Folder Move Undo

Eagle has no native undo. AI folder moves need a reversal mechanism.

- **Store `previousFolderId`** in `history.json` for every AI-driven folder move.
- **Undo button** in history tab: per-item "Undo folder" action that moves the item back to its previous folder.
- **Undo window:** 50 most recent AI folder moves stored (FIFO — oldest entries expire).
- **Bulk undo:** If AI moved a whole batch to the wrong folder, "Undo all from this batch" button.
- **Stale check:** Before undoing, verify the previous folder still exists. If deleted, show warning.

##### AI Chat Box (Folder Sorting)

Dedicated chat input for natural-language folder commands. An alternative to picking from suggestion chips.

- User types folder instructions instead of (or in addition to) selecting from suggestions:
  - "Put this in my 3D tutorials folder"
  - "Create 'Music Videos' under Entertainment"
  - "Same folder as last download"
  - "Move all Blender videos to References/3D"
- **Context-aware:** Chat prompt includes current download metadata + Eagle's folder tree + recent history.
- **Scope:** Folder sorting only — not a general chatbot. Tag suggestions handled by the existing chip UI.
- **Execution:** AI interprets command → performs folder create/move → confirms action with brief response in chat.
- **History:** Chat history persists per session (cleared on plugin close). Not saved to disk.
- **UI:** Compact text input at the bottom of the AI section in the download form. Collapsible. Hidden at compact window sizes.
- **Same Gemini call:** Uses the same API key, model, and rate limit pool as tag/folder suggestions.

##### Pattern Learning (M4)

- Track which AI suggestions the user accepted vs. modified.
- Store patterns in `ai-patterns.json` keyed by `channel_id` + `extractor` (most stable identifier).
- **Pattern structure:**
  ```json
  {
    "channelId": "UC...",
    "channelName": "3Blue1Brown",
    "extractor": "youtube",
    "domain": "youtube.com",
    "tags": ["math", "education", "visualization"],
    "folderId": "FOLDER_ID",
    "folderName": "Education/Math",
    "acceptCount": 5,
    "lastUsed": "2026-02-09T12:00:00Z"
  }
  ```
- If high-confidence local match exists (same channel, user accepted 3+ times), apply directly without API call.
- Otherwise, send to Gemini with pattern history as context in the prompt.
- Acceptance rate tracking — if <20% after 30+ downloads, suggest disabling AI.
- Cap at 1000 entries (~200KB), FIFO eviction by `lastUsed`.
- Validate folder IDs still exist before applying (stale pattern protection).

##### Dedicated AI Settings Tab

Separate tab from Smart Features for AI-specific configuration:

- API key input (masked, with paste support).
- Enable/disable AI globally.
- Gemini model selector (Flash / Pro) with connection status indicator.
- Test Connection button (shows response time + model name).
- Auto-apply mode toggle (skip confirmation, seamless import).
- AI Hold Gate toggle (wait for AI before Eagle import).
- Confidence threshold slider (0-100%, default 60%).
- Folder creation preference (auto-create vs suggest-only).
- Pattern history management (view entry count, clear all, export as JSON).
- Privacy disclosure: "Video metadata (title, URL, channel, description) is sent to Google's Gemini API."

##### Graceful Degradation

- AI features disabled by default (opt-in after API key setup).
- If API call fails, times out, or returns low-confidence results: silently fall back to manual mode.
- Never block or delay a download due to AI failure. Hold gate has a 3s hard timeout.
- Subtle indicator when AI is active vs. unavailable.
- On 429 (rate limit): disable AI for 60 seconds, show toast notification.

#### F2: Architecture Modularization

- Split `script.js` into ES modules loaded via dynamic `import()`.
- Target modules: core (init, state), download (yt-dlp, direct), queue, ui, settings, ai, utils.
- Shared state via a simple event bus or module-level exports.
- No bundler — Eagle's Chromium 107 supports dynamic `import()` natively.

#### F3: Dependency Management

- **yt-dlp auto-update:** Check for new yt-dlp releases on plugin start (GitHub API, cached 24h). One-click update with rollback.
- **Deno:** Keep bundled as-is. Required for YouTube age-gate bypass and works reliably.
- **FFmpeg detection improvement:** Better probe for system FFmpeg, Eagle's FFmpeg plugin, and standalone installs.

#### F4: Enhanced Playlist/Batch Support

- Playlist preview: show all video titles/thumbnails before download, allow deselecting items.
- Per-item progress bars in the queue (not just overall).
- Bulk tag/folder assignment for playlist batches.
- Playlist download as a single queue group (collapse/expand in UI).
- Resume interrupted playlists on restart.

#### F5: Audio Mode Improvements

- **No format selector UI** — keep the plugin clean. Download best available audio in the user's chosen format (MP3 default).
- **Audio format & quality indicator:** After download, show actual format and bitrate on video hover in the queue and in the history tab (e.g., "MP3 · 320kbps" or "M4A · 256kbps").
- **Audio metadata embedding:** Embed title, artist (from uploader/channel name), and thumbnail as album art into audio files via FFmpeg.

#### F7: Smart Format Selector

- **Bitrate-aware quality prompts:** Before downloading, probe the video's bitrate (via yt-dlp `--print %(tbr)s` or format metadata). If the bitrate exceeds a configurable threshold, prompt the user to switch to a lower quality tier.
- **Default threshold: 15 Mbps.** This catches 4K content (~20-40 Mbps) without nagging on 1080p (~5-8 Mbps).
- **Single video prompt UI:** Inline banner above the download button: "This video is ~25 Mbps at 4K. Download at 1080p (~8 Mbps) instead?" with **[Keep 4K]** and **[Switch to 1080p]** buttons.
- **Batch-aware UI:** When multiple videos are queued (playlist or multi-paste), scan all items and present a single summary modal listing every video over the threshold. User can:
  - **Accept all** — downgrade all flagged videos.
  - **Keep all** — download everything at original quality.
  - **Pick individually** — checkbox list to choose which ones to downgrade.
- **Adaptive auto-accept:** Track user choices. After 3 consecutive same decisions (e.g., always accepting lower quality), show a one-time prompt: "You've chosen lower quality for large files 3 times. Auto-apply this in the future?" If accepted, store preference and silently downgrade going forward.
- **Settings:**
  - Enable/disable smart format selector (default: on).
  - Bitrate threshold (Mbps) — slider or input (default: 15).
  - Auto-accept toggle (once earned through usage).
  - Reset auto-accept (go back to prompting).
- **Edge cases:**
  - If the user's selected quality is already the lowest, don't prompt.
  - If bitrate probe fails (some sites don't report it), skip silently.
  - Audio-only downloads: **exempt** — always download best quality audio.
  - Only applies to video formats (MP4/WEBM), never audio extraction.

#### F6: UI/UX Improvements

- **Keyboard shortcuts:** Ctrl+V to paste and auto-start, Escape to clear, Ctrl+Enter to download.
- **Improved onboarding:** Step-by-step first-run wizard replacing the legal wall + dependency check.
- **Queue management:** Drag to reorder, priority levels, pause/resume all.
- **ETA on hover:** Show estimated time remaining when hovering a downloading item in the queue. No persistent speed indicator — keep the UI clean.
- **Notification improvements:** Native OS notifications on completion (optional).
- **Responsive UI for all window sizes:**
  - Plan which UI elements are visible at each size mode (compact 200-350px, standard 350-550px, comfortable 550-700px).
  - At compact sizes, hide non-essential panels (AI suggestions, AI chat box, more options). Show a subtle notification badge: "Expand window for more options."
  - All primary actions (paste, download, cancel) must remain accessible at minimum width.
  - Settings and AI tabs: if window too narrow for tabbed layout, stack vertically or use a scrollable single-column.

#### F8: Batch File API

A text-based job queue the plugin reads on startup. Drop a file of URLs, plugin processes them all automatically, then gives you a summary report.

##### Input File

- **File:** `batch-queue.json` in the plugin directory.
- **Supports two formats:**
  - **Simple mode** — plain JSON array of URL strings: `["https://...", "https://..."]`
  - **Advanced mode** — array of objects with per-item options:
    ```json
    [
      { "url": "https://youtube.com/watch?v=abc", "folder": "Tutorials/Blender", "tags": ["blender", "3d"] },
      { "url": "https://twitter.com/user/status/123" },
      { "url": "https://vimeo.com/456", "quality": "1080p", "audioOnly": true }
    ]
    ```
  - All fields except `url` are optional. If omitted, AI fills them (if enabled) or defaults apply.
- **External tools can write this file** — scripts, bookmarklets, other apps can append URLs to the queue file while the plugin is closed.

##### Startup Processing

1. On plugin open, check for `batch-queue.json`.
2. If file exists and has entries, show a **Batch Queue banner**: "X items in batch queue. Process now?"
3. User clicks **[Process]** → plugin begins downloading all items sequentially.
4. Each item goes through the full pipeline: metadata extract → AI suggestion (if enabled) → hold gate → download → import to Eagle.
5. AI folder categorization shown in a confirmation panel before import (unless auto-apply is on).
6. After all items processed, file is cleared (or renamed to `batch-queue.done.json` with results).

##### Summary Report

After batch processing completes, show a **Batch Report modal**:

| Column | Description |
|---|---|
| Title | Video title (linked to Eagle item if imported) |
| Status | Success / Failed / Skipped |
| Folder | Where AI categorized it (with "Undo" button) |
| Tags | AI-suggested tags applied |
| Error | Failure reason (if failed) |
| Fallback | What happened on failure (retry count, quality downgrade, skip) |

- **Summary stats at top:** "12 downloaded, 2 failed, 1 skipped. AI categorized 11/12."
- **Failed items:** Show error reason + **[Retry]** button per item.
- **Fallback behavior on failure:**
  - 1st fail: Retry once after 5s delay.
  - 2nd fail: Try lower quality if available.
  - 3rd fail: Mark as failed, move to next item. Don't block the batch.
- **AI folder confirmation:** If auto-apply is off, the report shows all AI folder assignments with **[Confirm All]** or per-item **[Change]** buttons. Items stay in Eagle's root/default folder until confirmed.
- **Report persistence:** Save report as `batch-report.json` so user can review later (e.g., if they close the modal). Overwritten on next batch run.

##### Settings

- **Enable batch file API:** Toggle in settings (default: on).
- **Auto-process on startup:** If enabled, skip the "Process now?" banner and start immediately (default: off — show banner).
- **Batch file path:** Default is plugin directory. User can change to a custom path (e.g., a shared folder where scripts drop URLs).

##### Integration Points

- **With AI Hold Gate:** Each batch item goes through the same hold gate as manual downloads.
- **With Smart Format Selector:** Batch-aware modal applies — all high-bitrate items shown at once before processing starts.
- **With Pattern Learning:** Each accepted/modified suggestion updates patterns, so batch processing teaches the AI.
- **With Sequential AI Calls:** Batch items use the same 100ms-delay sequential queue. A 50-item batch ≈ 65 seconds of AI processing.

#### F9: Remote Link Ingestion (Telegram + Discord)

Send yourself a video URL from your phone via Telegram or Discord. Next time you open the plugin, it fetches all new links and feeds them into the batch pipeline. User picks one or both sources.

##### Platform Comparison

| Feature | Telegram Bot API | Discord Bot API |
|---|---|---|
| Message retention | **24 hours** (hard limit) | **Unlimited** — channel history persists forever |
| Read old messages | No — `getUpdates` only returns pending | Yes — `GET /channels/{id}/messages?after={last_id}` |
| Auth | Bot token (BotFather, 30s) | Bot token (Developer Portal, ~2 min) |
| API style | REST, `https` module | REST, `https` module |
| Mobile sending | DM to bot | Post in a channel |
| Setup complexity | Easy | Easy-medium (server + channel + bot) |
| Rate limit | No practical limit | 50 req/sec (no concern for 1 call/open) |
| Best for | Quick convenience, daily use | Reliability, unlimited catch-up |

**Decision: Support both.** Telegram for quick mobile convenience (if you open the plugin daily). Discord for unlimited retention (links never expire). User enables one or both in settings.

##### Telegram Setup

1. User opens settings → "Remote Links" section → Telegram tab.
2. Instructions: "Open Telegram → search @BotFather → `/newbot` → copy the token."
3. User pastes bot token.
4. Plugin calls `getMe` to validate → shows bot name + green "Connected" indicator.
5. Plugin shows: "Send links to **@YourBot** in Telegram."

##### Discord Setup

1. User opens settings → "Remote Links" section → Discord tab.
2. Instructions: "Go to discord.com/developers → New Application → Bot → copy token. Create a private server with a `#downloads` channel. Invite the bot."
3. User pastes bot token + channel ID (or plugin auto-detects channels after token validation).
4. Plugin calls `GET /users/@me` to validate → shows bot name + green "Connected" indicator.
5. Plugin shows: "Post links in your **#downloads** channel."

##### Fetch-on-Open Flow (Both Platforms)

```
Plugin opens → Check Telegram + Discord → Extract URLs → Merge into batch queue → Process
```

**Telegram:**
1. Call `getUpdates` with `offset` = last processed `update_id + 1`.
2. Parse messages for URLs. Store latest `update_id`.
3. **Limitation:** Only messages from last 24 hours available.

**Discord:**
1. Call `GET /channels/{channel_id}/messages?after={last_message_id}` with bot token in `Authorization` header.
2. Parse messages for URLs. Store latest `message_id`.
3. **No time limit** — reads all messages since last check, even weeks later.

**Shared steps (both sources):**
1. Regex extract URLs from message text.
2. Non-URL messages ignored silently.
3. Deduplicate against existing queue and recent history.
4. Merge into batch queue (same pipeline as F8).
5. Show banner: "**5 new links** (3 Discord, 2 Telegram). Process now?" with **[Process]** / **[Dismiss]** / **[View]**.

##### API Details

**Telegram:**
- **Endpoint:** `https://api.telegram.org/bot<TOKEN>/getUpdates`
- **Method:** HTTP GET with `offset` parameter.
- **Security:** Only users who `/start` the bot can send messages. Bot token in encrypted local `secrets.local.json`.

**Discord:**
- **Endpoint:** `https://discord.com/api/v10/channels/{channel_id}/messages?after={last_id}`
- **Method:** HTTP GET with `Authorization: Bot <TOKEN>` header.
- **Permissions needed:** `Read Message History` + `Read Messages` (set when inviting bot).
- **Security:** Only users with channel access can post. Private server = only you. Bot token in encrypted local `secrets.local.json`.

##### Offline / Catch-Up Behavior

| Scenario | Telegram | Discord |
|---|---|---|
| Plugin closed 1 hour | All messages available | All messages available |
| Plugin closed 1 day | All messages available | All messages available |
| Plugin closed 3 days | Messages from day 1 **lost** | All messages available |
| Plugin closed 2 weeks | Only last 24h available | All messages available |

- **Recommendation in settings:** "Use Discord for reliable catch-up. Telegram requires opening the plugin at least once a day."
- **Both enabled:** Plugin fetches from both on open, merges results, deduplicates.

##### Settings (Remote Links section)

**Telegram:**
- Enable/disable (default: off).
- Bot token input (masked, with Test Connection).
- Connection indicator (green/red/gray).
- Last fetch timestamp.

**Discord:**
- Enable/disable (default: off).
- Bot token input (masked, with Test Connection).
- Channel ID input (or dropdown after token validation).
- Connection indicator (green/red/gray).
- Last fetch timestamp.

**Shared:**
- Auto-process fetched links (default: off — show banner, let user review).
- Applies to both sources.

##### Integration with F8 (Batch File API)

All remote sources merge into the same batch queue as `batch-queue.json` items:
- All sources feed the same `processBatchQueue()` pipeline.
- Banner shows combined count with source breakdown: "7 items (3 Discord, 2 Telegram, 2 batch file). Process now?"
- Summary report includes a "Source" column: Discord / Telegram / Batch File / Manual.
- Same AI sorting, hold gate, retry logic, folder confirmation.

#### F10: Duplicate URL Detection

Prevent re-downloading videos that already exist in the library.

##### Lookup Logic

- On URL paste (or batch/remote ingestion), hash-check the URL against `history.json`.
- **Lookup key:** Normalized URL (strip tracking params like `utm_*`, `si=`, `feature=`). Also match by video ID when extractable (e.g., YouTube `v=` param, Twitter status ID).
- **URL index:** Build an in-memory `Set` from `history.json` URLs on plugin load. O(1) lookup. Rebuilt on history changes.

##### Behavior by Previous Status

| Previous Status | Action |
|---|---|
| **Success** (downloaded + imported) | Show inline prompt: "Already downloaded 3 days ago — skip / re-download?" with time since last download. |
| **Failed** (download errored) | **No notification.** Silently allow re-download. Failed items shouldn't block retries. |
| **Not found** | Proceed normally (no duplicate). |

- **"Skip"** — Clears the URL input, no further action.
- **"Re-download"** — Proceeds as normal. Updates history entry with new timestamp.
- **Batch/remote behavior:** In batch processing, auto-skip duplicates (successful ones only) with a line in the summary report: "Skipped (duplicate)". No per-item prompt for batch — that would block the pipeline.
- **Setting:** Enable/disable duplicate detection (default: on). Option to auto-skip without prompting.

##### UI

- Inline banner below URL input (same position as smart format prompt): muted style, not alarming.
- Shows: video title from history + relative time ("3 days ago") + folder it was saved to.
- Two buttons: **[Skip]** (default) and **[Re-download]**.
- No notification/toast — the banner IS the notification. Disappears when user acts or pastes a new URL.

#### F11: Subtitle Download

Optional subtitle download alongside video files.

- **Toggle in settings:** "Download subtitles" (default: off).
- **yt-dlp flags when enabled:**
  - `--write-subs` — download available subtitles.
  - `--write-auto-subs` — include auto-generated subtitles if no manual subs exist.
  - `--sub-lang en` — default language. Configurable in settings (comma-separated for multiple: `en,ja,es`).
  - `--sub-format srt/best` — prefer SRT, fall back to best available.
  - `--embed-subs` — embed subtitles into MP4/MKV container (optional toggle, default: off).
- **File handling:**
  - If not embedded: subtitle files (`.srt`, `.vtt`) saved alongside the video in Eagle.
  - If embedded: subtitles baked into the video container. No separate file.
  - Use `eagle.item.addFromPath()` for separate subtitle files, linked to the same folder as the video.
- **Batch/playlist:** Same subtitle settings apply to all items. No per-item subtitle config (keep it simple).
- **Audio-only downloads:** Subtitles skipped (no video to attach them to).
- **Failure:** If subtitle download fails (common — many videos have no subs), download the video anyway. Log subtitle failure to console, don't show error to user.

#### F12: Download Statistics

Dashboard showing aggregate download data. All computed from `history.json` — no new data collection.

##### Stats Panel

Accessible from a "Stats" button in the header or settings.

| Metric | Source | Display |
|---|---|---|
| Total downloads | `history.json` length | "1,247 videos downloaded" |
| Success rate | succeeded / total | "94% success rate" |
| Total storage | Sum of file sizes from history | "48.3 GB downloaded" |
| Top 5 sources | Group by `extractor` field | Bar chart or ranked list (YouTube: 823, Twitter: 201, ...) |
| Downloads this week/month | Filter by timestamp | Sparkline or simple count |
| AI accuracy | Accepted / (accepted + modified + dismissed) | "AI suggestions accepted 73% of the time" (only shown if AI enabled) |
| AI pattern hits | Local pattern matches / total AI calls | "42% of downloads used cached patterns" |
| Average download time | Mean of download durations | "Avg: 45 seconds per video" |

- **No new data stored.** Everything derived from existing `history.json` fields (URL, timestamp, status, fileSize, aiAccepted, etc.).
- **Lazy computation:** Stats calculated on panel open, not continuously. No performance impact when panel is closed.
- **Time range filter:** "All time", "This week", "This month", "Last 30 days" toggle at top of panel.
- **UI:** Simple, clean stats page. No complex charts — just numbers, percentages, and a ranked source list. Matches the plugin's minimal aesthetic.

#### F13: Export/Import Settings Profile

Transfer plugin configuration between machines or back up before updates.

##### Export

- **"Export Settings" button** in settings panel.
- Creates a single JSON file containing:
  - `settings.json` (all plugin settings)
  - `ai-patterns.json` (learned AI patterns — the real value)
  - Metadata: export date, plugin version, item count in patterns.
- **Does NOT include:** `history.json` (too large, machine-specific paths), `batch-queue.json` (transient), API keys (security).
- **API keys stripped:** Gemini, Telegram, Discord tokens replaced with `"[REDACTED]"` in export. User must re-enter on import.
- **Output:** Save dialog → user picks location. Default filename: `video-downloader-settings-YYYY-MM-DD.json`.

##### Import

- **"Import Settings" button** in settings panel.
- File picker → select exported JSON file.
- **Merge strategy:** Imported settings overwrite current settings. AI patterns are **merged** (union of both, deduplicated by channelId + extractor, newer entry wins on conflict).
- **Version check:** If exported from a newer plugin version, warn but allow import (forward-compatible keys are just ignored).
- **Confirmation:** Show a summary before applying: "Import will update X settings and merge Y AI patterns. API keys must be re-entered. Continue?"
- **Rollback:** Before importing, auto-save current settings as `settings.backup.json`. If import fails or user wants to revert, "Restore backup" button available for 1 session.

### Non-Functional

- **Startup time:** < 1.5 seconds from open to interactive (currently ~2s with dependency checks).
- **AI suggestion latency:** < 3 seconds or skip silently.
- **AI hold gate:** Max 3 seconds between download completion and Eagle import.
- **Memory usage:** < 150MB idle (currently ~80MB).
- **Queue persistence:** Survive plugin restart with zero data loss.
- **Backward compatibility:** v3.0 settings.json must load cleanly in v4.0 (additive keys only).
- **Token cost:** Target <500 tokens per AI suggestion call (short prompt, structured output).
- **Offline:** Plugin must function fully without AI. No degradation of existing features.
- **Privacy:** Video metadata sent to Gemini API only when AI enabled. No video file content sent. User must explicitly opt in.
- **Pattern storage:** Under 500KB (cap at 1000 entries, FIFO eviction).

---

## Stack & Function Surface

- **Runtime:** Node.js 16 (Eagle built-in)
- **Renderer:** Chromium 107 (Eagle built-in)
- **AI:** Gemini REST API via Node.js `https` module (no SDK)
- **Storage:** `fs.writeFileSync` → JSON files (settings, queue, history, patterns)
- **External tools:** yt-dlp (download), Deno (YouTube age-gate), FFmpeg (format conversion)

**Why this stack:**
- Node.js 16 and Chromium 107 are fixed by Eagle's runtime — no choice.
- `https` module over `fetch` because Chromium 107 doesn't support modern fetch.
- Gemini over other AI providers: free tier is generous (60 RPM), structured output mode, multilingual.
- JSON files over localStorage: localStorage is volatile in Eagle plugins.
- No npm dependencies: keeps bundle clean, avoids Node.js 16 compatibility issues.

**Core functions to implement:**

| Function | Module | Description |
|---|---|---|
| `geminiSuggest(metadata)` | `modules/ai.js` | Send metadata to Gemini, return tags + folder |
| `matchPattern(metadata)` | `modules/ai.js` | Check local patterns before API call |
| `updatePattern(metadata, accepted)` | `modules/ai.js` | Record user decision in pattern file |
| `fuzzyMatchFolder(name, folders)` | `modules/ai.js` | Match AI folder name to Eagle folder tree |
| `createFolder(name, parentId?)` | `modules/ai.js` | Create Eagle folder via API |
| `moveToFolder(item, folderId)` | `modules/ai.js` | Set item.folders + save |
| `undoFolderMove(historyEntry)` | `modules/ai.js` | Revert to previousFolderId |
| `interpretChatCommand(text, ctx)` | `modules/ai.js` | Parse natural language folder command |
| `holdGate(downloadItem)` | `modules/queue.js` | Stage completed download until AI responds |
| `sequentialAiQueue(items)` | `modules/ai.js` | Process AI calls one at a time with 100ms delay |
| `checkYtdlpUpdate()` | `modules/dependencies.js` | GitHub API release check |
| `updateYtdlp(releaseUrl)` | `modules/dependencies.js` | Download, verify, swap binary |
| `probeBitrate(url)` | `modules/download.js` | yt-dlp format probe for smart format selector |
| `loadBatchQueue()` | `modules/batch.js` | Read and validate batch-queue.json |
| `processBatchQueue(items)` | `modules/batch.js` | Sequential download + AI + import for all items |
| `generateBatchReport(results)` | `modules/batch.js` | Build summary report from batch results |
| `retryBatchItem(item)` | `modules/batch.js` | Retry a failed batch item (quality fallback) |
| `fetchTelegramLinks(token, offset)` | `modules/batch.js` | Poll Telegram Bot API for new URLs |
| `fetchDiscordLinks(token, channelId, afterId)` | `modules/batch.js` | Read Discord channel messages since last check |
| `extractUrlsFromMessages(messages)` | `modules/batch.js` | Regex extract URLs from message text (shared) |
| `checkDuplicate(url)` | `modules/utils.js` | Check URL against history index, return match + status |
| `normalizeUrl(url)` | `modules/utils.js` | Strip tracking params, extract video ID for dedup |
| `buildUrlIndex(history)` | `modules/utils.js` | Build in-memory Set from history URLs on load |
| `getSubtitleFlags(settings)` | `modules/download.js` | Build yt-dlp subtitle args from settings |
| `computeStats(history, timeRange)` | `modules/stats.js` | Aggregate download statistics from history |
| `exportSettings(settings, patterns)` | `modules/settings.js` | Bundle settings + patterns into export JSON (keys stripped) |
| `importSettings(file, currentSettings)` | `modules/settings.js` | Parse, validate, merge imported profile |

**Data models:**

```
AIPattern: { channelId, channelName, extractor, domain, tags[], folderId, folderName, acceptCount, lastUsed }
AISuggestion: { tags[], folder, confidence, model, latencyMs }
FolderUndoEntry: { itemId, previousFolderId, newFolderId, timestamp, batchId? }
HoldGateItem: { downloadItem, aiPromise, timeoutId, status: "waiting"|"ready"|"timeout" }
BatchQueueItem: { url, folder?, tags[]?, quality?, audioOnly?, status, error?, retryCount }
BatchReport: { timestamp, total, succeeded, failed, skipped, items: BatchReportItem[] }
BatchReportItem: { url, title, status, folderId?, folderName?, tags[]?, error?, fallbackAction? }
DuplicateMatch: { url, normalizedUrl, title, timestamp, status: "success"|"failed", folderId?, folderName? }
SettingsExport: { exportDate, pluginVersion, settings: {…}, patterns: AIPattern[], patternCount }
DownloadStats: { total, succeeded, failed, successRate, totalSizeBytes, topSources: {extractor: count}[], aiAcceptRate?, patternHitRate?, avgDurationMs }
```

---

## Dependency Impact (Current + Delta)

| Dependency | Type | Current State | Proposed Change | Impact | Owner |
|---|---|---|---|---|---|
| yt-dlp.exe | external | Bundled, 18MB, static | Add self-update via GitHub API | changed | Karasuda |
| Deno.exe | external | Bundled, 118MB | None | none | — |
| FFmpeg | external | Optional, basic detection | Better multi-source probe | changed | Karasuda |
| Gemini API | external | Not present | New: AI sorting integration | added | Karasuda |
| `modules/` (ES modules) | internal | Not present | New: split from script.js | added | Karasuda |
| `ai-patterns.json` | internal | Not present | New: pattern learning storage | added | Karasuda |
| `history.json` | internal | Exists (download history) | Add: `previousFolderId`, `batchId` fields | changed | Karasuda |
| `batch-queue.json` | internal | Not present | New: batch file API input | added | Karasuda |
| `batch-report.json` | internal | Not present | New: batch processing results | added | Karasuda |
| Telegram Bot API | external | Not present | New: remote link ingestion (24h retention) | added | Karasuda |
| Discord Bot API | external | Not present | New: remote link ingestion (unlimited retention) | added | Karasuda |
| `settings.backup.json` | internal | Not present | New: auto-backup before settings import | added | Karasuda |

---

## Dependency Lifecycle

| Dependency | Type | Required | Current State | v4.0 Change |
|---|---|---|---|---|
| yt-dlp.exe | External binary | Yes | Bundled, 18MB, no update | Add self-update mechanism |
| Deno.exe | External binary | YouTube only | Bundled, 118MB | Keep bundled (no change) |
| FFmpeg | External binary | For format conversion | Optional, detected | Better multi-source detection |
| Gemini API | External service | No (opt-in) | Not integrated | New: AI sorting feature |
| Node.js 16 | Eagle runtime | Yes | Built-in | No change |
| Chromium 107 | Eagle renderer | Yes | Built-in | No change |

### yt-dlp Update Strategy

**Option A: GitHub Release Check (Decided)**
- On plugin start, hit `https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest` (cached 24h in settings).
- Compare version string to bundled binary.
- If newer, show update banner with "Update" button.
- Download new binary to temp, verify checksum, swap in place.
- Keep old binary as `yt-dlp.old.exe` for rollback.

**Rationale:** More control than `yt-dlp --update`, rollback support, works behind firewalls.

### Deno

**Decision: Keep bundled.** Required for YouTube age-gate bypass. 118MB cost is acceptable for zero-friction YouTube support. No changes planned.

---

## Platform/Runtime Matrix

| Platform | Arch | Runtime | Supported | Notes |
|---|---|---|---|---|
| Windows | x64 | Node.js 16 / Chromium 107 | Yes | Primary dev/test target |
| Windows | arm64 | Node.js 16 / Chromium 107 | Untested | yt-dlp has arm64 builds |
| macOS | x64/arm64 | Node.js 16 / Chromium 107 | Yes | Manifest says `platform: "all"` |
| Linux | x64 | Node.js 16 / Chromium 107 | Untested | Eagle Linux is limited |

**Key runtime constraints:**
- No modern `fetch` API — use Node.js `https` module.
- No `AbortController` — manual timeout with `setTimeout` + `req.destroy()`.
- No ES2020+ features that Chromium 107 doesn't support.
- Dynamic `import()` IS supported — enables module splitting without a bundler.

---

## Network & Security

- **Gemini API:** Outbound HTTPS to `generativelanguage.googleapis.com`. API key stored in encrypted local `secrets.local.json` and redacted from `settings.json`. User explicitly opts in. Don't log API key.
- **yt-dlp update check:** Outbound HTTPS to `api.github.com` (public, no auth needed). Cached 24h.
- **yt-dlp binary download:** Outbound HTTPS to GitHub Releases CDN. SHA256 verification before replacing.
- **Video downloads:** Outbound to video hosting sites via yt-dlp subprocess. No change from v3.
- **Telegram Bot API:** Outbound HTTPS to `api.telegram.org`. Bot token stored in encrypted local `secrets.local.json`. Only fetches on plugin open (no background polling). Messages from bot owner only.
- **Discord Bot API:** Outbound HTTPS to `discord.com/api`. Bot token stored in encrypted local `secrets.local.json`. Only fetches on plugin open. Private server = only the user can post links.
- **No inbound connections.** No server, no listening ports. Both Telegram and Discord use outbound REST calls, not webhooks or gateway.
- **Privacy:** Video metadata (title, URL, channel, description, categories) sent to Gemini if AI enabled. No video content bytes sent. Disclosed in AI settings tab.
- **API key leakage risk:** If local runtime files are shared. Mitigated: encrypted secret store, release/handoff exclusion, `.gitignore`, and no key logging.

---

## Data Persistence & Migration

| Data | File | Format | v3 → v4 Migration |
|---|---|---|---|
| Settings | `settings.json` | JSON | Additive keys only. v3 file loads cleanly. |
| Queue | `queue.json` | JSON array | Add optional `group`, `holdGateStatus` fields. Old items work without them. |
| History | `history.json` | JSON array | Add optional `aiTags`, `aiFolderSuggested`, `previousFolderId`, `batchId` fields. |
| AI patterns | `ai-patterns.json` | JSON array | **New file.** No migration needed. |
| yt-dlp version | `settings.json` | String field | New `ytdlpVersion` key. |
| Smart format prefs | `settings.json` | Object | New keys: `smartFormatEnabled`, `smartFormatThresholdMbps`, `smartFormatAutoAccept`, `smartFormatStreak`. |
| AI settings | `settings.json` | Object | New keys: `aiEnabled`, `geminiApiKey`, `geminiModel`, `aiAutoApply`, `aiHoldGate`, `aiConfidenceThreshold`, `aiFolderAutoCreate`. |
| Batch queue | `batch-queue.json` | JSON array | **New file.** Input queue for batch API. Cleared after processing. |
| Batch report | `batch-report.json` | JSON object | **New file.** Last batch run results. Overwritten each run. |
| Batch settings | `settings.json` | Object | New keys: `batchEnabled`, `batchAutoProcess`, `batchFilePath`. |
| Telegram settings | `settings.json` | Object | New keys: `telegramEnabled`, `telegramBotToken`, `telegramLastUpdateId`. |
| Discord settings | `settings.json` | Object | New keys: `discordEnabled`, `discordBotToken`, `discordChannelId`, `discordLastMessageId`. |
| Remote links settings | `settings.json` | Object | New key: `remoteAutoProcess`. |
| Duplicate detection | `settings.json` | Object | New keys: `duplicateDetectionEnabled`, `duplicateAutoSkip`. |
| Subtitle settings | `settings.json` | Object | New keys: `subtitlesEnabled`, `subtitleLangs`, `subtitleEmbed`. |
| Settings backup | `settings.backup.json` | JSON | **New file.** Auto-saved before import. Deleted after 1 session. |

**Backward compatibility:** All changes are additive. A v4.0 plugin reading v3.0 data files will see missing keys as `undefined` and fall back to defaults. No migration script needed.

**Corruption handling:** Same as v3 — `try/catch` on `JSON.parse`, rebuild from defaults on failure.

---

## Rate Limits & External API

| Provider | Endpoint | Limit | Expected Usage | Fallback |
|---|---|---|---|---|
| Gemini 2.0 Flash | `generateContent` | 60 RPM / 1,500 RPD (free) | 1-50 calls/day | Manual tagging |
| GitHub API | `/repos/yt-dlp/yt-dlp/releases/latest` | 60 RPH (unauthenticated) | 1 call/day (cached 24h) | Skip update check |
| Telegram Bot API | `getUpdates` | No practical limit | 1 call/plugin open | Skip fetch |
| Discord Bot API | `GET /channels/{id}/messages` | 50 req/sec | 1 call/plugin open | Skip fetch |

**Sequential call strategy:**
- Batch/playlist AI calls processed one at a time with 100ms delay between calls.
- 10-video playlist = ~13 seconds total (10 calls × ~1s each + 9 × 100ms delay).
- Max theoretical throughput: ~55 calls/minute (within 60 RPM limit).
- AI chat box commands share the same rate limit pool.

**Error handling:**
- Gemini 429 (rate limit): Disable AI for 60 seconds, show toast.
- Gemini timeout: 3-second hard limit per request. Skip silently.
- GitHub 403/429: Suppress update check for 24 hours. No user-facing error.

---

## Approach Options: Architecture

### Option A: Incremental Refactor (Decided)

**Summary:** Extract modules one at a time from `script.js` while keeping the plugin functional at every step.

**Flow:**
1. Create `modules/` directory.
2. Extract pure functions first (utils, constants, formatters).
3. Extract settings management (load, save, defaults).
4. Extract download engine (yt-dlp spawning, direct download, queue processing).
5. Extract AI module (new code, starts as module from day one).
6. Leave UI wiring in `script.js` as the orchestrator (~500 lines).

**Pros:**
- Plugin stays functional after every extraction step.
- Can ship partially refactored.
- Easier to review changes incrementally.
- Keeps `script.js` as entry point (no manifest changes).

**Cons:**
- Shared mutable state (DOM, globals) creates coupling during transition.
- Module boundaries may shift as extraction reveals hidden dependencies.

**Failure Modes:**
- Circular imports. Mitigation: strict dependency direction (utils → settings → download → ai → ui).
- Broken state sharing. Mitigation: explicit state object passed between modules.

### Option B: Full Rewrite (Rejected)

Too risky. 4,900 lines of battle-tested logic is expensive to reproduce. Rewrites historically introduce more bugs than they fix.

### Option C: Keep Monolith (Rejected)

Doesn't solve the maintainability problem. Two large scripts sharing global state compounds it.

---

## Approach Options: AI Sorting

### Option A: Metadata-Only (MVP — M2)

**Summary:** Send video metadata (title, URL, channel, description, categories) to Gemini. Text only — no vision.

**Flow:**
1. User pastes URL → existing preview fetch runs.
2. Extract metadata via yt-dlp (title, uploader, channel, channel_id, categories, tags, description, extractor).
3. Fire async Gemini call with structured output mode.
4. Gemini returns `{ tags: [...], folder: "...", confidence: 0.85 }`.
5. Populate tag input and folder selector with suggestions (user can edit).
6. If download completes before AI responds, hold gate keeps item staged until AI is done (3s timeout).

**Dependencies:** Gemini API (text-only), `https` module.

**Pros:**
- Simple implementation (~200 lines with structured output).
- Fast response (<1s typical for text-only Gemini calls).
- Low token cost (~200-300 tokens/call with metadata fields).
- Metadata (channel, description, categories) provides strong sorting signals.

**Cons:**
- Ambiguous titles ("Episode 5" tells nothing). Mitigated by channel name + categories + description.
- Relies on metadata quality (varies by platform — YouTube is rich, some sites are sparse).

**Failure Modes:**
- Clickbait titles → wrong tags. Mitigation: user confirmation step + description context.
- Non-English titles → potentially poor suggestions. Mitigation: Gemini handles multilingual well.
- Missing metadata on some platforms → fewer signals. Mitigation: graceful fallback, send what's available.

### Option B: Metadata + Pattern History (Recommended — staged, M4)

**Summary:** Option A plus local pattern matching. Before calling Gemini, check if this channel/source has been tagged before. Use those patterns to skip the API call or boost accuracy.

**Flow:**
1. User pastes URL → extract metadata.
2. Check `ai-patterns.json` for matching `channel_id` + `extractor`.
3. If high-confidence local match (same channel, accepted 3+ times), apply directly — no API call.
4. Otherwise, send to Gemini with pattern history as context in the prompt.
5. After user accepts/modifies, update pattern history.

**Pros:**
- Best accuracy — AI + learned preferences.
- Reduces API calls over time (local patterns skip network).
- Adapts to user's specific folder structure and tagging style.
- Free after patterns are learned.

**Cons:**
- More complex (~350 lines).
- Pattern file maintenance (eviction, corruption).
- Cold start — no patterns until 10-20 downloads with AI.

**Failure Modes:**
- Stale patterns → user reorganized folders but patterns point to old ones. Mitigation: validate folder IDs exist before applying.
- Overfitting to one channel → applies wrong tags when content changes. Mitigation: decay old patterns, require 3+ matches.

### Decision Log

- **Final choice:** Option B, built incrementally. Ship A first (M2), add patterns in M4.
- **Rationale:** Option A is the MVP. Pattern learning is the real value — adapts to user's library.
- **Removed:** Thumbnail/vision analysis. Metadata is more useful for sorting.
- **Staged delivery:** A → B matches stage gates (core → functional → reliability → polish).

## Tradeoff Matrix: AI Sorting

| Dimension | A: Metadata-Only | B: Metadata + Patterns |
|---|---|---|
| Accuracy | Medium | High (improves over time) |
| Complexity | ~200 LOC | ~350 LOC |
| API Cost | ~250 tok/call (constant) | Decreasing over time |
| Latency | <1s | 0s (cached) to 1s |
| Reliability | High | Medium (pattern decay) |
| Maintenance | Low | Medium (pattern file) |
| Time-to-ship | M2 (1-2 sessions) | M4 (+2-3 sessions) |
| Cold start | N/A | 10-20 downloads |

---

## Feasibility Analysis

### Technical
- **AI sorting:** Fully feasible. Gemini REST API + Node.js `https`. Structured output mode guarantees JSON. No SDK needed.
- **Module splitting:** Dynamic `import()` works in Chromium 107. Tested pattern in other Eagle plugins.
- **yt-dlp self-update:** GitHub API is public REST. Binary download + file swap is straightforward.
- **yt-dlp metadata extraction:** All listed fields (`uploader`, `channel`, `channel_id`, `categories`, `tags`, etc.) are standard yt-dlp output fields.
- **Playlist preview:** yt-dlp `--flat-playlist --print title,thumbnail,duration_string` extracts metadata without downloading.
- **AI hold gate:** Download pipeline already has async stages. Adding a hold step before Eagle import is straightforward.
- **Folder create/move/undo:** Eagle API confirmed: `eagle.folder.create()`, `item.folders = [id]`, `item.save()`.
- **Gemini structured output:** `response_mime_type: "application/json"` + `response_schema` is a stable Gemini API feature.
- **Batch file API:** Reading a JSON file on startup and processing sequentially is trivial in Node.js. No new technical challenges — reuses existing download + AI pipeline.
- **Telegram ingestion:** `getUpdates` is a simple HTTP GET to `api.telegram.org`. Returns JSON with message objects. URL regex extraction is trivial. No new dependencies — uses Node.js `https` module.
- **Discord ingestion:** `GET /channels/{id}/messages` is standard REST. Returns JSON array of message objects. Same `https` module, same URL extraction logic. No gateway connection needed — REST only.
- **Verdict: All features technically feasible.** No blockers.

### Data / Inputs
- All required metadata available from yt-dlp's standard output fields.
- Eagle folder tree available via API.
- New data (patterns, undo history) are simple JSON files.
- **Verdict: No new data sources needed.**

### Legal / ToS / Compliance
- **Gemini API:** Google Cloud standard terms. Free tier allows commercial use.
- **yt-dlp:** Existing legal disclaimer covers this. v4 doesn't change posture.
- **GitHub API:** Public API, no auth required for release checks.
- **User data:** Video metadata sent to Google. Must disclose. User opts in.
- **Verdict: No new legal issues.**

### Operational / Maintenance
- **Gemini API changes:** Abstract behind single function, easy to swap model or version.
- **yt-dlp breaking changes:** Self-update mechanism keeps users current.
- **Module structure:** More files but each is simpler. Net maintenance reduction.
- **Pattern file:** Capped at 1000 entries, FIFO eviction, corruption handling.
- **Verdict: Maintenance burden decreases overall.**

### Schedule

| Milestone | Estimated Sessions | Cumulative |
|---|---|---|
| M1: Architecture + Foundation | 2-3 | 2-3 |
| M2: AI Sorting (MVP text-only) | 1-2 | 3-5 |
| M3: Dependency Management | 1-2 | 4-7 |
| M4: AI Patterns + Folder Automation | 2-3 | 6-10 |
| M5: Playlist/Batch + Audio + Smart Format + Batch API + Remote Links | 3-4 | 9-14 |
| M6: UI Polish + Release | 1-2 | 10-16 |

**Verdict:** 10-16 sessions total. Each milestone is a shippable release.

---

## Limits and Constraints

| Constraint | Type | Impact |
|---|---|---|
| Node.js 16 runtime | Hard | No modern APIs (fetch, AbortController) |
| Chromium 107 renderer | Hard | Limited modern CSS/JS. Dynamic `import()` works. |
| No bundler | Soft (convention) | Modules must use native dynamic imports |
| Gemini free tier: 60 RPM / 1,500 RPD | Soft | Sequential calls needed for batches. Daily limit fine for normal use. |
| `settings.json` for persistence | Hard | Must use `fs.writeFileSync`. No localStorage. |
| Single-threaded plugin process | Hard | Heavy operations must be async or subprocess-based. AI calls are async. |
| 700px max window width | Hard | UI must be information-dense. AI chat box collapsible. |
| Eagle Plugin API stability | Soft | API rarely changes but has undocumented quirks. |
| No npm dependencies | Soft | Keep bundle clean. Use built-in Node.js modules only. |
| 3-second AI timeout | Hard | Hold gate + suggestion display both capped at 3s |
| Gemini structured output | Soft | Requires `response_mime_type` support (available in all current Gemini models) |

---

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Module splitting breaks existing features | Medium | High | Incremental extraction with manual testing after each step |
| Gemini API deprecation or pricing change | Low | Medium | Abstract API call behind single function, model selector makes swapping easy |
| yt-dlp update mechanism fails silently | Low | Medium | Verify binary after download (checksum), keep rollback copy |
| Deno bundled size concern | Low | Low | Accepted tradeoff — zero-friction YouTube support |
| Batch overwhelms Gemini rate limit | Low | Medium | Sequential calls with 100ms delay, skip if rate-limited |
| Audio metadata embedding fails for some formats | Low | Low | Best-effort — embed what yt-dlp/ffmpeg supports, skip gracefully |
| Dynamic imports fail in Eagle's Chromium | Very Low | High | Test early in M1. Fallback: concatenation script at dev time |
| AI hold gate delays downloads noticeably | Low | Medium | 3s hard timeout, user can click "Import Now" to skip |
| AI moves items to wrong folder | Medium | Medium | Folder move undo (50 entries), bulk undo for batches |
| Poor suggestion quality | Medium | Low | User confirmation step, pattern learning improves over time |
| API key leaked from local runtime files | Low | Medium | Encrypted `secrets.local.json`, release/handoff exclusion, don't log key |
| Pattern file corruption | Low | Low | try/catch + rebuild from empty, same as settings.json |
| Stale patterns after folder reorganization | Medium | Low | Validate folder IDs exist before applying, show warning if not |
| Chat box scope creep (users expect general AI) | Low | Low | Clear "Folder sorting only" label, scoped prompt |
| Batch file corrupted or malformed | Low | Low | Validate JSON on read, skip invalid entries, report in summary |
| Large batch (100+ items) takes very long | Medium | Low | Show progress indicator, sequential processing, user can cancel |
| External tool writes batch file while plugin reads it | Low | Low | Read once on startup, copy to memory, don't watch for changes mid-run |
| Batch + AI = many API calls | Medium | Medium | Sequential with 100ms delay, same rate limit handling as manual downloads |
| Telegram/Discord bot token leaked | Low | Medium | Same mitigation as Gemini key: encrypted secret store and no token logging |
| Telegram messages older than 24h lost | Medium | Low | Note in settings UI, recommend Discord for reliability or open plugin daily |
| Remote source receives spam/non-URL messages | Low | Low | Ignore non-URL messages silently, only extract valid URLs |
| Discord bot permissions misconfigured | Low | Low | Test Connection validates read access, show clear error if missing permissions |
| Duplicate detection false positive (URL normalization strips too much) | Low | Low | Conservative normalization — only strip known tracking params (utm_*, si=, feature=). Keep path/query intact. |
| History.json grows large, slowing URL index build | Low | Low | Index built once on load from URL strings only. 10K entries → ~1MB, Set build <50ms. |
| Subtitle download slows overall download | Low | Low | Subtitles are tiny files (<100KB). yt-dlp fetches them in parallel with video. No measurable impact. |
| Imported settings from newer version break plugin | Low | Medium | Version check + warning. Unknown keys ignored. Backup auto-saved before import. |
| User imports settings with stale AI patterns (deleted folders) | Low | Low | Pattern validation already checks folder IDs exist before applying. Stale patterns fall back to API. |

---

## Testing & Diagnostics

### Manual Test Plan (per milestone)

**M1 (Architecture):**
- Full download flow works after each module extraction.
- Settings persist correctly through module boundary.
- Queue state survives plugin restart.
- All modals open/close correctly.
- Theme switching works.

**M2 (AI MVP):**
- Paste URL → AI suggestions appear within 3s.
- Invalid/missing API key → graceful fallback, no errors.
- Rapid downloads → AI doesn't block queue.
- Offline mode → AI silently disabled.
- Connection indicator shows correct status (green/red/gray).
- Test Connection button works and shows model name + latency.
- Model selector changes the model used for suggestions.
- Structured output returns valid JSON every time.
- AI hold gate: download completes before AI → item held → AI responds → imported to Eagle.
- AI hold gate timeout: AI takes >3s → item imported without suggestions.
- "Import Now" button skips hold gate.
- Chat box: type "put this in Tutorials" → item moved to Tutorials folder.
- Chat box: type "create 'New Folder'" → folder created in Eagle.

**M3 (Dependencies):**
- yt-dlp update notification appears when outdated.
- Update downloads and replaces binary successfully.
- Rollback works if new binary is corrupt.
- Deno remains functional after yt-dlp update.

**M4 (Patterns + Folder):**
- Accept AI suggestion 3 times for same channel → 4th time applies without API call.
- Folder move undo: AI moves item → click "Undo folder" → item returns to previous folder.
- Bulk undo: batch of 5 items moved → "Undo all from this batch" returns all 5.
- Pattern eviction: add 1001 entries → oldest entry removed.
- Stale pattern: delete folder in Eagle → pattern detects missing folder, falls back to API.

**M5 (Playlist/Audio/Smart Format/Batch API):**
- Playlist URL → preview modal with all items.
- Deselect items → only selected ones download.
- Audio download → format/quality indicator shows on hover ("MP3 · 320kbps").
- Audio metadata: album art embedded in MP3/M4A.
- High-bitrate video (>15 Mbps) triggers quality downgrade prompt.
- Batch modal: lists all flagged videos with accept-all / keep-all / pick individually.
- After 3 same choices → auto-accept prompt appears.
- Auto-accept enabled → high-bitrate videos silently downgraded.
- Audio-only downloads always get best quality (exempt from smart format).
- Sequential AI calls during batch: calls fire one at a time with visible progression.
- Batch file API: place `batch-queue.json` with 5 URLs → open plugin → banner appears → process → summary report shows all results.
- Batch failed item: one URL is invalid → retry → quality fallback → marked failed with error in report.
- Batch AI confirmation: auto-apply off → report shows folder assignments → user confirms or changes per item.
- Batch report persistence: close modal → reopen → `batch-report.json` still viewable.
- Batch + Smart Format: high-bitrate items in batch trigger batch modal before processing starts.
- Telegram: configure bot token → green indicator → send URL to bot → open plugin → banner → process → downloaded and sorted.
- Telegram catch-up: send 5 URLs while closed → open plugin → all 5 appear.
- Discord: configure bot token + channel → green indicator → post URL in #downloads → open plugin → banner → process.
- Discord catch-up: post 10 URLs over 5 days → open plugin → all 10 appear (no time limit).
- Remote dedup: send same URL to both Telegram and Discord → only processed once.
- Combined banner: 3 Discord + 2 Telegram + 2 batch file → "7 items (3 Discord, 2 Telegram, 2 batch file)."
- Invalid token (either) → red indicator + error message.
- Offline → remote fetch silently skipped.
- Duplicate detection: paste URL already in history → inline banner shows title + "3 days ago" + folder.
- Duplicate: click Skip → URL cleared, no download.
- Duplicate: click Re-download → download proceeds normally.
- Duplicate of a previously failed URL → no banner, download proceeds silently.
- Duplicate in batch: auto-skipped, shows "Skipped (duplicate)" in report.
- Duplicate detection disabled → no checks, all URLs proceed.
- Subtitles enabled: download video → `.srt` file saved alongside in Eagle.
- Subtitles with embed: download MP4 → subtitles baked into container, no separate file.
- Subtitles unavailable: video still downloads, no error shown.
- Subtitles + audio-only: subtitles skipped automatically.
- Multiple subtitle languages: `en,ja` → both `.srt` files saved.

**M6 (UI Polish + Stats + Export):**
- Stats panel: open → shows correct total downloads, success rate, top sources.
- Stats time range filter: switch to "This week" → numbers update.
- Stats with AI: shows acceptance rate and pattern hit rate.
- Stats with no history: shows "No downloads yet" gracefully.
- Export: click Export → save dialog → JSON file created with settings + patterns, no API keys.
- Export: verify exported file does NOT contain Gemini/Telegram/Discord tokens.
- Import: select exported file → summary shown → confirm → settings updated.
- Import: AI patterns merged (not replaced) — old + new patterns both present.
- Import from newer version: warning shown, import proceeds, unknown keys ignored.
- Import rollback: after import → "Restore backup" available → reverts to pre-import state.
- Import with invalid file: error message, no changes applied.


- All window sizes tested (compact, standard, comfortable).
- Compact mode hides AI chat box + suggestions with "Expand window for more options" badge.
- Keyboard shortcuts work.
- Onboarding wizard flows correctly.
- ETA shows on hover during download.
- Responsive AI tab: stacks vertically at narrow widths.

### Diagnostic Logging

- AI call duration, token count, confidence score → console.
- AI model used per call → console.
- Connection test results → console.
- yt-dlp version and update check results → console.
- Module load times → console (dev mode only).
- Pattern cache hit/miss ratio → console.
- Hold gate wait times → console.
- Sequential queue progression → console.
- Batch queue: items loaded, processing start/end, per-item status → console.
- Batch report: total/succeeded/failed/skipped → console.
- Duplicate detection: match found (URL, status, age) → console.
- Subtitle download: languages attempted, success/failure per language → console.
- Stats panel: computation time → console (dev mode only).
- Settings export/import: items exported, items merged, version mismatch → console.

---

## Metrics / Success Criteria

1. **AI suggestion acceptance rate > 60%** after 50+ downloads.
2. **Zero download failures caused by AI, module refactor, or update mechanism.**
3. **No increase in plugin size** beyond what new features require.
4. **Startup time < 1.5s** (down from ~2s).
5. **yt-dlp stays within 1 month of latest release** via auto-update.
6. **Module files each < 800 lines** (down from 4,900 monolith).
7. **Pattern cache hit rate > 30%** after 50 downloads with AI enabled.
8. **AI hold gate adds < 1s average** to import time (excluding AI call itself).
9. **AI call latency p95 < 3s** (within timeout budget).
10. **Folder move undo used < 10% of the time** (means AI is accurate enough).
11. **Batch processing success rate > 90%** (failed items < 10% of batch).
12. **Duplicate detection prevents > 5% of redundant downloads** after 100+ total downloads.
13. **Settings export/import round-trip is lossless** (export → import on clean install → same behavior, minus API keys).

---

## Assumptions & Unknowns

### Assumptions
- Gemini 2.0 Flash free tier will remain available and sufficient.
- Dynamic `import()` works reliably in Eagle's Chromium 107 runtime.
- yt-dlp GitHub releases continue with predictable naming and checksums.
- Users will opt into AI features when given a clear value proposition.
- Eagle's plugin API won't introduce breaking changes during v4 development.
- Gemini structured output mode (`response_mime_type`) is stable and available on all model versions.
- yt-dlp metadata fields (`uploader`, `channel_id`, `categories`, `tags`) are available for most major platforms.

### Unknowns / Risks to Validate
- **Chromium 107 module support:** Do dynamic imports work with relative paths in Eagle's context? (Test in M1.)
- **Gemini structured output with schema:** Does the free tier support `response_schema` parameter? (Test in M2.)
- **yt-dlp checksum availability:** Does every GitHub release include SHA256 hashes? (Verify.)
- **Audio metadata support:** Which formats does yt-dlp + FFmpeg reliably embed metadata into? (Test M4A, OPUS, FLAC.)
- **Categories field availability:** How many platforms provide `%(categories)s`? YouTube does. Twitter/TikTok may not. (Test with real URLs.)
- **AI chat box prompt size:** Including full folder tree in chat context may exceed token budget for large libraries. (Test with 100+ folders.)

---

## Feedback & Revision Log

| Iteration | User Feedback | Change Applied | Status |
|---|---|---|---|
| 1 | Keep Deno bundled | Removed Deno elimination analysis | accepted |
| 1 | AI folders: suggest creating new, with "use closest match" fallback | Updated folder matching behavior | accepted |
| 2 | Smart format selector — size-aware quality prompts with adaptive auto-accept | Added F7: Smart Format Selector | accepted |
| 3 | Use Mbps threshold not file size; batch-aware not playlist-aware; no audio threshold | Rewrote F7: bitrate probe, batch modal, audio exempt | accepted |
| 3 | Align PRD with updated template | Added Planning Snapshot, Feedback Log, Top Additions | accepted |
| 4 | Separate AI tab; remove thumbnail vision; metadata only; AI can create+move folders | Rewrote F1: dedicated AI tab, metadata-only, folder create/move | accepted |
| 4 | Audio format selector is bloat — indicator instead | Rewrote F5: removed selector, added indicator on hover | accepted |
| 4 | Download speed indicator is bloat — ETA on hover only | Rewrote F6: ETA on hover, responsive UI rules | accepted |
| 4 | Album art yes, same UUID, no playlist limit | Resolved open questions | accepted |
| 4 | Plan/disable UI for all window sizes with notification | Added responsive UI section to F6 | accepted |
| 5 | Merge AI sorting PRD into main PRD | Combined PRD-AI-SORTING.md into PRD-V4.md | accepted |
| 5 | Add uploader/channel to AI metadata | Added full metadata extraction table with all useful yt-dlp fields | accepted |
| 5 | Gemini structured output mode | Added response_mime_type + response_schema approach | accepted |
| 5 | Gemini version selector with connection indicator | Added model dropdown + status badge + test button | accepted |
| 5 | Sequential AI calls with 100ms delay | Added sequential call strategy, documented throughput math | accepted |
| 5 | Hold download until AI completes before Eagle import | Added AI Hold Gate with 3s timeout + Import Now override | accepted |
| 5 | AI folder move undo | Added undo mechanism: previousFolderId, per-item + bulk undo | accepted |
| 5 | Chat box for folder sorting only | Added AI Chat Box section scoped to folder commands | accepted |
| 5 | Lock smart format threshold at 15 Mbps | Set 15 Mbps as default, documented rationale (catches 4K, ignores 1080p) | accepted |
| 6 | Batch file API: text-based job queue on startup with summary report | Added F8: batch-queue.json input, startup processing, summary report with status/folders/errors/fallbacks, retry logic, AI confirmation | accepted |
| 6 | Remote link ingestion via Telegram bot — fetch new links on plugin open | Added F9: Telegram Bot API integration, fetch-on-open, merge into batch queue, 24h catch-up, dedup | accepted |
| 7 | Add Discord alongside Telegram for unlimited message retention | Updated F9: Discord Bot API (unlimited catch-up via channel history), side-by-side comparison, user picks one or both | accepted |
| 8 | Duplicate URL detection — silent for failed URLs, prompt for successful | Added F10: URL index from history, normalized matching, inline banner, auto-skip in batch | accepted |
| 8 | Subtitle download option | Added F11: yt-dlp subtitle flags, language config, embed option, graceful failure | accepted |
| 8 | Download statistics dashboard | Added F12: stats panel computed from history.json, time range filter, AI accuracy metrics | accepted |
| 8 | Export/import settings profile | Added F13: export settings + patterns (keys stripped), import with merge + version check + rollback | accepted |

---

## Top Additions Next

- [P1] Resolve dynamic `import()` feasibility (blocks M1)
- [P2] Test Gemini structured output with `response_schema` on free tier
- [P3] Test yt-dlp metadata field availability across platforms (YouTube, Twitter, TikTok, Instagram)

---

## Open Questions

| # | Question | Impact | Owner | Status |
|---|---|---|---|---|
| 1 | Dynamic `import()` in Eagle's Chromium — any gotchas? | High — architecture depends on it | Karasuda | **Open** — test in M1 |
| 2 | Gemini structured output: does free tier support `response_schema`? | Medium — parsing reliability | Karasuda | **Open** — test in M2 |
| 3 | AI chat box scope — just folders, or also tags? | Low — UX scope | Karasuda | **Open** — decide in M2 |
| 4 | Audio metadata: embed thumbnail as album art? | Low | Karasuda | **Decided: yes** |
| 5 | Should v4.0 bump to a new plugin UUID or keep existing? | Low | Karasuda | **Decided: same UUID** |
| 6 | Playlist item limit — cap at how many? | Low | Karasuda | **Decided: no limit** |
| 7 | Gemini model choice? | Low | Karasuda | **Decided: user selects**, Flash default |
| 8 | Prompt design for consistent JSON? | Medium | Karasuda | **Decided: structured output mode** |
| 9 | Folder creation — auto-create or suggest? | Low | Karasuda | **Decided: auto-create default**, user configurable |
| 10 | API key storage | Low | Karasuda | **Decided: encrypted local secret store**, redacted from settings |
| 11 | Playlist — AI each item individually? | Medium | Karasuda | **Decided: yes**, sequential with 100ms delay |
| 12 | `%(categories)s` availability on non-YouTube platforms? | Low | Karasuda | **Open** — test with real URLs |
| 13 | Batch file: support plain text (one URL per line) in addition to JSON? | Low | Karasuda | **Open** — JSON is more flexible, plain text is easier for scripts |

---

## Milestones

### M1: Foundation — Architecture + Module Split
**Version: 4.0.0-alpha.1**

- Create `modules/` directory structure.
- Extract: `utils.js`, `constants.js`, `settings.js`, `download.js`, `queue.js`.
- Reduce `script.js` to orchestration layer (<800 lines).
- Validate dynamic imports work in Eagle.
- All existing features pass manual testing.

### M2: AI Sorting MVP — Metadata-Only (Option A)
**Version: 4.0.0-alpha.2**

- New `modules/ai.js` with Gemini integration (structured output mode).
- Metadata extraction: title, URL, uploader, channel, channel_id, categories, tags, description, extractor.
- Gemini model version selector + connection status indicator + Test Connection.
- Dedicated AI settings tab (API key, model, enable/disable, auto-apply, hold gate, confidence threshold).
- Tag/folder suggestion display in download form.
- Accept/dismiss/edit suggestions.
- AI Hold Gate: stage completed downloads until AI responds (3s timeout).
- Folder create via `eagle.folder.create()` + move via `item.folders` + `item.save()`.
- Folder move undo (previousFolderId in history).
- AI Chat Box for folder sorting commands.
- Sequential AI call queue with 100ms delay.
- Graceful fallback on failure/timeout.

### M3: Dependency Management
**Version: 4.0.0-beta.1**

- yt-dlp version detection and auto-update check.
- One-click update with rollback support.
- Deno: no changes (keep bundled).
- Improved FFmpeg detection (system, Eagle plugin, standalone).

### M4: AI Pattern Learning + Folder Automation
**Version: 4.0.0-beta.2**

- `ai-patterns.json` for local pattern history (keyed by channel_id + extractor).
- Pattern matching before API call (skip network when confident — 3+ accepts for same channel).
- History injection into Gemini prompt for improved suggestions.
- Pattern eviction (1000 entries, FIFO by lastUsed) and validation (check folder IDs exist).
- Acceptance rate tracking (suggest disabling if <20%).
- Bulk undo for batch folder moves.

### M5: Playlist/Batch + Audio + Smart Format + Batch API + Remote Links + Dedup + Subtitles
**Version: 4.0.0-rc.1**

- Playlist preview modal with item selection.
- Grouped queue display for playlist batches.
- Audio metadata embedding (title, artist from channel, album art via thumbnail).
- Audio format/quality indicator on queue hover and history tab.
- **Batch File API:** `batch-queue.json` input, startup processing banner, sequential download + AI, summary report modal with per-item status/folder/tags/errors, retry + quality fallback, `batch-report.json` persistence.
- **Remote Links (Telegram + Discord):** Bot token setup for either/both, fetch-on-open, URL extraction, merge into batch queue, deduplication. Telegram: 24h catch-up. Discord: unlimited catch-up via channel history.
- Smart format selector: 15 Mbps default threshold, bitrate probe, quality downgrade prompt, batch modal (accept-all / keep-all / pick individually), adaptive auto-accept after 3 consecutive same choices.
- **Duplicate URL Detection:** URL index from history, normalized URL matching, inline prompt for successful dupes, silent pass-through for failed dupes, auto-skip in batch mode.
- **Subtitle Download:** Settings toggle, language config, embed option, graceful failure when subs unavailable.

### M6: UI Polish + Stats + Export + Release
**Version: 4.0.0**

- Keyboard shortcuts (Ctrl+V, Escape, Ctrl+Enter).
- Onboarding wizard (replaces legal wall + dependency check).
- ETA on hover for downloading items.
- Queue drag-to-reorder.
- AI onboarding flow (first-time API key setup, opt-in).
- Responsive UI audit: verify all window sizes, AI chat box hidden at compact with "expand for more" badge.
- **Download Statistics:** Stats panel with total/success rate/storage/top sources/AI accuracy. Time range filter. Computed from history.json.
- **Settings Export/Import:** Export settings + AI patterns (keys stripped). Import with merge + version check + rollback backup.
- Full manual test pass.
- `devTools: false`, version alignment, launch checklist.

---

## Feasibility Gates Checklist

- [x] Required dependencies are available and installable (Node.js built-ins, Gemini REST API)
- [x] Platform/runtime constraints are satisfied (Node.js 16, Chromium 107)
- [ ] Dynamic `import()` works in Eagle's Chromium 107 (test in M1)
- [x] Deno decision: keep bundled (decided)
- [ ] Gemini free tier latency meets 3s budget (test in M2)
- [ ] Gemini structured output with `response_schema` works on free tier (test in M2)
- [x] Data persistence and migration risks are acceptable (additive keys, new files)
- [x] Security/privacy risks have mitigations (opt-in AI, disclosed data sharing)
- [ ] yt-dlp metadata fields (`categories`, `tags`) available on major platforms (test)
- [ ] Manual test plan executed for each milestone
- [x] No legal blockers (Gemini ToS, GitHub API, existing yt-dlp disclaimer)
