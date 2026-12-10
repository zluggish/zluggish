# 0003. Activity completion and third-party delivery

Saving a ride and sending it to other services are separate. One transaction commits the activity, its FIT payload, progression and the jobs that follow. Provider requests, FIT processing and file writes happen after the commit.

- A completed activity is immutable.
- A delivery is marked `sending`, durably, before the provider can receive anything.
- A delivery with an unknown result is not retried automatically, because no provider is verified to reject duplicates. An operator or rider decides.
- Consent is checked again just before sending.

## Notes

### `server/src/dtos/meetup.dto.ts`

- `inputChanges`: Changes to a meetup: every field is optional, but `culling` and `description` keep their defaults.
- `meetupVisibleTo`: A private meetup is open to its organizer and invitees only.

### `server/src/dtos/workout.dto.ts`

- `storedEntrySchema`: Loose on purpose: unread provider fields must survive a rewrite.

### `server/src/http/routes/activities.ts`

- `activityRoutes`, at `yield* rideCompletionService.end(user.player_id, id);`: The final save happened, now or in an earlier request: the web app may delete the ride.
- `activityRoutes › fileId`: Charts come from the canonical FIT payload. A missing chart is created by a job; the details omit fitness data until it is ready.

### `server/src/http/routes/integrations.ts`

- `integrationRoutes`, at `return yield* Effect.gen(function* () {`: Any failure of the official service means "no device": the client carries on without it.

### `server/src/http/routes/records.ts`

- `recordRoutes › races`: Absent -> accumulating by subgroup/rider -> pruned on a later POST after one hour. GET is observational.
- `recordRoutes`, at `if (!signedIn) {`: Callers without an account still see names and times, but not body or activity data.

### `server/src/http/routes/ride-completion.ts`

- `rideCompletionRoutes`: Only these native requests may use a completion permission. They never set rider context.

### `server/src/repositories/activities.repository.ts`

- `columns`: Activity columns without the FIT payload: lists and details never need it.
- `ActivitiesRepository › storageDirectory`: The owner and folder name of an activity. The name is assigned on first use and never changes afterwards, even when the client edits the start date of a draft.
- `ActivitiesRepository › fit`: The canonical FIT payload; export files are replaceable copies.
- `ActivitiesRepository › insertActivityImage`: Media rows are reserved before their file exists: reserved -> ready | failed. Cleanup removes abandoned reservations and their files.

### `server/src/repositories/completion.repository.ts`

- `Completions`: One record per completed activity. The payload is the activity without FIT bytes: activity.fit holds the canonical payload. A record exists only after the completion transaction commits.

### `server/src/repositories/fit-decoder.repository.ts`

- `fitLimits`: Bounds on the FIT files that charts and power curves decode. A day-long ride recorded once a second has under 100,000 records, about a million values and a few MiB. The game, exports and uploads keep larger files unchanged.
- `BoundedStream`: Counts the records and values the decoder reads, including messages the profile does not know and the message listener never sees. The decoder peeks at each record header once, and every field, header byte and definition byte goes through readValue.

### `server/src/repositories/fit.repository.ts`

- `FitRepository`: One FIT worker thread with a bounded queue of pending tasks. The worker starts on first use and does not keep the process alive.
- `FitRepository › run`, at `if (bytes.byteLength > fitLimits.bytes) {`: Refuse a file too large for any real ride before it reaches the shared worker.
- `FitRepository › run › copy`: The caller keeps the canonical payload. Copy it into a dedicated buffer and transfer that buffer, so the worker owns it without a second copy.
- `fitWorkers`: Process-wide pool: FIT processing is CPU work shared by all runtimes.

### `server/src/repositories/fitness.repository.ts`

- `FitnessRepository › deleteActivityPowerCurve`: A repeated power-curve job replaces its own rows.

### `server/src/repositories/garmin.repository.ts`

- `oauth1`, at `mfa_token: Schema.optional(Schema.NullOr(Schema.String)),`: Python garth writes absent optional fields as null.
- `GarminRepository › saveAuthorization`: Authorization stays in memory until the owning browser attempt is validated.
- `GarminRepository › uploadGarmin`: Garmin rejects a duplicate import with 409: the activity is already there.

