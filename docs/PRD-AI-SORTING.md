# PRD: AI-Powered Sorting for Video Downloader

## Status
**Superseded** — Merged into [PRD-V4.md](PRD-V4.md) as of Iteration 5 (2026-02-09). This file is kept for reference only.

## Owner
Karasuda

## Date
2026-02-09

## Problem Statement

Downloaded videos land in Eagle with minimal metadata — just a title scraped from the source page and optionally a manual folder/tag selection. Users must manually organize every download: pick the right folder, add relevant tags, categorize content. This friction scales linearly with download volume.

The Falcon Ingest System was designed to solve this with a standalone Tauri + Python + React app, but maintaining a separate 3-stack application for what amounts to "suggest tags and folders before import" is over-engineered. The Video Downloader plugin already handles the full download-to-Eagle pipeline and has the integration points needed for AI-powered sorting.

## Goals

1. Auto-suggest Eagle folders and tags for each download based on video metadata (title, source, thumbnail).
2. Reduce manual organization effort by 80%+ for repeat workflows.
3. Integrate seamlessly into the existing download flow — no extra steps for users who don't want AI.
4. Eliminate the need for the standalone Falcon Ingest System.

## Non-Goals

- Full video content analysis (frame extraction, scene detection) — too slow for a download plugin.
- Training custom models — use Gemini API as-is.
- Replacing manual folder/tag selection — AI suggests, user confirms or overrides.
- Supporting AI providers other than Gemini (initially).
- Batch re-tagging of existing Eagle library items.
- Image/non-video file sorting (out of scope for this plugin).

## Target Users and Use Cases

**Primary:** Karasuda (power user, 1000+ downloads, organized Eagle library with deep folder structure).

**Use Cases:**
1. **Auto-tag by content:** Download a Blender tutorial → AI suggests tags: `blender`, `tutorial`, `3d`, `modeling`.
2. **Auto-folder by pattern:** Download from a YouTube channel you always put in "References/3D" → AI learns the pattern and pre-selects the folder.
3. **Source-aware sorting:** Twitter art → "Inspiration/Art", YouTube music → "Music/Videos", TikTok → "Social/Short-form".
4. **Hands-free mode:** Clipboard listener + auto-download + AI sorting = paste URL, walk away, find it organized later.

## Requirements

### Functional

1. **AI Suggestion Engine**
   - Send video metadata (title, URL, source domain, thumbnail URL) to Gemini API.
   - Receive suggested tags (3-8) and folder path.
   - Display suggestions in the download form before queue submission.
   - Allow user to accept, modify, or dismiss suggestions.

2. **Folder Matching**
   - Query Eagle's folder tree via `eagle.folder.getAll()`.
   - Fuzzy-match AI-suggested folder names against existing Eagle folders.
   - **If no good match exists:** Default action is to **create a new folder** with the AI-suggested name.
   - **Secondary option:** Show the best fuzzy-matched existing folder as a "Use existing" alternative the user can pick instead.
   - UI: Suggestion chip shows AI folder name + "Create" badge. Below it, a secondary chip shows closest existing folder + "Use existing" badge. User picks one.

3. **Learning from History**
   - Track which AI suggestions the user accepted vs. modified.
   - Store accepted patterns in a local mapping file (e.g., `ai-patterns.json`).
   - Use pattern history to improve future suggestions (prepend to prompt context).

4. **Settings Integration**
   - Add AI section to existing "Smart Features" settings tab.
   - Settings: enable/disable, API key input, auto-apply (skip confirmation), confidence threshold.
   - Persist via existing `settings.json` mechanism (`fs.writeFileSync`).

5. **Graceful Degradation**
   - AI features disabled by default (opt-in after API key setup).
   - If API call fails, times out, or returns low-confidence results: silently fall back to manual mode.
   - Never block or delay a download due to AI failure.
   - Show a subtle indicator when AI is active vs. unavailable.

### Non-Functional

1. **Latency:** AI suggestion must return within 3 seconds. If slower, skip and proceed with manual mode.
2. **Token cost:** Target <500 tokens per suggestion call (short prompt, structured output).
3. **Offline:** Plugin must function fully without AI. No degradation of existing features.
4. **Privacy:** Video URLs and titles are sent to Gemini API. No video file content is sent. User must explicitly opt in.
5. **Storage:** Pattern history file stays under 500KB (cap at 1000 entries, FIFO eviction).

## Dependency Lifecycle

