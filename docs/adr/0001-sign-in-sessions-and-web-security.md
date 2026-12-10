# 0001. Sign-in, sessions and web security

The server is reachable by anyone who can reach its listeners, and several request bodies arrive as slowly as the client likes. So identity is checked again after every wait, and a sign-out, password change, disable or deletion ends the work that was in flight.

- Anonymous requests allocate little or nothing. The web app uses a double-submit CSRF cookie for them, and launcher sessions are capped per network peer.
- Every store that a caller can fill is bounded. A full rate limit store keeps its live entries, because evicting them would reopen guessing.
- Responses and timing do not reveal which accounts exist.
- One-time passwords appear in one response only and are never recorded.

## Notes

### `server/src/dtos/management.dto.ts`

- `deleteUserRequest`: The administrator types the login name: deleting cannot be undone.
- `botCommand`: Chat commands that change bots for every user. Only the management area may send them.

### `server/src/http/password-limits.ts`

- `PasswordLimits › acquire`, at `if (`: Keep live buckets when full: evicting them would let rotating peers bypass the limits.
- `AttemptBudget`: Password attempts per key in a fixed one-minute window, across all peers. A refused attempt is not counted, so it never extends the window: the key is free again a minute after its first counted attempt.
- `AttemptBudget › take`, at `if ((!entry && this.entries.size >= 4096) || (entry?.count ?? 0) >= th…`: Keep live entries when full: evicting them would let rotating names reopen guessing.

### `server/src/http/routes/accounts.ts`

- `ACCESS_COOKIE`: The launcher's Cloudflare Access sign-in, kept for the picker only.
- `launcherIdentity`: Who signed in to Cloudflare Access on this launcher, from its device cookie. Only the launcher picker uses it. The cookie and the email are never logged.
- `accountRoutes › persistent`: Only the launcher's own pages start a session. Every other path, including the token and logout endpoints, keeps using a live session named by the cookie and otherwise stays stateless.
- `accountRoutes`, at `if (rider && c.req.raw.body && c.req.method !== 'GET' && c.req.method…`: The client decides when the body arrives, so a sign-out or deletion can land while it is read. Read it here and check the rider again; routes then read the cached body and act only for a current rider. The buffered copy keeps the body readable for route body limits.
- `accountRoutes`, at `app.on(`: Only an administrator creates users, in the web app. Every old registration path says so.
- `accountRoutes`, at `app.get('/login/access', (c) => {`: The Access sign-in leaves the launcher for the web app, whose Access application asks who is riding.
- `accountRoutes › loginPage`, at `email: user.username.endsWith('@local.invalid') ? null : user.username,`: Riders created without an email get a placeholder username that means nothing to people.
- `accountRoutes › loginPage`, at `return null;`: A broken workout store must never hide the rider list.
- `accountRoutes`, at `if (ticket !== undefined && access.configured()) {`: Back from the web app: the ticket is good once, for the session that started the sign-in.
- `accountRoutes`, at `sameSite: 'Lax',`: The sign-in returns from another site, so the cookie must survive that redirect chain.
- `accountRoutes`, at `if (c.req.method === 'POST') {`: The launcher's forms lock on 401 and ask for a reload, which lands on the page below.
- `accountRoutes › outside`: A rider outside the signed-in email's groups answers exactly like a rider that does not exist.
- `accountRoutes`, at `if (user && !user.pass_hash) {`: Only riders migrated from legacy password hashes lack a password; they cannot sign in until it is set.
- `accountRoutes`, at `if (!step || form.remember === 'on') {`: Set before the session cookie: clients and tests read the session from the last Set-Cookie header.
- `accountRoutes`, at `if (user.password_change_required) {`: The game cannot ask for a new password, so the rider chooses one in the web app first.

### `server/src/http/web-app.ts`

