import { BackupSnapshotWorker } from '#src/migrations/backup-snapshot-worker';
import { readArchivedFile, withBackupDirectory } from '#src/migrations/backup-archive';
import { JobType } from '#src/enum';
import { backupDirectory } from '#src/migrations/backup-paths';
import { BackupService } from '#src/services/backup.service';
import { ManagementService } from '#src/services/management.service';
import { ActivitiesService } from '#src/services/activities.service';
import { makeAppRuntime } from '#src/layers';
import { createGameApp } from '#src/http/app';
import { createWebApp } from '#src/http/web-app';
import type { User } from '#src/repositories/accounts.repository';
import { SessionsService } from '#src/services/browser-session.service';
import { WebSessionsService } from '#src/services/web-session.service';
import { DocumentsService } from '#src/services/documents.service';
import { decodeOwned } from '#src/schema';
import { Schema } from 'effect';
import { openDatabase } from '#src/db/open';
import { ActivitySchema } from '#src/protocol/generated/activity_pb';
import { backupStorage, backupStorageArchive, publishBackup, restoreStorage } from '#src/migrations/backup';
import { backupLegacyStorage, StorageFile } from '#src/migrations/storage';
import { AccountsService } from '#src/services/auth.service';
import { JobsService } from '#src/services/jobs.service';
import { UploadsService } from '#src/services/uploads.service';
import { activityFolderOf, binary, mediumFixture, mediumWeb } from '#tests/medium/support';
import type { runtimeFixture } from '#tests/support/runtime';
import { create } from '@bufbuild/protobuf';
import { responseStatus } from '#tests/support/html';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { test } from 'node:test';

const fit = readFileSync(new URL('../fixtures/ride.fit', import.meta.url));

async function backedUp(t: TestContext) {
  const cleanup: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of cleanup) {
      await close();
    }
  });
  const f = await mediumFixture(t);
  f.effects.runSync(DocumentsService.use((service) => service.put(f.rider.player_id, 'runalyze_token.txt', 'token')));

  const data = {
    playerId: BigInt(f.rider.player_id),
    courseId: 6n,
    name: 'Backed up',
    startDate: new Date().toISOString(),
    distanceInMeters: 3000,
    fitFilename: 'ride.fit',
    fit,
  };

  const response = await f.request(`/api/profiles/${f.rider.player_id}/activities`, {
    method: 'POST',
    ...binary(ActivitySchema, data),
  });

  const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(await response.json());
  f.effects.runSync(
    ActivitiesService.use((service) => service.finalize(create(ActivitySchema, { ...data, id: BigInt(id) }))),
  );
  const backup = mkdtempSync(resolve(tmpdir(), 'zluggish-backup-'));
  t.after(() => rmSync(backup, { recursive: true, force: true }));
  await backupStorage(f.config.storageDir, backup, null);

  return { f, backup, cleanup };
}

function reopen(cleanup: Array<() => Promise<void>>, f: Awaited<ReturnType<typeof mediumFixture>>) {
  const accounts = AccountsService.open(f.config.storageDir);
  const context = { ...f, accounts, settings: accounts.repositories.settingsRepository };
  const effects = makeAppRuntime(context);
  Object.assign(context, { effects });
  const uploads = effects.runSync(UploadsService);
  const jobs = effects.runSync(JobsService);
  cleanup.push(async () => {
    await effects.runPromise(jobs.close());
    await effects.dispose();
    accounts.close();
  });

  return { accounts, uploads, jobs, effects };
}

