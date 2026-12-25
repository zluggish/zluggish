import { Schema } from 'effect';
import { ToolchainRepository } from '#src/repositories/toolchain.repository';
import { ApkRepository } from '#src/repositories/apk.repository';
import {
  AppReleaseRepository,
  releaseSources,
  skipSignatureCheckVariable,
} from '#src/repositories/app-release.repository';
import { CertificateRepository } from '#src/repositories/certificate.repository';
import { CryptoRepository } from '#src/repositories/crypto.repository';
import { ManagementService } from '#src/services/management.service';
import { TlsService } from '#src/services/tls.service';
import { mediumWeb } from '#tests/medium/support';
import { binaryManifest, contents, zip } from '#tests/support/apk';
import { responseStatus } from '#tests/support/html';
import { runtimeFixture } from '#tests/support/runtime';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const legacyPem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

const patched = zip([
  ['AndroidManifest.xml', binaryManifest('com.zluggish.companion', '3.91.0', 2175, 28), true],
  ['classes.dex', Buffer.alloc(2000, 1), true],
  ['resources.arsc', Buffer.alloc(800, 2), false],
  ['res/raw/cert-zwift-com.pem', Buffer.from(legacyPem), true],
  ['lib/arm64-v8a/libapp.so', Buffer.alloc(20_000, 3), false],
]);

const oldPackage = zip([
  ['AndroidManifest.xml', binaryManifest('com.zwift.android.prod', '3.92.0', 2180, 28), true],
  ['classes.dex', Buffer.alloc(2000, 1), true],
  ['res/raw/cert-zwift-com.pem', Buffer.from(legacyPem), true],
]);

const unpatched = zip([
  ['AndroidManifest.xml', binaryManifest('com.zwift.android.prod', '3.92.0', 2180, 28), true],
  ['classes.dex', Buffer.alloc(2000, 1), true],
]);

const otherApp = zip([['AndroidManifest.xml', binaryManifest('com.example.other', '1.0', 1, 28), true]]);

async function apkSigner(serverId: string) {
  const material = await new CertificateRepository().createApkSigner({ serverId, years: 1, now: new Date() });
  const certificate = Buffer.from(material.cert.replaceAll(/-----[A-Z ]+-----|\s/g, ''), 'base64');

  return {
    key: material.key,
    certificate,
    publicKey: new CryptoRepository().certificatePublicKey(material.cert),
    fingerprint: new X509Certificate(certificate).fingerprint256.replaceAll(':', '').toLowerCase(),
  };
}

async function signedBy(signer: Awaited<ReturnType<typeof apkSigner>>) {
  const unsigned = unpatched;
  const folder = mkdtempSync(resolve(tmpdir(), 'zluggish-companion-'));

  try {
    writeFileSync(resolve(folder, 'in.apk'), unsigned);
    await new ApkRepository().rewrite(resolve(folder, 'in.apk'), resolve(folder, 'out.apk'), signer);

    return readFileSync(resolve(folder, 'out.apk'));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function administrator(f: ReturnType<typeof runtimeFixture>) {
  const service = f.effects.runSync(ManagementService);

  return f.effects.runPromise(
    service.setup({
      mode: 'new',
      key: f.effects.runSync(service.issueSetupKey())!,
      username: 'owner',
      first_name: 'First',
      last_name: 'Rider',
      password: 'test-password',
    }),
  );
}

const app = Schema.NullOr(Schema.Struct({ versionName: Schema.String, current: Schema.Boolean }));
const companionStatus = Schema.decodeUnknownSync(Schema.Struct({ app }));
const companionAdminStatus = Schema.decodeUnknownSync(
  Schema.Struct({
    app,
    activity: Schema.NullOr(
      Schema.Struct({
        state: Schema.String,
        kind: Schema.String,
        steps: Schema.Array(Schema.String),
        message: Schema.NullOr(Schema.String),
      }),
    ),
    pending: Schema.Boolean,
    original: Schema.NullOr(Schema.Struct({ name: Schema.String, bytes: Schema.Finite })),
  }),
);

async function json(request: Response | Promise<Response>) {
  const response = await request;

  const body: unknown = await response.json();

  return body;
}

async function settled(
  admin: ReturnType<typeof mediumWeb>,
  kind: 'patch' | 'rebuild' | 'download' | 'rekey' | 'toolchain',
) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const status = companionAdminStatus(await json(admin.request('/api/manage/companion')));

    if (status.activity?.kind === kind && status.activity.state !== 'running') {
      return status;
    }
    await sleep(25);
  }

  throw new Error('The Companion job did not finish');
}

