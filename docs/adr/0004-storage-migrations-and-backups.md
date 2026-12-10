# 0004. Storage layout, migrations and backups

Data lives in one SQLite database plus per-rider folders. An acknowledged save must survive a crash or a power loss, and a migration must never destroy what it cannot read.

- Transactions are synchronous. Nothing inside one may await, because the connection is shared.
- Migrations that move files are repeatable. Files they cannot match are kept for the operator.
- Activity and player IDs are never reused.
- A restore pauses uploads, because a delivery may have succeeded after the backup was made.

## Notes

### `server/src/activity-storage.ts`

- `ActivityStorage`:

  ```text
  One folder per activity in the rider folder:

   <rider>/activities/2026-11-22T223716Z_33/activity.fit
                                           chart.json
                                           images/<image id>.jpg
                                           videos/<media id>.mp4|mov
   <rider>/activities/orphaned/             files the activity-folder migration could not match

  The folder name is the activity start in UTC followed by the activity id, so a listing
  sorts by time. It is assigned once (activity.storage_dir) and never changes.
  ```

### `server/src/config/migrate.ts`

- `decodeLegacyJson`: Legacy bot documents are data, not executable configuration.
- `migrationCandidate`, at `return { config, preferences, output, source: renderConfig(config) };`: Deliberately ignore \*.jsonc: only original pre-JSONC inputs are supported.
- `migrateConfig`: Checkpoints are durable evidence, not a separate mutable status: no journal -> journal prepared -> settings migration ID committed -> output linked -> journal removed. Resume repeats idempotent effects; changed output refuses continuation. Startup blocks on the journal.

### `server/src/db/ddl.ts`

- `createSchemaSQL`: Current database schema; protocol-backed tables retain their wire field names.
- `storageSchemaSQL`: Version 6 merges settings.db and rider files into the main database, and adds durable jobs and delivery states. Fresh installations apply it to an empty v5 schema.
- `webSessionSQL`: Version 10: web sessions survive restarts. Only a hash of the session id is stored.
- `dropAccessGatewaySQL`: Version 13 made this table for Cloudflare Gateway headers, which the Windows launcher cannot use.
- `relayNonceSQL`: Version 17: relay nonce history gets one row per rider and relay key, so a reservation rewrites only the current key's history. Existing ledgers move over entry by entry.

### `server/src/db/open.ts`

- `migrations`: Ordinary schema migrations after the storage merge. Each runs in one transaction at startup. A migration that changes existing data sets `backup`: an existing store is backed up before it runs.
- `migrations`, at `{ version: 13, up: () => {} },`: 13 made a table for Cloudflare Gateway headers, which the Windows launcher cannot use; 14 removes it again.
- `configureConnection`: Per connection: WAL, full durability, foreign keys. An acknowledged save survives a process crash and a power loss on storage that honors flush requests.
- `openDatabase`: Absent -> fresh v6; v4 -> v5 in place; v5 or legacy stores -> storage migration to v6 (temporary database, validation, durable publication); v6 -> ordinary migrations. Incompatible schema/hash/folder evidence requires explicit account migration.
- `openDatabase › legacySettings`: A settings.db from an offline config migration is a legacy store: merge it.

### `server/src/db/query.ts`

- `query`: Build typed SQLite queries without introducing asynchronous execution into synchronous transactions shared by the server's repositories.
- `SqliteExecutor › run`, at `return { changes: safeNumber(result.changes), lastInsertRowid: safeNum…`: Always read write results as bigint: SQLite can commit an insert before throwing while converting an oversized lastInsertRowid to Number.

### `server/src/db/schema.ts`

- `Integer`: SQLite returns integers as numbers by default. Writes also accept bigint so protobuf int64 values can reach SQLite without passing through Number.
- `Database › relay_nonce`: JSON relay nonce history for one relay key, by SHA-256 digest of the key.

### `server/src/db/transaction.ts`

- `immediate`: Run a synchronous write transaction. The operation must not await: another request could otherwise use the shared connection while the transaction is open.
- `transaction`: Run `body` in a write transaction on `db`, rolling back on any failure. The body runs on the current stack with the caller's services: no other fiber can use the connection while it is open. An asynchronous step inside the body is a defect, and rolls back.

### `server/src/db/values.ts`

