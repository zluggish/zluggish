import { runtimeFixture } from '#tests/support/runtime';
import { createWebApp } from '#src/http/web-app';
import type { TestContext } from 'node:test';
import { serve } from '@hono/node-server';
import type { Route } from 'playwright';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { Schema } from 'effect';
import { once } from 'node:events';
import { test } from 'node:test';

const ride = (id: string) => ({
  id,
  name: `Ride ${id}`,
  world: 6,
  sport: 'cycling',
  startDate: `2026-01-0${id}T10:00:00Z`,
  endDate: `2026-01-0${id}T11:00:00Z`,
  distanceInMeters: 1000,
  totalElevation: 0,
  movingTimeInMs: 3_600_000,
  calories: 0,
  avgWatts: 0,
  maxWatts: 0,
  normalizedPower: 0,
  tss: 0,
  avgHeartRate: 0,
  maxHeartRate: 0,
  avgCadence: 0,
  maxCadence: 0,
  avgSpeed: 0,
  maxSpeed: 0,
  fit: true,
});

const user = {
  player_id: 1,
  username: 'rider',
  first_name: 'First',
  last_name: 'Rider',
  role: 'user',
  enabled: 1,
  revision: 1,
  has_password: true,
  password_change_required: false,
  connected: false,
  avatar: null,
};

const segments = [
  { start: 0, duration: 300, from: 0.57, to: 0.57, label: 'Warm' },
  { start: 300, duration: 3000, from: 1.15, to: 1.15, label: 'Main' },
  { start: 3300, duration: 300, from: 0.5, to: 0.5, label: 'Cool' },
];

const today = {
  day: '2026-01-03',
  connected: true,
  ftp: 200,
  ftpSource: 'intervals',
  zoneLimits: [0.55, 0.75, 0.9, 1.05, 1.2, 1.5],
  syncedAt: null,
  otherDays: [],
  workouts: [
    {
      id: 'workout',
      name: 'Workout',
      description: '- 5m 100%\n- 2m 50%\n- 5m 100%',
      plannedAt: null,
      load: null,
      summary: {
        name: 'Workout',
        durationSeconds: 3600,
        segments,
        avgFraction: 1,
        normalizedFraction: 1,
        intensityFactor: 1,
        variabilityIndex: 1,
        zoneSeconds: [0, 0, 0, 0, 0, 0, 0],
        approximate: false,
      },
    },
  ],
};

type Reply = (route: Route) => Promise<void>;

async function activitiesPage(t: TestContext, width: number, replies: Record<string, Reply> = {}) {
  const web = serve({ fetch: createWebApp(runtimeFixture(t)).fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => web.close());
  await once(web, 'listening');
  const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Finite }))(web.address());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10_000);

  const bodies = new Map<string, object>([
    ['/api/setup', { complete: true, version: '', zwiftVersion: '' }],
    ['/api/me', { user }],
    ['/api/me/profile', { user, birthday: '', avatar: null }],
    ['/api/me/workouts/today', today],
    ['/api/me/activities', { activities: ['3', '2', '1'].map((id) => ride(id)), hasMore: true }],
    ...['3', '2', '1'].flatMap(
      (id): Array<[string, object]> => [
        [`/api/me/activities/${id}`, { ...ride(id), imageIds: [], chart: null, chartPending: false }],
        [`/api/me/activities/${id}/uploads`, { uploads: [] }],
      ],
    ),
  ]);

  await page.route('**/api/**', async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const reply = replies[`${route.request().method()} ${pathname}${search}`];

    await (reply ? reply(route) : route.fulfill({ json: bodies.get(pathname) ?? {} }));
  });
  await page.goto(`http://127.0.0.1:${port}/activities`);
  await page.getByRole('heading', { name: 'Ride 3' }).waitFor();

  return page;
}

