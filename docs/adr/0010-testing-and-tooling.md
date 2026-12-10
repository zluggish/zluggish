# 0010. Testing and tooling constraints

Tests, smoke checks and scripts depend on facts about platforms and tools that their code cannot show: unref'ed timers, Windows file locking, QEMU speed in CI and protobuf behavior in other languages. They use no external providers and no copies of shared secrets.

## Notes

### `server/scripts/register-svelte.mjs`

- `rootDir`: Scoped CSS class hashes come from the path relative to rootDir. Vite builds from the web package, so source rendering must use the same root or the built stylesheet never matches.

### `server/scripts/screenshots.ts`

- at `import { createWebApp } from '#src/http/web-app';`: Captures the README screenshots from a throwaway server seeded with fictional riders. pnpm --dir server screenshots Images are written to media/screenshots. Nothing is read from or written to real storage, and every outgoing request is refused.
- `random`: The same riders and rides on every run, so regenerated images only change when the UI does.
- `seedActivities`: Rides go through the game API, so charts and power curves come from the real jobs.
- `avatar`: Abstract landscape avatars: friendly, and clearly not photographs of anyone.
- `test "capture README screenshots" › maja`: Setup grants the administrator role, which starts a new identity.
- `test "capture README screenshots" › launcher`: The launcher runs in the game's small window.
- `test "capture README screenshots" › page`: Reduced motion shows charts fully drawn instead of mid-animation.

### `server/scripts/smoke-container.mjs`

- `waitForReady`: ARM64 runs under QEMU in CI, so module loading and configuration evaluation can take more than ten seconds. Wait until the listener is ready.
- `gameFetch`: Exercise the local self-signed game listener without changing global TLS verification.
- `gameFetch › request › headers`: Node joins nothing, so each Set-Cookie stays separate for getSetCookie().

### `server/scripts/smoke-storage.mjs`

- at `import assert from 'node:assert/strict';`: Container check of the production build on legacy storage: storage merge, legacy cleanup, backup, restore with the upload pause, server start and clean shutdown. Run: docker run --rm -i --read-only --tmpfs /tmp --entrypoint node zluggish:test --input-type=module \< server/scripts/smoke-storage.mjs
- `usage`: The first database open migrates: usage reports the merged database.
- `wal`: Shutdown truncates the WAL; offline commands still see every row.
- `gameFetch`: Exercise the local self-signed game listener without changing global TLS verification.

### `server/src/http/client-setup.spec.ts`

- `test "the Linux script trusts the certificate in Zwift and removes the shared one, idempotently" › bin`: Run as "root" with no trust store tools on the PATH, so only the Zwift folder changes.

### `server/src/repositories/apk.repository.spec.ts`

- `verifyV2`: Verify an APK Signature Scheme v2 signature from the spec, without the repository's code.
- `test "swaps the trusted certificate, aligns stored entries and signs with v2" › again`: A second pass over its own output, as after a certificate rotation, keeps the signer.
- `test "points a decoded app at the certificate and declares the new resources"`, at `assert.equal(manifest.match(/android:label="Companion for Zluggish"/g)…`: Android names the launcher entry after the activity first, so the app and its launcher both say Zluggish.

### `server/src/repositories/credentials.repository.spec.ts`

- `test "credentials from another key or damaged bytes are unreadable, never garbage"`, at `for (let attempt = 0; attempt < 200; attempt++) {`: CFB8 is unauthenticated: only the strict UTF-8 check tells a wrong key from real credentials.

### `server/src/repositories/toolchain.repository.spec.ts`

- `test "a tool stopped by a signal says which signal"`, at `if (failure.memory === null) {`: Without an out-of-memory kill counted by the memory controller, the signal alone proves nothing.
- `test "before Java is installed, the heap is read from -Xmx in the environment"`, at `await withEnvironment({ ...noHeapOptions, PATH: '', JAVA_TOOL_OPTIONS:…`: An empty PATH hides any system Java.

### `server/src/repositories/workout-publication.repository.spec.ts`

- at `for (const boundary of [1, 2, 3, 4, 5, 6, 7]) {`: Real subprocess exits bypass catch/finally and leave SQLite to recover its WAL.

### `server/src/world/peloton.spec.ts`

- `pool`: Peloton only calls pool.profile(id, spec); skip the constructor, which reads asset files.
- `test "peloton tick output is independent of the per-tick decode cache"`, at `for (const state of left) {`: Mutating output must not leak into the next tick through the cache.

### `server/src/world/pro-build.spec.ts`

