import { openDatabase } from '#src/db/open';
import { migrateStorage } from '#src/migrations/storage';
import { AccountsService } from '#src/services/auth.service';
import { RiderDocuments } from '#src/repositories/rider-document.repository';
import { legacyDatabase } from '#tests/support/legacy';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { PlayerProfileSchema } from '#src/protocol/generated/profile_pb';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { test } from 'node:test';

const name = 'intervals_icu_workout.json';

function fixture(t: TestContext) {
  const root = mkdtempSync(resolve(tmpdir(), 'zluggish-rider-data-'));
  const storage = resolve(root, 'storage');
  const opened: Array<{ close: () => void }> = [];
  t.after(() => {
    for (const database of opened) {
      database.close();
    }
    rmSync(root, { recursive: true, force: true });
  });

  return { storage, opened };
}

function write(path: string, data: string | Uint8Array) {
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, data);
}

function atVersion17(storage: string, prepare: (db: ReturnType<typeof openDatabase>) => void) {
  const db = openDatabase(storage);
  db.exec(`ALTER TABLE activity_file ADD COLUMN "full" INTEGER NOT NULL DEFAULT 0;
    INSERT INTO user (player_id, username, first_name, last_name) VALUES (7, 'anna', 'Anna', 'Berg'), (8, 'bo', 'Bo', 'Ek');
    UPDATE version SET version=17;`);
  prepare(db);
  db.close();
}

const profile = (firstName: string) =>
  toBinary(PlayerProfileSchema, create(PlayerProfileSchema, { id: 1n, firstName }));

await test('version 18 rewrites tokens, workouts, jobs and chart rows to the current format', (t) => {
  const { storage, opened } = fixture(t);
  const id = '3f2504e0-4f89-41d3-9a0c-1746aabcdef0';

  atVersion17(storage, (db) => {
    const documents = new RiderDocuments(db, storage);
    documents.put(
      7,
      'garth/oauth1_token.json',
      '{"oauth_token":"t","oauth_token_secret":"s","mfa_token":null,"domain":"garmin.com"}',
    );
    documents.put(7, 'strava4_session.txt', 'cookie\nsecond line\n');
    documents.put(7, 'runalyze_token.txt', 'token\r\n');
    documents.put(8, 'strava4_session.txt', '\n');
    db.exec(`UPDATE rider_document SET data=x'00' WHERE player_id=8 AND name='garth/oauth1_token.json';
      INSERT INTO rider_document (player_id, name, data, encrypted) VALUES (8, 'runalyze_token.txt', x'00', 1);
      INSERT INTO job (type, payload, next_run_at, created_at) VALUES
        ('artifact_cleanup', '{"activityId":1,"playerId":7,"images":"1"}', 0, 0),
        ('artifact_cleanup', '{"activityId":2,"playerId":7,"directory":"2026-01-01T000000Z_2"}', 0, 0),
        ('rider_cleanup', '{"playerId":9}', 0, 0),
        ('rider_cleanup', '{"playerId":10,"playbacks":"a"}', 0, 0);
      INSERT INTO activity (id, player_id, name) VALUES (1, 7, 'Ride');
      INSERT INTO activity_file (id, activity_id, "full") VALUES (1, 1, 0), (2, 1, 1);`);
  });
  write(
    resolve(storage, '7', name),
    JSON.stringify({ provider: 'intervals-icu', id: 42, workout_id: id, synced_for_date: '2026-11-13' }),
  );
  write(
    resolve(storage, '8', name),
    JSON.stringify({
      event_id: 5,
      provider: 'intervals-icu',
      workouts: [{ event_id: 5, id: 6, start_date_local: '2026-11-12T08:00:00', synced_for_date: '2026-11-13' }],
      settings: { ftp: 280 },
    }),
  );

  const db = openDatabase(storage);
  opened.push(db);
  const documents = new RiderDocuments(db, storage);

  assert.deepEqual(JSON.parse(documents.text(7, 'garth/oauth1_token.json') ?? ''), {
    oauth_token: 't',
    oauth_token_secret: 's',
    domain: 'garmin.com',
  });
  assert.equal(documents.text(7, 'strava4_session.txt'), 'cookie');
  assert.equal(documents.text(7, 'runalyze_token.txt'), 'token');
  assert.equal(documents.has(8, 'strava4_session.txt'), false);
  assert.ok(documents.has(8, 'runalyze_token.txt'), 'an unreadable document is left alone');

  assert.deepEqual(JSON.parse(readFileSync(resolve(storage, '7', name), 'utf8')), {
    workouts: [{ provider: 'intervals-icu', id: 42, workout_id: id, event_id: 42, start_date_local: '2026-11-13' }],
  });
  assert.deepEqual(JSON.parse(readFileSync(resolve(storage, '8', name), 'utf8')), {
    workouts: [{ event_id: 5, id: 6, start_date_local: '2026-11-12T08:00:00' }],
    settings: { ftp: 280 },
  });

  assert.deepEqual(
    db
      .prepare('SELECT payload FROM job ORDER BY id')
      .all()
      .map((row) => row.payload),
    [
      '{"activityId":2,"playerId":7,"directory":"2026-01-01T000000Z_2"}',
      '{"playerId":9,"playbacks":""}',
      '{"playerId":10,"playbacks":"a"}',
    ],
  );
  assert.deepEqual(
    db
      .prepare('SELECT * FROM activity_file')
      .all()
      .map((row) => ({ ...row })),
    [{ id: 1, activity_id: 1 }],
  );
});

