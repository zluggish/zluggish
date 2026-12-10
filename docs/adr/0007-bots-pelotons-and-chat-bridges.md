# 0007. Bots, pelotons and chat bridges

Bot riders should look and behave like real ones: their build and FTP decide how the game draws them and when they stand up to sprint. Chat bridges are optional and must never delay a ride.

- External chat work is bounded and detached from the ride tick.
- The Matrix bridge never posts plain text into an encrypted room.
- Random draws stay in event order, so a seeded simulation is reproducible.

## Notes

### `server/src/repositories/matrix.repository.ts`

- `text`, at `body: Schema.String.check(Schema.isMinLength(1)),`: Edits repeat the message with a "\* " prefix; relaying them would duplicate chat.
- `MatrixRepository › openMatrixTransport › connected`: Set after the first sync, once the room's encryption state is known.
- `MatrixRepository › openMatrixTransport › login`: A stored session keeps one device; logging in on every start would add a new device each time.
- `openMatrixTransport › poll › query`, at `filter: JSON.stringify({`: Filters only accept room IDs, so this follows the join that resolves an alias.
- `MatrixRepository › openMatrixTransport › poll`, at `if (!since || item.type !== 'm.room.message' || item.sender === userId…`: The first sync replays history; only newer messages are chat.
- `MatrixRepository › openMatrixTransport › presence`, at ``void request(Schema.Unknown, 'PUT', `/presence/${encodeURIComponent(us…``: Many homeservers disable presence; a refused update changes nothing for riders.
- `openMatrixTransport › run › joined`: Joining also accepts an invite and resolves a room alias.
- `MatrixRepository › openMatrixTransport`, at `if (encrypted) {`: The bridge has no end-to-end encryption, so it never posts plain text into an encrypted room.

### `server/src/services/chat-bridge.service.ts`

- `make › open`: A chat connection. All external work is bounded and detached from the ride tick.
- `make › open › pending`: Open admits at most 100 sends; close permanently stops admission. Each settled send releases one slot.

### `server/src/services/matrix.service.ts`

- `make › bridge › chat`, at `deliver: (content, sender) =>`: A Matrix message has no per-message username, so the sender leads the text.

### `server/src/world/blob-mode.ts`

- `BlobBehavior`: Group mode only; rider effort, dropping and trail readiness are independent. Gesture/automatic turn enters a mode; strict expiry returns to normal.

### `server/src/world/blob.ts`

- `BlobRider`: Effort: normal -> approach -> pull -> normal (or abort without a leader/toast). Dropping independently peels a leader to its new slot; blocked independently accumulates collision time and resets after avoidance. Neither owns group mode.
- `Blob › roads`: Static road assets load once; blobs are rebuilt on the riding path.
- `Blob › assign › pending`: Keep unchanged scattered positions with their riders before assigning new slots.

### `server/src/world/geometry.ts`

- `Trail`: Recent road geometry measured in metres. A road/lap boundary never interpolates road coordinates.
- `Trail › sample`, at `state.x = lerp(a.state.x, b.state.x, fraction);`: World coordinates remain continuous through a junction, even when roadTime changes units.

### `server/src/world/gestures.ts`

- `GestureDirector`: Per tick: observe edges -> enqueue -> discard expired -> admit by global/per-rider cooldown -> emit. Surging and frontSince are separate observation latches. Random draws remain in event order so seeded simulation stays reproducible.

### `server/src/world/peloton.ts`

- `Peloton`: Followers use cumulative route distance, including grade and bounded relative motion. Slot shuffles are synchronous swaps admitted by nextShuffle; replay wrap is owned by Simulation.tick. previous=null initializes motion, not a paused rider state.
- `Peloton › decoded`: Decoded pacer states of the current tick only; riders cluster on a few indices.
- `Peloton › tick › a`: a and b are only read: interpolate() clones before it mutates.

### `server/src/world/pro-build.ts`

- `SPECIALTIES`: The build and strength of a bot rider, from its specialty and its place in the rankings. The game stands an avatar up to sprint above twice the FTP of its profile, and draws its body from the body type. A blob rider rides at your W/kg scaled by its strength, so it feels like your ride; its FTP is set so it stands up only when you go past a multiple of your own FTP that suits its specialty.
- `PLACEHOLDER_WEIGHT_G`: The riders file fills unknown riders with 64 kg at 176 cm.
- `SIZE_MASK`: The body type bits that choose the avatar size; the others pick the face and skin.
- `MALE_SMALL_BMI`: Zwift's avatar sizes by BMI: men small below 21 and large above 26, women small below 22.
- `sizedBodyType`: The body type with its size chosen from the BMI, as the game does for your own avatar.
- `BlobRiderFigures › ftp`: The FTP of its profile, which decides when the game stands it up.

### `server/src/world/recording.ts`

- `Recording`: Ghost file with its states kept as encoded bytes plus a few typed-array columns for searching. A decoded PlayerState costs about 13x its wire size, so states are decoded on demand only.

### `server/src/world/riders.ts`

- `RiderPool`, at `this.ranks.set(spec, typeof spec.rank === 'number' && Number.isFinite(…`: An explicit rank, such as a place in a pro ranking, wins over the place in the file.
- `RiderPool › customizeGhost`, at `for (const field of [`: Merge through protobuf to keep the generated scalar types intact.
- `RiderPool › profile`, at `if (this.ranks.has(source) && isPlaceholderBuild(profile.weightInGrams…`: Riders file entries without real data get a build that suits their specialty.
- `RiderPool › profile › body`: Keep the face and skin of the riders file; the size follows the build, never chance.