- `test "the avatar size follows the BMI and keeps the face and skin bits"`, at `assert.equal(sizedBodyType(2131, 90, 1700, false), (2131 & ~SIZE_MASK)…`: Women have only two sizes.
- `test "a blob rider rides at your W/kg times its strength and stands at its specialty multiple of your FTP" › standsAtYourPower`: Zwift stands an avatar above twice its FTP; the bot rides at powerScale times your power.

### `server/src/world/riders.spec.ts`

- `test "riders file entries carry their rank, specialty and a build that fits it"`, at `assert.deepEqual(pool.traitsOf(sprinter.id), { rank: 1, specialty: 'sp…`: Without a rank the place in the file counts: second among the men.

### `server/src/world/state.spec.ts`

- `test "responses split nearby riders at the same boundaries as re-encoding each packet" › state`, at `x: index * 997,`: Spread values across varint widths so the states differ in encoded size.

### `server/tests/browser/game-app.spec.ts`

- `signIn`, at `assert.equal(await page.getByText('Unsaved changes').count(), 0);`: A sign-in password is not a setting, so the form must not report unsaved changes.
- `posted`: Inspect the native request while preventing the browser's external protocol handler.

### `server/tests/browser/web-app.spec.ts`

- `origin`: Loopback URLs are secure contexts even over HTTP. Only the socket uses loopback here.
- at `await navigate('Settings');`: Menu links stay active during a load. Back must replace the queued Profile destination with Settings, without adding a history entry.
- at `assert.equal(await page.getByText(/Ghosts turned (on|off)\./).count(),…`: The mutation finishes once, then the final destination loads. Its success message must not leak into the destination's UI.

### `server/tests/load/persistence.ts`

- at `import { makeAppRuntime } from '#src/layers';`: Repeatable persistence and riding-latency load test. Run with `pnpm test:load`. It drives the riding path in process, finishes a group of riders at once while others keep riding, and can add a slow disk, large media and a slow provider. Pass --backup-mb to stage that much data for a backup during the completion phase.
- at `'full-fsync': { type: 'boolean', default: false },`: macOS fsync() does not flush the drive cache; F_FULLFSYNC does. SQLite uses it with this pragma, which makes each commit pay a real flush.
- at `if (slowDisk > 0) {`: A slow disk delays every flush. Synchronous flushes block the caller, just as a slow fsync does; asynchronous flushes wait off the main thread.
- `reader`: A long reader keeps a snapshot open across the burst; checkpoints cannot pass it.

### `server/tests/medium/accounts-workflows.spec.ts`

- `test "choosing a rider without a password fails on the rider list" › chosen`: The rider only learns that login failed; the administrator gets the recovery steps in the log.
- `test "a full session store still lets the game sign in, refresh and log out" › logout`: A launcher cookie is still honoured on these endpoints, so logout ends that launcher's session.

### `server/tests/medium/auth.spec.ts`

- `test "one rider’s parallel password changes leave password slots for other users’ sign-ins"`, at `while (settled + waiting < 8) {`: Every change has either been answered or is holding a password slot.
- `test "game token lifetimes and purposes survive the Zwift template and nosecret wrapper"`, at `await profile(wrap({ ...access, exp: access.exp + REFRESH_SECONDS }),…`: Editing the public wrapper cannot extend the authenticated deadline.

### `server/tests/medium/backup.spec.ts`

- `test "a restore ends every session issued before it, including one for a reused player ID"`, at `rmSync(resolve(f.config.storageDir, String(later.player_id)), { recurs…`: As after a restore onto empty storage: nothing keeps the vanished rider's ID from being given out again.
- `test "a restore ends every session issued before it, including one for a reused player ID"`, at `try {`: Closed in the test, not in an after hook: the fixture's own cleanup removes storage first, and Windows cannot remove a folder while this database is still open.
- `test "the files of an activity deleted during a backup stay until the backup is done"`, at `t.after(() => release.resolve());`: A failed assertion must not leave the snapshot waiting.

### `server/tests/medium/compatibility-workflows.spec.ts`

- `test "all rider state files stage, cancel, publish and recover with durable backups" › repeated`: A crash after the publication commit leaves its stage behind: recovery removes it, and the stage cannot apply a second time.
- `test "automatic sync deadline aborts provider work and never publishes a late response" › keepAlive`: Keep this test alive until the unref'ed AbortSignal timer fires.

### `server/tests/medium/durability.spec.ts`

- `test "a request that saves waits for the flush before its response; a read does not"`, at `t.after(() => Effect.runPromise(durability.close()));`: The fixture disposes the runtime first: the close runs on the service itself.
- `test "a delivery flushes its sending state before the provider request"`, at `t.after(() => Effect.runPromise(durability.close()));`: The fixture disposes the runtime first: the close runs on the service itself.