await test('the administrator patches the Companion app and every rider downloads it', async (t) => {
  const f = runtimeFixture(t);
  const owner = await administrator(f);
  const rider = await f.accounts.create('Regular Rider', 'test-password', 'rider');
  const admin = mediumWeb(f, owner);
  const web = mediumWeb(f, rider);
  const tls = f.effects.runSync(TlsService);

  const empty = companionStatus(await json(web.request('/api/companion')));
  assert.deepEqual(empty.app, null);
  assert.equal(await responseStatus(web.request('/api/companion/app')), 404);
  assert.equal(await responseStatus(web.request('/api/manage/companion')), 403);
  assert.equal(await responseStatus(web.request('/api/manage/companion/app', 'PUT', patched)), 403);

  await f.effects.runPromise(tls.start());
  const first = await f.effects.runPromise(tls.status());
  const companionFolder = resolve(f.config.storageDir, 'companion');
  const appPath = resolve(companionFolder, 'zwift-companion.apk');
  const previousMetadata = {
    versionName: '3.92.0',
    versionCode: 2180,
    bytes: oldPackage.length,
    createdAt: new Date().toISOString(),
    certificate: first.certificate?.fingerprint256,
    method: 'rekey',
  };
  mkdirSync(companionFolder, { recursive: true });
  writeFileSync(appPath, oldPackage);
  writeFileSync(resolve(companionFolder, 'companion.json'), JSON.stringify(previousMetadata));
  assert.equal(companionStatus(await json(web.request('/api/companion'))).app, null);
  assert.equal(await responseStatus(web.request('/api/companion/app')), 404);

  const wrong = await admin.request('/api/manage/companion/app', 'PUT', otherApp);
  assert.equal(wrong.status, 400);
  const wrongBody = await wrong.json();
  assert.match(wrongBody.message, /com\.example\.other, not Zwift Companion/);
  assert.equal(await responseStatus(admin.request('/api/manage/companion/app', 'PUT', Buffer.from('not an apk'))), 400);

  assert.equal(await responseStatus(admin.request('/api/manage/companion/rebuild', 'POST', {})), 404);
  const started = await admin.request('/api/manage/companion/app?name=..%2Fcompanion-3.91.0.apk', 'PUT', patched);
  assert.equal(started.status, 202);
  const done = await settled(admin, 'patch');
  assert.ok(done.activity);
  assert.equal(done.activity.state, 'done', done.activity.message ?? 'The Companion job did not complete');
  assert.deepEqual(done.activity.steps, ['inspect', 'sign', 'publish']);
  assert.ok(existsSync(resolve(f.config.storageDir, 'companion', 'signer.pem')));

  const status = companionStatus(await json(web.request('/api/companion')));
  assert.ok(status.app);
  assert.equal(status.app.versionName, '3.91.0');
  assert.equal(status.app.current, true);
  const download = await web.request('/api/companion/app');
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('Content-Type'), 'application/vnd.android.package-archive');
  assert.match(download.headers.get('Content-Disposition')!, /filename="zwift-companion-3\.91\.0-zluggish\.apk"/);
  const apk = Buffer.from(await download.arrayBuffer());
  const trusted = new X509Certificate(contents(apk, 'res/raw/cert-zwift-com.pem'));
  assert.equal(trusted.fingerprint256, first.certificate?.fingerprint256);

  const workspace = t.mock.method(ApkRepository.prototype, 'workspace', () =>
    Promise.reject(new Error('No space for rekey')),
  );
  await f.effects.runPromise(tls.rotate(crypto.randomUUID()));
  const failedRekey = await settled(admin, 'rekey');
  assert.equal(failedRekey.activity?.state, 'failed');
  assert.equal(failedRekey.activity.message, 'No space for rekey');
  assert.equal(failedRekey.app?.current, false);
  workspace.mock.restore();

  assert.deepEqual(done.original, { name: 'companion-3.91.0.apk', bytes: patched.length });
  assert.equal(await responseStatus(web.request('/api/manage/companion/rebuild', 'POST', {})), 403);
  assert.equal(await responseStatus(admin.request('/api/manage/companion/rebuild', 'POST', {})), 202);
  const rebuilt = await settled(admin, 'rebuild');
  assert.equal(rebuilt.activity?.state, 'done', rebuilt.activity?.message ?? 'The Companion rebuild did not complete');
  assert.deepEqual(rebuilt.activity.steps, ['inspect', 'sign', 'publish']);
  assert.equal(rebuilt.app?.versionName, '3.91.0');
  assert.deepEqual(rebuilt.original, done.original, 'building again keeps the saved upload');

  const second = await f.effects.runPromise(tls.rotate(crypto.randomUUID()));
  const after = await settled(admin, 'rekey');
  assert.ok(after.activity);
  assert.equal(after.activity.state, 'done', after.activity.message ?? 'The Companion rekey did not complete');
  const updated = companionStatus(await json(web.request('/api/companion')));
  assert.equal(updated.app?.current, true);
  const again = await web.request('/api/companion/app');
  const rekeyed = Buffer.from(await again.arrayBuffer());
  const manifest = await new ApkRepository().manifest(appPath);
  assert.equal(manifest.packageName, 'com.zluggish.companion');
  assert.equal(
    new X509Certificate(contents(rekeyed, 'res/raw/cert-zwift-com.pem')).fingerprint256,
    second.certificate?.fingerprint256,
  );

  t.mock.method(ToolchainRepository.prototype, 'state', () =>
    Promise.resolve({
      java: null,
      editor: false,
      downloadBytes: 60_000_000,
      supported: true,
    }),
  );
  const install = t.mock.method(ToolchainRepository.prototype, 'install', () =>
    Promise.reject(new Error('Download unavailable')),
  );
  assert.equal(await responseStatus(admin.request('/api/manage/companion/app', 'PUT', oldPackage)), 202);
  const held = await settled(admin, 'toolchain');
  assert.ok(held.activity);
  assert.ok(held.app);
  assert.equal(install.mock.callCount(), 1);
  assert.equal(held.activity.state, 'failed');
  assert.equal(held.activity.message, 'Download unavailable');
  assert.equal(held.pending, true);
  assert.deepEqual(held.activity.steps, ['runtime', 'editor']);
  assert.equal(held.app.versionName, '3.91.0', 'the published app stays');
  assert.equal(await responseStatus(web.request('/api/manage/companion/pending', 'DELETE', {})), 403);

  const discarded = companionAdminStatus(await json(admin.request('/api/manage/companion/pending', 'DELETE', {})));
  assert.equal(discarded.pending, false);
  assert.equal(discarded.activity?.state, 'failed');

  let installed = false;
  install.mock.mockImplementation(() => {
    installed = true;
    return Promise.resolve();
  });
  t.mock.method(ToolchainRepository.prototype, 'state', () =>
    Promise.resolve({
      java: installed ? { source: 'managed' as const, command: 'java', version: '21' } : null,
      editor: installed,
      downloadBytes: installed ? 0 : 60_000_000,
      supported: true,
    }),
  );
  const rebuild = t.mock.method(ToolchainRepository.prototype, 'editor', () =>
    Promise.reject(new Error('Reached the rebuild')),
  );
  assert.equal(await responseStatus(admin.request('/api/manage/companion/app', 'PUT', unpatched)), 202);
  const resumed = await settled(admin, 'patch');
  assert.equal(install.mock.callCount(), 2);
  assert.equal(rebuild.mock.callCount(), 1);
  assert.equal(resumed.pending, false);
  assert.equal(resumed.activity?.message, 'Reached the rebuild');

  assert.equal(await responseStatus(admin.request('/api/manage/companion/app', 'DELETE', {})), 200);
  assert.equal(await responseStatus(web.request('/api/companion/app')), 404);
  const removed = companionAdminStatus(await json(admin.request('/api/manage/companion')));
  assert.equal(removed.original?.name, 'upload', 'removing the app keeps the latest saved upload');
});

