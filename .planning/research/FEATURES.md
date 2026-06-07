# Feature Research

**Domain:** yt-dlp-based video downloader plugin (Eagle DAM integration)
**Researched:** 2026-02-20
**Confidence:** HIGH (code audit) / MEDIUM (competitor patterns) / HIGH (yt-dlp flags)

---

## Context

This is a **stabilization milestone**, not a new feature milestone. The plugin already has a
substantial feature set. The question is: what does a *reliable* downloader look like vs what
this plugin currently delivers — and where are the gaps?

Known issues going into this milestone:
- Downloads fail mid-way (title resolves to video ID, then breaks)
- Cancelled downloads cannot be removed from queue (stuck as "cancelled" with no remove button)
- Download speed regressed (likely yt-dlp throttling not handled)
- Mid-download failures leave orphaned temp files

---

## Feature Landscape

### Table Stakes (Users Expect These)

Features users assume exist. Missing these = product feels incomplete or broken.

| Feature | Why Expected | Complexity | Current State | Notes |
|---------|--------------|------------|---------------|-------|
| **Correct video title on file** | Every downloader resolves titles. A video ID filename is a bug, not a fallback. | LOW | BROKEN — `--print %(title)s` on a separate pre-flight call fails intermittently; fallback to `YouTube_<ID>` is too aggressive | Fix: pass `--output %(title)s.%(ext)s` directly to the download invocation rather than a separate metadata-only call. yt-dlp resolves title during download itself. |
| **Remove any queue item at any time** | Users expect an X button in all states. "Cancelled" items with no remove action is a trap. | LOW | BROKEN — `removeFromQueue` exists but the UI only shows it for `completed` status; `cancelled`/`error` show Retry only | Fix: show both Retry AND Remove for error/cancelled states |
| **Cancel cleans up immediately** | Cancel should kill the process, remove temp files, and let user delete the item | LOW | PARTIAL — cancel kills process and cleans temp files, but item stays as "cancelled" with no delete affordance | Depends on the remove-in-all-states fix above |
| **Accurate download progress** | Progress bar should move; stalling at 0% or jumping is alarming | MEDIUM | PARTIAL — progress parsing works but speed/ETA display absent; yt-dlp HLS ETA jumps (known yt-dlp regression) | Show smoothed speed + ETA. Cap display updates to 2/sec |
| **Downloads complete reliably** | Single video download should succeed without user intervention on good network | MEDIUM | BROKEN for YouTube — throttling + occasional 403 mid-download; no retries configured | Pass `--retries 10 --fragment-retries 10 --retry-sleep 5` and `--throttled-rate 100K` to yt-dlp |
| **Error message tells user what happened** | "Download failed" is not enough. Users need: what failed, and what to try | LOW | PARTIAL — `fixSuggestion` system exists in history; queue UI shows error text but truncated | Existing `analyzeError()` logic is good; surface it in queue item tooltip/expand |
| **Temp file cleanup on failure** | Failed downloads should not leave multi-GB partial files in %TEMP% | LOW | PARTIAL — `cleanupTempFiles()` called on cancel; not verified called on all error paths | Audit: ensure cleanup runs in the catch block of `processNextDownload` for all failure modes |
| **Queue persists across restarts** | In-progress items survive plugin close/reopen | LOW | EXISTS — `persistQueue: true` and `saveQueue()` in place; items reset to `pending` on load | Works. Verify recovery behavior is correct (no duplicate queue entries on reload) |
| **No download speed regression from defaults** | Out-of-box speed should be as fast as running yt-dlp manually | MEDIUM | BROKEN — no `--throttled-rate` set, no `--concurrent-fragments`, yt-dlp defaults to 1 fragment at a time | Add `--throttled-rate 100K` and `--concurrent-fragments 4` for DASH/HLS content |

---

### Differentiators (Competitive Advantage)

Features this plugin has or could have that generic tools don't.

