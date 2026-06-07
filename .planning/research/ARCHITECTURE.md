# Architecture Research

**Domain:** Download queue management with child process lifecycle (yt-dlp, Node.js 16, monolithic plugin)
**Researched:** 2026-02-20
**Confidence:** HIGH — patterns derived from direct code audit + verified against Node.js official docs

---

## Standard Architecture

### System Overview (Current State)

```
┌─────────────────────────────────────────────────────────────────────┐
│                         Eagle Plugin Window                          │
│                       (Chromium renderer process)                    │
├─────────────────────────────────────────────────────────────────────┤
│                          script.js (5,139 lines)                     │
│                                                                      │
│  ┌────────────┐  ┌────────────┐  ┌────────────┐  ┌──────────────┐  │
│  │   UI /     │  │  Download  │  │  Preview   │  │  Settings /  │  │
│  │  Events    │  │  Queue     │  │  Fetcher   │  │  History     │  │
│  └─────┬──────┘  └─────┬──────┘  └─────┬──────┘  └──────┬───────┘  │
│        │               │               │                │           │
│        └───────────────┴───────────────┴────────────────┘           │
│                              ↓                                       │
│                     Global Mutable State                             │
│         (downloadQueue[], activeDownloads, activeProcesses Map)      │
│                              ↓                                       │
│  ┌──────────────────────────────────────────────────────────────┐   │
│  │               Child Process Layer (yt-dlp.exe)               │   │
│  │     spawn() → activeProcesses.set(id, proc) → proc.kill()    │   │
│  └──────────────────────────────────────────────────────────────┘   │
├─────────────────────────────────────────────────────────────────────┤
│                         Persistence Layer                            │
│         settings.json  |  queue.json  |  history.json               │
└─────────────────────────────────────────────────────────────────────┘
```

### Current Architecture Problems

The code has the correct conceptual structure but three implementation defects cause the reported reliability issues:

1. **`activeDownloads` is a counter, not a derived value** — can drift from reality on any unhandled code path
2. **Process kill is inconsistent** — timeout handler uses `proc.kill()` (wrong on Windows), cancel uses `taskkill` (correct)
3. **Silent catch blocks** — 27+ locations swallow errors, making state corruption invisible

---

## Recommended Architecture (Incremental Fixes, No Rewrite)

The goal is targeted repairs that improve reliability without restructuring the 5,139-line file.

### Component Responsibilities (Clarified)

| Component | Responsibility | Boundary |
|-----------|---------------|----------|
| `downloadQueue[]` | Single source of truth for all item state | Never mutate except through transition functions |
| `activeProcesses` Map | `id → ChildProcess` reference | Cleared on close/error/cancel without exception |
| `activeDownloads` (deprecated) | Currently a counter that drifts | Replace with derived computation |
| `processNextDownload()` | Scheduler: reads queue state, starts next eligible item | Does not set status directly; calls transition helpers |
| `downloadWithYtDlp()` | Manages one yt-dlp process lifecycle | Responsible for proc cleanup, timeout, and rejection |
| `cancelDownload()` | Transitions item to cancelled, kills process | Must use the standardized kill helper |

---

## Architectural Patterns

### Pattern 1: Derive Active Count From State (Replace Counter)

**What:** Replace the `activeDownloads` integer counter with a function that counts items with `status === 'downloading'`.

**When to use:** Whenever the mutable counter can drift from reality — which is whenever any code path exits without decrementing. This is the current situation.

**Confidence:** HIGH — verified pattern against Node.js race condition documentation and queue manager implementations.

**Trade-offs:** Micro-perf cost (scan array vs integer read) is irrelevant at ≤100 queue items.

**Example:**
```javascript
// REMOVE: let activeDownloads = 0;

// ADD: derived getter — always accurate, zero drift
function getActiveCount() {
  return downloadQueue.filter(i => i.status === 'downloading').length;
}

// BEFORE (drifts on any unhandled throw):
if (activeDownloads >= maxConcurrent) return;
activeDownloads++;
// ... download ...
activeDownloads--;

// AFTER (always accurate):
if (getActiveCount() >= maxConcurrent) return;
// ... download ...
// no decrement needed — status change is the source of truth
```

**Fix order dependency:** This is the foundation fix. Fix this before anything else, because every other fix will call `getActiveCount()`.

