# 0002. Android app patching and builds

The server rebuilds Zwift's Android apps so that they trust its own certificate. It does this with pure Java tools, pinned by checksum, and signs the result with one key that it keeps in storage and backups: Android only updates an app that has the same signature.

- A package from a mirror is used only when Zwift's own certificate signed it.
- Uploads are checked before any tool is downloaded or any job starts.
- Memory is the usual cause of a failed build, so the server measures what Java will get and says when memory is the reason.
- The patched app has its own package identity, so it installs beside the Play Store app.

## Notes

### `server/src/repositories/apk.repository.ts`

- `v2BlockId`: APK Signature Scheme v2: https://source.android.com/docs/security/features/apksigning/v2
- `alignmentExtraId`: The extra field apksigner uses to pad a stored entry to its alignment.
- `pageAlignment`: Native libraries are mapped straight from the APK, so they start on a page; 16 KB covers every page size.
- `attributeIds`: Android resource IDs of the manifest attributes this reads (android.R.attr).
- `isJarSignature`: True for the JAR signature files of a v1 signature, which a rebuilt APK must not keep.
- `declareAndroidResource`: Declare a resource at the next free entry ID without shifting any existing IDs.
- `readBinaryXml`, at `at += (buffer[at] ?? 0) & 0x80 ? 2 : 1;`: The UTF-16 length, then the UTF-8 length; each is one byte, or two with the high bit set.
- `readBinaryXml › id`: Obfuscated manifests may blank attribute names; their resource IDs remain.
- `ApkRepository › trustedCertificates`: The raw resources that hold a PEM certificate: the ones a patched app's network security config trusts.
- `ApkRepository › signerCertificates`: The SHA-256 fingerprints, as lowercase hex, of the certificates that signed an APK, after checking its APK Signature Scheme v3 signature, or v2 without one, and the content digests it covers. Throws when the APK has neither scheme or any signer fails the check, as Android would refuse to install it. JAR (v1) signatures alone are not accepted.
- `ApkRepository › signerCertificates › end`: The digests cover the entries, the central directory and the end record pointing where the block starts.
- `ApkRepository › verifySigner`, at `next += 8;`: The minimum and maximum SDK the signer is for.
- `ApkRepository › downloadSigners`: The signer fingerprints of a downloaded APK, or of every split APK in a bundle, which must all have the same signers. Each split is extracted to `folder` to be checked, then removed.
- `ApkRepository › downloadSigners › apks`: Every APK in the bundle, wherever it sits, so no build can pick one that was not checked.
- `ApkRepository › extractZwiftObb`: Extract one Zwift expansion from an APKM without extracting its APKs or trusting archive paths.
- `ApkRepository › configureDecodedZwift`: Keep Java class names intact while giving the installed application and its providers a separate identity.
- `ApkRepository › configureZwiftPackageLookups › downloader`: Zwift 1.126 hardcodes the private data directory in the unpacker and its version marker.
- `ApkRepository › configureZwiftPackageLookups › main`: Android can throw when Zwift asks for the installer of a package which isn't installed.
- `ApkRepository › patchZwiftObb`: Zwift checks the Play Store expansion file's size before unpacking its assets.
- `ApkRepository › patchZwiftObb › updated`: Keep the existing trust roots, omitting the descriptive text between PEM blocks to save space.
- `ApkRepository › rewrite`: Write a copy of the APK with entries dropped or replaced, then sign it with APK Signature Scheme v2. Entries are copied without recompressing. Stored entries are aligned: native libraries to 16 KB, so they map on any page size, and the rest to 4 bytes. Native libraries and the resource table are always stored, as Android requires when it maps them. The v1 JAR signature is dropped; the caller checks that the app's minimum SDK is 24 or above, where v2 alone is enough.
- `writeArchive › add › flags`: Sizes go in the local header, so no entry needs a data descriptor.
- `ApkRepository › writeArchive › directoryStart`: Place any padding before the directory so ZIP readers still find the end record at EOF.
- `ApkRepository › writeArchive › digest`: The digest covers the EOCD as if the directory started where the signing block will.
- `ApkRepository › patchDecoded`: Give a decoded Zwift Companion APK a separate Android identity and the Zluggish launcher icon. Add the server certificate as a raw resource and trust it alongside the system's authorities. `folder` is the decoded APK: AndroidManifest.xml as text and a res folder with values/public.xml.
- `ApkRepository › patchDecoded`, at `.replaceAll(/<(?:application|activity(?:-alias)?|provider|receiver|ser…`: Relative class names still point at the original Java classes.
- `ApkRepository › patchDecoded › icon`: The launcher shows a launcher activity's own label before the app's, so both carry the Zluggish name and icon.
- `ApkRepository › patchDecoded › smali`: Update package literals used for resource lookups and internal intent actions. Keep class names and store URLs.
- `ApkRepository › patchDecoded › remoteConfig`: The fitness view that the zoffline Companion patch also turns on, when the app still ships the flag.

