import { ActivitySchema } from '#src/protocol/generated/activity_pb';
import { ActivitiesService } from '#src/services/activities.service';
import { ConnectionsService } from '#src/services/connections.service';
import { JobsService } from '#src/services/jobs.service';
import { kondisPolling, UploadsService } from '#src/services/uploads.service';
import { binary, mediumFixture, mediumWeb } from '#tests/medium/support';
import { responseStatus } from '#tests/support/html';
import { create } from '@bufbuild/protobuf';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { Schema } from 'effect';

const fit = readFileSync(new URL('../fixtures/ride.fit', import.meta.url));

const key = `kondis_${'ab'.repeat(32)}`;

const base = 'https://kondis.example/app';

type Fixture = Awaited<ReturnType<typeof mediumFixture>>;

type Call = { url: string; method: string; headers: Headers; body: unknown };

async function completed(f: Fixture, name = 'Watopia loop') {
  const data = {
    playerId: BigInt(f.rider.player_id),
    courseId: 6n,
    name,
    startDate: new Date().toISOString(),
    distanceInMeters: 3000,
    fitFilename: 'ride.fit',
    fit,
  };

  const response = await f.request(`/api/profiles/${f.rider.player_id}/activities`, {
    method: 'POST',
    ...binary(ActivitySchema, data),
  });

  const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(await response.json());

  f.effects.runSync(
    ActivitiesService.use((service) => service.finalize(create(ActivitySchema, { ...data, id: BigInt(id) }))),
  );

  return id;
}

function connect(f: Fixture) {
  f.effects.runSync(ConnectionsService.use((service) => service.save(f.rider.player_id, 'kondis', [base, key])));
}

function kondis(t: TestContext, uploads: Array<() => Promise<Response>>, statuses: Array<() => Promise<Response>>) {
  const calls: Array<Call> = [];
  let posts = 0;
  let polls = 0;

  const fetch = t.mock.method(globalThis, 'fetch', (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: init?.body });
    const list = url === `${base}/api/v1/upload/activity` ? uploads : statuses;
    const next = list[Math.min(url === `${base}/api/v1/upload/activity` ? posts++ : polls++, list.length - 1)];

    return next ? next() : Promise.reject(new Error('unexpected request'));
  });

  return { calls, fetch };
}

const upload = (
  status: string,
  extra: { error?: string; activityId?: string; uploadId?: string; queued?: boolean; code?: number } = {},
) => {
  const { code = 200, ...fields } = extra;

  return () =>
    Promise.resolve(
      Response.json(
        {
          uploadId: 'up-1',
          status,
          error: null,
          activityId: null,
          externalId: 'x',
          source: 'zluggish',
          byteSize: fit.length,
          createdAt: '2026-12-16T10:00:00Z',
          ...fields,
        },
        { status: code },
      ),
    );
};

const queued = upload('queued', { code: 201, queued: true });

function delivery(f: Fixture, id: number) {
  return f.accounts.repositories.uploadsRepository.get(id, 'kondis');
}

function externalIds(calls: Array<Call>) {
  return calls.flatMap((call) =>
    call.method === 'POST' && call.body instanceof FormData ? [call.body.get('externalId')] : [],
  );
}

async function drain(f: Fixture) {
  await f.effects.runPromise(JobsService.use((jobs) => jobs.drain()));
}