---

### Pattern 2: Explicit State Transition Functions

**What:** Replace direct `item.status = 'X'` assignments scattered through the code with named transition functions that enforce valid state sequences and trigger side effects consistently.

**When to use:** Any place where `item.status` is mutated directly. There are at least 12 such sites in the current code.

**Confidence:** HIGH — standard FSM discipline, well documented in JSM and XState literature. Applying it without a library is correct for this constraint (no bundler, no npm install).

**Valid state transitions:**
```
pending → downloading   (processNextDownload starts item)
pending → cancelled     (user cancels before start)
downloading → completed (downloadVideo resolves)
downloading → error     (downloadVideo rejects with non-cancel error)
downloading → cancelled (cancelDownload called while active)
error → pending         (retryDownload)
cancelled → pending     (retryDownload)
```

**Example:**
```javascript
const VALID_TRANSITIONS = {
  pending:     ['downloading', 'cancelled'],
  downloading: ['completed', 'error', 'cancelled'],
  error:       ['pending'],
  cancelled:   ['pending'],
  completed:   []
};

function transitionItem(item, newStatus, extraProps = {}) {
  const valid = VALID_TRANSITIONS[item.status] || [];
  if (!valid.includes(newStatus)) {
    eagle.log.warn(`Invalid transition: ${item.status} → ${newStatus} for ${item.id}`);
    return false;
  }
  item.status = newStatus;
  Object.assign(item, extraProps);
  updateQueueUI();
  saveQueue();
  return true;
}

// Usage replaces every raw assignment:
transitionItem(nextItem, 'downloading', { progress: 0 });
transitionItem(nextItem, 'completed', { progress: 100 });
transitionItem(nextItem, 'error', { error: getDetailedErrorMessage(err) });
```

**Fix order dependency:** Implement after derived count. Transition functions call `updateQueueUI()` + `saveQueue()`, ensuring UI is never out of sync.

---

### Pattern 3: Standardized Process Kill Helper (Windows-Correct)

**What:** Extract a single `killProcess(proc)` function used everywhere a yt-dlp process needs termination. The current code has three different kill implementations across lines 394-397, 910, and 2927-2931, with inconsistent Windows handling.

**When to use:** Every call to `proc.kill()`, `exec('taskkill ...')`, or `execSync('taskkill ...')`.

**Confidence:** HIGH — verified against Node.js official child_process documentation (Feb 2026). Key facts:
- `proc.kill('SIGTERM')` on Windows does NOT gracefully terminate yt-dlp — yt-dlp is a Python binary that does not handle SIGTERM the same way as native processes
- `taskkill /pid PID /T /F` kills the process tree (including ffmpeg children) — `/T` is essential
- `execSync` with `taskkill` can itself hang if taskkill is slow — use `exec` with a 3000ms timeout

**Trade-offs:** `exec` is async but for process killing this is acceptable; the process death is what matters, not blocking on confirmation.

**Example:**
```javascript
function killProcess(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      // /T kills entire process tree (yt-dlp spawns ffmpeg as child)
      // /F forces immediate termination — no graceful shutdown
      // Use exec (async) to avoid blocking if taskkill is slow
      exec(`taskkill /pid ${proc.pid} /T /F`, { timeout: 3000 }, (err) => {
        if (err) eagle.log.warn('taskkill failed (process may already be dead):', err.message);
      });
    } else {
      proc.kill('SIGKILL'); // SIGKILL on Unix for immediate termination
    }
  } catch (e) {
    eagle.log.warn('killProcess error:', e.message);
  }
}
```

**Fix order dependency:** Independent — can be applied immediately to all three kill sites.

---

### Pattern 4: Process Cleanup Guarantee (Closed-Loop Tracking)

**What:** Guarantee that `activeProcesses.delete(id)` is always called, even when a process is killed externally or the timeout fires before `close` event.

**When to use:** In the inactivity timeout handler at line 3261–3271 and the preview timeout at line 909–911. Currently both kill the process but rely on the `close` event handler to clean up the Map — which may not fire immediately or at all if the kill fails.

**Confidence:** HIGH — based on direct code audit and Node.js documentation behavior. On Windows, `proc.kill()` returns before the OS has actually terminated the process.

