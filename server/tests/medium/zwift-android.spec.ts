import { ManagementService } from '#src/services/management.service';
import { TlsService } from '#src/services/tls.service';
import { ToolchainRepository } from '#src/repositories/toolchain.repository';
import { ApkRepository } from '#src/repositories/apk.repository';
import {
  AppReleaseRepository,
  releaseSources,
  skipSignatureCheckVariable,
} from '#src/repositories/app-release.repository';
import { CertificateRepository } from '#src/repositories/certificate.repository';
import { CryptoRepository } from '#src/repositories/crypto.repository';
import { ZwiftAndroidService, zwiftAndroidChunkSize } from '#src/services/zwift-android.service';
import { mediumWeb } from '#tests/medium/support';
import { binaryManifest, zip } from '#tests/support/apk';
import { runtimeFixture } from '#tests/support/runtime';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

interface Activity {
  kind: string;
  state: string;
  step: string;
  steps: Array<string>;
  message: string | null;
}

await test('an administrator uploads a Zwift APKM in chunks and follows the build', async (t) => {
  const fixture = runtimeFixture(t);
  await fixture.effects.runPromise(fixture.effects.runSync(TlsService).start());
  const management = fixture.effects.runSync(ManagementService);
  const owner = await fixture.effects.runPromise(
    management.setup({
      mode: 'new',
      key: fixture.effects.runSync(management.issueSetupKey())!,
      username: 'owner',
      first_name: 'First',
      last_name: 'Rider',
      password: 'test-password',
    }),
  );
  const rider = await fixture.accounts.create('Android Rider', 'test-password', 'rider');
  const admin = mediumWeb(fixture, owner);
  const web = mediumWeb(fixture, rider);

  const empty = await web.request('/api/install/android');
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { app: null });
  const missing = await web.request('/api/install/android/app');
  assert.equal(missing.status, 404);

  const zwift = 'com.zwift.zwiftgame';
  const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
  const obb = zip([['dataES/cacert.pem', Buffer.from(pem + '# description\n'.repeat(256)), false]]);
  const base = zip([['AndroidManifest.xml', binaryManifest(zwift, '1.24.0', 124, 24), false]]);
  const split = zip([['AndroidManifest.xml', binaryManifest(zwift, '1.24.0', 124, 24, 'config.arm64_v8a'), false]]);
  const apkm = zip([
    ['base.apk', base, false],
    ['split_config.arm64_v8a.apk', split, true],
    ['padding', Buffer.alloc(zwiftAndroidChunkSize), false],
    [`Android/obb/${zwift}/main.124.${zwift}.obb`, obb, true],
  ]);

  const uploads = '/api/manage/zwift-android/uploads';
  const metadata = { name: 'zwift.apkm', size: apkm.length };
  const denied = await web.request(uploads, 'POST', metadata);
  assert.equal(denied.status, 403);

  for (const [method, path] of [
    ['GET', ''],
    ['PUT', '/uploads/none?offset=0'],
    ['DELETE', '/uploads/none'],
    ['POST', '/rebuild'],
    ['POST', '/download'],
    ['POST', '/stop'],
    ['DELETE', '/app'],
  ] as const) {
    const body = method === 'GET' ? undefined : method === 'PUT' ? new Uint8Array(1) : {};
    const refused = await web.request(`/api/manage/zwift-android${path}`, method, body);
    assert.equal(refused.status, 403, `${method} ${path}`);
  }
  const wrongType = await admin.request(uploads, 'POST', { name: 'main.124.com.zwift.zwiftgame.obb', size: 10 });
  assert.equal(wrongType.status, 400);
  const tooLarge = await admin.request(uploads, 'POST', { name: 'zwift.apkm', size: 20_000_000_000 });
  assert.equal(tooLarge.status, 400);

  const abandoned = await admin.request(uploads, 'POST', metadata);
  assert.equal(abandoned.status, 201);
  const { id: abandonedId } = await abandoned.json();
  const abandonedUrl = `${uploads}/${abandonedId}`;
  const begin = await admin.request(uploads, 'POST', metadata);
  assert.equal(begin.status, 201);
  const { id } = await begin.json();
  const session = `${uploads}/${id}`;
  const replaced = await admin.request(`${abandonedUrl}?offset=0`, 'PUT', Buffer.alloc(10));
  assert.equal(replaced.status, 404);

  const firstChunk = apkm.subarray(0, zwiftAndroidChunkSize);
  const finalChunk = apkm.subarray(zwiftAndroidChunkSize);
  const ahead = await admin.request(`${session}?offset=${zwiftAndroidChunkSize}`, 'PUT', finalChunk);
  assert.equal(ahead.status, 409);
  const partial = await admin.request(`${session}?offset=0`, 'PUT', firstChunk.subarray(0, 100));
  assert.equal(partial.status, 400);
  const first = await admin.request(`${session}?offset=0`, 'PUT', firstChunk);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { id, offset: zwiftAndroidChunkSize, size: apkm.length });
  const repeated = await admin.request(`${session}?offset=0`, 'PUT', firstChunk);
  assert.equal(repeated.status, 200);
  const { offset: repeatedOffset } = await repeated.json();
  assert.equal(repeatedOffset, zwiftAndroidChunkSize);
  const final = await admin.request(`${session}?offset=${zwiftAndroidChunkSize}`, 'PUT', finalChunk);
  assert.equal(final.status, 200);
  const { offset: finalOffset } = await final.json();
  assert.equal(finalOffset, apkm.length);
  const retryUrl = `${session}?offset=${zwiftAndroidChunkSize}`;
  const retry = await admin.request(retryUrl, 'PUT', finalChunk);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { id, offset: apkm.length, size: apkm.length });
  const otherSession = mediumWeb(fixture, owner);
  const deniedRetry = await otherSession.request(retryUrl, 'PUT', finalChunk);
  assert.equal(deniedRetry.status, 404);

  const settle = async () => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const response = await admin.request('/api/manage/zwift-android');
      assert.equal(response.status, 200);
      const status = await response.json();
      const activity: Activity = status.activity;
      if (activity.state !== 'running') {
        return { status, activity };
      }
      await sleep(20);
    }
    throw new Error('The build did not finish.');
  };

  const { status, activity } = await settle();
  assert.equal(activity.message !== null && /too old/.test(activity.message), true, activity.message ?? '');
  assert.equal(activity.state, 'failed');
  assert.equal(activity.kind, 'upload');
  assert.equal(activity.step, 'inspect');
  assert.deepEqual(activity.steps.slice(0, 3), ['extract', 'certificate', 'inspect']);
  assert.equal(status.app, null);
  assert.equal(status.disk.recommended, 10_000_000_000);
  assert.ok(status.disk.free === null || status.disk.free > 0);
  assert.equal(status.original.name, 'zwift.apkm');
  assert.equal(status.original.bytes, apkm.length);

  const originals = resolve(fixture.config.storageDir, 'zwift-android', 'originals');
  assert.deepEqual(await readdir(originals), [id]);
  assert.deepEqual(await readFile(resolve(originals, id, 'upload')), apkm);

  const riderRebuild = await web.request('/api/manage/zwift-android/rebuild', 'POST', {});
  assert.equal(riderRebuild.status, 403);
  const rebuild = await admin.request('/api/manage/zwift-android/rebuild', 'POST', {});
  assert.equal(rebuild.status, 202);
  const rebuilt = await settle();
  assert.equal(rebuilt.activity.state, 'failed');
  assert.equal(rebuilt.activity.kind, 'rebuild');
  assert.deepEqual(await readFile(resolve(originals, id, 'upload')), apkm);

  const second = await admin.request(uploads, 'POST', metadata);
  assert.equal(second.status, 201);
  const { id: secondId } = await second.json();
  const secondUrl = `${uploads}/${secondId}`;
  const cancelled = await admin.request(secondUrl, 'DELETE', {});
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { cancelled: true });
  const gone = await admin.request(`${secondUrl}?offset=0`, 'PUT', firstChunk);
  assert.equal(gone.status, 404);
});