- `passwordChangeRoutes`: The only requests a rider with a one-time password may make until they choose their own.
- `sameOrigin`: Matches the public URL exactly, or else the host only: a TLS proxy forwards https requests over http.
- `plainAddress`: An IPv4 client written as IPv4-mapped IPv6 counts as the same client.
- `attemptAddress`: The address that sign-in attempts are counted by. Behind a configured trusted proxy this is the client address the proxy forwards. A forwarded header from any other peer is ignored, and a missing or malformed one leaves the request counted under the proxy's own address.
- `attemptAddress › forwarded`: A proxy appends the address it received the request from, so only the last entry is the proxy's own word.
- `createWebApp › signInAttempts`: Password checks per account, from any number of addresses, as on the game listener. Signing in and checking the password of a signed-in account use separate budgets: guesses at sign-in cannot stop a signed-in owner from changing their password, and guesses through a borrowed session cannot stop the owner from signing in.
- `createWebApp › unchanged`: A pre-authentication request fails if the caller's session changed while the password work ran.
- `createWebApp`, at `if (androidChunk(c) || companionUpload(c)) {`: Raw uploads are streamed to disk and counted there. bodyLimit would hold the whole file in memory before the administrator check below runs, so only the declared length is checked here.
- `createWebApp › upload`: bodyLimit reads a body sent without Content-Length into memory before the session and CSRF checks, so the larger caps are only for callers who are already signed in.
- `createWebApp`, at `app.get('/launcher/link', async (c) => {`: A launcher's Cloudflare Access sign-in. Access has checked the person before the request gets here; the token it adds says who, and the launcher gets a one-time ticket for that email back on secure.zwift.com.
- `createWebApp › id`: This listener accepts only its own opaque session store. Bearer tokens are never used.
- `createWebApp`, at `if (!session && !/^[\w-]{43}$/.test(token ?? '')) {`: Anonymous requests get a double-submit token and allocate nothing on the server.
- `createWebApp`, at `if (session && signedIn && !['GET', 'HEAD'].includes(c.req.method) &&…`: A body can take as long as the client likes to arrive. Read it first, then check that the session survived it, so a write held open across a password change, disable or sign-out is refused. The streamed app uploads check again once their bytes are in.
- `createWebApp`, at `if (!signInAttempts.take(normalizeLoginName(input.username))) {`: Keyed by login name whether or not the account exists, so the limit does not reveal which names exist.
- `createWebApp`, at `if (user && user.role !== 'administrator' && !sessionAttempts.take(use…`: Administrators are not asked for their current password, so only other riders spend attempts.
- `createWebApp › installable › certificate`: A configured file may hold a chain. Take the first certificate only.
- `createWebApp`, at `if (yield* rideCompletionService.riding(player, id)) {`: The game saves the ride again when it ends; deleting it underneath would lose the whole ride.

### `server/src/http/web-connections.ts`

- `tokens`: Credentials stored as rider documents. Removing the Garmin OAuth1 token also removes its OAuth2 token.
- `asProviderFailure`: A provider failure becomes a message for the rider and a warning with the cause for the operator. Unreadable credentials keep their own answer: the rider must enter them again.
- `webConnectionRoutes › saved`: Credentials the key cannot decrypt stay saved, so the rider is asked to enter them again.
- `webConnectionRoutes`, at `appRoutes.get('/api/me/connections/garmin/device', (c) =>`: The Garmin device routes come before the generic :provider routes, so :provider does not capture garmin/device.
- `webConnectionRoutes`, at `appRoutes.delete('/api/me/connections/:provider/:credential', (c) =>`: One stored credential, so a rider can drop the session cookie and keep the API, or the reverse.
- `webConnectionRoutes`, at `yield* filesService.write(`: The chosen provider becomes the one the game uses when both are configured.

### `server/src/migrations/accounts.ts`

- `migrateAccounts`: Explicit legacy upgrade: backup -> transactional identity/schema conversion -> commit -> publish current filename. Rollback preserves the old DB; reruns retain current hashes and revoke only identities whose password protection changes.
- `migrateAccounts`, at `if (found >= 8) {`: A current account schema is already migrated. Never recreate legacy permissions.
- `migrateAccounts`, at `version = Math.max(found, 5);`: A merged database keeps its version; the next start upgrades older ones.
- `migrateAccounts`, at `db.exec(`: Legacy passwords are intentionally discarded. Keep current hashes on reruns and revoke sessions belonging to riders whose password protection changed.

### `server/src/repositories/access-group.repository.ts`

- `AccessGroupsRepository`: Launcher access groups: which Cloudflare emails see which riders in the launcher picker. Emails are stored lowercased; the columns also compare without case.
- `AccessGroupsRepository › recordSeen`: Remember an email that reached the picker without riders; only the most recent ones are kept.

### `server/src/repositories/accounts.repository.ts`

- `AccountsRepository › byUsername`: SQLite lower() folds only ASCII, so imported names compare in JavaScript after normalizeLoginName. Two imported names that normalize alike match only exactly.
- `AccountsRepository › setPassword`: Offline recovery preserves disabled state unless administrator access is requested.

### `server/src/repositories/crypto.repository.ts`

