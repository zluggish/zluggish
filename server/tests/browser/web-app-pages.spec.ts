import { mockedPage, rider } from '#tests/support/browser';
import type { Replies } from '#tests/support/browser';
import type { TestContext } from 'node:test';
import type { BrowserContextOptions, Page, Route } from 'playwright';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const admin = { ...rider, username: 'owner', first_name: 'Olle', last_name: 'Owner', role: 'administrator' };
const anna = { ...rider, player_id: 2, username: 'anna@example.com', first_name: 'Anna', last_name: 'Berg' };
const karl = { ...rider, player_id: 3, username: 'karl', first_name: 'Karl', last_name: 'Lund' };
const app = { apkmirror: null, apkpure: null, errors: { apkmirror: null, apkpure: null } };

const world = (id: string, revision: number) => ({
  id: `peloton:${id}`,
  revision,
  overrides: {},
  fields: [
    { name: 'count', kind: 'number', value: 10 },
    { name: 'on', kind: 'boolean', value: false },
  ],
});

const settings = {
  revision: 1,
  overrides: {},
  defaults: {
    ghosts: { enabled: false },
    uploads: {
      intervals: { enabled: true },
      kondis: { enabled: true },
      strava: { method: 'paid' },
      garmin: { device: { enabled: false }, photos: { enabled: false } },
    },
    workouts: { trainingpeaks: { bridgeFolder: '/old' } },
  },
};

const connection = { username: '', saved: true, unreadable: false };

const bodies = {
  '/api/me': { user: admin },
  '/api/me/profile': { user: admin, birthday: '', avatar: null },
  '/api/me/settings': settings,
  '/api/me/uploads': { jobs: [] },
  '/api/me/connections': { strava: connection, garmin: connection, intervals: connection, kondis: connection },
  '/api/manage/users': { users: [admin, anna, karl] },
  '/api/manage/users/2/deletion': {
    player_id: 2,
    revision: 1,
    connected: false,
    activities: 0,
    distance_m: 0,
    moving_ms: 0,
    first_ride: null,
    last_ride: null,
  },
  '/api/manage/settings': {
    worldSettings: [world('a', 0), world('b', 4)],
    configuration: [],
    zwiftUpdates: { allowed: true, available: true },
    segmentJerseys: { enabled: true },
  },
  '/api/manage/server/zwift-updates': { allowed: false, available: true },
  '/api/manage/server/logs': {
    entries: [String.raw`2026-01-01T00:00:00.000Z INFO storage.open Opened path='C:\\zluggish\\new\\table.db'`],
  },
  '/api/manage/events': { events: [] },
  '/api/manage/app-releases': {
    enabled: true,
    checking: true,
    checkedAt: null,
    apps: { zwift: app, companion: app },
  },
  '/api/manage/zwift-android': {
    app: null,
    activity: null,
    original: null,
    tools: { ready: true, downloadBytes: 0, supported: true },
    tlsMode: 'managed',
    disk: { free: null, recommended: 0 },
    uploadLimit: 0,
    chunkSize: 1,
  },
};

const open = (t: TestContext, path: string, replies: Replies = {}, options: BrowserContextOptions = {}) =>
  mockedPage(t, path, Object.entries(bodies), replies, options);

const focused = (page: Page) => page.locator(':focus').evaluate((element) => element.id || element.textContent);

await test('the delete dialog holds the focus, ignores Escape while deleting and shows the error', async (t) => {
  const deletion = Promise.withResolvers<void>();
  const page = await open(t, '/manage/users/2', {
    'DELETE /api/manage/users/2': async (route) => {
      await deletion.promise;
      await route.fulfill({ status: 500, json: { message: 'Deletion failed.' } });
    },
  });
  const start = page.locator('.delete-user').getByRole('button', { name: 'Delete user' });
  const dialog = page.getByRole('alertdialog', { name: 'Delete Anna Berg?' });
  await start.click();
  await dialog.waitFor();
  assert.equal(await focused(page), 'delete-login');
  const colour = (selector: string) => dialog.locator(selector).evaluate((element) => getComputedStyle(element).color);
  assert.notEqual(await colour('.login'), await colour('h2'));
  await start.evaluate((button) => button.focus());
  assert.equal(await focused(page), 'delete-login');

  await page.keyboard.type('anna@example.com');
  await page.keyboard.press('Enter');

  for (let press = 0; press < 3; press++) {
    await page.keyboard.press('Escape');
  }
  deletion.resolve();
  await dialog.getByRole('alert').getByText('Deletion failed.').waitFor();
  assert.equal(await page.locator('#delete-login').inputValue(), 'anna@example.com');

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await focused(page), 'Delete user');
});