await test('Android build preparation owns admission and releases it on failure', async (t) => {
  const fixture = runtimeFixture(t);
  await fixture.effects.runPromise(fixture.effects.runSync(TlsService).start());
  const android = fixture.effects.runSync(ZwiftAndroidService);
  const started = Promise.withResolvers<void>();
  const check = Promise.withResolvers<never>();
  const probe = t.mock.method(ToolchainRepository.prototype, 'state', () => {
    started.resolve();
    return check.promise;
  });
  const download = android.fetchLatest();
  await started.promise;
  try {
    await assert.rejects(android.begin('rider', 'game.apkm', 1), { status: 409 });
    await assert.rejects(android.remove(), { status: 409 });
  } finally {
    probe.mock.restore();
    check.reject(new Error('toolchain unavailable'));
    await assert.rejects(download, /toolchain unavailable/);
  }
  const upload = await android.begin('rider', 'game.apkm', 1);
  await android.cancel('rider', upload.id);
});

await test('a certificate rotated during a build or an upload rebuilds the app once afterwards', async (t) => {
  const fixture = runtimeFixture(t);
  const tls = fixture.effects.runSync(TlsService);
  await fixture.effects.runPromise(tls.start());
  const android = fixture.effects.runSync(ZwiftAndroidService);
  const folder = resolve(fixture.config.storageDir, 'zwift-android');
  const original = resolve(folder, 'originals', crypto.randomUUID());
  await mkdir(original, { recursive: true });
  await writeFile(resolve(original, 'name'), 'game.apkm');
  await writeFile(resolve(original, 'upload'), 'game');
  await writeFile(resolve(folder, 'zwift-zluggish.apk'), 'app');
  await writeFile(
    resolve(folder, 'zwift.json'),
    JSON.stringify({ versionName: '1', versionCode: 1, bytes: 3, createdAt: '', certificate: 'old' }),
  );
  t.mock.method(ToolchainRepository.prototype, 'state', () =>
    Promise.resolve({ java: null, memory: null, editor: false, downloadBytes: 0, supported: true }),
  );
  const held = Promise.withResolvers<never>();
  const builds = t.mock.method(ApkRepository.prototype, 'extractZwiftObb', () => held.promise);
  const settled = async (count: number) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const { activity } = await android.adminStatus();

      if (builds.mock.callCount() >= count && activity?.state === 'failed') {
        break;
      }
      await sleep(10);
    }
    await sleep(100);
    assert.equal(builds.mock.callCount(), count);
  };

  await android.rebuild();
  await fixture.effects.runPromise(tls.rotate(crypto.randomUUID()));
  held.reject(new Error('The build stopped'));
  await settled(2);

  const upload = await android.begin('rider', 'game.apkm', 1);
  await fixture.effects.runPromise(tls.rotate(crypto.randomUUID()));
  assert.equal(builds.mock.callCount(), 2);
  await android.cancel('rider', upload.id);
  await settled(3);
});

