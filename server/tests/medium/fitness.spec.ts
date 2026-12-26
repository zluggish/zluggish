import { ActivitySchema } from '#src/protocol/generated/activity_pb';
import { FitnessSchema } from '#src/protocol/generated/fitness_pb';
import { StreaksSchema } from '#src/protocol/generated/profile_pb';
import { binary, decode, mediumFixture } from '#tests/medium/support';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Schema } from 'effect';

await test('streak ride timestamps persist when starting, extending and restarting a streak', async (t) => {
  const f = await mediumFixture(t);
  const path = `/api/profiles/${f.rider.player_id}/activities`;

  for (const [date, count, distance, rideDate] of [
    ['2026-11-02', 1, 3000, '2026-11-02'],
    ['2026-11-03', 1, 6000, '2026-11-02'],
    ['2026-11-09', 2, 9000, '2026-11-09'],
    ['2026-11-30', 1, 3000, '2026-11-30'],
  ] as const) {
    const ride = binary(ActivitySchema, {
      playerId: BigInt(f.rider.player_id),
      courseId: 6n,
      name: date,
      startDate: `${date}T12:00:00Z`,
      distanceInMeters: 3000,
    });

    const created = await f.request(path, { method: 'POST', ...ride });
    const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(await created.json());
    const finished = await f.request(`${path}/${id}?upload-to-strava=true`, { method: 'PUT', ...ride });
    assert.equal(finished.status, 200);

    const streak = await decode(await f.request('/api/fitness/streaks'), StreaksSchema);
    assert.equal(streak.curStreak, count);
    assert.equal(streak.curStreakDistance, distance);
    assert.equal(streak.curStreakRide, BigInt(Date.parse(`${rideDate}T12:00:00Z`)));
  }
});

await test('fitness goals preserve fractional kilometers when serialized as meters', async (t) => {
  const f = await mediumFixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 13, 12) });

  for (const [kilometers, meters] of [
    [0.5, 500],
    [100.5, 100_500],
    [250, 250_000],
  ]) {
    const response = await f.request('/api/fitness/fitness-goals/history', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ weekGoalDistanceKilometers: kilometers }),
    });

    assert.equal(response.status, 204);

    const fitness = await decode(await f.request('/api/fitness/metrics-and-goals'), FitnessSchema);
    assert.equal(fitness.goals?.all?.distance, meters);
    assert.equal(fitness.goals?.cycling?.distance, meters);
    t.mock.timers.tick(1000);
  }
});

await test('fractional weekly goals are rounded in the binary fitness response', async (t) => {
  const f = await mediumFixture(t);

  const response = await f.request('/api/fitness/fitness-goals/history', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      weekGoalTSS: 1.5,
      weekGoalCalories: 2.4,
      weekGoalKjs: 500.5,
      weekGoalTimeMinutes: 33.333333333333336,
    }),
  });

  assert.equal(response.status, 204);

  const fitness = await decode(await f.request('/api/fitness/metrics-and-goals'), FitnessSchema);
  const goals = fitness.goals?.all;
  assert.deepEqual([goals?.tss, goals?.calories, goals?.work, goals?.movingTime], [2, 2, 501, 2_000_000]);
});