await test('the password dialog shows a mismatch and returns the focus when closed', async (t) => {
  const page = await open(t, '/profile');
  await page.getByRole('button', { name: 'Change password' }).click();
  const dialog = page.getByRole('dialog', { name: 'Change password' });
  await dialog.waitFor();
  assert.equal(await focused(page), 'own-new');
  await page.keyboard.type('one-password');
  await page.keyboard.press('Tab');
  await page.keyboard.type('other-password');
  await page.keyboard.press('Enter');
  await dialog.getByRole('alert').waitFor();
  assert.equal(await dialog.locator('#own-confirm').getAttribute('aria-invalid'), 'true');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await focused(page), 'Change password');
});

await test('Back out of the delete dialog does not hide later messages', async (t) => {
  const page = await open(t, '/manage');
  await page.getByRole('link', { name: /Anna Berg/ }).click();
  await page.locator('.delete-user').getByRole('button', { name: 'Delete user' }).click();
  await page.getByRole('alertdialog').waitFor();
  await page.goBack();
  await page.getByRole('alertdialog').waitFor({ state: 'detached' });
  await page.getByRole('link', { name: 'Server', exact: true }).click();
  await page.getByRole('button', { name: 'Hold updates' }).click();
  await page.getByText('Zwift updates are on hold.').waitFor();
});

await test('world settings show what will be saved, also when a world is opened again', async (t) => {
  const sent: Array<unknown> = [];
  const page = await open(t, '/manage/server', {
    'PATCH /api/manage/settings': (route) => {
      const { id, revision, values } = route.request().postDataJSON();
      sent.push({ id, revision, values });

      return route.fulfill({ json: { id, revision: revision + 1, overrides: values } });
    },
  });
  const pill = (id: string) => page.getByRole('button', { name: `peloton:${id}` });
  const count = page.getByLabel('count');
  const on = page.getByLabel('on', { exact: true });
  const save = page.getByRole('button', { name: 'Save world settings' });

  await pill('a').click();
  await count.fill('50');
  await on.check();
  await pill('b').click();
  assert.equal(await count.inputValue(), '10');
  assert.equal(await on.isChecked(), false);
  await count.fill('70');
  await pill('b').click();
  assert.equal(await count.inputValue(), '10');

  await pill('a').click();
  await count.fill('50');
  await save.click();
  await page.getByText('World settings saved.').waitFor();
  await pill('b').click();
  await pill('a').click();
  assert.equal(await count.inputValue(), '50');
  await count.fill('60');
  await save.click();
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.sign-out')?.disabled);
  assert.deepEqual(sent, [
    { id: 'peloton:a', revision: 0, values: { count: 50 } },
    { id: 'peloton:a', revision: 1, values: { count: 60 } },
  ]);
});

await test('the server log keeps Windows paths on one line', async (t) => {
  const page = await open(t, '/manage/server');
  await page.getByRole('button', { name: 'View logs' }).click();
  await page.getByText(String.raw`C:\zluggish\new\table.db`, { exact: true }).waitFor();
});

