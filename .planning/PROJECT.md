# Video Downloader — Stabilization Pass

## What This Is

An Eagle plugin that downloads videos from YouTube, Twitter/X, Instagram, and 1000+ other sites via yt-dlp, importing them directly into the user's Eagle library. Currently at v3.0.0 with a full feature set that's become unreliable — downloads fail mid-way, titles resolve to video IDs instead of actual names, and cancelled downloads leave orphaned queue entries.

## Core Value

Downloads must complete reliably and import into Eagle with correct metadata. If nothing else works, the basic flow of "paste URL, get video in Eagle with proper title" must be rock solid.

## Requirements

### Validated

- Downloads video from URL via yt-dlp — existing
- Imports downloaded video into Eagle library — existing
- Queue-based download system with concurrent job limiting — existing
- Format/quality selection (video formats, audio-only mp3) — existing
- Clipboard listener for auto-detecting video URLs — existing
- Download history with retry capability — existing
- Duplicate detection against Eagle library — existing
- Playlist detection and batch download — existing
- Cookie authentication for restricted content — existing
- Theme system matching Eagle's appearance — existing
- Settings persistence via JSON files — existing
- Dependency management (yt-dlp, FFmpeg, Deno) — existing
- Error classification with user-friendly messages — existing

### Active

- [ ] Downloads complete reliably without failing mid-way
- [ ] Video titles resolve to actual names, not YouTube video IDs
- [ ] Cancelled downloads can be removed from the queue
- [ ] Download speed restored (regression from previous versions)
- [ ] Silent error suppression replaced with proper logging
- [ ] Process management standardized (no zombie yt-dlp processes)
- [ ] Temp file cleanup works reliably
- [ ] Pending preview map doesn't leak memory
- [ ] Queue UI updates efficiently (not full rebuild every change)
- [ ] Small QoL improvements for daily use

### Out of Scope

- Major UI redesign — this is a stability pass, not a visual refresh
- New download sources or protocols — yt-dlp handles this
- Selective playlist item picking — defer to future milestone
- Bandwidth limiting — nice to have but not core stability
- Module refactoring of script.js — too large for this pass, address incrementally
- Auto-retry with backoff — defer to future milestone

## Context

The plugin is a ~5,100 line monolithic `script.js` with 27+ silent catch blocks, dual download paths, and no test coverage. The codebase map (`.planning/codebase/`) documents the full architecture, concerns, and known bugs.

Key issues from codebase analysis:
- `pendingPreviews` Map never cleans up entries (memory leak)
- Process timeout doesn't clean up `activeProcesses` references
- Windows process killing inconsistent (`.kill()` vs `taskkill`)
- `history.json` / `queue.json` parsing fails silently on corruption
- Progress percentage jumps backward during video+audio merge downloads
- Queue UI rebuilds entire DOM on every update

User downloads from YouTube, Twitter/X, Instagram, and various other sites daily. Reliability is more important than features.

## Constraints

- **Runtime**: Node.js 16 / Chromium 107 — no newer APIs
- **Architecture**: Plain HTML/CSS/JS, no bundlers — Eagle plugin requirement
- **Persistence**: `fs.writeFileSync` to JSON files — localStorage is volatile
- **Binary**: yt-dlp bundled as exe — must handle version discovery and updates
- **Scope**: Fix + small QoL only — no major refactors or new features

## Key Decisions

| Decision | Rationale | Outcome |
|----------|-----------|---------|
| Stability over features | User reports core download flow is broken | — Pending |
| Incremental fixes over refactor | 5K line monolith too risky to restructure mid-fix | — Pending |
| Fix silent catches selectively | Only fix catches in download/title/queue paths first | — Pending |

---
*Last updated: 2026-02-20 after initialization*
