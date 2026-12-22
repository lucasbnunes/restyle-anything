# Design

## Context

See `proposal.md` - Why for the CI failure forensics (`job-155155491173`, Dec 18) and the unresolved PR #14 review warning. Current implementation state in `packages/mcp-server/src/watcher.ts`:

- `StylesheetWatcher.start()` configures chokidar v4 with `awaitWriteFinish: { stabilityThreshold: this.#debounceMs, pollInterval: max(10, this.#debounceMs / 2) }` and no `ignored` filter or post-ready `error` listener.
- Because `stabilityThreshold === debounceMs`, any follow-up OS event arriving at `T1 + ε` after an earlier write exits `awaitWriteFinish` at `T1` is buffered inside chokidar for at least `stabilityThreshold` (`>= debounceMs`), reaching `#schedule` *after* the first event's `debounceMs` timer has already expired at `T1 + debounceMs`. The watcher's debounce timer therefore cannot collapse events that cross the write-finish boundary.
- `#settle` reads `expected = this.#expected.get(path)` and immediately calls `this.#expected.delete(path)` *before* `lookupRule(ruleId)` and *before* `await readFile(path, "utf8")`. Any earlier settle (from a previous commit, an identical save, or an empty-read retry) or any second settle during a stalled commit tail wipes out `#expected` while the in-flight commit has not yet updated `RuleStorage.#rules`.
- `#settle` snapshots both `#expected` and `#lookupRule(ruleId)` *before* `await readFile`, leaving a TOCTOU window where an internal commit announced or completed during `readFile` is compared against stale pre-read state. `#settle` also lacks a post-read `#stopped` check and per-path event generation guard.
- `RuleStorage` already serializes all mutations and repair writes through one promise queue, announces planned stylesheet effects via `subscribeStylesheetPlans` before disk renames, swaps `#rules` atomically on commit success, and announces restored post-rollback disk state on failure. No storage protocol changes are needed. However, `#commit`, `#restore`, and `#writeFileAtomic` call `#fileSystem.rename`/`rm` exactly once, and `#restore` swallows failures. On Windows, replacing a file fails with `EPERM`/`EACCES`/`EBUSY` while any other handle to it is open, and the watcher's own `stat`/`readFile` reliably opens the stylesheet right after storage writes it. So a rollback can leave the failed commit's CSS on disk and then announce that CSS as the restored state (see `proposal.md`, Why item 7).

## Goals / Non-Goals

**Goals:**

- Eliminate all remaining internal-commit suppression races in `StylesheetWatcher`: rapid successive commits with stalled tails, repeated settles during a single stalled commit, earlier unrelated settles clearing an in-flight expectation, and TOCTOU across `await readFile`.
- Restore real burst collapsing across the write-finish and debounce stages so events arriving within `debounceMs` collapse into one callback without losing mid-rewrite protection.
- Prevent staging `.tmp` files and transient post-startup OS watch errors from interfering with stylesheet watching.
- Make `packages/mcp-server/test/watcher.test.ts` deterministically green under CI runner scheduling jitter (60-100 ms pauses).
- Make `RuleStorage` commit and rollback file replacement robust to transient Windows sharing violations caused by concurrent readers (the watcher, editors, antivirus), so a failed mutation really restores the last committed on-disk state.

**Non-Goals:**

- Changing `RuleStorage`'s commit/rollback/plan-announcement contract (`subscribeStylesheetPlans` and `CommittedStylesheet` remain unchanged). Decision 7 only retries individual file operations inside the existing protocol.
- Repairing a rollback that still fails after the retry budget (a persistent lock). The mutation already reports failure, and `RuleStorage.open()` reconciles stylesheets from the index on the next start.
- Replacing `chokidar` with raw `fs.watch` (chokidar handles cross-platform Linux/macOS inode re-watching on atomic renames and atomic unlink/add coalescing, and its `awaitWriteFinish` path bypasses its internal 50 ms `EV.CHANGE` drop throttle).
- Changing `RuleService.applyExternalEdit` or `StyleRuleSchema`.

## Decisions

### 1. Retire `#expected` only once committed in-memory rule state reflects it

Remove the unconditional `this.#expected.delete(path)` at the top of `#settle`. Instead:

- `markExpected(path, css)` normalizes `path` with `resolve(path)` and stores the normalized CSS (or `null` for deletions) in `#expected`.
- `#settle` snapshots `expectedBefore = this.#expected.get(canonical)` before `await readFile(canonical, "utf8")` and reads fresh `expectedAfter = this.#expected.get(canonical)` and `rule = this.#lookupRule(ruleId)` *after* `await readFile`.
- **If `expectedAfter !== expectedBefore`**, `#settle` reschedules via `#scheduleSettle(canonical, generation)` and returns immediately without deciding or deleting `#expected`.
- `#expected.delete(canonical)` runs **only** when `expectedAfter` is already reflected in `rule` (`expectedAfter === null && (rule === undefined || rule.deletedAt !== undefined)`, or `expectedAfter !== null && rule !== undefined && rule.deletedAt === undefined && rule.css === expectedAfter`).
- Suppression checks match strictly against `expectedAfter` (and against the fresh `rule.css` / `rule.deletedAt`)—never against a stale `expectedBefore`.

Why this closes every race variant without changing `RuleStorage`:

- **Eliminates the `expectedBefore` ambiguity**: A single `Map<string, string | null>` cannot tell the difference between (a) a pre-rollback read of a failed commit's temporary `"orange"` file and (b) a genuine post-rollback user write of `"orange"` when both yield `(expectedBefore="orange", expectedAfter="red", content="orange", rule.css="red")`. Rescheduling whenever `expectedAfter !== expectedBefore` forces a fresh read after the expectation has stabilized: case (a) reads `"red"` (matches `rule.css`, suppressed), and case (b) reads `"orange"` (differs from `expectedAfter="red"` and `rule.css="red"`, reported).
- While an internal commit is in flight (disk updated, `#rules` not yet swapped), `rule` does not yet match `expectedAfter`, so `#expected` survives 1, 2, or N settles (whether from an earlier commit, an identical save, or duplicate OS events).
- Once the commit succeeds and updates `#rules`, the next settle sees `rule` matches `expectedAfter` and deletes `#expected`; from that point on, `content === rule.css` (or `rule.deletedAt !== undefined`) permanently suppresses any remaining events for that commit.
- If the commit fails and rolls back, `RuleStorage.#notifyRestoredStylesheets` overwrites `#expected` with the restored disk state (which matches the unchanged `rule`), so a subsequent genuine external edit carrying the failed commit's CSS is never suppressed.
- If a create mutation announces `expected = A`, fails, and rolls back to `expected = null`, pruning `expectedAfter === null` when `rule === undefined` prevents leaking `#expected` entries for nonexistent rules.
- **Note on bounded termination**: `#expected` changes only on `RuleStorage` plan/rollback notifications, so rescheduling on `expectedAfter !== expectedBefore` terminates as soon as writes stop changing the expected state for that file.

*Alternatives considered:*

- **Suppressing against `expectedBefore || expectedAfter`**: fixes false positives during rollback, but can swallow a genuine external edit matching a failed plan's CSS when the rollback and user write straddle an in-flight `readFile` (and chokidar coalesces/drops the immediate follow-up event). Rescheduling is strictly sounder.

- **Add explicit begin/end lifecycle callbacks to `RuleStorage`**: requires changing `RuleStorage`'s public listener surface and updating every caller/test (`leader.ts`, `storage.test.ts`, `watcher.test.ts`), while achieving the exact same invariant that checking committed `rule` state already provides because `RuleStorage` always announces every stylesheet-affecting mutation and rollback through `subscribeStylesheetPlans`.
- **Consume `#expected` only on match**: still fails the PR #14 sequence when Commit 1's settle reads Commit 2's newly renamed file (`B2`) and consumes `#expected` while Commit 2's tail is still stalled, leaving Commit 2's own settle unsuppressed.
- **Time-based TTL expiry on `#expected`**: reintroduces timing assumptions and still fails under stalls longer than the TTL.

### 2. Per-path event generations and post-read stop guard

Track `#generations = new Map<string, number>()` incremented in `#schedule(path)` on every fresh chokidar event (not on internal empty-read retries in `#scheduleSettle`). Capture `generation` when scheduling the debounce timer and pass it into `#settle(path, generation)`. Bail out both at `#settle` entry and immediately after `await readFile` if `this.#stopped || this.#generations.get(path) !== generation`.

This guarantees a slow or queued `readFile` from an older event can never emit a stale callback after a newer filesystem event has already arrived (or after `stop()` has been called).