### `server/tests/medium/held-writes.spec.ts`

- `held`: Send the headers and half the body, and hold the rest until released. Resolves `reading` once the server has started reading the body, which is after it has identified the rider.

### `server/tests/medium/imports.spec.ts`

- `test "F12 app reconstruction removes a stage whose restore already committed"`, at `f.accounts.db.exec('BEGIN');`: Simulate a process stopping after the publication transaction, before the stage removal.

### `server/tests/medium/jobs.spec.ts`

- `test "a delivery lease expiry does not authorize a second send"`, at `await sent.promise;`: The send follows a durable flush, which can take more than one tick on slow file systems.

### `server/tests/medium/listener.spec.ts`

- at `await test('Node adapter serves HTTPS, binary bodies, forms, and actua…`: These integration tests intentionally bind loopback ephemeral ports only.

### `server/tests/medium/matrix.spec.ts`

- `test "Matrix transport relays new room chat and keeps one device across restarts"`, at `if (process.platform !== 'win32') {`: Windows has no POSIX permission bits to check.

### `server/tests/medium/migration.spec.ts`

- `test "version 12 adds launcher access groups to an existing database without touching riders"`, at `assert.equal(existsSync(resolve(f.storage, 'backups')), false);`: A schema-only migration takes no backup.

### `server/tests/medium/one-time-password.spec.ts`

- `test "a one-time password only lets the rider choose their own password" › token`: The game cannot ask for a new password, so both game sign-ins refuse the one-time password.

### `server/tests/medium/protocol.ts`

- `assertProtocol`, at `assert.equal(message.$unknown, undefined);`: A HTML error page with a 200 status must not pass as a protocol response.

### `server/tests/medium/query-plans.spec.ts`

- at `await test('the main queries use an index on several years of history'…`: Several years of history for five riders, and the main reads against it. Every main query must search an index; a plain SCAN of a large table fails the test.

### `server/tests/medium/retention.spec.ts`

- `storage`, at `write(resolve(folder, 'activities', 'orphaned', '3 - 2026-08-15-09-10-…`: Files the folder migration could not match are kept for the operator.
- `storage`, at `write(resolve(folder, 'ride-recovery.bin'), 'samples', 400 * day);`: Unfinished ride recovery data is never a cleanup candidate, however old.

### `server/tests/medium/review-reliability.spec.ts`

- `test "reopened delivery queues mark interrupted sends ambiguous and honor disconnection"`, at `try {`: Windows cannot remove the fixture directory while the reopened SQLite handle is live. Scoped cleanup runs before runtimeFixture's after hook, including on assertion failure.

### `server/tests/medium/ride-recovery.spec.ts`

- `riding › recovery`: The fixture disposes the runtime first: the close runs on the service itself.

### `server/tests/medium/ride.spec.ts`

- `test "an authenticated TCP reconnect replaces the old socket and exclusively receives queued updates"`, at `f.world.enqueue(create(WorldAttributeSchema, { payload: Buffer.from('b…`: Internal producers bypass HTTP validation; a single update must still never overflow the length prefix or consume the receiver's next sequence.
- `test "an authenticated TCP reconnect replaces the old socket and exclusively receives queued updates" › heartbeat`: Closing the superseded socket must not remove ownership of the replacement.
- `test "an authenticated TCP reconnect replaces the old socket and exclusively receives queued updates" › relay`: Exceptions raised on a timer tick must close only this stream.
- `test "world attribute ingress bounds raw and rewritten updates while preserving ordinary updates" › rewrittenOversized`: Fits the raw limit, but the server's timestamp/expiry fields push it over.
- at `await test(`: Port 0 is confined to this test adapter; operator configuration rejects it.
- `test "live relay pairs Companion, replies to stateless UDP messages and shares subsequent riding state with HTTP" › udpAddress`: UDP bind is asynchronous; TCP listen notification does not imply UDP readiness.
- `test "live relay pairs Companion, replies to stateless UDP messages and shares subsequent riding state with HTTP" › probe`: Python protobuf exposes an empty state when this field is absent. The TypeScript decoder leaves it undefined; these messages still need replies. Write the wire fields directly: toBinary enforces required state, whereas real clients can omit it and fromBinary accepts its absence.
- `test "live relay pairs Companion, replies to stateless UDP messages and shares subsequent riding state with HTTP"`, at `if (sequence === 19) {`: Queue a captured packet before the next valid request. It must produce no response or counter change; the next response still has sequence 1.
- `test "live relay pairs Companion, replies to stateless UDP messages and shares subsequent riding state with HTTP"`, at `for (const [connection, sequence, expected, implicit] of [`: Exercise implicit input sequences and return to an earlier UDP connection. Each connection retains its own output sequence instead of restarting it.