await test('kondis: a new upload sends the FIT with a stable external id and links the parsed activity', async (t) => {
  t.mock.property(kondisPolling, 'delaysMs', [0, 0, 0]);
  const f = await mediumFixture(t);
  connect(f);
  const { calls } = kondis(t, [queued], [upload('processing'), upload('parsed', { activityId: 'act-9' })]);

  const id = await completed(f);
  await drain(f);

  const sent = calls[0]!;
  assert.equal(sent.method, 'POST');
  assert.equal(sent.url, `${base}/api/v1/upload/activity`);
  assert.equal(sent.headers.get('Authorization'), `Bearer ${key}`);
  assert.ok(sent.body instanceof FormData);
  const instance = f.accounts.repositories.systemFlagsRepository.instanceId();
  assert.match(instance, /^[\da-f-]{36}$/);
  assert.equal(sent.body.get('externalId'), `zluggish:${instance}:${id}`);
  assert.equal(sent.body.get('source'), 'zluggish');
  assert.equal(sent.body.get('sport'), 'virtual_ride');
  assert.equal(sent.body.get('name'), 'Watopia loop');
  const file = sent.body.get('file');
  assert.ok(file instanceof File);
  assert.equal(file.name, 'ride.fit');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array(fit));

  assert.deepEqual(
    calls.slice(1).map((call) => [call.method, call.url, call.headers.get('Authorization')]),
    [
      ['GET', `${base}/api/v1/uploads/up-1`, `Bearer ${key}`],
      ['GET', `${base}/api/v1/uploads/up-1`, `Bearer ${key}`],
    ],
  );

  assert.equal(delivery(f, id)?.state, 'sent');
  assert.equal(delivery(f, id)?.step, 'activity');
  assert.equal(delivery(f, id)?.remote_id, 'act-9');
  assert.deepEqual(f.effects.runSync(UploadsService.use((service) => service.forActivity(f.rider.player_id, id))), [
    { provider: 'kondis', state: 'sent', error: null, url: `${base}/activities/act-9` },
  ]);
});

for (const status of ['parsed', 'duplicate']) {
  await test(`kondis: a 200 replay that is already ${status} is a success without polling`, async (t) => {
    const f = await mediumFixture(t);
    connect(f);
    const { calls } = kondis(t, [upload(status, { activityId: 'act-9', queued: false })], []);

    const id = await completed(f);
    await drain(f);
    await f.effects.runPromise(UploadsService.use((service) => service.request(f.rider.player_id, id, 'kondis', true)));

    assert.ok(calls.every((call) => call.method === 'POST'));
    const [first, second] = externalIds(calls);
    assert.ok(first);
    assert.equal(second, first);
    assert.equal(delivery(f, id)?.state, 'sent');
    assert.equal(delivery(f, id)?.remote_id, 'act-9');
  });
}

await test('kondis: a long activity name is cut to 200 characters', async (t) => {
  const f = await mediumFixture(t);
  connect(f);
  const { calls } = kondis(t, [upload('parsed', { activityId: 'act-9' })], []);
  await completed(f, ` ${'x'.repeat(250)}`);
  await drain(f);

  const last = calls.at(-1)?.body;
  assert.ok(last instanceof FormData);
  assert.equal(last.get('name'), 'x'.repeat(200));
});

for (const [status, authenticate, code] of [
  [400, null, 'kondis_400'],
  [401, 'Bearer error="invalid_token"', 'kondis_invalid_token'],
  [403, 'Bearer error="insufficient_scope", scope="activities:import"', 'kondis_insufficient_scope'],
  [403, null, 'kondis_session_required'],
] as const) {
  await test(`kondis: a ${status} answer${authenticate ? ` with ${authenticate}` : ''} is refused as ${code}`, async (t) => {
    const f = await mediumFixture(t);
    connect(f);
    const headers: Record<string, string> = authenticate ? { 'WWW-Authenticate': authenticate } : {};
    const { calls } = kondis(t, [() => Promise.resolve(Response.json({ error: 'no' }, { status, headers }))], []);

    const id = await completed(f);
    await drain(f);

    assert.equal(delivery(f, id)?.state, 'failed');
    assert.equal(delivery(f, id)?.last_error, code);
    assert.equal(calls.length, 1);
  });
}

for (const [outcome, answer] of [
  ['a server error', () => Promise.resolve(new Response(null, { status: 503 }))],
  [
    'a connection reset',
    () =>
      Promise.reject(
        new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }),
      ),
  ],
] as const) {
  await test(`kondis: ${outcome} is ambiguous, and a confirmed retry reuses the external id`, async (t) => {
    const f = await mediumFixture(t);
    connect(f);
    const { calls, fetch } = kondis(t, [answer, upload('parsed', { activityId: 'act-9', queued: false })], []);

    const id = await completed(f);
    await drain(f);
    await drain(f);

    assert.equal(delivery(f, id)?.state, 'ambiguous');
    assert.equal(fetch.mock.callCount(), 1);

    await f.effects.runPromise(UploadsService.use((service) => service.retry(f.rider.player_id, true)));

    const [first, second] = externalIds(calls);
    assert.equal(second, first);
    assert.equal(delivery(f, id)?.state, 'sent');
  });
}