### 3. Scale `awaitWriteFinish.stabilityThreshold` well below `debounceMs`

Change chokidar's `awaitWriteFinish` thresholds to:

- `stabilityThreshold = Math.max(10, Math.floor(this.#debounceMs / 4))` (production `200 ms` -> `50 ms`; test `40 ms` -> `10 ms`)
- `pollInterval = Math.max(10, Math.floor(stabilityThreshold / 2))` (production -> `25 ms`; test -> `10 ms`)

Rationale:

- Keeping `awaitWriteFinish` enabled is critical because disabling it activates chokidar v4's hardcoded 50 ms `EV.CHANGE` drop throttle (`_throttle(EV.CHANGE, path, 50)`), which silently drops follow-up saves within 50 ms when `debounceMs < 50`.
- Setting `stabilityThreshold = debounceMs / 4` ensures that after event 1 exits `awaitWriteFinish` at `t = D/4` (starting a `D` debounce due at `t = 1.25D`), any follow-up event arriving in `[D/4, D)` exits `awaitWriteFinish` before `1.25D` and resets `#schedule`'s debounce timer. The full `D` collapse window works across both stages, and total production settle latency drops from ~400 ms to ~250 ms (closer to the spec's 200 ms target).
- Mid-rewrite safety is preserved: active writes still reset `awaitWriteFinish` and `#schedule`, empty reads still retry once and never commit, and `RuleService.applyExternalEdit` guards empty CSS at the commit boundary.

*Alternatives considered:*

- **Remove `awaitWriteFinish` completely**: exposes chokidar's 50 ms `EV.CHANGE` drop throttle, risking lost edits when `debounceMs < 50` (e.g., `failover.test.ts` uses `debounceMs: 20`).
- **Keep `stabilityThreshold = debounceMs / 2`**: works mathematically, but leaves tighter post-stability margin (`D/2`) and higher total latency (`1.5D`) than `D/4` (`0.75D` post-stability margin, `1.25D` latency).

### 4. Ignore non-`.css` files in chokidar and guard post-ready errors

Configure chokidar with `ignored: (filePath) => resolve(filePath) !== this.#resolvedStylesDir && !filePath.endsWith(".css")` so `RuleStorage`'s sibling `.tmp` files never trigger directory re-scans, extra file watchers, or `awaitWriteFinish` polling. After `ready` fires, detach the startup rejector and register `watcher.on("error", () => undefined)` so transient post-startup OS stat errors (`EPERM`/`EBUSY`) cannot surface as unhandled `EventEmitter` errors.

### 5. Deterministic regression coverage and CI-safe test budgets in `watcher.test.ts`