- `CryptoRepository › decryptCredentials`, at `try {`: CFB8 has no integrity check: a wrong key yields bytes that are almost never valid UTF-8.
- `CryptoRepository › encryptSecret`: AES-256-GCM: 12-byte IV, 16-byte tag, ciphertext. Tampering fails decryption.

### `server/src/repositories/management.repository.ts`

- `ManagementRepository › removeRider`: Every row that belongs to a rider. Documents, bookmarks and access group membership follow the account through their foreign keys. The rider folder and the returned playback recordings, which live in the shared playbacks folder, are removed by a job.

### `server/src/repositories/session.repository.ts`

- `CookieSession`: A small cookie-carrying client; cookies are only sent to the site's own domain.
- `CookieSession › request`: Each response updates the jar before following a bounded redirect; 307/308 retain the request body.

### `server/src/services/access-groups.service.ts`

- `KEY_REFRESH_MS`: How often unknown key ids may make the server fetch the Access signing keys again.
- `ownEmail`: The email a rider's username gives them without any group, or null for names that are not an email somebody can sign in to Cloudflare with (such as the `@local.invalid` placeholder).
- `make › sign`: Tickets and device tokens are signed with the storage folder's secret key, under their own prefixes.
- `make › identify`: Who a launcher's Access device token says signed in. Neither the token nor the email is logged.
- `make › riders`: Enabled riders an email may pick: those in its groups, and the rider whose username it is.
- `make › overview`, at `ownEmail: users`: Enabled riders outside every group whose username is an email: they see only themselves.

### `server/src/services/auth.service.ts`

- `resolveIdentity`: The enabled rider with a password whose identity this is, looked up with get; malformed identities never reach the lookup.
- `open`: Open the account database in a storage folder. The returned store is synchronous: transactions must not yield, so the account and repository calls stay plain functions.
- `open › recordLogin`: Store the sign-in time. It does not edit the account, so the revision stays the same.
- `open › create`: Direct creation for tests and offline tools. Riders are otherwise created only in the management area.
- `open › create`, at `if (!password) {`: Every rider has a password; the launcher can remember it per computer instead.
- `open › verify`, at `if (!rider.enabled || !rider.pass_hash) {`: Spend the same hashing work as a real check, so timing does not reveal the account state.

### `server/src/services/browser-session.service.ts`

- `BrowserSession › accessState`: Set while this launcher signs in through Cloudflare Access; the returning ticket must name it.
- `BrowserSession › peer`: The network peer that opened this session before sign-in; anonymous sessions are limited per peer.
- `ANONYMOUS_SESSIONS_PER_PEER`: Anonymous sessions one network peer may hold. Opening another one ends that peer's oldest anonymous session, so a single peer cannot fill the store that every launcher shares.
- `peerBucket`: The bucket a peer's anonymous sessions count against: an IPv4 address, or the /64 network of an IPv6 address, since one IPv6 host can use any address in its /64.
- `openSessions`: The launcher's browser sessions for an account database. Tokens are signed with the storage folder's secret key, created on first use. A new key ends every session, so it also ends the stored web app sign-ins; a restore removes the key for this reason.
- `openSessions › anonymous`: Each peer's anonymous session ids, least recently used first.
- `openSessions › open`, at `for (let reclaimed = 0; reclaimed < 64; reclaimed++) {`: Map insertion order tracks last use. Reclaim only a bounded batch per request; never displace a live sign-in (anonymous sessions also hold CSRF state).
- `openSessions › transition`: Identity and launch selection are independent session dimensions.
- `openSessions › current`: Recheck after awaits: logout, eviction or password change invalidates continuation.
- `openSessions › remember`: A signed "remember password" token for one rider; a password change bumps auth_version and revokes it.
- `openSessions › bearer › claims`: The outer JWT uses Zwift's public "nosecret" key. Only the inner signature is authoritative.

### `server/src/services/management.service.ts`