**Example:**
```javascript
// In downloadWithYtDlp inactivity timeout handler:
inactivityTimeout = setTimeout(() => {
  const proc = activeProcesses.get(queueItem.id);
  if (proc) {
    killProcess(proc);
    // Don't wait for 'close' event — delete immediately
    // The 'close' handler's delete is a no-op if already deleted
    activeProcesses.delete(queueItem.id);
  }
  reject(new Error('Download stalled - no progress for 5 minutes'));
}, DOWNLOAD_INACTIVITY_TIMEOUT);

// In 'close' handler — safe to call delete again (Map.delete on missing key is a no-op):
ytdlp.on('close', async (code) => {
  if (inactivityTimeout) clearTimeout(inactivityTimeout);
  activeProcesses.delete(queueItem.id); // idempotent
  // ... rest of handler
});
```

**Fix order dependency:** Implement after the kill helper (Pattern 3). Uses `killProcess()`.

---

### Pattern 5: Structured Error Propagation (Replace Silent Catches)

**What:** Replace empty `catch(e) {}` blocks with minimal logging. Not all catches need to be loud — but they all need to emit a trace, or the failure is completely invisible during debugging.

**When to use:** All 27+ `catch(e) {}` sites in the codebase.

**Confidence:** HIGH — basic logging discipline. The Eagle plugin runtime provides `eagle.log.warn()` at no additional cost.

**Severity classification:**

| Site type | Recommended action |
|-----------|-------------------|
| Process kill failure | `eagle.log.warn('kill failed:', e.message)` |
| Temp file cleanup failure | `eagle.log.warn('cleanup failed for', f, ':', e.message)` |
| Eagle API call (non-critical) | `eagle.log.warn('Eagle API failed:', e.message)` |
| JSON parse in load functions | `eagle.log.error('Parse failed:', e.message)` + reset to safe default |
| UI update failure | `eagle.log.warn('UI update error:', e.message)` |

**Example — before:**
```javascript
try {
  exec(`taskkill /pid ${proc.pid} /T /F`);
} catch (e) {}
```

**Example — after:**
```javascript
try {
  exec(`taskkill /pid ${proc.pid} /T /F`, { timeout: 3000 }, (err) => {
    if (err) eagle.log.warn('taskkill /T /F failed:', err.message);
  });
} catch (e) {
  eagle.log.warn('taskkill exec failed:', e.message);
}
```

**Fix order dependency:** Independent. Can batch all 27 sites in a single pass. Recommend doing this last so that the prior fixes surface their own errors clearly.

---

### Pattern 6: Cancelled Item Deletion Guard

**What:** The "cancelled items can't be deleted from Eagle" issue. When an item is cancelled mid-download, the file may already be in Eagle's temp import pipeline. The fix requires checking whether `addToEagle()` was called before the cancel point, and only allowing removal from queue after confirming no pending Eagle import.

**When to use:** `removeFromQueue()` and the post-cancel cleanup.

**Confidence:** MEDIUM — based on code audit of cancel flow at lines 2922–2945. The `cancelled` check at line 3633 (`if (queueItem.status === 'cancelled')`) correctly short-circuits the Eagle import. But `removeFromQueue()` does not check whether a process is still running (status could be `cancelled` while the process is closing asynchronously).

**Example:**
```javascript
function removeFromQueue(itemId) {
  const item = downloadQueue.find(i => i.id === parseFloat(itemId));
  if (!item) return;

  // Block removal if process is still alive (cancel was sent but not confirmed dead)
  if (activeProcesses.has(item.id)) {
    eagle.log.warn('Removal blocked: process still terminating for', item.id);
    // Try to kill again and defer removal
    const proc = activeProcesses.get(item.id);
    killProcess(proc);
    // Re-attempt removal after brief delay
    setTimeout(() => removeFromQueue(itemId), 500);
    return;
  }

  downloadQueue = downloadQueue.filter(i => i.id !== parseFloat(itemId));
  saveQueue();
  updateQueueUI();
}
```

**Fix order dependency:** Requires kill helper (Pattern 3) and derived count (Pattern 1).

---

## Data Flow

### Download Lifecycle (Target State After Fixes)

