import { Effect } from 'effect';
import { create, toBinary } from '@bufbuild/protobuf';
import { ActivitiesService } from '#src/services/activities.service';
import { WorkoutsService } from '#src/services/workout.service';
import { JobsService } from '#src/services/jobs.service';
import { ManagementService } from '#src/services/management.service';
import { ActivitySchema } from '#src/protocol/generated/activity_pb';
import { LoginRequestSchema } from '#src/protocol/generated/login_pb';
import { PlayerStateSchema } from '#src/protocol/generated/udp-node-msgs_pb';
import { runtimeFixture } from '#tests/support/runtime';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { User } from '#src/repositories/accounts.repository';

async function riders(t: TestContext) {
  const f = runtimeFixture(t);
  const service = f.effects.runSync(ManagementService);

  const owner = await f.effects.runPromise(
    service.setup({
      mode: 'new',
      key: f.effects.runSync(service.issueSetupKey())!,
      username: 'owner',
      first_name: 'First',
      last_name: 'Rider',
      password: 'test-password',
    }),
  );
  const session = Effect.runSync(service.sessions.create(f.accounts.identityOf(owner), Date.now() + 900_000)).id;

  const created = await f.effects.runPromise(
    service.create(
      session,
      { username: 'held@example.com', first_name: 'Held', last_name: 'Rider', password: 'test-password' },
      crypto.randomUUID(),
    ),
  );
  const rider = f.accounts.get(created.player_id)!;
  const invited = await f.accounts.create('Invited Rider', 'test-password');
  f.world.online.set(BigInt(invited.player_id), create(PlayerStateSchema, { id: BigInt(invited.player_id) }));

  return { f, service, session, rider, invited };
}

function held(f: ReturnType<typeof runtimeFixture>, path: string, headers: Record<string, string>, body: Uint8Array) {
  const gate = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  let pulls = 0;

  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(body.slice(0, body.length >> 1));
          reading.resolve();

          return;
        }
        await gate.promise;
        controller.enqueue(body.slice(body.length >> 1));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );

  const response = Promise.resolve(
    f.app.request(path, {
      method: 'POST',
      headers: { ...headers, 'Content-Length': String(body.length) },
      body: stream,
      duplex: 'half',
    } as RequestInit),
  );

  return {
    reading: reading.promise,
    release: () => gate.resolve(),
    statusAfter: () => response.then((result) => result.status),
  };
}

function writes(f: ReturnType<typeof runtimeFixture>, rider: User, invited: { player_id: number }) {
  const bearer = `Bearer ${f.sessions.tokens(rider, f.tokens).access_token}`;
  const encoder = new TextEncoder();
  const jpeg = Uint8Array.from([0xff, 0xd8, 0, 0, 0, 0, 0xff, 0xd9]);

  return [
    held(
      f,
      '/api/zfiles',
      { Authorization: bearer, Source: 'zwift-companion', 'Content-Type': 'application/json' },
      encoder.encode(
        JSON.stringify({ folder: 'late', name: 'late.txt', content: Buffer.from('late').toString('base64') }),
      ),
    ),
    held(f, `/api/profiles/${rider.player_id}/photo`, { Authorization: bearer, 'Content-Type': 'image/jpeg' }, jpeg),
    held(
      f,
      '/api/private_event',
      { Authorization: bearer, 'Content-Type': 'application/json' },
      encoder.encode(
        JSON.stringify({
          culling: true,
          distanceInMeters: 100,
          durationInSeconds: 0,
          eventStart: '2026-11-13T12:00:00Z',
          invitedProfileIds: [invited.player_id],
          laps: 1,
          routeId: 123,
          rubberbanding: true,
          showResults: true,
          sport: 'CYCLING',
          workoutHash: 0,
        }),
      ),
    ),
  ];
}

function count(f: ReturnType<typeof runtimeFixture>, sql: string, ...values: Array<number>) {
  return Number(f.accounts.db.prepare(sql).get(...values)?.n);
}

function assertNothingWritten(
  f: ReturnType<typeof runtimeFixture>,
  rider: { player_id: number },
  invited: { player_id: number },
) {
  assert.equal(count(f, 'SELECT count(*) AS n FROM zfile WHERE player_id = ?', rider.player_id), 0);
  assert.equal(count(f, 'SELECT count(*) AS n FROM notification WHERE player_id = ?', invited.player_id), 0);
  assert.equal(existsSync(resolve(f.profiles.folder(rider.player_id), 'late')), false);
  assert.equal(existsSync(resolve(f.profiles.folder(rider.player_id), 'avatarLarge.jpg')), false);
}

