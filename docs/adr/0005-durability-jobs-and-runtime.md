# 0005. Durability, background jobs and runtime

The main thread serves riders in real time, so flushes, checkpoints and file work run off it, and code waits for a flush only where a response or a request depends on it.

- Jobs are claimed with a token and a lease. Only the current claim may commit a result.
- Files are published as temporary, flushed, renamed, then directory flushed.
- Resources are released in reverse order, and the storage lock goes last.
- Logs and metrics are bounded and hold no payloads or credentials.

## Notes

### `server/src/layers.ts`

- `featuresLayer`: The account, activity and world services. Each tier may use the ones below it.
- `AppServices`: Every service an application effect may use. Listed rather than inferred: the runtime context refers to the runtime, so an inferred type would be circular.
- `makeAppRuntime`: Runs application effects. HTTP handlers, sockets and the world loop use it at their edges. Opening it configures logging for the context, so the server logs from the start.

### `server/src/node/lifecycle/resources.ts`

- `Resources`: A runtime owns acquired resources in an Effect scope, released in reverse order. Close is shared and idempotent; one failed release does not prevent later ones, especially the storage lock.

### `server/src/repositories/checkpoint.repository.ts`

- `CheckpointRepository`: Checkpoint ownership: while the runtime runs, a worker thread checkpoints the WAL with its own connection and the main connection does not auto-checkpoint. At shutdown the main connection truncates the WAL once.
- `CheckpointRepository › start`, at `if (this.db.isOpen) {`: Fall back to automatic checkpoints on the main connection.

### `server/src/repositories/checkpoint.worker.ts`

- `db`: A second connection checkpoints, so the main thread never copies WAL pages. PASSIVE does not wait for readers or writers; a long reader only delays progress.

### `server/src/repositories/durability.repository.ts`

- `DurabilityRepository`: Commits on the main connection use synchronous=NORMAL while this barrier runs: they write the WAL without a flush on the main thread. flush() makes every earlier commit durable by flushing the WAL file on the libuv thread pool (F_FULLFSYNC on macOS). Wait for it before acknowledging a save, or before a request that depends on a committed state. Concurrent callers share one flush.
- `DurabilityRepository › flush`, at `if (this.current) {`: A running flush may have started before the caller's commit: queue one more, shared by every caller that arrives while it runs.
- `DurabilityRepository › sync`, at `if (error instanceof Error && 'code' in error && error.code === 'ENOEN…`: No WAL file: no commit waits for a flush.

### `server/src/repositories/files.repository.ts`

- `cleanupSync`: A secondary close/cleanup failure must not replace the operation's original error.
- `publish`: temporary -> fsynced -> linked/renamed -> directory synced; failure retains no success marker.
- `publishAsync`: The same publication steps as publish(); libuv runs each step off the main thread.
- `AssetFiles › writeDurable`, at `metrics.time(Metric.DurableWrite, () => publish(path, text, replace));`: Callers pass this method unbound, so it must not use `this`.
- `AssetFiles › writeStagedAsync`: Flush an unpublished attempt's contents. The caller owns cleanup and syncs the directory after publication.
- `AssetFiles › removeUnchanged`: No await between identity/ownership checks and unlink: local publishers cannot interleave.

### `server/src/repositories/jobs.repository.ts`

- `JobPayload`: Payloads hold identifiers only: never credentials or binary data.
- `JobsRepository`: queued -> running (claim token, lease) -> done | queued (retry) | failed. An expired lease permits a new claim; it does not prove the old handler stopped. Results commit only while the claim token matches and the lease is valid.
- `JobsRepository › enqueue`: Call inside the transaction of the change that requires the job.
- `JobsRepository › finish`: Commit the handler's result and finish the job in one transaction, only while the claim is current. Returns false, and changes nothing, for a stale claim.
- `JobsRepository › finish › finished`: The write lock has been held since the check: no other claim can take the job, even if the lease runs out while `commit` runs.
- `JobsRepository › prune`: Remove finished jobs older than the retention period. Delivery records stay.
- `RunningJob › commit`: Commit the result and finish the job in one transaction. A stale claim commits nothing and returns false.

### `server/src/repositories/lock.repository.ts`

- `LockRepository`: Same OS lock as Python FileLock; the descriptor stays open for the owner's lifetime.
- `LockRepository › acquireStorageLock`: Unowned -> descriptor locked -> released. Release latches once; OS ownership is authoritative.

### `server/src/repositories/logging.repository.ts`