### `server/src/repositories/app-release.repository.ts`

- `releaseSources`: Where each patched app's releases appear. APKMirror's feed only tells what exists; APKPure also hands out files. `publishers` are the SHA-256 fingerprints of the certificates Zwift signs each app with: a download from the mirror is used only when one of them signed it.
- `releaseSources`, at `publishers: ['58956ae1b271546ab954ea7ce688ac9082f0406a97cd87b4f3da6240…`: CN=zwift coder
- `releaseSources`, at `publishers: ['9a5367a49fbd86391168d51fdb66f398f1222a53a13a70deaf61abbc…`: O=Zwift LLC, L=New York, ST=NY, C=US
- `skipSignatureCheckVariable`: Set to `true` or `1` to use mirror downloads without checking that Zwift signed them.
- `PureRelease › url`: A signed download link. It expires, so it is resolved again right before each download.
- `browserHeaders`: APKPure answers bare clients with a challenge page, so requests look like a browser following a link.
- `AppReleaseRepository › parseMirrorFeed`: The newest stable release in an APKMirror feed. Titles read like "Zwift Companion 3.92.0 by Zwift, Inc.".
- `AppReleaseRepository › parsePureLink`: What an APKPure download link offers, read from the file name it carries, such as `Zwift Companion_3.91.2_APKPure.apk` or `Zwift: Indoor Cycling Fitness_1.126.0 (169052)_APKPure.xapk`.
- `AppReleaseRepository › apkpure`: The latest APKPure release, from the redirect its download link answers with. Nothing is downloaded.
- `AppReleaseRepository › download`: Stream a release to `output`, refusing anything larger than `limit`. Progress moves in whole percents. Every address on the way, redirects included, must use HTTPS.

### `server/src/repositories/build-log.repository.ts`

- `BuildLog`: INFO lines for one app build: when it starts, each step with how long the one before took, each external tool run, and how it ended. Patching an app runs Java tools on files from outside, so the log is how a failure is traced.

### `server/src/repositories/toolchain.repository.ts`

- `runtimes`: Eclipse Temurin 21 JREs, pinned by checksum. Adoptium publishes them at https://adoptium.net.
- `editor`: APKEditor merges split APKs and decodes and rebuilds resources. It is pure Java: no native tools.
- `minimumJava`: The oldest Java that runs APKEditor reliably.
- `javaHeapNeeded`: The heap a Companion rebuild needs. With 256 MB, Companion 3.91 ran out of memory while APKEditor assembled its code; 512 MB was enough.
- `javaHeadroom`: Memory used outside the heap during that rebuild: Java itself took about 980 MB with a 512 MB heap, and the Zluggish server runs in the same container.
- `defaultHeapShare`: The share of memory Java takes for its heap when nothing sets it (its default MaxRAMPercentage).
- `optionVariables`: Options Java reads from the environment, in the order the launcher applies them.
- `JavaMemory › risk`: `heap`: the heap is smaller than a rebuild needs. `limit`: the heap is large enough, but Java and the server together may use more memory than the container, or the machine, has, and the system would stop Java.
- `MemoryFailure`: Why a Java tool failed, when it was memory: `heap` when Java ran out of heap, `killed` when the system stopped it and the memory controller counted an out-of-memory kill.
- `ToolchainProcessError`, at `get memory() {`: Set when the tool failed for lack of memory. The message then says so, and the stack trace stays in stderr.
- `outOfMemoryKills`: How many processes the memory controller has killed in this cgroup, or null outside one. cgroup v2 keeps the count in memory.events, v1 in memory.oom_control.
- `execute`, at `if (signal === 'SIGKILL' && !options.signal?.aborted && killsBefore !=…`: A SIGKILL the job did not send is often the kernel's out-of-memory killer. Say so only when the memory controller counted a kill while the tool ran.
- `containerLimit`: The memory limit of this process's container, or null without one. Node reports no limit as 0 or as the largest 64-bit number, and a limit above the machine's memory has no effect.
- `heapOption`: The option in the environment that sizes Java's heap, if any. `bytes` is null when it sizes the heap some way other than -Xmx, as with -XX:MaxRAMPercentage.
- `ToolchainRepository › heaps`: The heap each Java reports, by command and memory limit. Java sizes its heap once, at startup, so the answer holds until the limit changes.
- `ToolchainRepository › heap`: The heap Java will use, read from Java itself: `{command line}` marks a heap that an option sets.
- `ToolchainRepository › memory`: How much memory a rebuild gets. Without Java installed, the heap is what Java would choose from the same environment.
- `ToolchainRepository › install`, at `await execute('tar', [runtime.url.endsWith('.zip') ? '-xf' : '-xzf', a…`: tar unpacks zip archives too on Windows 10 and later.
- `ToolchainRepository › remove`: Remove everything this downloaded. A system Java stays.