await test('the administrator sees new releases and has the server download and patch one', async (t) => {
  const f = runtimeFixture(t);
  const owner = await administrator(f);
  const rider = await f.accounts.create('Regular Rider', 'test-password', 'rider');
  const admin = mediumWeb(f, owner);
  const web = mediumWeb(f, rider);
  await f.effects.runPromise(f.effects.runSync(TlsService).start());

  const feed = t.mock.method(AppReleaseRepository.prototype, 'apkmirror', (url: string) =>
    Promise.resolve({
      versionName: url.includes('companion') ? '3.92.0' : '1.126.0',
      versionCode: null,
      url: `${url}release/`,
      publishedAt: null,
    }),
  );
  const pure = t.mock.method(AppReleaseRepository.prototype, 'apkpure', (name: string) =>
    name === 'com.zwift.android.prod'
      ? Promise.resolve({
          versionName: '3.91.0',
          versionCode: null,
          bytes: patched.length,
          filename: 'Example Companion_3.91.0_APKPure.apk',
          url: 'https://files.example.test/companion.apk',
        })
      : Promise.reject(new Error('APKPure answered with status 403.')),
  );
  let served = patched;
  t.mock.method(AppReleaseRepository.prototype, 'download', (_url: string, output: string) => {
    writeFileSync(output, served);

    return Promise.resolve(served.length);
  });

  assert.equal(await responseStatus(web.request('/api/manage/app-releases')), 403);
  const release = Schema.NullOr(Schema.Struct({ versionName: Schema.String }));
  const checked = Schema.decodeUnknownSync(
    Schema.Struct({
      enabled: Schema.Boolean,
      checkedAt: Schema.NullOr(Schema.String),
      apps: Schema.Record(
        Schema.String,
        Schema.Struct({
          apkmirror: release,
          apkpure: release,
          errors: Schema.Struct({ apkpure: Schema.NullOr(Schema.String) }),
        }),
      ),
    }),
  )(await json(admin.request('/api/manage/app-releases/check', 'POST', {})));
  assert.equal(checked.enabled, true);
  assert.ok(checked.checkedAt);
  assert.equal(checked.apps.companion?.apkmirror?.versionName, '3.92.0');
  assert.equal(checked.apps.companion?.apkpure?.versionName, '3.91.0');
  assert.equal(checked.apps.zwift?.apkpure, null);
  assert.equal(checked.apps.zwift?.errors.apkpure, 'APKPure answered with status 403.');
  assert.equal(feed.mock.callCount(), 2);
  assert.equal(pure.mock.callCount(), 2);
  const stored = Schema.decodeUnknownSync(Schema.Struct({ checkedAt: Schema.String }))(
    JSON.parse(readFileSync(resolve(f.config.storageDir, 'app-releases.json'), 'utf8')),
  );
  assert.equal(stored.checkedAt, checked.checkedAt);

  const off = Schema.decodeUnknownSync(Schema.Struct({ enabled: Schema.Boolean }))(
    await json(admin.request('/api/manage/app-releases/settings', 'PUT', { enabled: false })),
  );
  assert.equal(off.enabled, false);

  const zwift = await apkSigner('0123456789ab');
  const stranger = await apkSigner('ba9876543210');
  t.mock.property(releaseSources.companion, 'publishers', [zwift.fingerprint]);
  t.mock.method(ToolchainRepository.prototype, 'state', () =>
    Promise.resolve({
      java: { source: 'managed' as const, command: 'java', version: '21' },
      editor: true,
      downloadBytes: 0,
      supported: true,
    }),
  );
  t.mock.method(ToolchainRepository.prototype, 'editor', () => Promise.reject(new Error('Reached the rebuild')));

  const download = async () => {
    assert.equal(await responseStatus(admin.request('/api/manage/companion/download', 'POST', {})), 202);

    return settled(admin, 'download');
  };
  const logged = () => f.world.lifecycle.log.recentEntries().join('\n');

  for (const unsigned of [patched, unpatched, await signedBy(stranger)]) {
    served = unsigned;
    const refused = await download();
    assert.equal(refused.activity?.state, 'failed');
    assert.match(refused.activity.message ?? '', /not signed by Zwift/);
    assert.equal(refused.app, null);
    assert.equal(refused.original, null);
    assert.equal(await responseStatus(web.request('/api/companion/app')), 404);
  }

  served = await signedBy(zwift);
  const genuine = await download();
  assert.equal(genuine.activity?.message, 'Reached the rebuild', 'a package Zwift signed goes on to be patched');
  assert.deepEqual(genuine.original, { name: 'Example Companion_3.91.0_APKPure.apk', bytes: served.length });
  assert.match(logged(), /companion\.publisher_verified/);
  assert.doesNotMatch(logged(), /companion\.download_unverified/);

  process.env[skipSignatureCheckVariable] = 'true';
  t.after(() => delete process.env[skipSignatureCheckVariable]);
  served = unpatched;
  const skipped = await download();
  assert.equal(skipped.activity?.message, 'Reached the rebuild');
  assert.match(logged(), /WARN.*companion\.download_unverified/);
  assert.match(logged(), /ZLUGGISH_SKIP_DOWNLOAD_SIGNATURE_CHECK/);

  served = patched;
  const alreadyPatched = await download();
  assert.equal(alreadyPatched.activity?.state, 'failed');
  assert.match(alreadyPatched.activity.message ?? '', /com\.zluggish\.companion, not Zwift Companion/);
  assert.equal(alreadyPatched.app, null);

  t.mock.method(ApkRepository.prototype, 'workspace', () => Promise.reject(new Error('No space for the download')));
  const full = await download();
  assert.equal(full.activity?.state, 'failed');
  assert.equal(full.activity.message, 'No space for the download');
});