await test('kondis: an upload still processing after the last poll is sent with its upload id', async (t) => {
  t.mock.property(kondisPolling, 'delaysMs', [0, 0]);
  const f = await mediumFixture(t);
  connect(f);
  const { calls } = kondis(t, [queued], [upload('queued')]);

  const id = await completed(f);
  await drain(f);

  assert.equal(calls.length, 3);
  assert.equal(delivery(f, id)?.state, 'sent');
  assert.equal(delivery(f, id)?.step, 'upload');
  assert.equal(delivery(f, id)?.remote_id, 'up-1');
  assert.deepEqual(f.effects.runSync(UploadsService.use((service) => service.forActivity(f.rider.player_id, id))), [
    { provider: 'kondis', state: 'sent', error: null },
  ]);
});

await test('kondis: an unreachable status lookup still counts as sent', async (t) => {
  t.mock.property(kondisPolling, 'delaysMs', [0, 0]);
  const f = await mediumFixture(t);
  connect(f);
  kondis(t, [queued], [() => Promise.resolve(new Response(null, { status: 502 }))]);

  const id = await completed(f);
  await drain(f);

  assert.equal(delivery(f, id)?.state, 'sent');
  assert.equal(delivery(f, id)?.remote_id, 'up-1');
});

await test('kondis: a failed status fails the delivery, and each retry after it uses a new external id', async (t) => {
  t.mock.property(kondisPolling, 'delaysMs', [0, 0]);
  const f = await mediumFixture(t);
  connect(f);
  const { calls } = kondis(
    t,
    [queued, upload('failed', { error: 'The FIT file\nhas no records', queued: false }), queued],
    [upload('failed', { error: 'The FIT file\nhas no records' }), upload('parsed', { activityId: 'act-9' })],
  );

  const id = await completed(f);
  await drain(f);

  assert.equal(delivery(f, id)?.state, 'failed');
  assert.equal(delivery(f, id)?.last_error, 'kondis_failed: The FIT file has no records');

  await f.effects.runPromise(UploadsService.use((service) => service.retry(f.rider.player_id)));
  assert.equal(delivery(f, id)?.state, 'failed');

  await f.effects.runPromise(UploadsService.use((service) => service.retry(f.rider.player_id)));
  assert.equal(delivery(f, id)?.state, 'sent');
  assert.equal(delivery(f, id)?.remote_id, 'act-9');

  const instance = f.accounts.repositories.systemFlagsRepository.instanceId();
  assert.deepEqual(externalIds(calls), [
    `zluggish:${instance}:${id}`,
    `zluggish:${instance}:${id}:1`,
    `zluggish:${instance}:${id}:2`,
  ]);
  assert.deepEqual(f.effects.runSync(UploadsService.use((service) => service.forActivity(f.rider.player_id, id))), [
    { provider: 'kondis', state: 'sent', error: null, url: `${base}/activities/act-9` },
  ]);
});

await test('kondis: uploading again after a recovered failure keeps the external id that Kondis accepted', async (t) => {
  const f = await mediumFixture(t);
  connect(f);
  const { calls } = kondis(
    t,
    [
      upload('failed', { error: 'No records', queued: false }),
      upload('parsed', { activityId: 'act-9', queued: false }),
      upload('duplicate', { activityId: 'act-9', queued: false }),
    ],
    [],
  );

  const id = await completed(f);
  await drain(f);
  await f.effects.runPromise(UploadsService.use((service) => service.retry(f.rider.player_id)));
  assert.equal(delivery(f, id)?.state, 'sent');
  await f.effects.runPromise(UploadsService.use((service) => service.request(f.rider.player_id, id, 'kondis', true)));

  const [first, second, third] = externalIds(calls);
  assert.equal(second, `${String(first)}:1`);
  assert.equal(third, second);
  assert.equal(delivery(f, id)?.state, 'sent');
});