await test('a restored backup sends no delivery that was sent after the backup', async (t) => {
  const { f, backup, cleanup } = await backedUp(t);
  const sends = t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(null, { status: 200 })));
  await f.effects.runPromise(JobsService.use((service) => service.drain()));
  assert.equal(sends.mock.callCount(), 1);
  assert.equal(f.effects.runSync(UploadsService.use((service) => service.status(f.rider.player_id)))[0]?.state, 'sent');
  f.accounts.close();

  restoreStorage(f.config.storageDir, backup, null);
  const restored = reopen(cleanup, f);
  restored.effects.runSync(restored.uploads.start());
  restored.effects.runSync(restored.jobs.start());
  await restored.effects.runPromise(restored.jobs.drain());
  assert.equal(restored.effects.runSync(restored.uploads.status(f.rider.player_id))[0]?.state, 'pending');
  assert.equal(sends.mock.callCount(), 1, 'the upload pause stops the restored delivery');
  assert.equal(restored.accounts.repositories.systemFlagsRepository.get('uploads.paused')?.startsWith('restore'), true);

  assert.equal(restored.accounts.repositories.uploadsRepository.cancel(1, 'runalyze'), true);
  restored.accounts.repositories.systemFlagsRepository.clear('uploads.paused');
  await restored.effects.runPromise(restored.jobs.drain());
  assert.equal(sends.mock.callCount(), 1);
});

async function issuedSessions(f: ReturnType<typeof runtimeFixture>, rider: User) {
  const tokens = f.sessions.tokens(rider, f.tokens);
  const web = mediumWeb(f, rider);
  assert.equal(await responseStatus(web.request('/api/companion')), 200);

  return async (restored: ReturnType<typeof runtimeFixture>) => {
    const app = createGameApp({ gameInfo: '{}', gameInfoHash: '0', variants: '{}' }, restored);
    const profile = await app.request('/api/profiles/me', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });

    const refresh = await app.request('/auth/realms/zwift/protocol/openid-connect/token', {
      method: 'POST',
      body: new URLSearchParams({ refresh_token: tokens.refresh_token }),
    });

    const cookie = await createWebApp(restored).request('http://local:8080/api/companion', {
      headers: { Cookie: web.cookie },
    });

    return [profile.status, refresh.status, cookie.status];
  };
}

await test('a restore ends every session issued before it, including one for a reused player ID', async (t) => {
  const f = await mediumFixture(t);
  const backup = mkdtempSync(resolve(tmpdir(), 'zluggish-backup-'));
  t.after(() => rmSync(backup, { recursive: true, force: true }));
  const signedOut = f.effects.runSync(
    WebSessionsService.use((sessions) => sessions.create(f.accounts.identityOf(f.other))),
  );
  await backupStorage(f.config.storageDir, backup, null);

  const revoked = await issuedSessions(f, f.rider);
  await f.accounts.changePassword(f.rider.player_id, 'changed-password');
  assert.deepEqual(await revoked(f), [401, 401, 401]);
  f.effects.runSync(WebSessionsService.use((sessions) => sessions.end(signedOut.id)));
  const later = await f.accounts.create('Later Rider', 'test-password');
  const vanished = await issuedSessions(f, later);
  f.accounts.close();

  restoreStorage(f.config.storageDir, backup, null);
  rmSync(resolve(f.config.storageDir, String(later.player_id)), { recursive: true, force: true });
  const accounts = AccountsService.open(f.config.storageDir);
  const restored = {
    ...f,
    accounts,
    settings: accounts.repositories.settingsRepository,
    sessions: SessionsService.open(accounts),
  };
  const effects = makeAppRuntime(restored);
  Object.assign(restored, { effects });

  try {
    assert.equal(accounts.get(later.player_id), null);
    const next = await accounts.create('Different Rider', 'test-password');
    assert.equal(next.player_id, later.player_id);
    assert.equal(next.auth_version, later.auth_version);

    assert.deepEqual(await revoked(restored), [401, 401, 401]);
    assert.deepEqual(await vanished(restored), [401, 401, 401]);
    const cookie = await createWebApp(restored).request('http://local:8080/api/companion', {
      headers: { Cookie: `zluggish_web_session=${signedOut.id}` },
    });
    assert.equal(cookie.status, 401);

    const fresh = restored.sessions.tokens(next, f.tokens).access_token;
    const app = createGameApp({ gameInfo: '{}', gameInfoHash: '0', variants: '{}' }, restored);
    assert.equal(
      await responseStatus(app.request('/api/profiles/me', { headers: { Authorization: `Bearer ${fresh}` } })),
      200,
    );
    assert.equal(await responseStatus(mediumWeb(restored, f.other).request('/api/companion')), 200);
    assert.equal(existsSync(resolve(f.config.storageDir, StorageFile.SecretKey)), true);
    assert.notDeepEqual(restored.sessions.secret, f.sessions.secret);
  } finally {
    await effects.dispose();
    accounts.close();
  }
});

