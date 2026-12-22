# Spec Delta

## MODIFIED Requirements

### Requirement: External stylesheet edits become rule updates
The server SHALL watch active rule stylesheet files and commit externally changed CSS after a 200 millisecond debounce as a new rule version and revision. Only settled, non-empty content commits: content observed while the file is still being rewritten is deferred rather than committed, empty stylesheet content never becomes a rule update, follow-up events arriving within the debounce window collapse into a single update, and a read superseded by a newer filesystem event or watcher shutdown does not commit.

#### Scenario: User edits a stylesheet directly
- **WHEN** a user changes `styles/<rule-id>.css` to different valid CSS and the debounce period elapses
- **THEN** the server updates the rule metadata, increments its version, records history, and broadcasts the change

#### Scenario: Save event has identical content
- **WHEN** a filesystem event occurs but the stylesheet content equals the in-memory rule CSS
- **THEN** the server does not increment the version, append history, write duplicate state, or broadcast an update

#### Scenario: Save is caught mid-rewrite
- **WHEN** an external process rewrites the stylesheet in place and the watcher observes the file while the rewrite is still in progress, so the readable content is empty or changing
- **THEN** the server does not commit that content, does not increment the version, and does not broadcast an update

#### Scenario: In-place save completes and settles
- **WHEN** an in-place rewrite of the stylesheet finishes and the final content is stable and different from the rule's committed CSS
- **THEN** the final CSS is committed as exactly one new rule version and revision

#### Scenario: Stylesheet settles as empty
- **WHEN** the watched stylesheet settles with empty content, whether from an interrupted save or a deliberate emptying
- **THEN** the server does not commit a rule update, and the rule keeps its committed CSS until different non-empty content settles

#### Scenario: Follow-up edit arrives within the debounce window
- **WHEN** a second external edit to the same stylesheet arrives after initial write-finish stability has elapsed for an earlier edit but before the debounce window completes
- **THEN** the watcher collapses both edits into a single callback carrying the final settled CSS

#### Scenario: Pending read is superseded by a newer event or shutdown
- **WHEN** a newer filesystem event arrives for the same stylesheet or the watcher stops while a settle read is in flight
- **THEN** the superseded read does not report an external edit or deletion

#### Scenario: Transient read error after rename is retried
- **WHEN** reading a changed stylesheet during settle fails with a transient non-`ENOENT` error (such as `EBUSY` or `EPERM`)
- **THEN** the watcher reschedules the settle once instead of dropping the event, and reports the edit if the retry reads valid changed CSS

### Requirement: Internal writes do not cause watcher loops
The server SHALL distinguish its own stylesheet writes from external edits and prevent persistence notifications from repeatedly triggering new revisions. Each internal stylesheet write SHALL be registered as expected before its new content becomes observable on the filesystem and SHALL remain suppressed across earlier or repeated settles until the committed rule state reflects it or a rollback supersedes it; internal writes announced or committed while a settle read is in flight SHALL not be reported as external edits.

#### Scenario: MCP patch writes the stylesheet
- **WHEN** an MCP operation writes changed CSS and emits the resulting filesystem event
- **THEN** the watcher recognizes the already committed content and creates no additional revision or broadcast

#### Scenario: External edit arrives during normal operation
- **WHEN** genuinely different stylesheet content remains after debouncing and comparison
- **THEN** loop prevention does not suppress that external update

#### Scenario: Internal commit settles before the commit completes
- **WHEN** an internal stylesheet write is in flight and the watcher's debounce settles while the commit is still finishing, so the readable file content differs from the in-memory rule and no post-commit notification has run
- **THEN** the watcher does not report the internal write as an external edit

#### Scenario: Rapid successive internal commits with a stalled tail
- **WHEN** a second internal commit to the same stylesheet registers its planned write and stalls before finishing while an earlier settle for the same file executes
- **THEN** the earlier settle does not clear the in-flight commit's suppression, and neither settle reports the internal write as an external edit

#### Scenario: Earlier settle overlaps an internal commit read
- **WHEN** an existing settle is reading the stylesheet as an internal commit registers its planned write and updates the file
- **THEN** the settle evaluates the latest expected and committed rule state after reading disk and does not report the internal write as an external edit

#### Scenario: Failed commit leaves no stale suppression
- **WHEN** a mutation registers its planned stylesheet write as expected and the commit then fails and rolls back
- **THEN** the failed write's expectation does not suppress a subsequent genuine external edit of that stylesheet

#### Scenario: Expectation changes while a settle read is in flight
- **WHEN** an internal commit or rollback updates the expected stylesheet state while a settle read is suspended
- **THEN** the watcher reschedules the settle and re-reads disk under the new expectation instead of deciding against a stale snapshot, so neither a pre-rollback read is misreported nor a post-rollback edit matching the failed plan is suppressed

### Requirement: Persistence failures do not publish partial updates
The server SHALL commit a mutation to durable rule, stylesheet, and history state before making it visible as a successful tool result or synchronization broadcast. Replacing or removing a file during a commit or its rollback SHALL tolerate transient sharing-violation errors (`EPERM`, `EACCES`, `EBUSY`) caused by concurrent readers, by retrying within a bounded time budget, so a momentarily open handle neither fails an otherwise valid mutation nor leaves a failed mutation's content on disk.

#### Scenario: Disk write fails
- **WHEN** any required write for a mutation cannot complete
- **THEN** the operation reports failure, does not broadcast the mutation, and retains the last completely committed on-disk state

#### Scenario: Commit rename hits a transient sharing violation
- **WHEN** replacing a stylesheet, history snapshot, or index file during a commit fails with `EPERM`, `EACCES`, or `EBUSY` and then succeeds within the retry budget
- **THEN** the mutation commits successfully, exactly as if no transient error had occurred

#### Scenario: Rollback restore hits a transient sharing violation
- **WHEN** a mutation fails after its stylesheet was replaced and restoring the previous stylesheet fails with `EPERM`, `EACCES`, or `EBUSY` and then succeeds within the retry budget
- **THEN** the stylesheet on disk matches the last committed rule CSS, the restored state announced to stylesheet listeners is that committed CSS, and a later genuine external edit with the failed mutation's CSS is reported as an external edit

#### Scenario: Persistent file error is not retried indefinitely
- **WHEN** a file replacement keeps failing with a transient code past the retry budget, or fails with any other error
- **THEN** the operation stops retrying and reports failure without blocking the storage queue indefinitely