await test('a game API write held open across sign-out everywhere is refused and writes nothing', async (t) => {
  const { f, service, session, rider, invited } = await riders(t);
  const token = f.sessions.tokens(rider, f.tokens).access_token;
  const pending = writes(f, rider, invited);
  await Promise.all(pending.map((write) => write.reading));

  await f.effects.runPromise(
    service.mutate(session, rider.player_id, 'revoke-sessions', {
      revision: rider.revision,
      operation: crypto.randomUUID(),
    }),
  );
  assert.equal(f.sessions.bearer(token), null);

  for (const write of pending) {
    write.release();
  }

  for (const write of pending) {
    assert.equal(await write.statusAfter(), 401);
  }
  assertNothingWritten(f, rider, invited);

  const fresh = writes(f, f.accounts.get(rider.player_id)!, invited);

  for (const write of fresh) {
    write.release();
  }
  assert.deepEqual(await Promise.all(fresh.map((write) => write.statusAfter())), [200, 200, 201]);
});

await test('a game API write held open across account deletion is refused and leaves no folder behind', async (t) => {
  const { f, service, session, rider, invited } = await riders(t);
  const folder = f.profiles.folder(rider.player_id);
  const pending = writes(f, rider, invited);
  await Promise.all(pending.map((write) => write.reading));

  f.effects.runSync(
    service.remove(session, rider.player_id, {
      revision: rider.revision,
      operation: crypto.randomUUID(),
      username: rider.username,
    }),
  );
  f.effects.runSync(ActivitiesService);
  await f.effects.runPromise(JobsService.use((jobs) => jobs.drain()));
  assert.equal(existsSync(folder), false);

  for (const write of pending) {
    write.release();
  }

  for (const write of pending) {
    assert.equal(await write.statusAfter(), 401);
  }
  assertNothingWritten(f, rider, invited);
  assert.equal(existsSync(folder), false);
});

await test('a rider revoked during the Android workout sync or before a queued ride save is refused', async (t) => {
  const { f, service, session, rider } = await riders(t);
  const activities = f.effects.runSync(ActivitiesService);

  const revoke = () =>
    service
      .mutate(session, rider.player_id, 'revoke-sessions', {
        revision: f.accounts.get(rider.player_id)?.revision ?? 0,
        operation: crypto.randomUUID(),
      })
      .pipe(Effect.asVoid);

  const headers = () => ({
    Authorization: `Bearer ${f.sessions.tokens(f.accounts.get(rider.player_id)!, f.tokens).access_token}`,
  });

  const path = `/api/profiles/${rider.player_id}/activities`;
  const activity = {
    playerId: BigInt(rider.player_id),
    courseId: 6n,
    name: 'Before',
    startDate: '2026-11-13T12:00:00Z',
  };

  const created = await f.app.request(path, {
    method: 'POST',
    headers: headers(),
    body: toBinary(ActivitySchema, create(ActivitySchema, activity)),
  });
  const { id } = await created.json();

  t.mock.method(f.effects.runSync(WorkoutsService), 'syncWorkoutsAutomatically', revoke);

  const login = await f.app.request('/api/users/login', {
    method: 'POST',
    headers: { ...headers(), 'User-Agent': 'Zwift/1 (Android)' },
    body: toBinary(LoginRequestSchema, create(LoginRequestSchema, { key: new Uint8Array(16) })),
  });
  assert.equal(login.status, 401);
  assert.equal(f.world.active(rider.player_id), false);

  const { findActivity } = activities;
  t.mock.method(activities, 'findActivity', (...values: Parameters<typeof findActivity>) =>
    Effect.tap(findActivity(...values), revoke),
  );

  const saved = await f.app.request(`${path}/${id}`, {
    method: 'PUT',
    headers: headers(),
    body: toBinary(ActivitySchema, create(ActivitySchema, { ...activity, name: 'After' })),
  });
  assert.equal(saved.status, 401);
  assert.equal(f.accounts.db.prepare('SELECT name FROM activity WHERE id = ?').get(id)?.name, 'Before');
});