- Add `debounceMs?: number` to `startWatcher` in `watcher.test.ts` (defaulting to `40`).
- Add three deterministic regression tests:
  1. Rapid successive internal commits where Commit 2's history rename stalls 400 ms while Commit 1's event settles (reproduces the PR #14 warning).
  2. An earlier identical-content write settling just as a stalled internal commit announces its plan and renames the stylesheet (reproduces the overlapping-settle / `readFile` race).
  3. Two writes separated by `75 ms` with `debounceMs: 200` (landing past `stabilityThreshold ~50 ms` while inside the `200 ms` debounce), asserting one callback with the final CSS.
- Update `collapses duplicate events into one callback` to use `debounceMs: 200` (matching production) and `await delay(300)` after `waitFor`, so ~65 ms CI runner pauses between the two writes cannot push the second write outside the debounce window.
- Update `stops cleanly while a write-finish stability poll is pending` to use `debounceMs: 500`, so a CI scheduling pause during `await delay(10)` cannot let the settle fire before `watcher.stop()`.

### 6. Bounded retry on transient `readFile` errors

Track `#readRetries = new Set<string>()` alongside `#emptyRetries` (cleared on fresh `#schedule`, on successful read/ENOENT, and in `stop()`). When `readFile` throws a non-`ENOENT` error (such as transient Windows `EBUSY`/`EPERM` immediately after an atomic rename rollback), reschedule once via `#scheduleSettle(canonical, generation)` instead of silently dropping the event; a second consecutive failure drops the event so persistent permission/I/O errors cannot loop indefinitely.

### 7. Bounded retry of transient file-replacement errors in `RuleStorage`

Add a private helper in `packages/mcp-server/src/storage.ts`, for example `#withTransientRetry<T>(operation: () => Promise<T>): Promise<T>`. It retries an operation that rejects with `code` `EPERM`, `EACCES`, or `EBUSY`. Waits start at 10 ms and double, capped at 100 ms each, within a total budget of about 1 s. After that it rethrows the last error. Any other error, including errors without a `code`, is rethrown immediately. Route these calls through it:

- the forward `rename(tempPath, target)` and `rm(target)` calls in `#commit`,
- the `rename(tempPath, path)` in `#writeFileAtomic` (which covers `#restore`, `writeStylesheet` repairs, and startup reconcile),
- the `rm(target)` in `#restore`.

The helper wraps `this.#fileSystem` calls inside `RuleStorage`, not `nodeFileSystem`, and runs on every platform. Tests can then inject coded errors through `RuleStorageFileSystem` without depending on Windows. The existing injected-failure tests throw `Error`s without a `code`, so they keep failing fast.

Why this is the correct fix for the Task 4.3 timeout:

- The instrumented trace shows the rollback `rename` failing with `EPERM`, then `markExpected("body { color: orange; }")` firing twice (plan, then "restored"). The watcher never sees `red` as expected, and disk never goes back to `red`. The watcher's suppression of the test's identical `orange` write is correct given that state.
- With the retry in place, the rollback rename succeeds once the reader's handle closes (a few ms). Disk goes back to `red`, `#notifyRestoredStylesheets` announces `red`, and the later external `orange` write is reported as expected.
- Forward-commit renames get the same protection. A watcher read that overlaps an internal commit no longer turns a valid mutation into a failed one on Windows.

*Alternatives considered:*

- **Announce the backup content instead of the read-back disk state when restore fails**: the watcher would then report the leftover failed-commit CSS as an external edit and commit the failed mutation's content as a new revision. That is worse than the current behavior.
- **Have the watcher avoid holding handles (for example, delay reads)**: chokidar's own `stat` polling also opens the file, and external tools (editors, antivirus, indexers) do the same. Storage has to tolerate concurrent readers no matter what the watcher does.
- **Use `graceful-fs`**: it adds a dependency and patches `fs` globally, and its 60 s Windows rename retry budget is far longer than a commit should block the single-writer queue.

## Risks / Trade-offs

- [A persistent lock (for example, a file an editor holds open exclusively) now delays a failing mutation by up to about 1 s before it reports failure, and blocks the storage queue for that time] → The budget is small and bounded. Successful commits are not slowed down, because the retry only runs after an error.
- [If rollback still fails after the retry budget, disk can stay diverged from the committed rule until restart] → Same behavior as today, but now limited to persistent failures. The mutation reports failure, and `#reconcileDerivedFiles` repairs it on the next `RuleStorage.open()`.

- [Chokidar v4's internal `atomic: true` (100 ms unlink delay), `readdir` 1000 ms throttle, and 5 ms `THROTTLE_MODE_WATCH` throttle can delay or coalesce rapid rename-over-file bursts on Windows] → Keeping `atomic: true` is necessary so external atomic-rename saves do not trigger spurious `onExternalDelete` repairs; rescheduling on `expectedAfter !== expectedBefore` and retrying once on transient `EBUSY`/`EPERM` ensure that whichever event survives reads the true final state without falsely suppressing or losing edits.
- [Shorter `stabilityThreshold` (50 ms in prod, 10 ms in 40 ms tests) could emit earlier for a writer that pauses between chunks without truncating] → The subsequent `debounceMs` window (200 ms prod / 40 ms test) still absorbs any follow-up chunk event before `#settle` reads, and empty reads still retry once and never commit.
- [Standalone `watcher.markExpected(path, customCss)` without a matching `lookupRule` update keeps `#expected` until another plan overwrites it] → Production (`openLeaderResources`) always pairs `markExpected` with `RuleStorage` mutations (where `rule.css` updates to `expected` on commit, or rollback restores `expected` to `rule.css`), so `#expected` is always retired on the next settle.
- [Chokidar v4's `ignored` callback receives forward-slash normalized paths on Windows] → Comparing `resolve(filePath) !== this.#resolvedStylesDir` normalizes separators identically on Windows, Linux, and macOS.

## Migration Plan

No persistence, API, RPC, or dependency changes. Standard code deploy/revert with no data migration.