| Dependency | Type | Required | Acquisition | Fallback |
|---|---|---|---|---|
| Gemini API | External service | No (opt-in) | User provides API key | Manual tagging |
| `eagle.folder.getAll()` | Eagle Plugin API | Yes (already used) | Built-in | N/A |
| Node.js `https` module | Built-in | Yes | Built-in | N/A |
| yt-dlp | External binary | Yes (existing) | Already bundled | Existing error flow |

- **Gemini API key:** User must obtain from Google AI Studio (free tier: 60 RPM, 1500 RPD for Gemini 2.0 Flash).
- **No new npm dependencies required.** API calls use Node.js built-in `https` module.
- **No new binaries.** Everything runs in the existing plugin process.

## Platform/Runtime Matrix

| Platform | Arch | Runtime | Supported | Notes |
|---|---|---|---|---|
| Windows | x64/arm64 | Node.js 16 (Eagle) | Yes | Primary target |
| macOS | x64/arm64 | Node.js 16 (Eagle) | Yes | manifest.json says `platform: "all"` |
| Linux | x64 | Node.js 16 (Eagle) | Untested | Eagle Linux support is limited |

- Chromium 107 renderer — no modern fetch API. Use Node.js `https` module for API calls.
- No `AbortController` — implement manual timeout with `setTimeout` + `req.destroy()`.

## Network & Security

- **Auth:** Gemini API key is stored in encrypted local `secrets.local.json`; `settings.json` stores only non-secret AI preferences.
- **Data sent:** Video title, URL, source domain, thumbnail URL. No video file bytes.
- **Data received:** JSON with suggested tags and folder name. No PII.
- **Privacy risk:** Low. Video URLs reveal browsing habits. User explicitly opts in.
- **Abuse risk:** API key leakage if local runtime files are shared. Mitigate: encrypted secret store, release/handoff exclusion, and never log API keys.
- **Network:** Outbound HTTPS to `generativelanguage.googleapis.com`. No inbound.

## Data Persistence & Migration

| Data | File | Format | Migration |
|---|---|---|---|
| AI settings | `settings.json` | JSON (merged with existing) | New keys added, old keys untouched |
| Pattern history | `ai-patterns.json` | JSON array | New file, no migration needed |
| API key | `secrets.local.json` | Encrypted local field | Key `geminiApiKey`; redacted from `settings.json` |

- **Backward compatibility:** Adding new keys to `settings.json` is non-breaking. Existing installs will get defaults on first read.
- **Corruption handling:** Same as existing — `try/catch` on `JSON.parse`, fall back to defaults.

## Rate Limits & External API

| Provider | Endpoint | Free Tier Limit | Expected Usage |
|---|---|---|---|
| Gemini 2.0 Flash | `generateContent` | 60 RPM / 1,500 RPD | 1-50 calls/day typical |

- **Backoff:** On 429 (rate limit), disable AI suggestions for 60 seconds with toast notification.
- **Timeout:** 3-second hard timeout per request. On timeout, skip silently.
- **Quota tracking:** Not needed — free tier is generous for this use case.
- **Fallback UX:** "AI unavailable" indicator in form, download proceeds normally.

## Approach Options

### Option A: Metadata-Only (Title + URL + Source)

**Summary:** Send video title, URL, source domain, and description to Gemini. Text metadata only — no thumbnail/vision analysis.

**Logic / Flow:**
1. User pastes URL → existing preview fetch runs.
2. After title is extracted, fire async AI call with `{ title, url, source, description }`.
3. Gemini returns `{ tags: [...], folder: "..." }`.
4. Populate tag input and folder selector with suggestions (user can edit).
5. If AI call is still pending when user clicks download, skip it.

**Dependencies:** Gemini API (text-only), `https` module.

**Pros:**
- Simplest implementation (~150 lines of JS).
- Fastest response (<1s typical for text-only Gemini calls).
- Lowest token cost (~200 tokens/call).
- No image processing.
- Metadata (title, description, URL) is more useful for sorting than thumbnails.

**Cons:**
- Title alone can be ambiguous ("Episode 5" tells you nothing). Mitigated by including description and URL.
- Relies on metadata quality (varies by platform).

**Failure Modes:**
- Clickbait titles → wrong tags. Mitigation: user confirmation step + description provides context.
- Non-English titles → potentially poor suggestions. Mitigation: Gemini handles multilingual well.

### Option B: Metadata + Pattern History (Recommended)