- `integer`: Route parameters stay parameterized strings: SQLite applies integer affinity without a lossy conversion of 64-bit identifiers through JavaScript Number.

### `server/src/migrations/activity-folders.ts`

- `LegacyActivityIdCeiling`: Activity ids before version 11 are SQLite row ids, at most one past an imported zwift-offline id, which zwift-offline picks below 2^31. A larger number in a legacy file name or a media row was not handed out by a server: riders could choose these numbers.
- `rebuildActivityTable`: Rebuild activity with AUTOINCREMENT, so a deleted activity's id is never handed out again, and add storage_dir. The sequence starts above every id the database or the legacy export names still mention, ignoring numbers above LegacyActivityIdCeiling.
- `rebuildActivityTable`, at `for (const table of ['activity_image', 'activity_media']) {`: Image and video rows for an activity no server could have created: their files go to orphaned.
- `orphan`: Move a file the migration cannot match into \<rider>/activities/orphaned, never over another file.
- `migrateActivityFolders`: Version 11: one folder per activity (see activity-storage.ts). Runs inside the schema migration transaction. File moves are not transactional, so every step is repeatable: folder names are derived only from the database, and a moved file is not found again at its old path. A FIT export moves only when it matches the canonical payload; files that match nothing go to \<rider>/activities/orphaned and are never deleted.
- `migrateActivityFolders › activities › directory`: No clock fallback: a repeated run must choose the same name.
- `migrateActivityFolders`, at `rmSync(resolve(storage, Legacy.Charts), { recursive: true, force: true…`: Charts are a cache: they are computed again on demand.

### `server/src/migrations/backup-archive.ts`

- `compressBackup › closed`: The abort callback can run before tar has closed the staging files.

### `server/src/migrations/backup-paths.ts`

- `backupPath`: Backup names are also used as directory names.

### `server/src/migrations/backup-snapshot-worker.ts`

- `BackupSnapshotWorker`: One worker per attempt. Its exit is the barrier before the stage can be reused or removed.

### `server/src/migrations/backup.ts`

- `stageBackup`: A private archive input is disposable. The final archive supplies the durability boundary.
- `publishBackup › stagingPrefix`: The storage lock and serial backup runner exclude another publisher for this name.
- `closeCurrent`: Close the current database with its WAL applied, so no sidecar file can be replayed onto the replacement.
- `restoreStorage`: Offline restore. The caller holds the storage lock. A durable marker blocks startup until every required file is in place. The restored database carries the upload pause: a delivery can succeed after its backup was made, so no restored delivery is sent automatically until an operator clears the pause. The restore also ends every session: the backup cannot know which sessions were revoked or which riders were created after it, so the signing key is removed and the next start creates a new one.
- `pauseUploads`: For a manual directory copy: set the upload pause before the first start.

### `server/src/migrations/legacy.ts`

- `legacyPlan`: Legacy stores after a published storage migration. A file is removable only when the migration backup holds its exact bytes, and the database holds its data (or nothing reads it). Changed files, unknown files and orphaned riders are kept.
- `legacyPlan › stored`: The database holds the document; a later change there is newer than the file.

### `server/src/migrations/storage.ts`

- `StorageFile`, at `SecretKey: 'secret-key.txt',`: Signs game tokens and other session tokens; created again when missing.
- `checkpointSource`: Checkpoint a source database completely and confirm that its WAL holds no unapplied changes. A WAL file is never deleted to pass this check.
- `rollbackLegacyImports`: Legacy profile imports that stopped while publishing are rolled back, exactly as the previous release did at startup, before their files are imported.
- `importRiderFiles`, at `if (document === 'profile.bin') {`: Required progression documents must decode; invalid files stop the migration.
- `importRiderFiles`, at ``report.invalidOptional.push(`${name}/${document}`);``: Another credentials key wrote them. The legacy file stays; the rider enters them again.
- `canonicalizeFit`: One canonical FIT payload in activity.fit. Required copies (column and journal) must agree byte for byte; export files are replaceable copies and are created again.
- `finishCompletions`: A completion with done = 0 stopped between its journal and its commit. Its streak snapshot replaces the rider's streaks once, only if the rider files hold the state it was derived from or already hold the snapshot.
- `finishCompletions › rows`: Runs after the rider files are imported: report.documents counts the new rows.
- `migrateStorage`: Version 5 -> 6. The caller holds the storage lock; nothing else uses storage. backup -> import into a temporary database -> validate -> close -> manifest -> atomic rename -> durable manifest. Legacy stores are kept. Tests stop the process after a step with `reached`.