### `server/tests/medium/simulation.spec.ts`

- `test "riding, ghost and bookmark loads, blobs, recovery and logout make no synchronous file calls" › recovery`: The fixture disposes the runtime first: the close runs on the service itself.

### `server/tests/medium/storage-migration.spec.ts`

- `profile`: A profile with a 64-bit identifier and a field this release does not know (field 900, varint 7): the merge must keep the exact bytes.
- `test "legacy credentials written with another key are reported and left in place"`, at `while (true) {`: CFB8 has no authentication, so a wrong key can occasionally produce valid UTF-8 with two lines. Choose a key that this decoder definitely rejects so the migration case is deterministic.

### `server/tests/medium/storage.spec.ts`

- `test "achievement unlock and multi-field game storage survive repeated reads without duplicates"`, at `assert.equal(storage.attributes.length, 2);`: The filter uses protobuf field numbers, not array positions.

### `server/tests/medium/support.ts`

- `mediumFixture › empty`: Runtime lifecycle tests must not schedule real release checks against external providers.
- `mediumWeb › headersFor`, at `if (data instanceof Uint8Array) {`: Fetch sets the multipart boundary itself; raw bytes go up as a file.
- `mediumWeb › hold`: A request whose body stops after its first byte until `release`, like a slow upload. `reading` settles once the server has started on the body and the request has had time to reach the point where it waits for the rest.
- `mediumWeb › hold › headers`: A browser states the length up front, so the body limit leaves reading the body to the handler.
- `mediumWeb › hold › init`: Node needs half duplex to send a streamed body.

### `server/tests/medium/tls.spec.ts`

- `test "an explicitly supplied shared certificate still warns and cannot be downloaded" › cryptoRepository`: Simulate the old fingerprint without keeping a copy of the shared certificate or key in the test.
- `test "riders download the certificate and setup scripts, and only administrators rotate it"`, at `assert.equal(next.certificate.subject, rotated.certificate.subject);`: Rotation keeps the server's name, so setup scripts find what they installed before.

### `server/tests/medium/web-app-hardening.spec.ts`

- `test "a public URL pins the accepted origin and marks https cookies Secure"`, at `assert.equal(await responseStatus(check('https://local:8080')), 403);`: The request host no longer decides: only the configured address passes.
- `test "behind a trusted proxy, sign-in attempts count per forwarded client and forged headers are ignored" › signIn`: Failures use unknown names, so only the per-client limit applies and not the per-account one.
- `test "imported activities without completion records rebuild missing charts from their FIT payload"`, at `f.effects.runSync(ActivitiesService.use((service) => service.ownDetail…`: Repeated detail requests must share the same pending chart job.
- `fastPasswords`: Stand-in password hashes, so tests that count attempts do not spend seconds in argon2.
- `test "a web session cannot keep guessing its account password to change it or confirm" › admin`: Confirming draws from the same budget. Administrators are not asked for a current password, so changing it spends none.
- `test "large upload caps apply only to signed-in callers, so anonymous bodies are refused before they are read" › forged`: A self-chosen CSRF pair passes the double-submit check but is not a session.

### `server/tests/medium/workouts.spec.ts`

- `test "F07 automatic login deadline cancels provider work without replacing the cached schedule" › keepAlive`: AbortSignal's timer is unref'ed; keep the test alive until the deadline fires.
- `test "a TrainingPeaks export folder inside server storage cannot copy another rider's workouts" › link`: A link outside storage resolves to the same folder; a junction needs no privileges on Windows.

### `server/tests/medium/zwift-android.spec.ts`

- `test "an administrator uploads a Zwift APKM in chunks and follows the build" › base`: Android 7 is too old for the standalone app, so the build stops at the check, before any Java tools download.
- `test "the server builds a Zwift download only when Zwift signed every APK in it" › base`: Android 7 is too old for the standalone app, so an accepted download stops at that check.

### `server/tests/support/apk.ts`

- at `import assert from 'node:assert/strict';`: Small APK fixtures: a binary manifest and zip archives, built by hand so tests need no Android tools.
- `binaryManifest › strings`: Attribute names first, so their indices line up with the resource map.
- `zip`: A zip archive. Deflated entries use a data descriptor, as many tools write them, to check that copies drop it.