**Summary:** Option A plus local pattern matching from download history. Before calling Gemini, check if similar URLs/sources have been tagged before and use those patterns to either skip the API call entirely or boost Gemini's accuracy.

**Logic / Flow:**
1. User pastes URL → existing preview fetch runs.
2. Check `ai-patterns.json` for matching source domain or URL pattern.
3. If high-confidence local match exists (same channel/domain, user accepted 3+ times), apply directly without API call.
4. Otherwise, send to Gemini with pattern history as context in the prompt.
5. After user accepts/modifies suggestions, update pattern history.

**Dependencies:** Gemini API (text-only), `https` module, `ai-patterns.json` local file.

**Pros:**
- Best accuracy — combines AI + learned user preferences.
- Reduces API calls over time (local patterns skip the network).
- Adapts to user's specific folder structure and tagging style.
- Free after patterns are learned.

**Cons:**
- More complex (~300 lines of JS).
- Pattern file maintenance (eviction, corruption handling).
- Cold start — no patterns until user has done 10-20 downloads with AI.
- Prompt engineering needed to inject history context effectively.

**Failure Modes:**
- Stale patterns → user reorganized folders but patterns point to old ones. Mitigation: validate folder IDs still exist before applying.
- Pattern file corruption. Mitigation: same try/catch + rebuild as settings.json.
- Overfitting to one source → applies wrong tags when content changes. Mitigation: decay old patterns, require 3+ matches.

## Tradeoff Matrix

| Dimension | Option A: Metadata-Only | Option B: Metadata + Patterns |
|---|---|---|
| Accuracy | Medium | High (improves over time) |
| Complexity | ~150 LOC | ~300 LOC |
| API Cost | ~200 tok/call | Decreasing over time |
| Latency | <1s | 0s (cached) to 1s |
| Reliability | High | Medium (pattern decay) |
| Maintenance | Low | Medium (pattern file) |
| Time-to-ship | 1 session | 2-3 sessions |
| Cold start | N/A | 10-20 downloads |

### Decision Log

- **Final choice:** Option B, built incrementally (ship A first as MVP, add patterns in M4).
- **Rationale:** Option A is the MVP. Pattern learning is the real value — it adapts to the user's library.
- **Removed:** Thumbnail/vision analysis (Option B from original PRD). Metadata is more useful for sorting than thumbnails.
- **Staged delivery:** A → B matches the eagle-plugin-plan stage gates (core → functional → reliability → polish).

## Feasibility Analysis

### Technical
- **Gemini API from Node.js 16:** Fully supported. `https.request()` to REST endpoint, JSON in/out. No SDK needed.
- **Thumbnail base64:** `fs.readFileSync(thumbPath).toString('base64')` — trivial in Node.js.
- **Eagle folder matching:** `eagle.folder.getAll()` returns full tree. Fuzzy match by name is straightforward.
- **No new dependencies:** Everything uses built-in Node.js modules.
- **Verdict: Feasible.** No technical blockers.

### Data / Inputs
- Video title: Available from existing preview fetch (or yt-dlp `--print title`).
- Thumbnail: Already downloaded during preview.
- Eagle folders: Available via API.
- Pattern history: New file, simple JSON.
- **Verdict: All inputs available.** No new data sources needed.

### Legal / ToS / Compliance
- **Gemini API ToS:** Standard Google Cloud terms. Free tier allows commercial use.
- **User data:** Video URLs sent to Google. Must disclose in settings UI.
- **yt-dlp legal:** Existing concern (already handled by legal disclaimer modal). AI features don't change this.
- **Verdict: No new legal issues.** Disclosure in settings is sufficient.

### Operational / Maintenance
- **Gemini API changes:** Google may change pricing or deprecate endpoints. Mitigation: abstract API call behind single function, easy to swap.
- **Pattern file growth:** Capped at 1000 entries (~200KB). FIFO eviction.
- **Verdict: Low maintenance.** Single API integration point, no servers to run.

### Schedule
- **Option A (MVP):** 1 focused session.
- **Option B (Vision):** 1 additional session.
- **Option C (Patterns):** 1-2 additional sessions.
- **Total:** 3-4 sessions for full implementation.
- **Verdict: Fits within normal development cadence.**

## Limits and Constraints

