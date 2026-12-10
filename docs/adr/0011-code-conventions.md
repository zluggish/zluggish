# 0011. Code conventions

Rules that cut across areas: diagnostics never include operator values or inputs, interpolated text is never HTML, and a provider error counts as a refusal only when the response proves it.

## Notes

### `scripts/check-i18n.mjs`

- `callSource`: Parse the call as TypeScript even when it occurs in Svelte markup.

### `scripts/i18n-catalog.mjs`

- `readCatalog`: Parse strict JSON and inspect the syntax tree before duplicate keys can be lost.

### `server/src/cli/cli.ts`

- `run › ts`: The runtime image includes TypeScript for offline config checks.
- `run`, at ``output(`${diagnostic.file?.fileName ?? selected}: TypeScript ${diagnos…``: Do not print source snippets or operator-provided values in diagnostics.
- `storageCommand`, at `openDatabase(storage).close();`: Opening the database applies pending migrations, so the backup has the current schema.

### `server/src/config/schema.ts`

- `optionalPath`: Empty optional paths select built-in resources or disable the feature.

### `server/src/enum.ts`

- `RiderDocumentName`: Rider state stored in rider_document rows. Names match the legacy rider files.
- `SecretDocuments`: Plain-text secrets in legacy files. The database stores them encrypted.

### `server/src/errors.ts`

- `UnreadableCredentialsError`: Stored provider credentials that the credentials key cannot decrypt: another key wrote them, or they are damaged. The rider has to enter them again.
- `DeliveryRefusedError`: The provider did not complete the delivery: the request was not sent, or the provider rejected it. Any other delivery error has an unknown remote result.
- `refused`: 4xx responses reject the request; 408, 425 and 429 may follow a completed request.
- `JobError`: A failure with a safe code. Other errors record only their type name.

### `server/src/i18n/index.ts`

- `t`: English for now; interpolate values as text, never as HTML.

### `server/src/main.ts`

- `serve`, at `yield* Effect.acquireRelease(`: A rotated certificate applies to new connections at once; open ones keep the old one until they close.
- `serve › web`, at `requestTimeout: 2 * 60 * 60 * 1000,`: Allow large Android bundles on slower connections.

### `server/src/repositories/social.repository.ts`

- `SocialRepository › findActivity`: Ride totals for player; viewers other than the owner see only public rides and no hidden calories.

### `server/src/repositories/system-flag.repository.ts`

- `SystemFlag`, at `UploadPause: 'uploads.paused',`: Set by restore; stops every automatic delivery until an operator clears it.
- `SystemFlag`, at `RetiredPlayerId: 'accounts.retired_player_id',`: The highest player ID ever deleted. New riders are numbered above it, so a deleted rider's ID, folder and cached state never pass to someone else.

### `server/src/schema.ts`

- `schemaProblems`: Flatten a decoding failure into one problem per failing value. Inputs are never included.