| Feature | Value Proposition | Complexity | Current State | Notes |
|---------|-------------------|------------|---------------|-------|
| **Eagle library integration** | Files land directly in Eagle with folder, tags, metadata — zero manual import | HIGH | EXISTS and working | Core differentiator. Don't break it. |
| **Duplicate detection** | Warns before re-downloading content already in the Eagle library | MEDIUM | EXISTS — `duplicateDetection` setting + history URL check | Works. Keep as-is. |
| **Thumbnail preview before download** | See the video before committing to the download | MEDIUM | EXISTS — fetches via yt-dlp `--write-thumbnail --skip-download` | Works when title fetch works. Fix title fetch = fix preview. |
| **Auto-tag by source** | Applies YouTube / Vimeo / TikTok tags automatically from URL domain | LOW | EXISTS — `SOURCE_TAGS` map | Works. Minor QoL: include source tag in history view. |
| **Clipboard listener + auto-download** | Zero-friction: copy a URL anywhere, it downloads immediately | MEDIUM | EXISTS | Works. Keep as-is. |
| **Smoothed speed + ETA display** | Shows "1.2 MB/s · 0:45 remaining" instead of raw % | LOW | MISSING | Parse ETA from yt-dlp output line: `at X.XXMiB/s ETA HH:MM`. Apply EMA smoothing (alpha=0.3) to speed. Display in queue item status text. |
| **Inline error expand** | Click a failed item to see full error + fix suggestion inline | LOW | MISSING — fix suggestion exists in history but not in queue UI | Small QoL win. Show `fixSuggestion` in queue item on error. |
| **Retry with backoff** | Failed items auto-retry once after 5 seconds before going to error state | MEDIUM | MISSING — manual retry only | Would reduce "it just failed" frustration for transient errors |

---

### Anti-Features (Deliberately NOT Building)

Features that seem useful but create problems in this context.

| Anti-Feature | Why Requested | Why Problematic | What to Do Instead |
|--------------|---------------|-----------------|---------------------|
| **Resume interrupted downloads** | "Downloads fail mid-way — I want resume" | yt-dlp doesn't expose resumable state in a way the plugin can reliably track across restarts; temp file location is timestamped and changes; implementing resume correctly is a multi-week project | Fix the root cause: make downloads not fail mid-way via retries + throttled-rate |
| **Download speed limiter UI** | Power users want to cap bandwidth | Complexity: adds a setting, a UX element, requires passing `--rate-limit`; not a stability feature | Out of scope for stabilization; add to `v2+` backlog |
| **Format picker beyond MP4/MP3** | Some users want MKV, WebM, FLAC | Format complexity creates error surface; yt-dlp merge behavior differs by format; not a stability fix | Keep MP4/MP3 only. "Best available" quality picker already handles codec selection implicitly. |
| **Browser extension / clipboard-native integration** | "Make it detect URLs automatically without focusing Eagle" | Eagle plugin renderer can't register global keyboard hooks or a native browser extension; out of scope for Electron/Eagle runtime | Clipboard polling every 1s (already implemented) is the correct approach |
| **Playlist management UI** | "Let me pick which playlist items to download" | Requires fetching full playlist metadata before download — slow, complex, and another yt-dlp call; existing "First Only / Download All" modal is sufficient | Keep existing modal. Don't build a full playlist browser. |
| **Cloud/remote download** | "Queue downloads on a server" | Completely outside Eagle plugin runtime model; no backend, no persistence layer beyond local JSON | Not applicable. This is a local tool by design. |
| **Auto-update yt-dlp on launch** | "Always use latest yt-dlp" | Silent background network calls on startup degrade startup time; yt-dlp updates can break compatibility (see throttling regressions); "Check for Updates" button is the right UX | Keep manual update button in Settings. Do not auto-update. |

---

## Feature Dependencies

```
[Title Resolution Fix]
    └──enables──> [Thumbnail Preview Reliability]
                      └──enables──> [Duplicate Detection Accuracy]

[yt-dlp Retry Flags]
    └──fixes──> [Mid-download Failure]
                    └──enables──> [Speed Regression Fix]

[Remove in All States]
    └──completes──> [Cancel Cleans Up Immediately]

[Smoothed Speed Display]
    ──requires──> [ETA parsing from yt-dlp stdout]
    ──enhances──> [Progress Accuracy]

[Temp File Cleanup Audit]
    ──independent of──> all UI fixes
    ──must precede──> any retry logic (or retries accumulate temp files)
```

### Dependency Notes

- **Title resolution must be fixed first:** The current two-step approach (separate `--print %(title)s` call, then download) is the root cause of both the title-as-video-ID bug and preview failures. Switching to single-invocation title resolution (let yt-dlp name the file itself via `-o`) unblocks thumbnail and duplicate detection reliability.
- **Temp cleanup must be audited before retry logic:** If auto-retry is added without ensuring cleanup, each failed attempt accumulates temp files. Cleanup first.
- **Remove-in-all-states is independent:** Can be fixed in isolation. Simple UI change, no logic dependency.
- **Speed display is independent:** Additive QoL, no dependencies. Low risk, implement after core fixes.

---

## MVP Definition (Stabilization Milestone)

This is not a new-product MVP — it's a stabilization pass. "MVP" here means: minimum changes to
go from "broken" to "reliable."