### `server/src/repositories/records.repository.ts`

- `RecordsRepository › riderSegments`, at `if (sport !== null) {`: A missing sport decodes as cycling (0), as the protobuf default.

### `server/src/repositories/strava.repository.ts`

- `keepFresh`: Strava rotates the session cookie as it is used; keeping the newest value keeps the login alive.
- `waitReady`: Remote upload accepted -> processing -> success or error/empty/timeout; bounded to 60 polls.
- `StravaRepository › uploadPaid`: A failed token refresh happens before the upload request: it is a refusal.
- `StravaRepository › uploadFree`, at `try {`: The upload form is read before anything is sent: a failure here is a refusal.

### `server/src/repositories/uploads.repository.ts`

- `UploadsRepository`: Delivery records, separate from completion. pending -> sending (attempt token) -> sent | failed | ambiguous; pending | failed | ambiguous -> cancelled. Only the attempt that committed sending records its result. Records outlive their jobs.
- `UploadsRepository › begin`: Commit sending before the provider request.
- `UploadsRepository › record`: Record the outcome of this attempt. A confirmed result also resolves an attempt that another handler marked ambiguous after the lease expired.
- `UploadsRepository › finished`: Old confirmed or cancelled deliveries. Failed and ambiguous ones wait for a decision.
- `UploadsRepository › requeue`: A rider's request to upload again. A delivery that was sent starts over, so a multi-request provider creates a new remote activity instead of updating the earlier one.
- `UploadsRepository › interrupted`: At startup no request is in flight: an earlier send has an unknown result.
- `UploadsRepository › retry`: Failed deliveries, and ambiguous ones only on explicit request, become pending.

### `server/src/services/achievement.service.ts`

- `AchievementService`: Per rider, missing file bootstraps saved-game unlocks; membership only grows through threshold/report events. Import replaces this state externally; reads may backfill routes.

### `server/src/services/activities.service.ts`

- `forViewer`: The activity as viewer may see it: a public summary hides sensitive fitness data.
- `forViewer`, at `return create(ActivitySchema, {`: Construct a public summary: unknown/future protobuf fields must not leak either.
- `playbackIdPattern`: Matches the IDs the playback upload creates, so a payload cannot name another file.
- `make › receiveMedia`: issued -> receiving -> consumed; a failed write releases the claim for retry. Validate again after reading the body: deleting the activity must not recreate its media.
- `make › receiveMedia`, at `if (!repositories.activitiesRepository.mediaState('activity_media', id…`: The file is durable before the row is ready. The activity can be deleted while the write runs: then the file is removed, not kept as an orphan.
- `make › finalized`: A completed activity is immutable: the same save returns the existing result; a changed payload or FIT payload is a conflict.
- `make › saveInTurn`: Saves from requests run one per event-loop turn: a group of riders that finish together cannot hold the main thread for the whole group.
- `make › complete`: One transaction commits the activity, its canonical FIT payload, progression, the completion record, delivery records and the jobs that publish optional artifacts. Provider requests, FIT processing and file writes run after the commit.
- `make › complete › committed`, at `if (finalized(activity)) {`: A concurrent finalization committed first: return its result unchanged.
- `make › complete › state`: The ghost recording is an optional artifact from memory: written after the commit, off the main thread. A crash before the write loses only the recording.
- `make › deleteActivity`: The rows go in one transaction with a cleanup job; the job removes the files. Historical streak and power-curve contributions stay.
- `make › own`: A rider's own activities for the web app. The rider owns them, so fitness privacy does not apply.
- `make › chartFile`, at `if (!repositories.activitiesRepository.fit(activity)?.fit?.length) {`: Imported activities can have a canonical FIT payload without a completion record.
- `make › publish`: Write a job result to an attempt-specific path. Only the current claim publishes it, and only while its activity exists.
- `make › fitJob`: A FIT file too large to process fails its job at once: another attempt cannot succeed.
- `make › registerJobs`, at `run: async (job) => {`: Jobs queued before the activity folders carry no directory: the folder migration removed their files.
- `make › registerJobs`, at `register('rider_cleanup', {`: A deleted rider's folder: activities, exports, media and the avatar. Player IDs are never reused, so the folder cannot belong to a newer rider. Playback recordings live in the shared playbacks folder; the deletion lists their IDs. Jobs queued before that carry no list.
- `make › registerJobs`, at `register('completion_deliveries', {`: Legacy completions finished by the storage migration create their deliveries at runtime, where the operator configuration is known.

