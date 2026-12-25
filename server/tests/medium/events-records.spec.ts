import { storedSchema } from '#src/dtos/meetup.dto';
import type { MeetupInput } from '#src/dtos/meetup.dto';
import {
  PlayerJoinedEventSchema,
  PrivateEventFeedListProtoSchema,
  PrivateEventProtoSchema,
} from '#src/protocol/generated/events_pb';
import { AchievementsSchema } from '#src/protocol/generated/profile_pb';
import { RaceResultEntrySaveRequestSchema, RaceResultSummarySchema } from '#src/protocol/generated/race-result_pb';
import {
  SegmentResultSchema,
  SegmentResultsSchema,
  SegmentRideStatsSchema,
} from '#src/protocol/generated/segment-result_pb';
import { PlayerStateSchema, WA_TYPE } from '#src/protocol/generated/udp-node-msgs_pb';
import { AssetFiles } from '#src/repositories/files.repository';
import { worldTime } from '#src/world/state';
import { binary, decode, mediumFixture } from '#tests/medium/support';
import { create, fromBinary, isFieldSet } from '@bufbuild/protobuf';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Schema } from 'effect';

const jsonRequest = (body: Omit<MeetupInput, 'description'> | { read: boolean; readDate: string }) => ({
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

await test('meetup rescheduling reconciles expired, retained, removed and newly added invitations', async (t) => {
  const f = await mediumFixture(t);
  const retained = await f.accounts.create('Retained Rider', 'test-password');
  const added = await f.accounts.create('Added Rider', 'test-password');

  const input: MeetupInput = {
    description: '',
    culling: false,
    distanceInMeters: 10_000,
    durationInSeconds: 0,
    eventStart: new Date(Date.now() - 3_600_000).toISOString(),
    invitedProfileIds: [f.other.player_id, retained.player_id, retained.player_id, f.rider.player_id],
    laps: 1,
    routeId: 123,
    rubberbanding: true,
    showResults: true,
    sport: 'CYCLING',
    workoutHash: 0,
  };

  const created = await f.request('/api/private_event', { method: 'POST', ...jsonRequest(input) });
  assert.equal(created.status, 201);
  const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(await created.json());
  const path = `/api/private_event/${id}`;

  const counts = async (accepted: number) => {
    const response = await f.request(path, { headers: { Accept: 'application/json' } });
    assert.equal(response.status, 200);
    const event = Schema.decodeUnknownSync(storedSchema)(await response.json());
    assert.equal(event.acceptedTotalCount, accepted);
    assert.equal(event.acceptedFolloweeCount, accepted - 1);
    assert.equal(event.invitedTotalCount, 3);
  };

  await counts(1);
  const expired = await f.request('/api/notifications', {}, retained);
  assert.deepEqual(await expired.json(), []);

  for (let i = 0; i < 2; i++) {
    const accepted = await f.request(`${path}/accept`, { method: 'PUT' }, retained);
    assert.equal(accepted.status, 204);
  }

  await counts(2);
  const eventStart = new Date(Date.now() + 3_600_000).toISOString();

  const updated = await f.request(path, {
    method: 'PUT',
    ...jsonRequest({ ...input, eventStart, routeId: 456, invitedProfileIds: [retained.player_id, added.player_id] }),
  });

  assert.equal(updated.status, 200);
  const moved = await f.request(path, { headers: { Accept: 'application/json' } });
  assert.equal(Schema.decodeUnknownSync(storedSchema)(await moved.json()).name, 'Route #456');
  await counts(2);
  const removed = await f.request('/api/notifications', {}, f.other);
  assert.deepEqual(await removed.json(), []);
  assert.equal(f.accounts.repositories.eventsRepository.notificationsForPlayer(f.other.player_id).length, 0);

  for (const rider of [retained, added]) {
    const notifications = await f.request('/api/notifications', {}, rider);
    const entries = Schema.decodeUnknownSync(Schema.Array(Schema.String))(await notifications.json());
    assert.equal(entries.length, 1);

    const notification = Schema.decodeUnknownSync(Schema.Struct({ read: Schema.Boolean, argString0: Schema.String }))(
      JSON.parse(entries[0]!),
    );

    assert.equal(notification.read, false);
    assert.deepEqual(JSON.parse(notification.argString0), {
      eventId: id,
      eventStartDate: Math.trunc(Date.parse(eventStart) / 1000),
      otherInviteeCount: 2,
    });
  }

  const rejected = await f.request(`${path}/reject`, { method: 'PUT' }, retained);
  assert.equal(rejected.status, 204);
  await counts(1);
  const feed = await decode(await f.request('/api/private_event/feed'), PrivateEventFeedListProtoSchema);
  assert.equal(feed.pef[0]?.acceptedTotalCount, 1);
  assert.equal(feed.pef[0]?.acceptedFolloweeCount, 0);
  assert.equal(feed.pef[0]?.invitedTotalCount, 3);
});

await test('meetups persist invitations, reset notifications, broadcast signup and summarize race time', async (t) => {
  const f = await mediumFixture(t);
  const outsider = await f.accounts.create('Outsider Rider', 'test-password');

  const input: Omit<MeetupInput, 'description'> = {
    culling: true,
    distanceInMeters: 10_000,
    durationInSeconds: 0,
    eventStart: new Date(Date.now() + 120_000).toISOString(),
    invitedProfileIds: [f.other.player_id],
    laps: 1,
    routeId: 123,
    rubberbanding: true,
    showResults: true,
    sport: 'CYCLING',
    workoutHash: 0,
  };

  f.world.online.set(BigInt(f.other.player_id), create(PlayerStateSchema, { id: BigInt(f.other.player_id) }));
  const response = await f.request('/api/private_event', { method: 'POST', ...jsonRequest(input) });
  assert.equal(response.status, 201);
  const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(await response.json());
  const base = `/api/private_event/${id}`;
  const event = await decode(await f.request(base, {}, f.other), PrivateEventProtoSchema);
  assert.equal(event.organizerId, BigInt(f.rider.player_id));
  assert.equal(event.eventInvites.length, 2);

  for (const rider of [f.rider, f.other]) {
    const update = f.world.updates.get(BigInt(rider.player_id))?.find((a) => a.waType === WA_TYPE.WAT_JOIN_E);
    assert.ok(update);
    const joined = fromBinary(PlayerJoinedEventSchema, update.payload);
    assert.equal(joined.playerId, BigInt(f.rider.player_id));
    assert.equal(joined.relId, BigInt(id));
  }

  const response1 = await f.request(base, { method: 'DELETE' }, outsider);
  assert.equal(response1.status, 403);

  for (const decision of ['reject', 'accept']) {
    const response2 = await f.request(`${base}/${decision}`, { method: 'PUT' }, f.other);
    assert.equal(response2.status, 204);
  }

  const feed = await f.request('/api/private_event/feed', { headers: { Accept: 'application/json' } }, f.other);
  assert.equal(
    Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ inviteStatus: Schema.String })))(await feed.json())[0]
      ?.inviteStatus,
    'ACCEPTED',
  );
  const response3 = await f.request('/api/notifications', {}, f.other);
  const notifications = Schema.decodeUnknownSync(Schema.Array(Schema.String))(await response3.json());
  assert.equal(notifications.length, 1);
  const notification = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(JSON.parse(notifications[0]!));

  const readDate = '2026-11-01T00:00:00.000Z';

  const response4 = await f.request(
    `/api/notifications/${notification.id}`,
    { method: 'PUT', ...jsonRequest({ read: true, readDate }) },
    f.other,
  );

  assert.equal(response4.status, 204);
  const response5 = await f.request(base, { method: 'PUT', ...jsonRequest({ ...input, distanceInMeters: 20_000 }) });
  assert.equal(response5.status, 200);
  const response6 = await f.request('/api/notifications', {}, f.other);
  const [entry] = Schema.decodeUnknownSync(Schema.Array(Schema.String))(await response6.json());

  const reset = Schema.decodeUnknownSync(
    Schema.Struct({ read: Schema.Boolean, readDate: Schema.NullOr(Schema.String), lastModified: Schema.String }),
  )(JSON.parse(entry!));

  assert.equal(reset.read, false);
  assert.equal(reset.readDate, null);
  assert.notEqual(reset.lastModified, readDate);
  const finish = BigInt(Date.parse(input.eventStart) + 90_000) - 1_414_016_074_397n;

  const response7 = await f.request('/api/race-results', {
    method: 'POST',
    ...binary(RaceResultEntrySaveRequestSchema, {
      eventSubgroupId: BigInt(id),
      activityData: { worldTime: finish, elapsedMs: 1n },
    }),
  });

  assert.equal(response7.status, 202);

  const race = await decode(
    await f.request(`/api/race-results/summary?event_subgroup_id=${id}`),
    RaceResultSummarySchema,
  );

  assert.equal(race.f1[0]?.activityData?.elapsedMs, 90_000n);
  assert.equal(race.f1[0]?.playerId, BigInt(f.rider.player_id));

  const summaryPath = `/api/race-results/summary?event_subgroup_id=${id}`;
  const outsiderPost = await f.request(
    '/api/race-results',
    {
      method: 'POST',
      ...binary(RaceResultEntrySaveRequestSchema, {
        eventSubgroupId: BigInt(id),
        activityData: { worldTime: finish - 1000n, elapsedMs: 1n },
      }),
    },
    outsider,
  );
  assert.equal(outsiderPost.status, 403);
  const outsiderSummary = await f.request(summaryPath, {}, outsider);
  assert.equal(outsiderSummary.status, 403);
  const invited = await decode(await f.request(summaryPath, {}, f.other), RaceResultSummarySchema);
  assert.equal(invited.total, 1);
  const unchanged = await decode(await f.request(summaryPath), RaceResultSummarySchema);
  assert.equal(unchanged.total, 1);
  assert.equal(unchanged.f1[0]?.playerId, BigInt(f.rider.player_id));
  const response8 = await f.request(base, { method: 'DELETE' });
  assert.equal(response8.status, 200);
  const response9 = await f.request(base);
  assert.equal(response9.status, 404);
  const response10 = await f.request('/api/notifications', {}, f.other);
  assert.deepEqual(await response10.json(), []);

  for (const headers of [{}, f.headers()]) {
    const response11 = await f.app.request('/api/private_event/entitlement', { headers });
    assert.deepEqual(await response11.json(), {
      entitled: true,
    });
  }

  const nonnumeric = await f.request('/api/private_event/nonnumeric');
  assert.equal(nonnumeric.status, 404);
});