### `server/src/services/app-releases.service.ts`

- `stateSchema`: app-releases.json in storage: what the last check found, so a restart neither forgets nor checks again early.
- `make`, at `attempts: 1,`: A failed source is recorded and tried again with the next daily check, so the job itself never retries.

### `server/src/services/companion.service.ts`

- `companionUploadLimit`: The largest upload: Companion is about 180 MB, a bundle of splits a little more.
- `CompanionActivity › outOfMemory`: Set when a failed job ran out of memory, so the page can show what Java had and how to give it more.
- `publishedSchema`: The patched app on this server, as companion.json in storage records it. `packageName` identifies builds that can be installed alongside the Play Store app. Older builds need a new upload. `certificate` is the SHA-256 fingerprint of the server certificate the app trusts. `method` is `rekey` when the upload already trusted a certificate, which was swapped, and `rebuild` when its resources were rebuilt.
- `CompanionStatus › app › current`: False when the server certificate changed since, and the app no longer connects until it is patched again.
- `CompanionAdminStatus › original`: The last accepted upload, kept outside backups so the app can be built again without a new one.
- `Job`: A job to run on a file. Its workspace is removed when the job ends; the file itself may live outside it.
- `make › toolchain`: A cache beside storage, like backups: storage holds data only, and the tools can be downloaded again.
- `make › keepOriginal`, at `for (const entry of await files.entriesAsync(folder)) {`: A crash between staging and the swap leaves a staged copy behind.
- `make › signer`: The key that signs every app this server builds, made on first use. Android updates an app only when the signature matches, so losing it means every rider uninstalls once. It lives in storage and in backups.
- `make › logMemory`: What Java has to work with, so a build that runs out of memory can be traced from the log alone.
- `make › inspect`: Check what was uploaded before the job starts, so the administrator hears about a wrong file at once.
- `make › downloadLatest`, at `if (plan.rekey.length > 0) {`: The mirror serves Zwift's own app; an already patched one did not come from Zwift.
- `make`, at `upload: Effect.fn('CompanionService.upload')(function* (`:

  ```text
  Receive an upload and start patching it. Resolves once the file is checked; the job runs on. An upload that
     needs the Java tools downloads them automatically when this system is supported. `allowed` says whether the
     uploader may still publish once the bytes are in, as a session can be revoked while they arrive.
  ```

- `make`, at `log.warn('companion.original_not_saved', 'Could not save the Zwift Com…`: The upload still patches; only building it again later needs the saved copy.
- `make › signal`: The steps after inspection depend on what APKPure serves; a single APK is the usual case.

### `server/src/services/zwift-android.service.ts`

