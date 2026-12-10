import { Effect } from 'effect';
import { create } from '@bufbuild/protobuf';
import { ActivitiesService } from '#src/services/activities.service';
import { JobsService } from '#src/services/jobs.service';
import { ManagementService } from '#src/services/management.service';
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

/** Send the headers and half the body, and hold the rest until released. Resolves `reading` once the server
has started reading the body, which is after it has identified the rider.
*/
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

  // The same writes from a current token still work.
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