await test('version 18 undoes an interrupted workout publication before it converts the files', (t) => {
  const { storage, opened } = fixture(t);
  const file = resolve(storage, '7', name);
  const previous = JSON.stringify({ event_id: 1, workout_id: 'old' });
  atVersion17(storage, () => {});
  write(file, 'half published');
  write(
    resolve(storage, 'workout-publication.json'),
    JSON.stringify({ token: 'x', files: [{ path: `7/${name}`, previous: Buffer.from(previous).toString('base64') }] }),
  );

  const accounts = AccountsService.open(storage);
  opened.push(accounts);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { workouts: [{ event_id: 1, workout_id: 'old' }] });
});

for (const state of ['staged', 'publishing', 'committed']) {
  await test(`the storage merge settles a ${state} import of the Python server`, (t) => {
    const { storage, opened } = fixture(t);
    const db = legacyDatabase(storage);
    db.exec(`INSERT INTO user (player_id, username, first_name, last_name, official_player_id)
      VALUES (7, 'anna', 'New', 'Name', 99)`);
    db.close();
    const stage = resolve(storage, '7', `.import-${'a'.repeat(32)}`);
    write(resolve(storage, '7/profile.bin'), profile('New'));
    write(resolve(storage, '7/streaks.bin'), 'half written');
    write(resolve(stage, 'old-profile.bin'), profile('Anna'));

    if (state !== 'publishing') {
      rmSync(resolve(storage, '7/streaks.bin'));
    }
    write(
      resolve(stage, 'manifest.json'),
      JSON.stringify({
        files: ['profile.bin', 'streaks.bin'],
        before: { first_name: 'Anna', last_name: 'Berg', official_player_id: null },
        state,
      }),
    );

    const migrated = openDatabase(storage);
    opened.push(migrated);
    const expected = state === 'publishing' ? 'Anna' : 'New';
    const documents = new RiderDocuments(migrated, storage);
    assert.equal(
      fromBinary(PlayerProfileSchema, documents.get(7, 'profile.bin') ?? new Uint8Array()).firstName,
      expected,
    );
    assert.equal(documents.has(7, 'streaks.bin'), false);
    assert.equal(migrated.prepare('SELECT first_name FROM user').get()?.first_name, expected);
    assert.equal(existsSync(stage), false);
  });
}

function interruptedImport(storage: string) {
  const stage = resolve(storage, '7', `.import-${'b'.repeat(32)}`);
  write(resolve(stage, 'old-profile.bin'), profile('Anna'));
  write(
    resolve(stage, 'manifest.json'),
    JSON.stringify({
      files: ['profile.bin', 'streaks.bin'],
      before: { first_name: 'Anna', last_name: 'Berg', official_player_id: null },
      state: 'publishing',
    }),
  );

  return stage;
}

function assertRestored(opened: Array<{ close: () => void }>, storage: string, stage: string) {
  const db = openDatabase(storage);
  opened.push(db);
  const documents = new RiderDocuments(db, storage);
  assert.equal(fromBinary(PlayerProfileSchema, documents.get(7, 'profile.bin') ?? new Uint8Array()).firstName, 'Anna');
  assert.equal(documents.has(7, 'streaks.bin'), false);
  assert.deepEqual(
    { ...db.prepare('SELECT first_name, official_player_id FROM user WHERE player_id=7').get() },
    { first_name: 'Anna', official_player_id: null },
  );
  assert.equal(existsSync(stage), false);
}

await test('an interrupted Python import is undone in storage that was merged without it', (t) => {
  const { storage, opened } = fixture(t);
  atVersion17(storage, (db) => {
    const documents = new RiderDocuments(db, storage);
    documents.put(7, 'profile.bin', profile('New'));
    documents.put(7, 'streaks.bin', 'half written');
    db.exec("UPDATE user SET first_name='New', official_player_id=99 WHERE player_id=7");
  });
  assertRestored(opened, storage, interruptedImport(storage));
});

await test('an interrupted Python import is undone completely when the storage merge stops', (t) => {
  const { storage, opened } = fixture(t);
  const db = legacyDatabase(storage);
  db.exec(`INSERT INTO user (player_id, username, first_name, last_name, official_player_id)
    VALUES (7, 'anna', 'New', 'Name', 99)`);
  db.close();
  write(resolve(storage, '7/profile.bin'), profile('New'));
  const stage = interruptedImport(storage);
  assert.throws(
    () =>
      migrateStorage(storage, (step) => {
        if (step === 'imported') {
          throw new Error('stopped');
        }
      }),
    /stopped/,
  );
  assertRestored(opened, storage, stage);
});