```
User submits URL
    ↓
addToQueue() → item{status: 'pending'}
    ↓
processNextDownload()
    getActiveCount() < maxConcurrent? → YES
    ↓
transitionItem(item, 'downloading')    ← single status mutation point
    ↓
downloadWithYtDlp(item)
    spawn(ytDlpPath, args)
    activeProcesses.set(item.id, proc)
    resetInactivityTimeout()
    ↓ (process output events)
updateProgressOnly(item.id, percent)   ← UI-only update, no status change
    ↓ (close event)
    code === 0?
    YES → addToEagle()
          transitionItem(item, 'completed')
    NO  → transitionItem(item, 'error', { error: analyzeError(err).message })
    ↓ (finally block)
cleanupTempFiles(item.tempFiles)
activeProcesses.delete(item.id)        ← guaranteed via finally
    ↓
setTimeout(processNextDownload, 300)
```

### Cancel Flow (Target State)

```
cancelDownload(itemId)
    ↓
item found in queue?
    status === 'downloading'?
        proc = activeProcesses.get(item.id)
        killProcess(proc)                ← standardized helper
        activeProcesses.delete(item.id) ← immediate, don't wait for close
        transitionItem(item, 'cancelled', { error: 'Cancelled' })
        getActiveCount() recalculated   ← derived, no decrement needed
        setTimeout(processNextDownload, 100)
    status === 'pending'?
        transitionItem(item, 'cancelled', { error: 'Cancelled' })
```

### Error Propagation (Target State)

```
Any async operation throws
    ↓
Classified catch block (not silent)
    ↓
eagle.log.warn/error with context      ← minimum viable logging
    ↓ (if inside downloadWithYtDlp)
reject(new Error(classifiedMessage))
    ↓
processNextDownload() catch block
    err.message !== 'cancelled'?
        transitionItem(item, 'error', { error: analyzeError(err).message })
        addToHistory(item, true, item.error)
```

---

## Anti-Patterns

### Anti-Pattern 1: Mutable Counter for Active Downloads

**What people do:** `activeDownloads++` before async work, `activeDownloads--` in the finally block.

**Why it's wrong:** If any code path exits without reaching the finally (e.g., early return in an unexpected branch, uncaught synchronous throw), the counter permanently drifts. Every subsequent `processNextDownload()` call uses a wrong concurrency limit.

**Do this instead:** `getActiveCount()` — derive from the authoritative state array.

---

### Anti-Pattern 2: Multiple Kill Implementations

**What people do:** `proc.kill()` in timeout handlers, `execSync('taskkill...')` in cancel, `exec('taskkill...')` in exit handler — three different approaches.

**Why it's wrong:** `proc.kill()` on Windows sends SIGTERM which does not force-kill Python/yt-dlp processes. `execSync('taskkill')` blocks the event loop and can hang. `/T /F` flags are not consistently applied, leaving ffmpeg child processes orphaned.

**Do this instead:** A single `killProcess(proc)` function used everywhere. Always async exec + `/T /F` on Windows.

---

### Anti-Pattern 3: Direct Status Assignment

**What people do:** `item.status = 'downloading'` scattered across `processNextDownload()`, `cancelDownload()`, `retryDownload()`, and the download error handler.

**Why it's wrong:** Each assignment site independently forgets to call `updateQueueUI()`, `saveQueue()`, or update the indicator. The current code has inconsistent side effects at each assignment.

**Do this instead:** `transitionItem(item, newStatus, extraProps)` — one function that enforces side effects.

---

### Anti-Pattern 4: Empty Catch Blocks

**What people do:** `catch(e) {}` around process kills, UI updates, and file operations to "prevent crashes."

**Why it's wrong:** Errors are completely invisible. When something fails upstream, you cannot tell which catch swallowed it. A zombie yt-dlp process, a UI that never updates, or a queue.json that never saves — all fail silently.

**Do this instead:** Minimum: `catch(e) { eagle.log.warn('Context description:', e.message); }`. Critical paths (JSON parse, queue save): `eagle.log.error(...)`.

---

### Anti-Pattern 5: Checking `item.status === 'cancelled'` Inside yt-dlp Close Handler

**What people do:** At line 3543, after process closes with code null, check `if (code === null || queueItem.status === 'cancelled') return reject(new Error('cancelled'))`. This conflates null exit code (process killed) with the cancelled status flag.