await test('a restore without the credentials key stops with a clear error', async (t) => {
  const { f, backup } = await backedUp(t);
  rmSync(resolve(backup, StorageFile.CredentialsKey));
  const manifestPath = resolve(backup, 'backup-manifest.json');

  const manifest = decodeOwned(
    Schema.StructWithRest(Schema.Struct({ checksums: Schema.Record(Schema.String, Schema.String) }), [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
  )(JSON.parse(readFileSync(manifestPath, 'utf8')));

  delete manifest.checksums[StorageFile.CredentialsKey];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  f.accounts.close();
  assert.throws(() => restoreStorage(f.config.storageDir, backup, null), /no credentials-key\.bin/);
  assert.equal(existsSync(resolve(f.config.storageDir, StorageFile.RestoreMarker)), false);
});

await test('a backup holds the configuration and a restore puts it back', async (t) => {
  const { f } = await backedUp(t);
  const config = resolve(f.config.storageDir, '..', 'zluggish-test.config.ts');
  writeFileSync(config, 'export default { storageDir: "x" };');
  t.after(() => rmSync(config, { force: true }));
  const backup = mkdtempSync(resolve(tmpdir(), 'zluggish-backup-'));
  t.after(() => rmSync(backup, { recursive: true, force: true }));
  await backupStorage(f.config.storageDir, backup, config);
  assert.equal(
    readFileSync(resolve(backup, 'config', 'zluggish-test.config.ts'), 'utf8'),
    'export default { storageDir: "x" };',
  );
  await assert.rejects(() => backupStorage(f.config.storageDir, backup, config), /not empty/);
  writeFileSync(config, 'changed');
  f.accounts.close();
  restoreStorage(f.config.storageDir, backup, config);
  assert.equal(readFileSync(config, 'utf8'), 'export default { storageDir: "x" };');
});

await test('a changed backup file stops the restore before it changes storage', async (t) => {
  const { f, backup } = await backedUp(t);
  writeFileSync(resolve(backup, StorageFile.CredentialsKey), 'changed');
  f.accounts.close();
  assert.throws(() => restoreStorage(f.config.storageDir, backup, null), /missing or changed/);
});

for (const [damage, change] of [
  ['an overwritten header', (data: Buffer) => data.fill('x', 0, 100)],
  ['a truncated file', (data: Buffer) => data.subarray(0, 5000)],
] as const) {
  await test(`a restore replaces a database with ${damage} and keeps the damaged file`, async (t) => {
    const { f, backup } = await backedUp(t);
    const storage = f.config.storageDir;
    const database = resolve(storage, StorageFile.Database);
    f.accounts.close();
    const damaged = change(readFileSync(database));
    writeFileSync(database, damaged);

    const kept = restoreStorage(storage, backup, null);
    assert.ok(kept);
    assert.ok(kept.startsWith(`${database}.damaged-`));
    assert.deepEqual(readFileSync(kept), Buffer.from(damaged));
    openDatabase(storage).close();
  });
}

await test('a restore ignores the WAL of a database that was deleted by hand', async (t) => {
  const { f, backup } = await backedUp(t);
  const storage = f.config.storageDir;
  const database = resolve(storage, StorageFile.Database);
  const writer = new DatabaseSync(database);
  writer.exec('PRAGMA wal_autocheckpoint=0; CREATE TABLE after_backup (id INTEGER)');
  const wal = readFileSync(`${database}-wal`);
  writer.close();
  f.accounts.close();
  rmSync(database);
  writeFileSync(`${database}-wal`, wal);
  assert.equal(restoreStorage(storage, backup, null), null);
  const restored = new DatabaseSync(database);
  t.after(() => restored.close());
  assert.equal(existsSync(`${database}-wal`), false);
  assert.equal(restored.prepare("SELECT 1 FROM sqlite_master WHERE name='after_backup'").get(), undefined);
});

await test('a restore leaves a damaged database alone while another process has it open', async (t) => {
  const { f, backup } = await backedUp(t);
  const storage = f.config.storageDir;
  const database = resolve(storage, StorageFile.Database);
  f.accounts.close();
  const source =
    "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.prepare('SELECT * FROM version').get(); console.log('open'); setInterval(() => db.isOpen, 1000);";
  const child = spawn(process.execPath, ['-e', source, database], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  await once(child.stdout, 'data');
  const damaged = readFileSync(database).fill('x', 0, 100);
  writeFileSync(database, damaged);

  assert.throws(() => restoreStorage(storage, backup, null), /database is busy/);
  assert.deepEqual(readFileSync(database), damaged);

  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.ok(restoreStorage(storage, backup, null));
  openDatabase(storage).close();
});

await test('a new backup removes the staging folders that a killed backup left behind', async (t) => {
  const f = await mediumFixture(t);
  const storage = f.config.storageDir;
  const directory = backupDirectory(storage);
  f.accounts.close();

  const abandon = () => {
    for (const name of ['.migration-a1B2c3', '.backup-a1B2c3']) {
      mkdirSync(resolve(directory, name, 'snapshot'), { recursive: true });
    }
  };

  abandon();
  const migration = basename(backupLegacyStorage(storage, 'storage-v6'));
  assert.deepEqual(readdirSync(directory), [migration]);

  abandon();
  await backupStorageArchive(storage, resolve(directory, 'offline.tar.gz'), null);
  assert.deepEqual(readdirSync(directory).toSorted(), ['offline.tar.gz', migration]);

  abandon();
  await publishBackup(storage, null, 'manual', new AbortController().signal, () => {});
  assert.deepEqual(readdirSync(directory).toSorted(), ['manual.tar.gz', 'offline.tar.gz', migration]);
});

for (const step of ['marked', 'prepared', 'published', 'copied'] as const) {
  await test(`a restore stopped after the ${step} step blocks startup until it runs again`, async (t) => {
    const { f, backup, cleanup } = await backedUp(t);
    const sends = t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(null, { status: 200 })));
    f.accounts.close();

    assert.throws(
      () =>
        restoreStorage(f.config.storageDir, backup, null, (reached) => {
          if (reached === step) {
            throw new Error('stopped');
          }
        }),
      /stopped/,
    );

    assert.throws(() => openDatabase(f.config.storageDir), /restore did not finish/);
    restoreStorage(f.config.storageDir, backup, null);
    const restored = reopen(cleanup, f);
    restored.effects.runSync(restored.jobs.start());
    await restored.effects.runPromise(restored.jobs.drain());
    assert.equal(sends.mock.callCount(), 0);
    assert.equal(restored.effects.runSync(restored.uploads.status(f.rider.player_id))[0]?.state, 'pending');
  });
}

await test('only web administrators can create a restorable manual backup', async (t) => {
  const f = await mediumFixture(t);
  const management = f.effects.runSync(ManagementService);

  const owner = await f.effects.runPromise(
    management.setup({
      mode: 'new',
      key: f.effects.runSync(management.issueSetupKey())!,
      username: 'owner',
      first_name: 'First',
      last_name: 'Rider',
      password: 'test-password',
    }),
  );

  const administrator = mediumWeb(f, owner);
  const rider = mediumWeb(f, f.rider);
  const operation = crypto.randomUUID();
  const url = '/api/manage/server/backups';
  const status = `${url}/${operation}`;
  const name = `manual-${operation}.tar.gz`;
  assert.equal(await responseStatus(rider.request(url, 'POST', { operation })), 403);
  assert.equal(await responseStatus(rider.request(status)), 403);
  assert.equal(await responseStatus(administrator.request(url, 'POST', { operation }, 'invalid')), 403);
  assert.equal(await responseStatus(administrator.request(url, 'POST', { operation: '../storage' })), 400);
  assert.equal(await responseStatus(administrator.request(status)), 404);

  const directory = backupDirectory(f.config.storageDir);
  const queued = await administrator.request(url, 'POST', { operation });
  assert.equal(queued.status, 202);
  assert.deepEqual(await queued.json(), { state: 'queued', name });
  await f.effects.runPromise(JobsService.use((service) => service.drain()));
  const finished = await administrator.request(status);
  assert.deepEqual(await finished.json(), { state: 'done', name });
  const duplicate = await administrator.request(url, 'POST', { operation });
  assert.deepEqual(await duplicate.json(), { state: 'done', name });
  assert.deepEqual(readdirSync(directory), [name]);

  f.accounts.close();
  restoreStorage(f.config.storageDir, resolve(directory, name), null);
  const restored = AccountsService.open(f.config.storageDir);

  try {
    assert.equal(restored.get(owner.player_id)?.role, 'administrator');
  } finally {
    restored.close();
  }
});

await test('the offline archive can write under storage/backups and skips Android app folders', async (t) => {
  const f = await mediumFixture(t);
  const storage = f.config.storageDir;
  const archive = resolve(storage, 'backups', 'offline.tar.gz');
  for (const folder of ['companion', 'zwift-android']) {
    mkdirSync(resolve(storage, folder), { recursive: true });
    writeFileSync(resolve(storage, folder, 'signer.pem'), 'test signer');
  }
  f.accounts.close();

  await backupStorageArchive(storage, archive, null);
  withBackupDirectory(archive, (directory) => {
    assert.ok(!existsSync(resolve(directory, 'companion')));
    assert.ok(!existsSync(resolve(directory, 'zwift-android')));
  });
  restoreStorage(storage, archive, null);

  assert.ok(existsSync(archive));
  await assert.rejects(backupStorageArchive(storage, resolve(storage, 'offline.tar.gz'), null), /backup destination/);
});

await test('nightly jobs run at 02:00 UTC, keep ten complete nights and leave manual and migration backups', async (t) => {
  const f = await mediumFixture(t);
  const storage = f.config.storageDir;
  const directory = backupDirectory(storage);
  const repository = f.accounts.repositories.jobsRepository;
  let now = Date.UTC(2026, 0, 1, 1);
  t.mock.method(repository, 'now', () => now);
  const service = f.effects.runSync(BackupService);
  const schedule = () => f.effects.runSync(service.schedule());

  schedule();
  schedule();
  const first = repository.list(JobType.StorageBackup);
  assert.equal(first.length, 1);
  assert.equal(first[0]?.next_run_at, Date.UTC(2026, 0, 1, 2));

  const manual = crypto.randomUUID();
  f.effects.runSync(service.request(manual));
  const migration = resolve(directory, 'storage-v6-prior');
  mkdirSync(migration, { recursive: true });

  for (let date = 1; date <= 12; date++) {
    now = Date.UTC(2026, 0, date, 2);
    await f.effects.runPromise(JobsService.use((jobs) => jobs.drain()));
  }

  const names = readdirSync(directory).toSorted();

  const nights = Array.from(
    { length: 10 },
    (_, index) => `2026-01-${String(index + 3).padStart(2, '0')}T02-00-00Z-nightly.tar.gz`,
  );

  assert.deepEqual(names, [...nights, `manual-${manual}.tar.gz`, 'storage-v6-prior']);
  assert.ok(nights.every((name) => readArchivedFile(resolve(directory, name), 'backup-manifest.json').length > 0));
  assert.equal(directory, resolve(storage, 'backups'));
  assert.equal(existsSync(resolve(storage, '..', 'backups')), false);
  const manifest = readArchivedFile(resolve(directory, nights.at(-1)!), 'backup-manifest.json');
  assert.doesNotMatch(manifest, /"backups\//);
  assert.equal(
    repository.list(JobType.StorageBackup).filter((job) => job.state === 'queued' || job.state === 'running').length,
    1,
  );
  assert.equal(repository.list(JobType.StorageBackup).at(-1)?.next_run_at, Date.UTC(2026, 0, 13, 2));
});

await test('a failed snapshot can retry and an already published archive is reused', async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), 'zluggish-backup-worker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = resolve(root, 'storage');
  const directory = backupDirectory(storage);
  const name = `manual-${crypto.randomUUID()}`;
  const signal = new AbortController().signal;

  await assert.rejects(
    publishBackup(storage, null, name, signal, () => {}),
    /open database/i,
  );
  assert.deepEqual(readdirSync(directory), []);
  openDatabase(storage).close();
  mkdirSync(resolve(directory, `.${name}.tmp-a123bc`));
  const expired = new Error('Claim expired');
  await assert.rejects(
    publishBackup(storage, null, name, signal, () => {
      throw expired;
    }),
    expired,
  );
  assert.deepEqual(readdirSync(directory), []);

  await publishBackup(storage, null, name, signal, () => {});
  const archive = resolve(directory, name + '.tar.gz');
  const original = readFileSync(archive);
  rmSync(resolve(storage, StorageFile.Database));
  await publishBackup(storage, null, name, signal, () => assert.fail('Unexpected publication'));
  assert.deepEqual(readFileSync(archive), original);
});