- `configuration`: Operator configuration as read-only rows. The browser never receives secrets: paths only.
- `recorded`: The result a completed operation recorded, returned again when its request is retried.
- `DeletedUser`: The answer to a delete, recorded so a retried request gets it again.
- `make › oneTimePassword`: Readable at a glance and over the phone: no 0, 1, I or O. 75 random bits in three groups of five.
- `make › changeOwnPassword`: Administrators can already set any password, so they skip the current one. A one-time password is replaced by one the rider chooses, so the new password must differ from it.
- `make › changeOwnPassword`, at `if (changingPassword.has(user.player_id)) {`: One change per account at a time, so one rider cannot hold every shared password slot.
- `make › create`, at `store.record(actor.player_id, operation, 'create', user.player_id, fin…`: The one-time password is in this response only. A retried request gets the user without it.
- `make › mutate`, at `return committed && code ? { ...result, one_time_password: code } : re…`: Like a new user's, a reset one-time password is in this response only, never in the recorded result.
- `make › remove`: Removes the account and everything the rider made, then a job removes the rider folder. A deleted player ID is never given to a new rider.
- `make › avatarVersion`: Changes with each upload, so the browser does not show a cached photo.
- `make › serverOperation`, at `const { actor, prior } = store.transaction(() => {`: The retry check and the intent share one transaction, so a duplicate request never dispatches twice.
- `make › serverOperation`, at `store.finishOperation(actor.player_id, input.operation, {`: A known result: the operation did not run. A retry returns it and never dispatches.

### `server/src/services/web-session.service.ts`

- `make › limit`: Web sessions kept in all, and for one rider; a rider's newest sign-in ends their oldest session.
- `make › restore`: A restart empties the map; a session found in the database is loaded back into it.
- `make › userNow`, at `if (!user) {`: An identity change (password, role, enabled state, revocation) ends the session and its confirmation.
- `WebSessionsService`: Only signed-in users hold server state. Anonymous requests use a double-submit CSRF cookie, so requests without cookies cannot fill this store.

### `web/src/app/App.svelte`

- `avatar`: Undefined until loaded: the side menu shows the photo on every page.
- `oneTimePassword`: The one-time password from sign-in, so the rider does not type it twice.
- `apps`: Install and Companion open a setup only for a system they know; every other path under them is the choice.
- `choosing`: Until the rider replaces their one-time password, that is the only page they see.
- `accessRequested`: Asked once per sign-in, so the menu can offer Launcher access.
- `certificateRequested`: Asked once per sign-in; the Server page reports later changes.
- `relative`: The message catalog is English, so the relative time is English too.
- `api`, at `if (method !== 'GET') {`: The server answered, so a retry is a new operation. A lost response keeps the ID for a safe retry.
- `go`, at `if (destination === null && next !== location.pathname) {`: An operation may redirect, but a newer navigation owns the browser URL.
- `run`, at `await loadDestination();`: Keep route-dependent mutations and loads serial. Only the latest requested destination is loaded after the active operation (including failures).
- `enter`, at `if (path === '/settings' || path === '/integrations') {`: Integrations reads the saved Strava method and TrainingPeaks folder from the same settings.
- `squarePhoto`: Zwift shows a square photo in a circle: crop the middle and keep the file small.
- `checkKey`: Checks the setup key alone, so a wrong key costs one field instead of the whole form.
- `signIn › body`, at `if (error instanceof Error && error.message === t('setup_refused') &&…`: The key stops working when the server restarts, so ask for the new one.
- `mutate`, at `if (action === 'password') {`: A password set by hand replaces the one-time password, so the slip no longer applies.
- `reveal`: Shows the server's one-time password. A retried request gets no password back, so the reply was lost.
- `choosePassword`: Replacing the one-time password ends the session, so sign in again with the new one.
- `choosePassword`, at `if (error instanceof Error && error.message === t('password_incorrect'…`: A wrong remembered password means the administrator set a new one: ask for it.
- at `{#snippet recency(r: User, live = true)}`: In the user list, a rider who is out riding shows Riding now in place of the last ride, without a separate chip.
- at `.code {`: Fifteen characters in three groups of five: big enough to read aloud across a room.
- at `.recency {`: Last ride above last sign-in. The fixed width lines the dates up from row to row.
- at `.delete-user {`: Kept apart from the sign-in controls, because deleting removes the whole account.
- at `.chip {`: Status uses text and color together, never color alone.

### `web/src/app/DeleteUser.svelte`

- `armed`: The server compares the same way: surrounding spaces and letter case do not matter.
- at `button.danger:disabled:not(.busy) {`: Disabled until the name matches. That is not a busy state, so it gets the not-allowed cursor.

### `web/src/lib/api.ts`

- `responseFields`: Fields any response may carry. A field of another shape reads as missing rather than failing the response.

### `web/src/lib/connection.ts`

- `request`: Never retries a request: a lost mutation response may already have committed.
- `request`, at `if (response.status >= 500 && !response.headers.get('Content-Type')?.s…`: A 5xx with the server's own JSON error is an answer with a message, not a lost connection.