**Why it's wrong:** If a process is killed by the OS (OOM killer, system shutdown) it also exits with `null` code. This masks non-cancel terminations as cancellations.

**Do this instead:** Track an explicit `item._cancelled` boolean flag set at the point `cancelDownload()` is called. Check that flag in the close handler, not the status string.

---

## Fix Order (Dependency Graph)

The order matters because later fixes depend on earlier ones being in place.

```
Step 1: killProcess() helper                      [independent, no deps]
    │
    ├── Step 2: getActiveCount() derived getter   [independent, no deps]
    │       │
    │       └── Step 3: transitionItem() FSM      [depends on Step 2 — uses getActiveCount indirectly]
    │               │
    │               ├── Step 4: process cleanup   [depends on Steps 1+3]
    │               │   guarantee (close loop)
    │               │
    │               └── Step 5: removeFromQueue   [depends on Steps 1+3]
    │                   deletion guard
    │
    └── Step 6: silent catch replacement          [independent — but do last]
                                                  [so prior fix errors are visible]
```

### Rationale for this order

- **Step 1 first** because Steps 4 and 5 call `killProcess()`. Doing it first means all three kill sites get correct behavior immediately.
- **Step 2 before Step 3** because `transitionItem()` removes the need for manual `activeDownloads` adjustments, but `processNextDownload()` must use the derived count before transition functions land.
- **Step 6 last** so that as Steps 1–5 fix bugs, any remaining failures emit visible logs rather than disappearing.

---

## Scaling Considerations

This is a single-user desktop plugin. Scale is not a concern. Reliability is.

| Concern | At current scale (1 user, ≤10 queue items) | Fix priority |
|---------|---------------------------------------------|--------------|
| Counter drift | Reproducible — any unexpected throw causes drift | Critical (Step 2) |
| Zombie processes | Reproducible on timeout — Windows SIGTERM fails | Critical (Step 1) |
| Silent errors | Permanent — 27+ sites swallow all failures | High (Step 6) |
| Cancelled item delete | Reproducible — race with async process close | High (Step 5) |
| State transition bugs | Low frequency — only on fast cancel/retry | Medium (Step 3) |

---

## Integration Points

### Internal Boundaries

| Boundary | Current | Target |
|----------|---------|--------|
| `processNextDownload` → status | Direct `item.status =` assignment | `transitionItem()` |
| `cancelDownload` → process kill | Mixed `execSync`/`.kill()` | `killProcess()` |
| `downloadWithYtDlp` timeout → cleanup | `proc.kill()` + relies on close event | `killProcess()` + immediate `activeProcesses.delete()` |
| `removeFromQueue` → active check | No check — deletes regardless | Check `activeProcesses.has(id)` |

### External Services

| Service | Integration Pattern | Known Issues |
|---------|---------------------|--------------|
| yt-dlp.exe | `spawn()` with stdout/stderr piping | On Windows, process kill requires taskkill /T |
| ffmpeg (via Eagle extraModule) | `eagle.extraModule.ffmpeg.getPaths()` | Spawned as yt-dlp child — must kill tree, not just parent |
| Eagle item API | `eagle.item.addFromPath()` async | Can fail after process close — cancellation check must happen before this call |

---

## Sources

- [Node.js child_process official documentation](https://nodejs.org/api/child_process.html) — HIGH confidence, Feb 2026 version. Verified: Windows SIGTERM behavior, taskkill /T /F as the correct tree-kill approach, `proc.kill()` returning before OS termination
- Direct code audit of `script.js` lines 168–171, 2700–2800, 2918–2963, 3253–3645 — HIGH confidence on current defects
- Existing `.planning/codebase/CONCERNS.md` (dated 2026-02-20) — HIGH confidence, prior audit of same codebase
- [Node.js race conditions blog](https://nodejsdesignpatterns.com/blog/node-js-race-conditions/) — MEDIUM confidence, verifies counter-drift pattern in async Node.js
- [Github: killing multiple child processes](https://github.com/nodejs/help/issues/4050) — MEDIUM confidence, community-verified taskkill /T /F pattern
- [tree-kill npm package](https://www.npmjs.com/package//tree-kill) — reference for cross-platform process tree termination approach (LOW confidence — not used, reference only)

---

*Architecture research for: Video Downloader plugin stabilization*
*Researched: 2026-02-20*