await test('kondis: turning uploads off leaves activities alone', async (t) => {
  const f = await mediumFixture(t);
  connect(f);
  const { fetch } = kondis(t, [queued], []);
  f.accounts.repositories.settingsRepository.save(f.rider.player_id, { 'uploads.kondis.enabled': false });

  const id = await completed(f);
  await drain(f);

  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(delivery(f, id), null);
});

await test('kondis connections normalise the address, check the key and keep it encrypted', async (t) => {
  const f = await mediumFixture(t);
  const web = mediumWeb(f, f.rider);
  const put = (username: string, secret: string) =>
    responseStatus(web.request('/api/me/connections/kondis', 'PUT', { username, secret }));

  assert.equal(await put('ftp://kondis.example', key), 400);
  assert.equal(await put('not a url', key), 400);
  assert.equal(await put('https://kondis.example/?next=1', key), 400);
  assert.equal(await put('https://kondis.example', 'kondis_short'), 400);
  assert.equal(await put('https://kondis.example', ''), 400);
  assert.equal(await put(' https://kondis.example/app// ', key), 200);
  assert.equal(await put('http://kondis.local:3000/', ''), 200);

  assert.deepEqual(f.effects.runSync(ConnectionsService.use((service) => service.read(f.rider.player_id, 'kondis'))), [
    'http://kondis.local:3000',
    key,
  ]);

  const stored = f.accounts.db
    .prepare("SELECT data FROM rider_document WHERE player_id=? AND name='kondis_credentials.bin'")
    .get(f.rider.player_id);
  assert.ok(stored?.data instanceof Uint8Array);
  assert.ok(!Buffer.from(stored.data).toString('latin1').includes(key));

  const response = await web.request('/api/me/connections');
  const listed = await response.text();
  assert.ok(!listed.includes(key));
  assert.deepEqual(JSON.parse(listed).kondis, { username: 'http://kondis.local:3000', saved: true, unreadable: false });

  assert.equal(await responseStatus(web.request('/api/me/connections/kondis', 'DELETE')), 200);
  assert.equal(f.effects.runSync(ConnectionsService.use((service) => service.has(f.rider.player_id, 'kondis'))), false);
});

await test('kondis connection test names why Kondis refused the key', async (t) => {
  const f = await mediumFixture(t);
  const web = mediumWeb(f, f.rider);
  const check = () => web.request('/api/me/connections/kondis/test', 'POST', {});
  const verdict = async () => {
    const response = await check();

    return Schema.decodeUnknownSync(Schema.Struct({ valid: Schema.Boolean, reason: Schema.optional(Schema.String) }))(
      await response.json(),
    );
  };

  assert.equal(await responseStatus(check()), 400);
  connect(f);

  const answer = (response: () => Response) =>
    t.mock.method(globalThis, 'fetch', (input: string | URL, init?: RequestInit) => {
      assert.equal(String(input), `${base}/api/v1/uploads?externalId=zluggish%3Aconnection-test`);
      assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${key}`);

      return Promise.resolve(response());
    });

  for (const [response, expected] of [
    [() => Response.json({ uploads: [] }), { valid: true }],
    [
      () => new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' } }),
      { valid: false, reason: 'invalid_token' },
    ],
    [
      () => new Response(null, { status: 403, headers: { 'WWW-Authenticate': 'Bearer error="insufficient_scope"' } }),
      { valid: false, reason: 'insufficient_scope' },
    ],
    [
      () => Response.json({ message: 'This endpoint needs a signed-in session' }, { status: 403 }),
      { valid: false, reason: 'session_required' },
    ],
  ] as const) {
    answer(response);
    assert.deepEqual(await verdict(), expected);
    t.mock.restoreAll();
  }

  for (const response of [
    () => new Response('<html>not found</html>', { status: 404 }),
    () => Response.json({ ok: true }),
  ]) {
    answer(response);
    assert.equal(await responseStatus(check()), 503);
    t.mock.restoreAll();
  }

  t.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('fetch failed')));
  assert.equal(await responseStatus(check()), 503);
});