await test('race summary derives meetup durations and avatars without changing submitted data', async (t) => {
  const f = await mediumFixture(t);
  new AssetFiles().writeDurable(
    resolve(f.profiles.folder(f.rider.player_id), 'avatarLarge.jpg'),
    Buffer.from('avatar'),
  );
  f.accounts.db.prepare('INSERT INTO private_event(id,json) VALUES (42,?)').run(
    JSON.stringify({
      eventStart: '2026-11-13T12:00:00Z',
      organizerProfileId: f.rider.player_id,
      invitedProfileIds: [],
    }),
  );

  const response = await f.request('/api/race-results', {
    method: 'POST',
    ...binary(RaceResultEntrySaveRequestSchema, {
      eventSubgroupId: 42n,
      activityData: { worldTime: BigInt(Date.parse('2026-11-13T12:01:00Z')) - 1_414_016_074_397n, elapsedMs: 5n },
    }),
  });

  assert.equal(response.status, 202);
  const summary = async () =>
    decode(await f.request('/api/race-results/summary?event_subgroup_id=42'), RaceResultSummarySchema);

  for (let i = 0; i < 2; i++) {
    const { f1, f2 } = await summary();
    assert.equal(f1[0]?.activityData?.elapsedMs, 60_000n);
    assert.match(f1[0]?.profileData?.avatarUrl ?? '', /avatarLarge.jpg$/);
    assert.deepEqual(f1, f2);
  }

  f.accounts.db.prepare('DELETE FROM private_event WHERE id=42').run();
  const stored = await summary();
  assert.equal(stored.f1[0]?.activityData?.elapsedMs, 5n);
});