- `safe`: Errors keep their message, stack and cause: an operator cannot fix a failure the log hides. Fields whose names suggest credentials are still redacted.
- `consoleDetails`: Only these details accompany the message in the console. The admin viewer can inspect the full entry.
- `LoggingRepository › remember › entry`: Copy truncated strings so retaining a slice cannot keep a large original entry alive.

### `server/src/repositories/metrics.repository.ts`

- `MetricsRepository`: Bounded in-process samples. Values are durations or sizes only; never payloads or identities.
- `MetricsRepository › monitorEventLoop`: Samples lag every 10 ms with a monotonic clock. perf_hooks.monitorEventLoopDelay uses cached loop time and does not see synchronous file I/O inside one iteration.
- `metrics`: Process-wide collector: ad-hoc repositories and workers report into one summary.

### `server/src/repositories/ride-recovery.repository.ts`

- `RideRecoveryRepository`: One append-only recording of the server-side ride history for each rider: size- delimited PlayerState messages. A crash can cut the last record; reads stop there, and the first append in a process cuts the file back to its complete records. The recording is never a FIT activity: the game client owns the activity data.
- `RideRecoveryRepository › append`: Appends encoded states in order for each rider. Past the size limit, nothing more is recorded.
- `RideRecoveryRepository › append`, at `this.whole.delete(player);`: A failed write can leave a partial record: the next append repairs it.
- `RideRecoveryRepository › repair`: Cut a recording that a crash or failed write left with a partial last record: appended records would otherwise follow bytes that reads stop at. Returns the size.
- `RideRecoveryRepository › enqueue`: Runs after the player's pending writes and removals, so later reads and removals see their effects.

### `server/src/repositories/workout-publication.repository.ts`

- `WorkoutPublication`: Synchronous publication at existing paths. Recovery must finish before serving any files or listings.
- `WorkoutPublication › recover`, at `if (this.files.existsSync(dirname(path))) {`: Deletion must reach disk before clearing the journal.
- `WorkoutPublication › recover`, at `this.files.writeDurable(this.journal, 'null', true);`: A durable tombstone avoids relying on unlink durability. Recovery is repeatable.

### `server/src/runtime.ts`

- `optionalBridge`: A chat bridge that starts, or a warning when its configuration fails: local riding stays available.
- `acquireRuntime`: Acquire the server runtime into the current scope. Closing the scope releases everything in reverse order: background work stops before the final flush, and the storage lock goes last.
- `acquireRuntime › durability`: Stops after the job runner and the simulation: the last flush covers their commits.
- `openRuntime`: Open the server runtime. Close releases it once, however often it is called; a failed open releases what it acquired before it rejects.

### `server/src/services/jobs.service.ts`

- `JobHandler › run`: Runs to the end: a timeout, a lost lease or a stop aborts `job.signal` instead of interrupting.
- `make › kick`: Poll soon, after the current transaction commits. Kicks in one turn share one poll.
- `make › execute › renewal`: Renew while the handler runs. A failed renewal stops the handler: another claim may own the job now.
- `make › execute`, at `if (status === 'stopped') {`: A stop is not a failure: the job runs again after the next start.
- `JobsService`: In-process runner for the job table. One process owns the table; leases and claim tokens fence handlers that outlive their lease.

### `server/src/services/metrics.service.ts`

- `MetricsService`: Periodic telemetry: durations, sizes and counts only. Each report resets the window.

### `server/src/services/ride-recovery.service.ts`

- `make › pendingResumes`: `before` is the online state at login: the merge waits for a newer one.
- `make › start`, at `if (reason !== 'inactivity_timeout') {`: A lost connection can come back within the resume window; other ends cannot.
- `make › checkpoint › next`: Read each cursor after the previous checkpoint has settled, including on shutdown.
- `make › merge`: Prepend recovered samples once the session's first state shows the same course.
- `make › merge`, at `if (!online || online === pending.before) {`: The state from before the login belongs to the previous session.
- `make › discard`: The ride ended: its history must not reach a later checkpoint and recreate the recording.
- `RideRecoveryService`: Server-side recovery of unfinished rides. Every checkpoint appends the ride history samples recorded since the previous one; no row is written for each packet. A new session within the resume window, on the same course, gets the recorded history back. A ride is never completed or uploaded because its connection ends.

### `server/src/world/lifecycle.ts`

- `Lifecycle`: Observational machines, keyed by rider: absent client -> connected; absent ride -> riding on accepted state; end removes both idempotently. Reconnect only touches seen. counterReset latches until progress emits. Companion registration and diagnostics use separate expiry/suppression windows and never own protocol presence.
- `Lifecycle › companion`, at `if (this.companions.size > 1000) {`: Registrations do not establish a persistent connection. Bound and expire deduplication state without fabricating a companion disconnect event.