| Constraint | Type | Impact |
|---|---|---|
| Node.js 16 runtime | Hard | No modern `fetch`, use `https` module |
| Chromium 107 renderer | Hard | No modern CSS/JS features in UI |
| Gemini free tier: 60 RPM | Soft | Unlikely to hit with normal usage |
| Gemini free tier: 1,500 RPD | Soft | Playlist batch could approach this |
| 3-second timeout for AI calls | Hard | Skip AI if too slow |
| settings.json for persistence | Hard | Must use `fs.writeFileSync`, not localStorage |
| Single plugin process | Hard | AI calls block the main thread. Use async patterns. |
| No npm dependencies | Soft | Prefer built-in modules to keep bundle clean |
| Thumbnail may not exist | Soft | Some sources don't provide thumbnails. Fall back to text-only. |

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Gemini API goes down | Low | Medium | Graceful fallback — plugin works normally without AI |
| Poor suggestion quality | Medium | Low | User confirmation step, pattern learning improves over time |
| API key leaked from local runtime files | Low | Medium | Encrypted `secrets.local.json`, release/handoff exclusion, no key logging |
| Playlist batch overwhelms rate limit | Low | Low | Queue AI calls, skip if rate limited |
| User ignores AI suggestions every time | Medium | Low | Track acceptance rate, suggest disabling if <20% |
| Gemini pricing changes | Low | Medium | Abstract API call, easy to swap providers |
| Thumbnail too large for API | Low | Low | Resize to 256px before encoding |

## Testing & Diagnostics

- **Manual checks:**
  - Paste URL → verify AI suggestions appear within 3s.
  - Disable API key → verify plugin works normally.
  - Set invalid API key → verify error handling and fallback.
  - Download with AI suggestions → verify tags and folder applied to Eagle item.
  - Rapid-fire 10 downloads → verify no rate limit crash.
  - Offline → verify no errors, AI silently disabled.

- **Diagnostic logging:**
  - Log AI call duration, token count, and suggestion confidence to console.
  - Log pattern match hits vs. API calls ratio.
  - Existing `eagle.log` integration for errors.

## Metrics / Success Criteria

1. **AI suggestion acceptance rate > 60%** — if users accept more than they reject, the feature is useful.
2. **Zero download failures caused by AI** — AI must never break the core download flow.
3. **API call latency p95 < 3s** — within timeout budget.
4. **Pattern cache hit rate > 30% after 50 downloads** — local learning is working.

## Open Questions

1. **Gemini model choice:** Gemini 2.0 Flash (fast, cheap) vs. Gemini 2.5 Pro (smarter, slower, more expensive)? Recommend Flash for latency.
2. **Prompt design:** How to structure the prompt to get consistent JSON output? Need to test with real video titles.
3. **Folder creation:** If AI suggests a folder that doesn't exist, should the plugin create it automatically or just suggest the closest match?
4. **Playlist handling:** Should AI tag each video in a playlist individually, or apply the same tags to all? Individual is better but costs more API calls.
5. **API key storage:** Decided: encrypted local `secrets.local.json`, redacted from `settings.json`, excluded from release/handoff.

## Milestones

### M1: MVP — Metadata-Only Suggestions (Option A)
- Gemini API integration (text-only: title + URL + source + description)
- Dedicated AI settings tab (API key, enable/disable, auto-apply, confidence threshold)
- Tag/folder suggestion display in download form
- Accept/dismiss/edit UX
- Folder create via `eagle.folder.create()` + move via `item.folders` + `item.save()`
- Graceful fallback on failure

### M2: Pattern Learning (Option B)
- `ai-patterns.json` persistence
- Pattern matching before API call (skip network when confident)
- History injection into Gemini prompt
- Pattern eviction and validation
- Acceptance rate tracking
- AI auto-folder: create + move based on learned patterns

### M3: Polish
- Confidence indicator in UI
- Pattern management in AI settings tab (clear, export)
- Onboarding for AI features (first-time API key setup, opt-in)
- Responsive: AI suggestions hidden at compact window sizes with "expand" notification

## Feasibility Gates Checklist

- [x] Required dependencies are available and installable (Node.js `https` built-in)
- [x] Platform/runtime constraints are satisfied (Node.js 16, Chromium 107)
- [ ] External APIs meet quota/latency needs (need to test Gemini free tier latency)
- [x] Data persistence and migration risks are acceptable (additive keys to settings.json)
- [x] Security/privacy risks have mitigations (opt-in, disclosure)
- [ ] Manual test plan is defined for high-risk flows (defined above, not yet executed)
