import { DocumentsService } from '#src/services/documents.service';
import { AchievementsSchema, PlayerProfileSchema, StreaksSchema } from '#src/protocol/generated/profile_pb';
import { UserStorageSchema } from '#src/protocol/generated/user_storage_pb';
import { AssetFiles } from '#src/repositories/files.repository';
import { ImportsService } from '#src/services/profile-import.service';
import { runtimeFixture } from '#tests/support/runtime';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

await test('all rider state files stage, cancel, publish and recover with durable backups', async (t) => {
  const f = runtimeFixture(t);
  const user = await f.accounts.create('Import Rider', 'test-password');
  const imports = f.effects.runSync(ImportsService);

  const files = {
    'profile.bin': toBinary(PlayerProfileSchema, create(PlayerProfileSchema, { id: 99n, firstName: 'Imported' })),
    'achievements.bin': toBinary(AchievementsSchema, create(AchievementsSchema)),
    'economy_config.txt': Buffer.from('{"cycling_levels":[],"f3":0,"f4":0,"f5":0}'),
    'user_storage.bin': toBinary(UserStorageSchema, create(UserStorageSchema)),
    'streaks.bin': toBinary(StreaksSchema, create(StreaksSchema, { curStreak: 3 })),
  };

  const old = toBinary(StreaksSchema, create(StreaksSchema, { curStreak: 1 }));

  const streaks = () =>
    fromBinary(
      StreaksSchema,
      f.effects.runSync(DocumentsService.use((service) => service.get(user.player_id, 'streaks.bin'))) ??
        new Uint8Array(),
    );

  f.effects.runSync(DocumentsService.use((service) => service.put(user.player_id, 'streaks.bin', old)));
  const canceled = f.effects.runSync(imports.prepare(user, files));
  f.effects.runSync(imports.cancel(user, canceled));
  assert.equal(streaks().curStreak, 1);
  const stage = f.effects.runSync(imports.prepare(user, files));
  assert.equal(f.effects.runSync(imports.inspect(user, stage)).files.length, 5);
  f.effects.runSync(imports.publish(user, stage, false));
  assert.equal(f.profiles.get(user.player_id).id, BigInt(user.player_id));
  assert.equal(f.profiles.get(user.player_id).firstName, 'Imported');
  assert.equal(f.accounts.get(user.player_id)?.first_name, 'Imported');
  assert.equal(streaks().curStreak, 3);
  assert.ok(
    readdirSync(f.profiles.folder(user.player_id)).some(
      (name) => name.startsWith('streaks.bin.') && name.endsWith('.bak'),
    ),
  );
  const fresh = f.accounts.get(user.player_id);
  assert.ok(fresh);

  const repeated = f.effects.runSync(imports.prepare(fresh, { 'streaks.bin': old }));
  const folder = f.effects.runSync(imports.folder(fresh, repeated));
  const manifest = f.effects.runSync(imports.inspect(fresh, repeated));
  f.effects.runSync(imports.publish(fresh, repeated, false));
  assert.equal(streaks().curStreak, 1);
  f.effects.runSync(
    DocumentsService.use((service) => service.put(user.player_id, 'streaks.bin', files['streaks.bin'])),
  );
  mkdirSync(folder);
  new AssetFiles().writeDurable(resolve(folder, 'streaks.bin'), old);
  new AssetFiles().writeDurable(resolve(folder, 'manifest.json'), JSON.stringify(manifest));
  f.effects.runSync(ImportsService.use((service) => service.recover()));
  assert.equal(existsSync(folder), false);
  assert.equal(streaks().curStreak, 3);
  assert.throws(() => f.effects.runSync(imports.prepare(fresh, { 'user_storage.bin': new Uint8Array([255]) })));
  assert.throws(() =>
    f.effects.runSync(imports.prepare(fresh, { 'economy_config.txt': Buffer.from('{"cycling_levels":"invalid"}') })),
  );
});

await test('home marks the climb portals this rider has already ridden', async (t) => {
  const f = runtimeFixture(t);
  const rider = await f.accounts.create('Climber One', 'test-password');
  const other = await f.accounts.create('Climber Two', 'test-password');
  const insert = f.accounts.db.prepare('INSERT INTO route_result(player_id,route_hash) VALUES (?,?)');
  // 10052 is Alto de Patios. A hash outside the climb range and another rider's result must not mark anything.
  insert.run(rider.player_id, 10_052);
  insert.run(rider.player_id, 10_052);
  insert.run(rider.player_id, 3_114_603_308);
  insert.run(other.player_id, 10_011);

  const home = await f.app.request(`/user/${rider.username}/`, {
    headers: { Authorization: `Bearer ${f.sessions.tokens(rider, f.tokens).access_token}` },
  });

  assert.equal(home.status, 200);
  const html = await home.text();

  assert.match(html, />✓ Alto de Patios/);
  assert.match(html, />Bealach na Ba/);
  const marked = new Set(html.matchAll(/✓ ([^<"]+)/g).map((match) => match[1]));

  assert.deepEqual([...marked], ['Alto de Patios (5.9 km / 376 m)']);
});