await test('a rotation during the first build updates the app, and a job stopped while signing publishes nothing', async (t) => {
  const f = runtimeFixture(t);
  const admin = mediumWeb(f, await administrator(f));
  const tls = f.effects.runSync(TlsService);
  await f.effects.runPromise(tls.start());
  let gate = Promise.withResolvers<void>();
  let signing = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/unbound-method -- The mock calls it with the original receiver.
  const rewrite = ApkRepository.prototype.rewrite;
  t.mock.method(
    ApkRepository.prototype,
    'rewrite',
    async function (this: ApkRepository, ...args: Parameters<typeof rewrite>) {
      signing.resolve();
      await gate.promise;

      return rewrite.apply(this, args);
    },
  );

  assert.equal(await responseStatus(admin.request('/api/manage/companion/app', 'PUT', patched)), 202);
  await signing.promise;
  await f.effects.runPromise(tls.rotate(crypto.randomUUID()));
  gate.resolve();
  const rekeyed = await settled(admin, 'rekey');
  assert.equal(rekeyed.activity?.state, 'done');
  assert.equal(rekeyed.app?.current, true);

  gate = Promise.withResolvers<void>();
  signing = Promise.withResolvers<void>();
  const metadata = resolve(f.config.storageDir, 'companion', 'companion.json');
  const before = readFileSync(metadata, 'utf8');
  assert.equal(await responseStatus(admin.request('/api/manage/companion/rebuild', 'POST', {})), 202);
  await signing.promise;
  assert.equal(await responseStatus(admin.request('/api/manage/companion/cancel', 'POST', {})), 200);
  gate.resolve();
  const stopped = await settled(admin, 'rebuild');
  assert.equal(stopped.activity?.state, 'failed');
  assert.equal(stopped.activity.message, 'Stopped by the administrator.');
  assert.equal(readFileSync(metadata, 'utf8'), before);
});

