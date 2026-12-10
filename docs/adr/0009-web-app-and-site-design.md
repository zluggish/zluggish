# 0009. Web app and site design

The web app runs in the Zwift launcher's small window, on phones and on desktops, sometimes over plain HTTP on a LAN. The launcher theme follows the Zwift app. The documentation and project sites share a "white road, orange route" theme.

- Orange is for highlights and the main action only.
- Status is never shown by color alone.
- Browser features that need a secure context have a fallback.

## Notes

### `sites/docs.zluggish.com/docusaurus.config.ts`

- `config`, at ``editUrl: ({ docPath }) => `${repository}/edit/main/docs/${docPath}`,``: A string editUrl would add the ../../docs path from the site folder to the URL.

### `sites/docs.zluggish.com/sidebars.ts`

- `sidebars`: The sidebar follows the docs/ tree. \_category\_.json files set the order and labels.

### `sites/docs.zluggish.com/src/css/custom.css`

- at `@import '@fontsource/montserrat/latin-700.css';`:

  ```text
  Zluggish documentation theme: "white road, orange route".
    A white reading page with the web app's identity: Montserrat headings, its slate as ink and as the dark-mode ground,
    and Zwift orange kept for one thing, the elevation-profile line under the navbar.
    Body text is Atkinson Hyperlegible Next, so that 0/O and l/1/I differ in IP addresses and hosts lines.
    Link colors pass WCAG AA: #b44408 on white is 5.6:1, #ff8a4c on slate is 6.6:1.
  ```

- at `.markdown > p,`: Keep prose under about 72 characters a line. Tables and code may use the full column.
- at `.markdown li > p {`: Steps that hold a code block become loose lists; keep them as tight as the others.
- at `.theme-admonition {`: Admonitions: tarmac panels with a colored edge, sentence-case titles, no tinted washes. Notes and tips use slate, warnings the route orange, danger a red that passes AA on tarmac.

### `sites/zluggish.com/index.html`

- at `<svg class="snail" viewBox="160 190 1140 720" width="114" height="72"…`: The logo's snail without the Z, so it does not repeat the logo. The spiral marks the shell.

### `sites/zluggish.com/src/style.css`

- at `@import '@fontsource/montserrat/latin-700.css';`:

  ```text
  zluggish.com: the docs' "white road, orange route" theme, as one page.
    The hero is the docs' navbar line made large: one climb, with the snail partway up.
    Link colors pass WCAG AA: #b44408 on white is 5.6:1, #ff8a4c on slate is 6.6:1.
    White on the button orange #c04a0a is 5.0:1, and 6.3:1 on its hover color #a83c05.
  ```

- at `.masthead {`: Every block shares one centered column, so the masthead lines up with the content.
- at `.snail {`: The drawing is 1200 × 200, from y = -40, so the KOM marker has room above the summit. The snail sits on the 13.9° slope at x = 720, y = 100.4.
- at `.kom {`: The KOM marker: a polka-dot pin on a dotted stem, standing on the summit at x = 987, y = 39.9.

### `web/src/app/Activities.svelte`

- `loading`: The previous activity stays on screen until the next one arrives, so switching does not flicker.
- `contents`: Only the Strava session cookie can attach images; every other service takes the FIT file alone.
- `summary`: One sentence for the closed section, so the state is visible without opening the chooser.
- `toggleChooser`, at `if (chooser) {`: Services that do not have the activity yet start ticked; uploading again is a deliberate choice.
- `upload`, at `if (!failures.length) {`: The chooser stays open, so each row shows its upload on the way.
- `loadDetail`: The chart is made by a job after the activity is saved; ask again a few times while it runs.
- `uploadable`: Derived, so the chart polls that replace `detail` do not close the chooser.
- `remove › narrow`: Beside the list the newest activity opens in its place; on a phone the list comes back.
- `fold`: Only the deleted row folds away; rows that leave because the page changed go at once.
- at `.detail .stale > :not(.loading) {`: Beside the list, the previous activity fades back under the bar; the words are for screen readers.
- at `.actions {`: Upload is the everyday action; delete is rare, so it sits quietly at the far end of the same row.
- at `.question {`: The question opens under the button that asked it, tinted so it cannot pass for the upload chooser.

### `web/src/app/ActivityChart.svelte`

- `floor`: A flat activity still gets a band, so the line sits mid-height instead of on an edge.
- `route`: Zwift worlds report real coordinates. Longitude shrinks with latitude, so scale it to keep the shape true.
- `route › unit`: Normalize to a 1000-unit box so stroke widths and markers are the same on every activity.
- at `<dl class="readout" aria-live="off">`: The readout keeps its height, so the profile does not jump while scrubbing.