await test('the workout chart selects the segment under the pointer and steps with the keyboard', async (t) => {
  const page = await activitiesPage(t, 1300);
  assert.equal(await page.locator('.steps li').count(), 3);
  const chart = page.getByRole('group', { name: /^Workout/ });
  const readout = page.locator('.workout .readout');
  const box = await chart.boundingBox();
  assert.ok(box);
  await chart.hover({ position: { x: (80 * box.width) / 600, y: box.height / 2 } });
  assert.match(await readout.innerText(), /Warm\s+5m\s+114w \(57%\)/);

  await page.mouse.move(0, 0);
  await chart.focus();

  for (const [key, label, centre] of [
    ['ArrowRight', 'Warm', 67],
    ['ArrowRight', 'Main', 318],
    ['End', 'Cool', 569],
    ['ArrowLeft', 'Main', 318],
    ['Home', 'Warm', 67],
  ] as const) {
    await chart.press(key);
    assert.match(await readout.innerText(), new RegExp(`^${label}`));
    assert.equal(Math.round(Number(await chart.locator('.cursor').getAttribute('x1'))), centre);
  }
});

await test('Back returns from a ride to the list on a narrow screen', async (t) => {
  const page = await activitiesPage(t, 390);
  await page.getByRole('link', { name: 'All activities' }).click();
  await page.getByRole('link', { name: /Ride 1/ }).click();
  await page.getByRole('heading', { name: 'Ride 1' }).waitFor();
  await page.goBack();
  await page.getByRole('link', { name: /Ride 1/ }).waitFor();
  assert.equal(await page.locator('#activity-detail').isVisible(), false);
});

await test('the Integrations link loads the settings of that page', async (t) => {
  const page = await activitiesPage(t, 1300);
  const settings = page.waitForRequest('**/api/me/settings');
  await page.locator('.upload').getByRole('link', { name: 'Integrations' }).click();
  await settings;
});

await test('a failed page and a slow deletion leave the selected ride usable', async (t) => {
  const deletion = Promise.withResolvers<void>();
  const page = await activitiesPage(t, 1300, {
    'GET /api/me/activities?page=1': (route) => route.fulfill({ status: 500, json: { message: 'Page failed.' } }),
    'DELETE /api/me/activities/3': async (route) => {
      await deletion.promise;
      await route.fulfill({ json: {} });
    },
  });
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('Page failed.').waitFor();
  await page.getByRole('button', { name: 'Previous' }).click();
  await page.getByText('Page failed.').waitFor({ state: 'detached' });

  await page.getByRole('button', { name: 'Delete activity' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('link', { name: /Ride 2/ }).click();
  await page.getByRole('heading', { name: 'Ride 2' }).waitFor();
  deletion.resolve();
  await page.getByText('Deleted Ride 3.').waitFor({ state: 'attached' });
  assert.equal(await page.getByRole('heading', { name: 'Ride 2' }).isVisible(), true);
  assert.equal(new URL(page.url()).pathname, '/activities/2');
});

await test('uploads recover from a failed service check and retry only the failed service', async (t) => {
  let checks = 0;
  const sent: Array<unknown> = [];
  const uploads = () => [
    { provider: 'strava', state: sent.length > 0 ? 'sent' : null, error: null },
    { provider: 'garmin', state: null, error: null },
  ];
  const page = await activitiesPage(t, 1300, {
    'GET /api/me/activities/3/uploads': (route) =>
      ++checks === 1
        ? route.fulfill({ status: 500, json: { message: 'Check failed.' } })
        : route.fulfill({ json: { uploads: uploads() } }),
    'POST /api/me/activities/3/uploads': (route) => {
      sent.push(route.request().postDataJSON());

      return sent.length === 2
        ? route.fulfill({ status: 500, json: { message: 'Garmin failed.' } })
        : route.fulfill({ json: { uploads: uploads() } });
    },
  });
  await page.getByRole('button', { name: 'Retry now' }).click();
  await page.getByRole('button', { name: 'Upload to integrations' }).click();
  await page.getByRole('button', { name: 'Upload to 2 services' }).click();
  await page.getByText(/Garmin failed\./).waitFor();
  await page.getByRole('button', { name: 'Upload to Garmin Connect' }).click();
  await page.getByText(/Garmin failed\./).waitFor({ state: 'detached' });
  assert.deepEqual(sent, [
    { provider: 'strava', again: false },
    { provider: 'garmin', again: false },
    { provider: 'garmin', again: false },
  ]);
});