await test('the server builds a Zwift download only when Zwift signed every APK in it', async (t) => {
  const fixture = runtimeFixture(t);
  await fixture.effects.runPromise(fixture.effects.runSync(TlsService).start());
  const management = fixture.effects.runSync(ManagementService);
  const owner = await fixture.effects.runPromise(
    management.setup({
      mode: 'new',
      key: fixture.effects.runSync(management.issueSetupKey())!,
      username: 'owner',
      first_name: 'First',
      last_name: 'Rider',
      password: 'test-password',
    }),
  );
  const admin = mediumWeb(fixture, owner);

  const material = await new CertificateRepository().createApkSigner({
    serverId: '0123456789ab',
    years: 1,
    now: new Date(),
  });
  const certificate = Buffer.from(material.cert.replaceAll(/-----[A-Z ]+-----|\s/g, ''), 'base64');
  const signer = {
    key: material.key,
    certificate,
    publicKey: new CryptoRepository().certificatePublicKey(material.cert),
  };
  t.mock.property(releaseSources.zwift, 'publishers', [
    new X509Certificate(certificate).fingerprint256.replaceAll(':', '').toLowerCase(),
  ]);
  const folder = await mkdtemp(resolve(tmpdir(), 'zluggish-android-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const signed = async (name: string, unsigned: Buffer) => {
    await writeFile(resolve(folder, `${name}.unsigned`), unsigned);
    await new ApkRepository().rewrite(resolve(folder, `${name}.unsigned`), resolve(folder, name), signer);

    return readFile(resolve(folder, name));
  };

  const zwift = 'com.zwift.zwiftgame';
  const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
  const obb = zip([['dataES/cacert.pem', Buffer.from(pem + '# description\n'.repeat(256)), false]]);
  const base = zip([['AndroidManifest.xml', binaryManifest(zwift, '1.24.0', 124, 24), false]]);
  const split = zip([['AndroidManifest.xml', binaryManifest(zwift, '1.24.0', 124, 24, 'config.arm64_v8a'), false]]);
  const bundle = (apks: Array<Buffer>) =>
    zip([
      ['base.apk', apks[0]!, false],
      ['split_config.arm64_v8a.apk', apks[1]!, true],
      [`Android/obb/${zwift}/main.124.${zwift}.obb`, obb, true],
    ]);
  const genuine = bundle([await signed('base.apk', base), await signed('split.apk', split)]);
  const halfSigned = bundle([await signed('base-again.apk', base), split]);
  const unsigned = bundle([base, split]);

  t.mock.method(AppReleaseRepository.prototype, 'apkpure', () =>
    Promise.resolve({
      versionName: '1.24.0',
      versionCode: 124,
      bytes: null,
      filename: 'Example_1.24.0 (124)_APKPure.xapk',
      url: 'https://files.example.test/zwift.xapk',
    }),
  );
  let served = unsigned;
  t.mock.method(AppReleaseRepository.prototype, 'download', async (_url: string, output: string) => {
    await writeFile(output, served);

    return served.length;
  });
  const download = async () => {
    const started = await admin.request('/api/manage/zwift-android/download', 'POST', {});
    assert.equal(started.status, 202);

    for (let attempt = 0; attempt < 200; attempt++) {
      const response = await admin.request('/api/manage/zwift-android');
      const status: { activity: Activity; original: { name: string } | null; app: unknown } = await response.json();
      if (status.activity.state !== 'running') {
        return status;
      }
      await sleep(20);
    }
    throw new Error('The download did not finish.');
  };
  const logged = () => fixture.world.lifecycle.log.recentEntries().join('\n');

  for (const refused of [unsigned, halfSigned]) {
    served = refused;
    const status = await download();
    assert.equal(status.activity.state, 'failed');
    assert.match(status.activity.message ?? '', /not signed by Zwift/);
    assert.equal(status.original, null, 'a download Zwift did not sign is not kept for a rebuild');
    assert.equal(status.app, null);
  }

  served = genuine;
  const accepted = await download();
  assert.match(accepted.activity.message ?? '', /too old/);
  assert.equal(accepted.original?.name, 'Example_1.24.0 (124)_APKPure.xapk');
  assert.match(logged(), /android\.publisher_verified/);

  process.env[skipSignatureCheckVariable] = '1';
  t.after(() => delete process.env[skipSignatureCheckVariable]);
  served = unsigned;
  const skipped = await download();
  assert.match(skipped.activity.message ?? '', /too old/);
  assert.match(logged(), /WARN.*android\.download_unverified/);
});

await test('an Android upload chunk that finishes after its administrator is disabled is not kept', async (t) => {
  const fixture = runtimeFixture(t);
  await fixture.effects.runPromise(fixture.effects.runSync(TlsService).start());
  const management = fixture.effects.runSync(ManagementService);
  const owner = await fixture.effects.runPromise(
    management.setup({
      mode: 'new',
      key: fixture.effects.runSync(management.issueSetupKey())!,
      username: 'owner',
      first_name: 'First',
      last_name: 'Rider',
      password: 'test-password',
    }),
  );
  const second = await fixture.accounts.create('Second Admin', 'test-password', 'second');
  fixture.accounts.db.prepare("UPDATE user SET role = 'administrator' WHERE player_id = ?").run(second.player_id);
  const admin = mediumWeb(fixture, owner);
  const uploader = mediumWeb(fixture, fixture.accounts.get(second.player_id)!);

  const upload = Buffer.alloc(1000, 1);
  const begin = await uploader.request('/api/manage/zwift-android/uploads', 'POST', {
    name: 'zwift.apkm',
    size: upload.length,
  });
  assert.equal(begin.status, 201);
  const { id } = await begin.json();

  const held = uploader.hold(`/api/manage/zwift-android/uploads/${id}?offset=0`, 'PUT', upload);
  await held.reading;
  const disabled = await admin.request(`/api/manage/users/${second.player_id}/disable`, 'POST', {
    operation: crypto.randomUUID(),
    revision: fixture.accounts.get(second.player_id)!.revision,
  });
  assert.equal(disabled.status, 200);
  held.release();
  const refused = await held.response;
  assert.equal(refused.status, 401);

  const response = await admin.request('/api/manage/zwift-android');
  const status = await response.json();
  assert.equal(status.activity, null);
  assert.equal(status.original, null);
});