### `server/src/services/events.service.ts`

- `make › notifications`: Listing expiry only hides notifications. Updates can mark read or unread; meetup edits reset unread and invite removal deletes the corresponding rows.
- `make › saveEvent`: Store a meetup with its invite counts. Runs inside the caller's transaction.
- `make › respondToInvite`: Any existing decision may change. The organizer remains accepted when updating the invite list; retained invitees keep decisions, new invitees start pending.

### `server/src/services/goals.service.ts`

- `make › progress › actual`: Companion expects both fields to carry the selected goal metric.

### `server/src/services/integrations.service.ts`

- `make › authorizeGarminSession`: Session-keyed authorization: login -> mfa -> verifying -> committed/removed. A replacement attempt fences both old callbacks and token-file publication.

### `server/src/services/records.service.ts`

- `make`, at `backfillRoutes: Effect.fn('RecordsService.backfillRoutes')(function* (…`: Record route badges the rider already holds as ridden routes.

### `server/src/services/ride-completion.service.ts`

- `make › protectRelay › write`: Each relay key has its own row, so a reservation rewrites only this key's history.
- `make › protectRelay › write`, at `try {`: Runtime HTTP writes normally use an asynchronous WAL flush. Relay sends are synchronous: the reservation must survive power loss before send().
- `make › protectRelay`, at `write(current);`: Reserve the key before accepting any traffic, including before a crash.
- `make › riding`: Whether the game may still save this activity, so deleting it now would lose the ride.
- `RideCompletionService`: A disabled rider's completion permission is deliberately not a normal identity.

### `server/src/services/streak.service.ts`

- `fromProfile`: Streaks before streaks.bin existed live in the profile.
- `period`: Invalid dates are ignored; older dates retain the existing same-week behavior.

### `server/src/services/uploads.service.ts`

- `automaticAmbiguousRetry`: Provider duplicate behavior. An ambiguous delivery retries automatically only for a provider that reliably rejects duplicates or accepts an idempotency key. No provider is verified yet, so every ambiguous delivery needs an operator decision.
- `Attempt`: One delivery attempt. Steps of a multi-request provider persist before the next request.
- `checked`: Throws DeliveryRefusedError when the response proves that the provider rejected the request.
- `make › rememberRemote`: Remember the id of the activity a provider created; a failure is only reported because the upload already happened.
- `make › request`: Upload a finished activity on the rider's request. A sent or ambiguous delivery uploads again only with `again`: the provider may already hold the activity.
- `make › uploadPayload`: Imported and older finished activities may predate completion records. Reading their metadata must not replay completion rewards or automatic deliveries.
- `make › retry`: Failed deliveries become pending. Ambiguous ones need explicit confirmation: the provider may already hold the activity.
- `make › revoke`: After a consent or credential change: cancel pending deliveries to providers that are no longer configured. A delivery job checks consent again before it sends.
- `make › startNow`: Startup: no request is in flight, so an earlier send has an unknown result.
- `make › deliver › start`: Check the claim, the delivery and consent, and commit sending, in one short transaction. A replacement handler never sends a delivery that is sending.
- `make › deliver`, at `await repositories.durabilityRepository.flush();`: sending must survive a power loss before the provider can receive the activity.
- `make › deliver`, at `if (error instanceof UnreadableCredentialsError) {`: Unreadable credentials stop the delivery before anything is sent.
- `make › deliver`, at `repositories.uploadsRepository.record(activity, provider, token, outco…`: The provider result is the truth even when the lease expired during the request.
- `make › garminPhotos`: Ride photos are opt-in: with `uploads.garmin.photos.enabled` off, Garmin gets only the FIT file.
- `make › photosNow`: Ready photos and videos only: a reserved row may have no complete file yet.
- `make › forGarmin`: The device is opt-in: with `uploads.garmin.device.enabled` off, Garmin gets the file of the game, and the chosen model and serial number are kept so they survive turning the setting back on.
- `make › zwift`: Two requests: create the official activity, then upload its FIT data. The remote identifier is stored before the upload, so a retry uploads to the same activity and never creates a second one because only the upload failed.
- `make › zwift › official`: A profile read has no remote effect: any failure before creation is a refusal.
- `make`, at `start: Effect.fn('UploadsService.start')(function* () {`: Startup: no request is in flight, so an earlier send has an unknown result.
- `UploadsService`: Only one planned workout for the activity's day, or an exact unique title, pairs.