### `web/src/app/Apps.svelte`

- at `if (zwift.status === 'fulfilled') {`: Only the Android row's detail depends on it, so a failure leaves that row saying nothing is published.
- at `a.row.unavailable .name {`: An unsupported system still opens, to explain why. It is muted and never orange.

### `web/src/app/Companion.svelte`

- `path`: `/companion` opens this phone's own system; `/companion/android` and `/companion/ios` open that system. Any other path is the Apps page's to show.
- at `a.download.muted-action {`: An app built for an old certificate still downloads, with an outlined button instead of the orange one.

### `web/src/app/device.ts`

- `detect`: The system this browser runs on. iPadOS reports itself as a Mac with a touch screen.

### `web/src/app/LauncherAccess.svelte`

- at `.group h2 {`: A group's name is the administrator's own words: shown as typed, not in the section heading's capitals.
- at `.inline {`: The web app draws every form as a panel; these sit inside a row or a group instead.
- at `.unreachable {`: Riders no launcher can pick get an orange edge: they are the only list here that needs action.

### `web/src/app/schemas.ts`

- `userSchema`, at `last_login: z.number().nullable().optional(),`: Epoch milliseconds. Only the user list sends these; null means never.
- `issuedUserSchema`: A user the server just gave a one-time password. It is in this response only, never again.

### `web/src/app/server-logs.ts`

- `quoted`: Values are either plain tokens or util.inspect() strings, which may be split into `'a\n' +\n 'b'`.
- `messageLimit`: The server cuts messages at 500 characters, so the fields start within the first few hundred.
- `fieldsOf`: Reads `key=value` pairs from the start of `text`; a cut entry may end in half a field, kept with an ellipsis.

### `web/src/app/ServerLogs.svelte`

- `reveal`: Pointer shortcut from the bar to its entry; the filters and search are the keyboard route.

### `web/src/app/TodayWorkout.svelte`

- `meanFraction`: Segments that cross a zone boundary are drawn as their mean zone.
- `frame`: The plot area, the same numbers the markup draws with.

### `web/src/components/CopyButton.svelte`

- `copySelection`, at `if (document.execCommand('copy')) {`: A user-triggered copy command also works on HTTP origins without navigator.clipboard.

### `web/src/components/Fingerprint.svelte`

- at `@media (min-width: 40rem) {`: Eight groups a row on wide screens: the SHA-256 value fits in two rows.

### `web/src/components/Form.svelte`

- `submit`, at `if (model.navigation) {`: Native navigation is required for the Zwift protocol handoff.

### `web/src/components/Layout.svelte`

- `heading`: False keeps the title for screen readers only, when the page is already named elsewhere.

### `web/src/components/UserRow.svelte`

- at `.workout {`: The badge wraps instead of being cut off: the tile is narrow and the workout name can be long.

### `web/src/game/pages/Game.svelte`

- `failures`: Counts failures handed up from the user list, so the same message twice is shown and announced again.

### `web/src/lib/game-app.dto.d.ts`

- `GameForm › transient`: Inputs are not saved settings (such as a sign-in password), so the form never reports unsaved changes.
- `GamePageModel › back`: Shown as a back button beside the title; it navigates and never signs out.

### `web/src/lib/game-app.ts`

- `gameField`: The annotations make the compiler check each schema against the shared contract in game-app.dto.d.ts.

### `web/src/lib/i18n/translate.ts`

- `createTranslator`: Interpolate as plain text. Each entry point supplies only its own English catalog.

### `web/src/lib/uuid.ts`

- `randomUUID`: Generate a UUID v4, including on LAN HTTP origins where randomUUID is unavailable.

### `web/src/theme/theme.css`

- at `@font-face {`: Launcher theme modelled on the Zwift app: blurred world, slate glass panels, white type, orange only for highlights. Sized for the ~800x460 launcher window.
- at `[data-page='login'] {`: Login: one compact row per user; the row is the button. Two columns fit the 800px launcher.
- at `[data-page='login'] > .notice[role='alert'] {`: A failed sign-in is a footer bar across the window, mirroring the top bar, so it shows however far the list is scrolled. Its text lines up with the list.
- at `background: linear-gradient(rgb(255 90 70 / 0.2), rgb(255 90 70 / 0.2)…`: Opaque, so rows scrolling underneath do not show through the message.
- at `[data-page='login']:has(> .notice[role='alert']) {`: Room below the last row, so the error bar never covers it.

### `web/vite.config.ts`

- `resolveId`: Source rendering and the server read this flat JSON catalog directly.

### `sites/scripts/build-cf-output.mjs`

- Package a static site build/ directory as cf Build Output for `cf deploy --prebuilt`. Shared by the sites in sites/. Run it from a site directory.