await test('stopping during a backup joins the worker and leaves the job queued', async (t) => {
  const f = await mediumFixture(t);
  const service = f.effects.runSync(BackupService);
  const jobs = f.effects.runSync(JobsService);
  const operation = crypto.randomUUID();
  const entered = Promise.withResolvers<void>();
  const run = BackupSnapshotWorker.prototype.run;

  t.mock.method(
    BackupSnapshotWorker.prototype,
    'run',
    function (this: BackupSnapshotWorker, ...args: Parameters<typeof run>) {
      const pending = run.apply(this, args);
      entered.resolve();

      return pending;
    },
  );

  f.effects.runSync(service.request(operation));
  await f.effects.runPromise(jobs.start());
  await entered.promise;
  await f.effects.runPromise(jobs.close());

  assert.equal(f.effects.runSync(service.status(operation))?.state, 'queued');
  assert.deepEqual(readdirSync(backupDirectory(f.config.storageDir)), []);
});

await test('the files of an activity deleted during a backup stay until the backup is done', async (t) => {
  const f = await mediumFixture(t);
  const service = f.effects.runSync(BackupService);
  const jobs = f.effects.runSync(JobsService);
  const repository = f.accounts.repositories.jobsRepository;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const run = BackupSnapshotWorker.prototype.run;

  t.mock.method(
    BackupSnapshotWorker.prototype,
    'run',
    async function (this: BackupSnapshotWorker, ...args: Parameters<typeof run>) {
      entered.resolve();
      await release.promise;

      return run.apply(this, args);
    },
  );

  const posted = await f.request(`/api/profiles/${f.rider.player_id}/activities`, {
    method: 'POST',
    ...binary(ActivitySchema, {
      playerId: BigInt(f.rider.player_id),
      courseId: 6n,
      name: 'Deleted during backup',
      startDate: new Date().toISOString(),
      distanceInMeters: 100,
    }),
  });
  const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(await posted.json());
  const folder = activityFolderOf(f, id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(resolve(folder, 'photo.jpg'), 'photo');

  const operation = crypto.randomUUID();
  f.effects.runSync(service.request(operation));
  await f.effects.runPromise(jobs.start(10));
  t.after(() => release.resolve());
  await entered.promise;

  f.effects.runSync(ActivitiesService.use((activities) => activities.deleteActivity(BigInt(id), f.rider.player_id)));
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
  assert.ok(existsSync(folder), 'the cleanup waits for the backup');
  assert.deepEqual(
    repository.list(JobType.ArtifactCleanup).map((job) => job.state),
    ['queued'],
  );

  release.resolve();
  await f.effects.runPromise(jobs.drain());
  assert.equal(f.effects.runSync(service.status(operation))?.state, 'done');
  assert.equal(existsSync(folder), false);
  await f.effects.runPromise(jobs.close());
});