### `server/src/services/workout.service.ts`

- `make › storedOf`: Unmodified stored entries, including fields the schema does not read.
- `make › syncNow`, at `try {`: The rider's FTP and power zones: a failure here must never fail the sync itself.
- `syncNow › entries › ordered`: Preserve interleaved exercise and text-event order while replacing only the root ID.
- `make › syncNow`, at `repositories.workoutPublication.publish(pendingFiles);`: Publication is synchronous: no request can observe new metadata before all files exist.
- `make › importBridge`, at ``if (inStorage === '' || (inStorage !== '..' && !inStorage.startsWith(`…``: Server storage holds every rider's private files, so an export folder never reads from it.

### `server/src/world/fit-device.ts`

- `GARMIN_MANUFACTURER`: Garmin, the manufacturer that Garmin Connect expects for an Edge.
- `defaultSerial`: A serial number of one's own for each rider (FNV-1a of the player id), so that the riders of a server do not share a device.
- `patchDeviceIdentity`: Rewrite the manufacturer, product and serial number in every file_id and device_info message, in place, so that Garmin Connect takes the activity for one recorded on that device. Nothing else changes, and the CRC is made right again (the game writes a CRC of 0). Returns the file unchanged, with 0 messages patched, when it is not a FIT file that can be walked to its end.
- `patchDeviceIdentity › bytes`: Anything after the CRC is dropped, as the game sometimes appends bytes to a finished file.
- `patchDeviceIdentity › little`: A definition message: reserved byte, architecture, global message number, then the fields.

### `server/src/world/workout-summary.ts`

- `MAX_REPEATS`: Refuse an IntervalsT repeat count beyond it: it is not a workout anymore.
- `ZONE_LIMITS`: Coggan zone ceilings as fractions of FTP; Z1 is below the first, Z7 at or above the last.
- `UNKNOWN_FRACTION`: Power of steps whose target we cannot know (FreeRide, MaxEffort).
- `labelOf`: First textevent child with a non-empty message; its text labels all segments of the step.
- `segmentsOf › one`: Cooldown and Ramp may go down: PowerLow is where the step starts and PowerHigh where it ends.
- `segmentsOf › mean`: A target range ("ride anywhere in this band"): flat at the mean, with the band kept for display.

### `web/src/app/Connections.svelte`

- `saved`: The settings the server holds, so a tile does not change before its choice is saved.
- `saveDeviceSetting`: The device is opt-in; the chosen model and serial number stay while the setting is off.
- `pressedBackdrop`: Set on press, so dragging a text selection out of a field does not close the dialog on release.
- `status`: Connected means finished rides (or workouts) reach the service. Saved credentials alone do not count.
- `closed`: Escape, the close button and the backdrop all end here, so the page never shows a message meant for the dialog.
- at `$effect(() => {`: The Strava callback opens the dialog before connections load, so it waits until there is something to show.
- at `if (connections?.strava.cookie && saved.stravaMethod === 'free') {`: Verification is not stored, so a saved session cookie is tested again whenever the page opens.
- at `event.preventDefault();`: Cancelling the keydown stops the dialog closing too, so Escape backs out one step at a time.