- `zwiftAndroidUploadLimit`: An APKM with Zwift's expansion file is 3 to 5 GB; the limit leaves room for growth.
- `zwiftAndroidChunkSize`: Small enough to pass proxies such as Cloudflare Tunnel, which cap a request at 100 MB.
- `zwiftAndroidRecommendedSpace`: The free space a build should start with. The saved upload, the patched expansion, the signed app and the app it replaces hold up to about four copies of the 2 GB expansion at once, besides the upload itself.
- `ZwiftAndroidStatus › app › current`: False after the server certificate changed: the app no longer connects until it is built again.
- `ZwiftAndroidAdminStatus › original`: The last upload, kept unchanged so the app can be built again after a certificate change.
- `make › toolchain`: Shared with the Companion patcher, beside storage: the tools can always be downloaded again.
- `make › receipts`: A lost response to the final PUT can arrive again after the build owns the file.
- `make › workspace`: A fresh folder for one upload or build. Leftovers from a crash are cleared once per start.
- `make › original`: The newest saved upload. Older ones are removed when a new one is saved, but a crash may leave one behind.
- `make › signer`: The key that signs every Zwift build from this server. Android updates an app only with the same signature.
- `make › build`, at `advance('inspect');`: Check the app before downloading any tools, so that a wrong upload fails fast.
- `make › startDownload`, at `if (AppReleaseRepository.signatureCheckSkipped()) {`: Checked before the download is kept, so a later rebuild never starts from a file Zwift did not sign.
- `make`, at `tls.subscribe(() => {`: After a certificate change, the published app no longer connects: build it again for the new certificate.
- `make › begin`: Start a chunked upload. The browser sends the file in pieces so that one dropped request costs little.
- `make › begin › free`: The upload alone must fit; the page warns about the room the build needs on top of it.
- `make › begin`, at `if (upload) {`: A newer upload replaces one left behind, such as by a reloaded page.
- `make › chunk`:

  ```text
  Receive one piece. `allowed` says whether the uploader may still add it once the bytes are in, as a session
     can be revoked while they arrive.
  ```

- `make › chunk`, at `reserved = true;`: Hold off other requests until the build has taken over from the upload.

### `web/src/app/AndroidAppsManage.svelte`

- `ready`: Riders can only use a build that trusts this server's current certificate.
- at `.status {`: Whether riders can get the app shows in the corner, by shape as well as colour.
- at `.update {`: A new version shows in orange under the version number. The status colours are for faults.

### `web/src/app/app-releases.ts`

- `releaseFor`: What a release check means for one app, given the installed version. `download`: APKPure has a version newer than the installed one, or there is none installed, so the server can fetch it. `mirrorOnly`: APKMirror lists an even newer version that has to be downloaded by hand.

### `web/src/app/companion.ts`

- `memorySize`: Memory in the binary units Java and Docker use, so 512 MB here is -Xmx512m there.

### `web/src/app/CompanionManage.svelte`

- `csrf`: The current CSRF token, for the upload that bypasses the JSON helper to report progress.
- `weights`: Rough shares of the whole job, for the width of each stretch of the bar. Rebuilding the app dominates.
- `job › bundle`: The server picks the steps once it has the file. A full rebuild is the usual case.
- `send`: Send the file as raw bytes, so the server streams it to disk, with progress from the upload events.
- `watched`: Whether a job ran during this visit. An earlier job is not shown: the app's details already cover it.
- `uploadOpen`: A published app keeps the upload behind a button, unless uploading is the only way to bring it up to date.

### `web/src/app/JavaMemory.svelte`

- at `let {`: What Java has for a Companion rebuild, set against what the rebuild needs, and the change that closes the gap. Shown on its own before a rebuild that may run out of memory, and inside a job that did.
- `failed`: Inside a job that ran out of memory: the job already says what happened, so this drops its own heading.
- at `<code`: A narrow screen breaks the line after the equals sign, never inside the option.

### `web/src/app/JobProgress.svelte`

- `id`: The heading's ID, which labels the whole readout.

### `web/src/app/ZwiftAndroidManage.svelte`

- `csrf`: The current CSRF token, for the chunk uploads that bypass the JSON helper to report progress.
- `upload`: The upload in flight. Its bytes per second come from a smoothed average, so the time left does not jump.
- `weights`: Rough shares of the whole job, for the width of each stretch of the bar. Copying gigabytes dominates.
- `lowSpace`: Short of the room a build needs. The upload still starts; the server refuses only one that cannot fit at all.
- `sendChunk`: Send one chunk, reporting its bytes as they leave. A network error is a TypeError, which the caller retries.
- `send`, at `await pause(500 * 2 ** retries++);`: Resending a chunk that did land is harmless: the server answers with how far it got.
- `send`, at `await api(ignored, cancel, 'DELETE', {}).catch(async () => {`: An in-flight chunk may still hold the server's lock for a moment.
- `watched`: Whether a job ran during this visit. An earlier job is not shown: the app's details already cover it.
- `uploadOpen`: A published app keeps the upload behind a button, unless uploading is the only way to bring it up to date.