await test('the next user does not see the avatar of the previous one', async (t) => {
  let signedIn = false;
  const page = await open(t, '/activities', {
    'GET /api/me/profile': (route) =>
      route.fulfill({
        json: signedIn
          ? { user: karl, birthday: '', avatar: null }
          : { user: { ...admin, avatar: 5 }, birthday: '', avatar: 5 },
      }),
    'POST /api/session': (route) => {
      signedIn = true;

      return route.fulfill({ json: { user: karl } });
    },
  });
  await page.locator('.me img').waitFor();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByLabel('Login name').fill('karl');
  await page.getByLabel('Password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.locator('.me').getByText('KL').waitFor();
  assert.equal(await page.locator('.me img').count(), 0);
});

await test('a server error at startup is shown and keeps the page address', async (t) => {
  const page = await open(t, '/climbs', {
    'GET /api/me': (route) => route.fulfill({ status: 500, json: { message: 'Startup failed.' } }),
  });
  await page.getByRole('alert').getByText('Startup failed.').waitFor();
  assert.equal(new URL(page.url()).pathname, '/climbs');
});

await test('Ctrl-click on in-app links opens a new tab', async (t) => {
  const page = await open(t, '/profile-data');

  for (const link of ['Climbs', /^Import from Zwift/]) {
    const opened = page.context().waitForEvent('page');
    await page.getByRole('link', { name: link }).click({ modifiers: ['ControlOrMeta'] });
    const tab = await opened;
    await tab.close();
  }
  assert.equal(new URL(page.url()).pathname, '/profile-data');
});

await test('an abandoned TrainingPeaks folder is not saved by another setting', async (t) => {
  const patched = Promise.withResolvers<unknown>();
  const page = await open(t, '/integrations', {
    'PATCH /api/me/settings': (route) => {
      const { overrides } = route.request().postDataJSON();
      patched.resolve(overrides['workouts.trainingpeaks.bridgeFolder']);

      return route.fulfill({ json: { ...settings, overrides } });
    },
  });
  await page.getByRole('button', { name: /TrainingPeaks/ }).click();
  await page.locator('#bridge-folder').fill('/home/ri');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: /Kondis/ }).click();
  await page.getByRole('dialog').getByRole('checkbox').click();
  assert.equal(await patched.promise, '/old');
});

await test('a TrainingPeaks folder saved while its dialog closes is kept by the next setting', async (t) => {
  const folders: Array<unknown> = [];
  const release = Promise.withResolvers<void>();
  const page = await open(t, '/integrations', {
    'PATCH /api/me/settings': async (route) => {
      const { overrides } = route.request().postDataJSON();
      folders.push(overrides['workouts.trainingpeaks.bridgeFolder']);
      await release.promise;

      return route.fulfill({ json: { ...settings, revision: 1 + folders.length, overrides } });
    },
  });
  await page.getByRole('button', { name: /TrainingPeaks/ }).click();
  await page.locator('#bridge-folder').fill('/new');
  await page.getByRole('button', { name: 'Save folder' }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  const saved = page.waitForResponse((response) => response.request().method() === 'PATCH');
  release.resolve();
  await saved;
  await page.getByRole('button', { name: /Kondis/ }).click();
  const next = page.waitForRequest((request) => request.method() === 'PATCH');
  await page.getByRole('dialog').getByRole('checkbox').click();
  await next;
  assert.deepEqual(folders, ['/new', '/new']);
});

await test('launcher access names the riders a deletion hides and never sends a rider twice', async (t) => {
  const added: Array<string> = [];
  const riders: Array<number> = [2, 3];
  const overview = () => ({
    configured: true,
    groups: [
      { id: 1, name: 'Family', emails: ['family@example.com'], riders },
      { id: 2, name: 'Empty', emails: [], riders: [3] },
    ],
    seen: [{ email: 'guest@example.com', lastSeen: Date.now() - 3 * 3_600_000 }],
    ownEmail: [],
    ownEmailRiders: [2],
    unreachable: [],
  });
  const add = (player: number): Replies => ({
    [`PUT /api/manage/access/groups/1/riders/${player}`]: (route) => {
      added.push(route.request().url());
      riders.push(player);

      return route.fulfill({ json: overview() });
    },
  });
  const extra = [4, 5, 6].map((id) => ({ ...karl, player_id: id, first_name: `R${id}` }));
  const page = await open(
    t,
    '/manage/access',
    {
      'GET /api/manage/users': (route) => route.fulfill({ json: { users: [anna, karl, ...extra] } }),
      'GET /api/manage/access': (route) => route.fulfill({ json: overview() }),
      ...add(4),
      ...add(5),
    },
    { locale: 'de-DE' },
  );
  await page.getByText('seen 3 hours ago').waitFor();

  await page.getByRole('button', { name: 'Delete group' }).first().click();
  await page.getByText('No launcher will list Karl Lund after this.').waitFor();
  await page.keyboard.press('Escape');

  const choice = page.getByLabel('Choose a rider to add to Family');
  await choice.selectOption('5');
  await page.getByRole('button', { name: 'Add rider' }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('option[value="5"]').length === 1);
  assert.equal(await choice.inputValue(), '4');
  await page.getByRole('button', { name: 'Add rider' }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('option[value="4"]').length === 1);
  assert.deepEqual(
    added.map((url) => url.at(-1)),
    ['5', '4'],
  );
});

await test('a release check can be started while the server is already checking', async (t) => {
  const page = await open(t, '/manage/zwift-android');
  const check = page.getByRole('button', { name: 'Check now' });
  await check.waitFor();
  assert.equal(await check.isEnabled(), true);
  await page.goto(new URL('/manage/android', page.url()).href);
  await check.waitFor();
  assert.equal(await check.isEnabled(), true);
});

const failing = (message: string) => (route: Route) => route.fulfill({ status: 500, json: { message } });

const tls = {
  mode: 'managed',
  canRotate: true,
  certificate: { fingerprint256: 'AA', thumbprint: 'BB', notBefore: '', notAfter: '', hosts: [], key: '' },
  serverAddress: '10.0.0.2',
  zwiftHostNames: ['one.zwift.com', 'two.zwift.com'],
};

const companion = {
  app: null,
  tlsMode: 'managed',
  serverAddress: '10.0.0.2',
  toolchain: { java: null, editor: true, downloadBytes: 0, supported: true, folder: '' },
  activity: null,
  pending: false,
  original: null,
  uploadLimit: 100,
};

async function dropFile(page: Page, name: string) {
  const dataTransfer = await page.evaluateHandle((name) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['abc'], name));

    return transfer;
  }, name);
  await page.locator('label.drop').dispatchEvent('drop', { dataTransfer });
}

