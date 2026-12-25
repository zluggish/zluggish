import { Sport } from '#src/protocol/generated/profile_pb';
import {
  SegmentResultSchema,
  SegmentResultsSchema,
  SegmentRideStatsSchema,
} from '#src/protocol/generated/segment-result_pb';
import { PlayerStateSchema } from '#src/protocol/generated/udp-node-msgs_pb';
import { worldTime } from '#src/world/state';
import { binary, decode, mediumFixture } from '#tests/medium/support';
import { create, fromBinary, isFieldSet } from '@bufbuild/protobuf';
import assert from 'node:assert/strict';
import { test } from 'node:test';

await test('segment records preserve sport and distinguish the latest effort from the fastest', async (t) => {
  const f = await mediumFixture(t);
  const segmentId = 9_223_372_036_854_775_807n;
  f.world.receive(
    BigInt(f.rider.player_id),
    create(PlayerStateSchema, { id: BigInt(f.rider.player_id), roadTime: 1, worldTime: worldTime() }),
  );
  f.world.receive(99n, create(PlayerStateSchema, { id: 99n, roadTime: 1, worldTime: worldTime() }));

  for (const [sport, elapsedMs] of [
    [Sport.RUNNING, 1000n],
    [Sport.RUNNING, 2000n],
    [Sport.CYCLING, 500n],
  ] satisfies Array<[Sport, bigint]>) {
    const response = await f.request('/api/segment-results', {
      method: 'POST',
      ...binary(SegmentResultSchema, {
        playerId: 999n,
        segmentId,
        firstName: 'R',
        lastName: 'Rider',
        sport,
        elapsedMs,
      }),
    });

    assert.equal(response.status, 200);
  }

  const stats = await decode(
    await f.request(`/api/personal-records/my-segment-ride-stats/RUNNING?segmentId=${segmentId}`),
    SegmentRideStatsSchema,
  );
  assert.equal(stats.numberOfResults, 2);
  assert.equal(stats.latestTime, 2000n);
  assert.equal(stats.bestTime, 1000n);
  const update = f.world.updates.get(99n)?.[0];
  assert.ok(update);
  const broadcast = fromBinary(SegmentResultSchema, update.payload);
  assert.equal(broadcast.playerId, BigInt(f.rider.player_id));
  assert.equal(broadcast.sport, Sport.RUNNING);
  assert.ok(broadcast.id > 0n);

  const leaderboard = await decode(
    await f.app.request(`/live-segment-results-service/leaderboard/${segmentId}`),
    SegmentResultsSchema,
  );
  assert.equal(leaderboard.segmentId, segmentId);
  assert.equal(leaderboard.segmentResults[0]?.elapsedMs, 500n);
});

await test('live segment leaderboards hide weight, heart rate and activity from callers without an account', async (t) => {
  const f = await mediumFixture(t);
  const segmentId = 4242n;

  const saved = await f.request('/api/segment-results', {
    method: 'POST',
    ...binary(SegmentResultSchema, {
      playerId: BigInt(f.rider.player_id),
      segmentId,
      firstName: 'L',
      lastName: 'Rider',
      elapsedMs: 61_000n,
      weightInGrams: 67_891,
      avgHr: 163,
      avgPower: 287,
      activityId: 555n,
    }),
  });
  assert.equal(saved.status, 200);

  for (const path of [
    `/live-segment-results-service/leaderboard/${segmentId}`,
    '/live-segment-results-service/leaders',
  ]) {
    const anonymous = await decode(await f.app.request(path), SegmentResultsSchema);
    const [hidden] = anonymous.segmentResults;
    assert.ok(hidden);
    assert.equal(hidden.playerId, BigInt(f.rider.player_id));
    assert.equal(hidden.lastName, 'Rider');
    assert.equal(hidden.elapsedMs, 61_000n);
    assert.equal(hidden.avgPower, 287);
    assert.equal(isFieldSet(hidden, SegmentResultSchema.field.weightInGrams), false);
    assert.equal(isFieldSet(hidden, SegmentResultSchema.field.avgHr), false);
    assert.equal(isFieldSet(hidden, SegmentResultSchema.field.activityId), false);

    const signedIn = await decode(await f.request(path), SegmentResultsSchema);
    const [shown] = signedIn.segmentResults;
    assert.equal(shown?.weightInGrams, 67_891);
    assert.equal(shown?.avgHr, 163);
    assert.equal(shown?.activityId, 555n);
  }
});
