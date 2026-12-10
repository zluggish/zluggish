# 0006. Zwift client protocol and world simulation

The Zwift client cannot be changed, so the server follows its behavior, including the parts that look wrong. The simulation must keep running when one tick, load or rider fails.

- A TCP connection ID is never reused, so a nonce is never repeated after a restart.
- Per-key and per-rider state is bounded.
- Large files are streamed, and ride history is kept encoded to save memory.

## Notes

### `server/src/http/app.ts`

- `createGameApp`, at `if (runtime.effects.runSync(durability.changes()) !== before) {`: A save is acknowledged by its response: the WAL is flushed before it leaves.
- `createGameApp › variantResponse › names`: Answer each distinct name once so repeating a name cannot multiply the response.
- `createGameApp › variantHeaders`: The Zwift client expects this content type, but the body echoes request strings. Keep browsers from sniffing or running it as a document on the game origin.
- `createGameApp › variantBodyLimit`: The client asks for a few hundred flag names (about 9 KB), so a small limit leaves ample room.

### `server/src/http/file-response.ts`

- `byteRange`: A single `bytes=` range, as the game requests for large mochi files. Anything else is served in full.
- `fileResponse`: Respond with a file on disk, streamed instead of read whole, honouring a single byte range. Callers check that the file exists and may be served; headers are added to every response.

### `server/src/http/game/calendar.ts`

- `startTime`: Schedule timestamps use an hour-only offset, which Date.parse does not accept.

### `server/src/http/game/results.ts`

- `routes`: Explicit browser routes only. Protocol APIs and the native handoff are excluded.

### `server/src/http/protobuf.ts`

- `parseProtobuf`, at `toBinary(schema, message);`: Decoding accepts absent proto2 required fields; serialization validates them.

### `server/src/http/routes/assets.ts`

- `assetRoutes › serve`, at ``appRoutes.get(`${prefix}/*`, (c) =>``: Streamed: mochi route videos are tens of megabytes each and the game requests several at once.
- `assetRoutes › redirectToCdn`: Launcher 1.1.17 requests game assets over HTTPS; the CDN listener can proxy them.

### `server/src/http/routes/social.ts`

- `serverOnlyAttributes`: Control messages the server sends to a game client. Riders may not relay them to each other.
- `socialRoutes`, at `if (!runtime.effects.runSync(AccountsService).get(user.player_id)) {`: A deleted rider's folder stays gone.
- `socialRoutes › maxAttributeBytes`: Leave room for the ServerToClient envelope and encrypted TCP framing.
- `socialRoutes`, at `if (update.payload.length >= 8) {`: A gesture payload starts with the acting rider's ID.

### `server/src/node/network/cdn.ts`

- `createCdn`, at `launcherAssetRoutes(app, runtime);`: The Windows launcher loads its post-launch screen from the HTTP CDN.
- `createCdn › versionFile`: Serve local version metadata so installed clients can complete their update check.

### `server/src/node/network/dns.ts`

- `startDns › cache`: Redirected names and fresh cache hits never wait; only upstream lookups take one of 64 slots.
- `startDns › handleMessage`, at `const [question, ...extra] = query.questions ?? [];`: Stub resolvers send one question per query, which bounds each datagram to one upstream lookup.
- `startDns › handleMessage`, at `return;`: Every upstream slot is busy; drop the query so the client retries.

### `server/src/node/network/packet.ts`

- `FrameDecoder`, at `get state() {`: Header/payload states are derived from buffered bytes; no duplicate length flag.

### `server/src/node/network/proxy.ts`

- `fetchCdn`: Resolve the upstream independently of the client's local Zwift hostname redirect.

### `server/src/node/network/ride.ts`

- `startRideListeners › state`: Legacy protobuf exposes an empty message for an omitted state. Reply to these authenticated packets too, without inventing riding presence.
- `startRideListeners › active`: Validated socket ownership is the connection generation. Accept -> identify -> validate -> activate (superseding old owner) -> close. Every send/tick/close checks ownership; TCP close alone never removes relay credentials or ends a ride.
- `startRideListeners › tcp › send`, at `if (payload.length > 0xff_ff - 5) {`: Channel 4 has a one-byte header and a four-byte authentication tag. Drop unrepresentable messages without consuming a sequence number.
- `startRideListeners › tcp › current`: The stored relay key lets a restarted server accept the existing session.

### `server/src/repositories/protobuf.repository.ts`

- `ProtobufRows › values › included`: Clear excluded fields before serialization: a FIT payload would otherwise be encoded to base64 JSON and parsed again on the main thread.

### `server/src/world/simulation.ts`

- `RiderGhosts`: Loading and playback are independent: manual regroup may precede lazy loading. Exhaustion is position >= recording.length per recording; regroup can revive it.
- `Simulation › ready`: Resolves after the first replay load. Later reloads replace replays atomically.
- `Simulation › track`: Run a background load. Failures are logged; they never stop the simulation.
- `Simulation › tickOnce`: One tick. A failed tick is logged and skipped: the world keeps moving and the server keeps running.
- `Simulation › loadGhosts`: Read recordings without blocking packets. A result attaches only to the session and ghost state that requested it; a new login retries the load.
- `Simulation › command`, at `if (!administrator && Schema.is(botCommand)(name)) {`: These change the world for every rider. Only the management area sends them, on behalf of a rider.
- `Simulation › record`: Append a blob recording line off the main thread. A slow disk drops lines instead of growing the queue without limit.

### `server/src/world/state-history.ts`

- `StateHistory`: A rider's ride history, kept as encoded states. A decoded PlayerState costs about 15x its wire size, and a history holds up to `limit` samples for every rider who rode since the last restart.

### `server/src/world/state.ts`

- `WORLD_TIME_EPOCH_MS`: Zwift world time counts milliseconds from this Unix time.
- `RelayHistory`: Durable per-key nonce history. A connection identifier is never reused for TCP.
- `RELAY_CONNECTION_LIMIT`: Connection identifiers one relay key may use per transport. Each login brings a new key, so this bounds the history that every nonce reservation persists. Refused connections throw RelayLimitError.
- `Relay › acceptTcp`, at `this.history.tcp.push(connection);`: Burn the entire TCP connection ID before any reply. After a restart its implicit output counter cannot be reconstructed safely.
- `embeddedSize`: Encoded size of a `ServerToClient.states` entry (field 8): one tag byte, a varint length, then the state.
- `World`: Presence is online-map membership plus freshness, independent of relay/socket and observed ride.
- `World › generation`: Each login and logout starts a new session generation; stale loads compare it.
- `World › enqueue`: Queue admission is bounded; the TCP owner takes/deletes a batch before sending. nearby separately checkpoints each peer timestamp, suppressing unchanged snapshots.
- `World › responses › size`: Track the encoded size instead of re-encoding the growing packet for each peer.