await test('the apps page shows why the Zwift for Android status is missing', async (t) => {
  const page = await open(t, '/apps', {
    'GET /api/tls': (route) => route.fulfill({ json: tls }),
    'GET /api/companion': (route) => route.fulfill({ json: companion }),
    'GET /api/install/android': failing('Status failed.'),
  });
  await page.locator('a[href="/install/android"]').getByText('Status failed.').waitFor({ state: 'attached' });
});

await test('the rooted Android steps list the host names of the server', async (t) => {
  const page = await open(t, '/install/android-rooted', { 'GET /api/tls': (route) => route.fulfill({ json: tls }) });
  await page.getByText('10.0.0.2 one.zwift.com two.zwift.com', { exact: true }).waitFor();
});

await test('the daily release check returns to the saved value when saving fails', async (t) => {
  const page = await open(t, '/manage/android', {
    'GET /api/install/android': (route) => route.fulfill({ json: { app: null } }),
    'GET /api/companion': (route) => route.fulfill({ json: companion }),
    'PUT /api/manage/app-releases/settings': failing('Saving failed.'),
  });
  const daily = page.getByRole('checkbox');
  await daily.click();
  await page.getByRole('alert').getByText('Saving failed.').waitFor();
  assert.equal(await daily.isChecked(), true);
});

await test('the Companion page uploads a dropped file only with a certificate of its own', async (t) => {
  let tlsMode = 'legacy';
  const uploads: Array<string | null> = [];
  const page = await open(t, '/manage/companion', {
    'GET /api/manage/companion': (route) => route.fulfill({ json: { ...companion, tlsMode } }),
    'PUT /api/manage/companion/app?name=app.apk': (route) => {
      uploads.push(route.request().postData());

      return route.fulfill({ status: 409, json: { message: 'Upload refused.' } });
    },
  });
  await dropFile(page, 'app.apk');
  assert.equal(await page.getByText('Uploading app.apk').count(), 0);
  tlsMode = 'managed';
  await page.reload();
  await dropFile(page, 'app.apk');
  await page.getByRole('alert').getByText('Upload refused.').waitFor();
  assert.deepEqual(uploads, ['abc']);
});

