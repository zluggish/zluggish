import { GarminRepository } from '#src/repositories/garmin.repository';
import { UploadsRepository } from '#src/repositories/uploads.repository';
import { ConnectionsService } from '#src/services/connections.service';
import { JobsService } from '#src/services/jobs.service';
import { UploadsService } from '#src/services/uploads.service';
import { completedActivity, connectGarmin, mediumFixture } from '#tests/medium/support';
import { Garmin } from 'garminconnect-js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

type Fixture = Awaited<ReturnType<typeof mediumFixture>>;

async function connectIntervals(f: Fixture) {
  await f.effects.runPromise(
    ConnectionsService.use((connections) => connections.save(f.rider.player_id, 'intervals', ['42', 'key'])),
  );
}

const importActivity = (result: Awaited<ReturnType<Garmin['importActivity']>>) => (t: TestContext) =>
  t.mock.method(Garmin.prototype, 'importActivity', () => Promise.resolve(result));

const respond = (response: () => Response) => (t: TestContext) =>
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(response()));

for (const [title, provider, connect, answer, remoteId] of [
  [
    'garmin: importActivity with a success id stores the remote id and the delivery is sent',
    'garmin',
    connectGarmin,
    importActivity({ detailedImportResult: { successes: [{ internalId: 777 }] } }),
    '777',
  ],
  [
    'garmin: importActivity without an id in the response stores nothing but the delivery is sent',
    'garmin',
    connectGarmin,
    importActivity({ status: 'uploaded' }),
    null,
  ],
  [
    'intervals: a JSON response with an id stores the remote id and the delivery is sent',
    'intervals',
    connectIntervals,
    respond(() => Response.json({ id: 'i42' })),
    'i42',
  ],
  [
    'intervals: a non-JSON response stores nothing but the delivery is sent',
    'intervals',
    connectIntervals,
    respond(() => new Response('ok', { status: 200 })),
    null,
  ],
] as const) {
  await test(title, async (t) => {
    const f = await mediumFixture(t);
    await connect(f);
    answer(t);
    const id = await completedActivity(f);

    await f.effects.runPromise(JobsService.use((jobs) => jobs.drain()));

    assert.equal(f.accounts.repositories.uploadsRepository.get(id, provider)?.remote_id, remoteId);

    const status = await f.effects.runPromise(UploadsService.use((uploads) => uploads.status(f.rider.player_id)));

    assert.equal(status[0]?.state, 'sent');
  });
}

await test('garmin: a failure to save the remote id leaves the delivery sent', async (t) => {
  const f = await mediumFixture(t);

  connectGarmin(f);

  t.mock.method(UploadsRepository.prototype, 'setRemote', () => {
    throw new Error('database is locked');
  });

  t.mock.method(GarminRepository.prototype, 'uploadGarmin', () => Promise.resolve('777'));

  const id = await completedActivity(f);

  await f.effects.runPromise(JobsService.use((jobs) => jobs.drain()));

  const status = await f.effects.runPromise(UploadsService.use((uploads) => uploads.status(f.rider.player_id)));

  assert.equal(status[0]?.state, 'sent');
  assert.equal(f.accounts.repositories.uploadsRepository.get(id, 'garmin')?.remote_id, null);
});