### Fix First (Blocking — users actively experiencing these)

- [ ] **Title resolves correctly** — video ID filenames in Eagle library are the most visible failure; switch from two-step title pre-fetch to single yt-dlp invocation that handles naming internally, or pass `--print after_move:%(title)s` to capture the actual title post-download
- [ ] **Cancelled/error items can be removed** — show Remove button alongside Retry for `error` and `cancelled` states; one-line UI change
- [ ] **Downloads succeed on retry-able failures** — pass `--retries 10 --fragment-retries 10 --retry-sleep exp=1:5` and `--throttled-rate 100K` to every yt-dlp invocation
- [ ] **Temp file cleanup on all error paths** — audit catch block in `processNextDownload`; ensure `cleanupTempFiles(item.tempFiles)` is called before status is set to `error`

### Add After Core Fixes (QoL — low risk, high value)

- [ ] **Speed + ETA display** — parse `at X.XXMiB/s ETA HH:MM` from yt-dlp stdout; display in queue item with EMA smoothing; trigger for adding: core fixes complete
- [ ] **Fix suggestion in queue** — show `fixSuggestion` text on failed queue items (currently only appears in history); trigger: core fixes complete

### Defer (Out of Scope for Stabilization)

- [ ] **Auto-retry with backoff** — useful but adds complexity; manual Retry button is sufficient once remove works
- [ ] **Playlist selection UI** — v2 feature
- [ ] **Download speed limiter** — v2 feature
- [ ] **Resume interrupted downloads** — requires fundamental architecture change; not worth it

---

## Feature Prioritization Matrix

| Feature | User Value | Implementation Cost | Priority |
|---------|------------|---------------------|----------|
| Title resolves correctly | HIGH | LOW-MEDIUM | P1 |
| Remove cancelled/error items | HIGH | LOW | P1 |
| Retry flags for mid-download failures | HIGH | LOW | P1 |
| Speed regression fix (throttled-rate) | HIGH | LOW | P1 |
| Temp file cleanup audit | MEDIUM | LOW | P1 |
| Speed + ETA display | MEDIUM | LOW | P2 |
| Fix suggestion in queue UI | MEDIUM | LOW | P2 |
| Auto-retry with backoff | MEDIUM | MEDIUM | P3 |
| Playlist selection UI | LOW (for stabilization) | HIGH | Defer |
| Download speed limiter | LOW (for stabilization) | MEDIUM | Defer |

**Priority key:**
- P1: Must fix for stable release
- P2: Should add, low risk
- P3: Nice to have, future consideration

---

## Competitor Feature Analysis

| Feature | 4K Video Downloader | YTDLnis (Android) | Our Plugin |
|---------|---------------------|-------------------|------------|
| Correct title always | Yes | Yes | Broken intermittently |
| Remove any queue item | Yes | Yes | Only completed items |
| Speed + ETA display | Yes | Yes | Progress % only |
| Retry on failure | Automatic | Automatic | Manual only |
| Eagle integration | No | No | Core differentiator |
| Duplicate detection | No | No | Differentiator |
| Clipboard auto-detect | Paid feature | Yes | Differentiator |

Source: [4K Video Downloader Plus Review](https://www.videoproc.com/download-record-video/4k-video-downloader-plus-review.htm) |
[YTDLnis Download Settings](https://ytdlnis.org/docs/guides/settings/downloads)

---

## Sources

- yt-dlp manual (retry, fragment-retry, throttled-rate, concurrent-fragments options): [Arch man page](https://man.archlinux.org/man/extra/yt-dlp/yt-dlp.1.en)
- YouTube title extraction empty/generic issue: [yt-dlp #13604](https://github.com/yt-dlp/yt-dlp/issues/13604)
- YouTube throttling at 1MB/s: [yt-dlp #985](https://github.com/yt-dlp/yt-dlp/issues/985)
- Download speed/ETA jumping (HLS regression): [yt-dlp #7195](https://github.com/yt-dlp/yt-dlp/issues/7195)
- Fragment retry reliability: [yt-dlp #15175](https://github.com/yt-dlp/yt-dlp/issues/15175)
- EMA smoothing for speed display: [tqdm EMA issue #609](https://github.com/tqdm/tqdm/issues/609)
- Download manager UX patterns (cancel, ETA): [UX of Waiting — Medium](https://medium.com/design-bootcamp/the-ux-of-waiting-247c1d19c11d)
- Code audit of current plugin: direct review of `script.js`, `queue.json`, `history.json`

---

*Feature research for: Eagle Video Downloader plugin — Stabilization milestone*
*Researched: 2026-02-20*
