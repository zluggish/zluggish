import { DocumentsService } from '#src/services/documents.service';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { create, toBinary } from '@bufbuild/protobuf';
import { PlayerProfileSchema } from '#src/protocol/generated/profile_pb';
import { responseJson, responseStatus } from '#tests/support/html';
import { mediumFixture, mediumWeb } from '#tests/medium/support';

const upload = () => {
  const data = new FormData();
  data.set(
    'profile.bin',
    new File(
      [toBinary(PlayerProfileSchema, create(PlayerProfileSchema, { id: 999n, firstName: 'Imported', totalXp: 500 }))],
      'profile.bin',
    ),
  );

  return data;
};

await test('web imports isolate staged data, require CSRF and source confirmation, and preserve local identity', async (t) => {
  const f = await mediumFixture(t);
  const { app, request } = mediumWeb(f, f.rider);
  const other = mediumWeb(f, f.other);

  assert.equal(await responseStatus(app.request('http://local:8080/api/me/import')), 401);
  assert.equal(
    await responseStatus(app.request('http://local:8080/api/me/import', { method: 'POST', body: upload() })),
    403,
  );
  const staged = await request('/api/me/import', 'POST', upload());
  assert.equal(staged.status, 200);
  const { review } = await staged.json();
  assert.equal(review.sourceId, '999');
  const otherState = await responseJson(other.request('/api/me/import'));
  assert.equal(otherState.review, null);
  assert.equal(
    await responseStatus(other.request('/api/me/import/confirm', 'POST', { stage: review.stage, confirmSource: true })),
    409,
  );
  assert.equal(
    await responseStatus(request('/api/me/import/confirm', 'POST', { stage: review.stage, cancel: true })),
    200,
  );
  assert.equal(f.accounts.get(f.rider.player_id)?.first_name, f.rider.first_name);
  const again = await responseJson(request('/api/me/import', 'POST', upload()));
  assert.equal(
    await responseStatus(request('/api/me/import/confirm', 'POST', { stage: review.stage, confirmSource: true })),
    409,
  );
  assert.equal(again.review.confirmSource, false);
  assert.equal(await responseStatus(request('/api/me/import/confirm', 'POST', { stage: again.review.stage })), 200);
  assert.equal(f.accounts.get(f.rider.player_id)?.first_name, 'Imported');
  assert.equal(f.profiles.get(f.rider.player_id).id, BigInt(f.rider.player_id));
  assert.equal(f.profiles.get(f.rider.player_id).totalXp, 500);
  assert.equal(f.accounts.get(f.rider.player_id)?.auth_version, f.rider.auth_version);
  assert.equal(await responseStatus(request('/profile-data')), 200);
  assert.equal(await responseStatus(request('/zwift')), 200);
});

await test('web exports only the signed-in rider data and power curve changes require confirmation', async (t) => {
  const f = await mediumFixture(t);
  const { app, request } = mediumWeb(f, f.rider);

  const data = new Uint8Array([1, 2, 3]);
  f.effects.runSync(DocumentsService.use((service) => service.put(f.rider.player_id, 'streaks.bin', data)));

  assert.equal(await responseStatus(app.request('http://local:8080/api/me/export/streaks.bin')), 401);
  const list = await request('/api/me/export');
  const exported: { filenames: Array<string> } = await list.json();
  assert.ok(exported.filenames.includes('streaks.bin'));
  const download = await request('/api/me/export/streaks.bin');
  assert.equal(download.status, 200);
  assert.match(download.headers.get('Content-Disposition') ?? '', /streaks.bin/);
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), data);
  assert.equal(await responseStatus(request('/api/me/export/zwift_credentials.bin')), 400);
  assert.equal(await responseStatus(request('/api/me/power-curves', 'POST', { confirm: false, create: false })), 400);
  assert.equal(await responseStatus(request('/api/me/power-curves', 'POST', { confirm: true, create: false })), 200);
});