await test('segment records flow through personal summaries, quarterly queries and public leaderboards', async (t) => {
  const f = await mediumFixture(t);

  for (const elapsedMs of [1000n, 2000n]) {
    const response12 = await f.request('/api/segment-results', {
      method: 'POST',
      ...binary(SegmentResultSchema, {
        playerId: BigInt(f.other.player_id),
        segmentId: 42n,
        firstName: 'M',
        lastName: 'Rider',
        elapsedMs,
      }),
    });

    assert.equal(response12.status, 200);
  }

  const stats = await decode(
    await f.request('/api/personal-records/my-segment-ride-stats/CYCLING?segmentId=42'),
    SegmentRideStatsSchema,
  );

  assert.equal(stats.bestTime, 1000n);
  assert.equal(stats.latestTime, 2000n);

  const records = await decode(await f.request('/api/personal-records/my-records?segmentId=42'), SegmentResultsSchema);

  assert.equal(records.segmentResults.length, 2);
  assert.equal(records.segmentResults[0]?.playerId, BigInt(f.rider.player_id));

  for (const field of [
    'serverRealm',
    'courseId',
    'segmentId',
    'eventSubgroupId',
    'finishTimeStr',
    'f14',
    'time',
    'playerType',
    'f22',
    'f23',
  ] as const) {
    assert.ok(
      records.segmentResults.every((result) => !isFieldSet(result, SegmentResultSchema.field[field])),
      field,
    );
  }

  for (const path of ['/live-segment-results-service/leaders', '/live-segment-results-service/leaderboard/42']) {
    const leaders = await decode(await f.app.request(path), SegmentResultsSchema);
    assert.equal(leaders.segmentResults.length, 1);
    assert.equal(leaders.segmentResults[0]?.playerId, BigInt(f.rider.player_id));
    assert.equal(leaders.segmentResults[0]?.elapsedMs, 1000n);
  }

  const date = new Date();

  for (const path of [
    '?segmentIds=42',
    '/segments/42/by-quarter',
    `/segments/42/date/${date.getUTCFullYear()}/Q${Math.floor(date.getUTCMonth() / 3) + 1}/all`,
  ]) {
    const response = await f.request(`/api/personal-records/results/summary/profiles/me/CYCLING${path}`);
    assert.equal(response.status, 200);
    assert.ok(
      Schema.decodeUnknownSync(Schema.Struct({ results: Schema.Array(Schema.Unknown) }))(await response.json()).results
        .length > 0,
    );
  }
});