await test('a Companion upload reserves the job while its body arrives', async (t) => {
  const f = runtimeFixture(t);
  const admin = mediumWeb(f, await administrator(f));
  await f.effects.runPromise(f.effects.runSync(TlsService).start());

  const held = admin.hold('/api/manage/companion/app', 'PUT', patched);
  await held.reading;
  assert.equal(await responseStatus(admin.request('/api/manage/companion/app', 'PUT', patched)), 409);
  assert.equal(await responseStatus(admin.request('/api/manage/companion/toolchain', 'POST', {})), 409);
  assert.equal(await responseStatus(admin.request('/api/manage/companion/app', 'DELETE', {})), 409);
  held.release();
  assert.equal(await responseStatus(held.response), 202);
  const done = await settled(admin, 'patch');
  assert.equal(done.activity?.state, 'done');
  assert.equal(await responseStatus(admin.request('/api/manage/companion/app', 'DELETE', {})), 200);
});

await test('a Companion upload that finishes after its administrator is disabled publishes nothing', async (t) => {
  const f = runtimeFixture(t);
  const owner = await administrator(f);
  const second = await f.accounts.create('Second Admin', 'test-password', 'second');
  f.accounts.db.prepare("UPDATE user SET role = 'administrator' WHERE player_id = ?").run(second.player_id);
  const admin = mediumWeb(f, owner);
  await f.effects.runPromise(f.effects.runSync(TlsService).start());

  const held = mediumWeb(f, f.accounts.get(second.player_id)!).hold('/api/manage/companion/app', 'PUT', patched);
  await held.reading;
  const disabled = await admin.request(`/api/manage/users/${second.player_id}/disable`, 'POST', {
    operation: crypto.randomUUID(),
    revision: f.accounts.get(second.player_id)!.revision,
  });
  assert.equal(disabled.status, 200);
  held.release();
  assert.equal(await responseStatus(held.response), 401);

  const status = companionAdminStatus(await json(admin.request('/api/manage/companion')));
  assert.equal(status.activity, null);
  assert.equal(status.app, null);
  assert.equal(status.original, null);
});