### `server/src/repositories/profile-download.repository.ts`

- `ProfileDownloadRepository`: Download into memory only; the browser must review and publish through ImportsService.

### `server/src/repositories/profile.repository.ts`

- `Profiles › load`: Database reads are short lookups; the asynchronous form keeps session loads uniform.
- `Profiles › save`: The profile and the account names commit together: they cannot differ after a crash.
- `Profiles › save › joined`: Inside a caller's transaction the commit is not known yet: only invalidate.
- `Profiles › invalidate`: Call after any change to the stored profile or account names outside save().

### `server/src/repositories/rider-document.repository.ts`

- `RiderDocuments`: Rider state in the main database. Secrets are encrypted with the credentials key, which stays in a file outside the database: a database backup alone cannot decrypt them.

### `server/src/repositories/settings.repository.ts`

- `SettingsStore › riders`: Read-through caches. This store is the only writer while the server holds the storage lock, so each committed change updates or invalidates its entry.
- `SettingsStore`, at `constructor(`: Settings live in the main database. The store does not close a shared connection.
- `SettingsStore › legacy`: settings.db from before version 6. Offline upgrades write it; the storage migration merges it into the main database.
- `SettingsStore › forget`: Drops the cached overrides of a deleted rider; the row goes with the account.

### `server/src/services/backup.service.ts`

- `make`, at `excludes: [JobType.ArtifactCleanup, JobType.Retention],`: The snapshot copies the database before the files. A job that removes the files of a deleted activity or medium in between would leave the backup with rows and no files.
- `make`, at `if (nightly) {`: Schedule the next night even if this backup fails all its retries.

### `server/src/services/profile-import.service.ts`

- `make › publish`: One transaction replaces the rider documents and account names and records the stage, so a repeated publication after a crash changes nothing. Replaced documents are kept as .bak files in the rider folder.
- `make › recover`: Remove stages that were published or abandoned before a crash. A staged import waits for review; a published stage is never applied twice.
- `make › recover`, at `if (!repositories.filesRepository.existsSync(resolve(folder, 'manifest…`: No manifest can exist before preparation finishes.

### `server/src/services/profile-json.service.ts`

- `ProfileJsonService`: Companion JSON is a separate protocol from protobuf's standard JSON mapping.

### `server/src/services/profile.service.ts`

- `make › forViewer`, at `if (synthetic.has(profile.id) && profile.privacyBits & 4n) {`: The game stands an avatar up to sprint above twice its FTP, so a bot without one sprints at any power. Bots are nobody's personal data; clones of real riders do not set the bit and stay hidden.

### `server/src/services/retention.service.ts`

- `reservationMs`: A media reservation older than its upload token is abandoned.
- `cleanup › plan`, at `for (const entry of await repositories.filesRepository.entriesAsync(ac…`: Folders the migration could not match (activities/orphaned) are kept for the operator.
- `cleanup › apply`, at `for (const table of ['activity_image', 'activity_media'] as const) {`: A preview is only a hint. A reservation may have become ready since then.
- `cleanup › apply`, at `immediate(repositories.db, () => {`: Commit the reservation fence before touching files: a filesystem failure must never roll it back and let an in-flight upload mark a removed file ready.
- `RetentionService`: Storage growth limits. Never removes unfinished deliveries, retry dependencies or the canonical FIT payload: those live in the database and only finished rows qualify.

### `server/src/services/settings.service.ts`

- `make`, at `save: Effect.fn('SettingsService.save')(function* (...args: Parameters…`: A settings change can withdraw consent to a provider: pending deliveries follow.

### `server/src/services/storage.service.ts`

- `reserved`: Compares the way case-insensitive file systems and Windows resolve names: `Ghosts`, `ghosts.` and `ghosts::$INDEX_ALLOCATION` all open the ghosts folder there.
- `make › unlock`: Repeated unlocks are idempotent membership additions, not progression increments.
- `make › attributes`, at `for (const [index, stored] of attributes.entries()) {`: A stored attribute can contain both progress and unrelated settings.
- `make › upload`, at `if (!context.accounts.get(id)) {`: A deleted rider's folder stays gone.