await test('imported route badges backfill once, preserving real completions and rider isolation', async (t) => {
  const f = await mediumFixture(t);

  const dictionary = Schema.decodeUnknownSync(
    Schema.Struct({ achievements: Schema.Record(Schema.String, Schema.Finite) }),
  )(JSON.parse(readFileSync(resolve(f.assets, 'data/game_dictionary.txt'), 'utf8')));

  const [badge, hash] = Object.entries(dictionary.achievements)[0]!;

  const response13 = await f.request('/api/achievement/unlock', {
    method: 'POST',
    ...binary(AchievementsSchema, { achievements: [{ id: Number(badge) }] }),
  });

  assert.equal(response13.status, 202);

  for (let i = 0; i < 2; i++) {
    const response14 = await f.request('/api/route-results/completion-stats/all');

    const stats = Schema.decodeUnknownSync(
      Schema.Struct({
        response: Schema.Struct({
          stats: Schema.Array(Schema.Struct({ routeHash: Schema.Finite, firstCompletedAt: Schema.String })),
        }),
      }),
    )(await response14.json());

    assert.ok(stats.response.stats.some((s) => s.routeHash === hash && s.firstCompletedAt === ''));
  }

  assert.equal(
    f.accounts.db.prepare('SELECT count(*) AS n FROM route_result WHERE player_id=?').get(f.rider.player_id)?.n,
    1,
  );
  f.accounts.db
    .prepare('INSERT INTO route_result (player_id,route_hash,world_time) VALUES (?,?,?)')
    .run(f.rider.player_id, hash, Number(worldTime()));
  const response15 = await f.request('/api/route-results/completion-stats/all');

  const real = Schema.decodeUnknownSync(
    Schema.Struct({
      response: Schema.Struct({ stats: Schema.Array(Schema.Struct({ firstCompletedAt: Schema.String })) }),
    }),
  )(await response15.json());

  assert.ok(real.response.stats[0]?.firstCompletedAt);
  const response16 = await f.request('/api/route-results/completion-stats/all', {}, f.other);

  const other = Schema.decodeUnknownSync(
    Schema.Struct({ response: Schema.Struct({ stats: Schema.Array(Schema.Unknown) }) }),
  )(await response16.json());

  assert.deepEqual(other.response.stats, []);
});