await test('the Zwift for Android page recovers from failed status requests and uploads in chunks', async (t) => {
  const status = bodies['/api/manage/zwift-android'];
  const activity = {
    kind: 'upload',
    state: 'running',
    steps: ['build'],
    step: 'build',
    progress: null,
    message: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  const id = '3f0c5a52-9a55-4a0e-8d6a-0d3c1f1f7a10';
  const uploads = '/api/manage/zwift-android/uploads';
  const chunks: Array<string | null> = [];
  let online = false;
  let building = false;
  const chunk =
    (offset: number): Replies[string] =>
    (route) => {
      chunks.push(route.request().postData());
      building = offset === 3;

      return route.fulfill({ json: { id, offset, size: 3 } });
    };
  const page = await open(t, '/manage/zwift-android', {
    'GET /api/manage/zwift-android': (route) =>
      online
        ? route.fulfill({ json: { ...status, uploadLimit: 100, chunkSize: 2, activity: building ? activity : null } })
        : failing('Status failed.')(route),
    [`POST ${uploads}`]: (route) => route.fulfill({ json: { id, offset: 0, size: 3 } }),
    [`PUT ${uploads}/${id}?offset=0`]: chunk(2),
    [`PUT ${uploads}/${id}?offset=2`]: chunk(3),
  });
  const alert = page.getByRole('alert').getByText('Status failed.');
  await alert.waitFor();
  online = true;
  await page.getByRole('button', { name: 'Retry now' }).click();
  await dropFile(page, 'zwift.apkm');
  await page.getByRole('button', { name: 'Stop build' }).waitFor();
  assert.deepEqual(chunks, ['ab', 'c']);
  online = false;
  await alert.waitFor();
  online = true;
  await alert.waitFor({ state: 'detached' });
  building = false;
  await page.locator('label.drop').waitFor();
});

await test('a failed attempt to stop a build stays visible while the status is refreshed', async (t) => {
  const activity = {
    kind: 'upload',
    state: 'running',
    steps: ['build'],
    step: 'build',
    progress: null,
    message: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  const page = await open(t, '/manage/zwift-android', {
    'GET /api/manage/zwift-android': (route) =>
      route.fulfill({ json: { ...bodies['/api/manage/zwift-android'], activity } }),
    'POST /api/manage/zwift-android/stop': failing('Stop failed.'),
  });
  await page.getByRole('button', { name: 'Stop build' }).click();
  const alert = page.getByRole('alert').getByText('Stop failed.');
  await alert.waitFor();

  for (let poll = 0; poll < 2; poll++) {
    await page.waitForResponse('**/api/manage/zwift-android');
  }

  assert.ok(await alert.isVisible());
});

await test('a canceled Strava authorization still shows the integrations', async (t) => {
  const page = await open(t, '/integrations?state=abc&error=access_denied');
  await page.getByRole('dialog').getByRole('alert').getByText('Strava authorization canceled.').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /Kondis/ }).waitFor();
});

await test('a canceled Strava authorization opens no empty dialog when the integrations are missing', async (t) => {
  const page = await open(t, '/integrations?state=abc&error=access_denied', {
    'GET /api/me/connections': failing('Connections failed.'),
  });
  await page.getByRole('alert').getByText('Strava authorization canceled.').waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
});

await test('a failed Garmin device request cannot delete the stored device', async (t) => {
  let online = false;
  const page = await open(t, '/integrations', {
    'GET /api/me/settings': (route) =>
      route.fulfill({ json: { ...settings, overrides: { 'uploads.garmin.device.enabled': true } } }),
    'GET /api/me/connections/garmin/device': (route) =>
      online
        ? route.fulfill({
            json: {
              device: { manufacturer: 1, product: 3843, serial: 123_456 },
              devices: [{ product: 3843, name: 'Edge 1040' }],
            },
          })
        : failing('Device failed.')(route),
  });
  const garmin = page.getByRole('button', { name: /^Garmin/ });
  const save = page.getByRole('button', { name: 'Save device' });
  await garmin.click();
  await page.getByRole('alert').getByText('Device failed.').waitFor();
  assert.equal(await save.isDisabled(), true);
  assert.equal(await page.locator('#garmin-device').isDisabled(), true);
  await page.keyboard.press('Escape');
  online = true;
  await garmin.click();
  await page.getByText('Edge 1040 · serial number 123456').waitFor();
  assert.equal(await save.isEnabled(), true);
  assert.equal(await page.locator('#garmin-device').inputValue(), '3843');
});
