import { createWebApp } from '#src/http/web-app';
import { SegmentResultSchema, SegmentResultsSchema } from '#src/protocol/generated/segment-result_pb';
import { ManagementService } from '#src/services/management.service';
import { worldTime } from '#src/world/state';
import { responseStatus } from '#tests/support/html';
import { runtimeFixture } from '#tests/support/runtime';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { Effect, Schema } from 'effect';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const decodeSettings = Schema.decodeUnknownSync(
  Schema.Struct({ segmentJerseys: Schema.Struct({ enabled: Schema.Boolean }) }),
);

await test('an administrator turns segment jerseys off and on for the whole server', async (t) => {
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

  const rider = await f.accounts.create('Second Rider', 'test-password', 'rider');
  const admin = Effect.runSync(service.sessions.create(f.accounts.identityOf(owner)));
  const regular = Effect.runSync(service.sessions.create(f.accounts.identityOf(rider)));
  const web = createWebApp(f);

  const patch = (body: unknown, session = admin, csrf = session.session.csrf) =>
    web.request('/api/manage/server/segment-jerseys', {
      method: 'PATCH',
      headers: {
        Cookie: `zluggish_web_session=${session.id}`,
        Origin: 'http://localhost',
        'X-CSRF-Token': csrf,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

  const enabled = async () => {
    const response = await createWebApp(f).request('/api/manage/settings', {
      headers: { Cookie: `zluggish_web_session=${admin.id}` },
    });

    assert.equal(response.status, 200);

    return decodeSettings(await response.json()).segmentJerseys.enabled;
  };

  const results = async (path: string) => {
    const response = await f.app.request(`/live-segment-results-service/${path}`);
    assert.equal(response.status, 200);

    return fromBinary(SegmentResultsSchema, new Uint8Array(await response.arrayBuffer())).segmentResults;
  };

  const countResults = async (path: string) => {
    const entries = await results(path);

    return entries.length;
  };

  const saved = await f.app.request('/api/segment-results', {
    method: 'POST',
    headers: { Authorization: `Bearer ${f.sessions.tokens(rider, f.tokens).access_token}` },
    body: toBinary(
      SegmentResultSchema,
      create(SegmentResultSchema, {
        playerId: BigInt(rider.player_id),
        segmentId: 42n,
        firstName: 'S',
        lastName: 'Rider',
        elapsedMs: 61_000n,
      }),
    ),
  });

  assert.equal(saved.status, 200);
  assert.equal(await enabled(), true);
  assert.equal(await countResults('leaderboard/42'), 1);

  assert.equal(await responseStatus(patch({ enabled: false }, regular)), 403);
  assert.equal(await responseStatus(patch({ enabled: false }, admin, 'incorrect')), 403);
  assert.equal(await responseStatus(patch({ enabled: 'no' })), 400);
  assert.equal(await enabled(), true);

  assert.equal(await responseStatus(patch({ enabled: false })), 200);
  assert.equal(await enabled(), false);

  const [first, placeholder, ...rest] = await results('leaderboard/42');
  assert.equal(first?.playerId, BigInt(rider.player_id));
  assert.equal(first.elapsedMs, 61_000n);
  assert.equal(rest.length, 0);
  assert.ok(placeholder);
  assert.equal(placeholder.playerId, 100_000n);
  assert.equal(placeholder.segmentId, 42n);
  assert.equal(placeholder.lastName, '👕');
  assert.equal(placeholder.elapsedMs, 1000n);
  assert.ok(worldTime() - placeholder.worldTime < 60_000n, 'the client drops results older than an hour');

  assert.equal(await countResults('leaderboard/43'), 1, 'a segment nobody has ridden has a placeholder too');
  assert.equal(await countResults('leaders'), 1, 'the list of all segments has no placeholder');

  assert.equal(await responseStatus(patch({ enabled: true })), 200);
  assert.equal(await enabled(), true);
  assert.equal(await countResults('leaderboard/42'), 1);
});
