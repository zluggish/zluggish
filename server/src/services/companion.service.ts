import { t } from '#src/i18n/index';
import { RuntimeContext } from '#src/context';
import { ApplicationError } from '#src/errors';
import type { ApkUpload } from '#src/repositories/apk.repository';
import { ApkRepository, originalCompanionPackage, standaloneCompanionPackage } from '#src/repositories/apk.repository';
import { AppReleaseRepository, releaseSources } from '#src/repositories/app-release.repository';
import { CertificateRepository } from '#src/repositories/certificate.repository';
import { CryptoRepository } from '#src/repositories/crypto.repository';
import { AssetFiles } from '#src/repositories/files.repository';
import type { JavaMemory, MemoryFailure, ToolchainState } from '#src/repositories/toolchain.repository';
import { ToolchainProcessError } from '#src/repositories/toolchain.repository';
import { BuildLog } from '#src/repositories/build-log.repository';
import { TlsService } from '#src/services/tls.service';
import { Context, Effect, Layer, Schema } from 'effect';
import { resolve } from 'node:path';

const certificateResource = 'zluggish_server_cert';

export const companionUploadLimit = 1_000_000_000;

export type CompanionStep =
  | 'download'
  | 'runtime'
  | 'editor'
  | 'inspect'
  | 'merge'
  | 'decode'
  | 'patch'
  | 'build'
  | 'sign'
  | 'publish';

export interface CompanionActivity {
  readonly kind: 'toolchain' | 'patch' | 'rebuild' | 'download' | 'rekey';
  readonly state: 'running' | 'waiting' | 'done' | 'failed';
  readonly steps: ReadonlyArray<CompanionStep>;
  readonly step: CompanionStep;
  readonly progress: number | null;
  readonly message: string | null;
  readonly outOfMemory: MemoryFailure | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

const publishedSchema = Schema.Struct({
  packageName: Schema.Literal(standaloneCompanionPackage),
  versionName: Schema.String,
  versionCode: Schema.Finite,
  bytes: Schema.Finite,
  createdAt: Schema.String,
  certificate: Schema.String,
  method: Schema.Literals(['rekey', 'rebuild']),
});

type Published = typeof publishedSchema.Type;

export interface CompanionStatus {
  readonly app: {
    readonly versionName: string;
    readonly versionCode: number;
    readonly bytes: number;
    readonly createdAt: string;
    readonly current: boolean;
  } | null;
  readonly tlsMode: 'managed' | 'legacy' | 'custom';
  readonly serverAddress: string;
}

export interface CompanionAdminStatus extends CompanionStatus {
  readonly toolchain: ToolchainState & { readonly folder: string };
  readonly activity: CompanionActivity | null;
  readonly pending: boolean;
  readonly original: { readonly name: string; readonly bytes: number; readonly uploadedAt: string } | null;
  readonly uploadLimit: number;
}

interface Plan {
  readonly upload: Exclude<ApkUpload, { kind: 'unknown' }>;
  readonly rekey: ReadonlyArray<string>;
}

interface Job {
  readonly path: string;
  readonly workspace: string;
  readonly plan: Plan;
  readonly kind: 'patch' | 'rebuild' | 'download';
}

const mebibytes = (bytes: number | null) => (bytes === null ? null : Math.round(bytes / 1024 ** 2));

type Steps = readonly [CompanionStep, ...Array<CompanionStep>];

function stepsFor(plan: Plan): Steps {
  if (plan.rekey.length > 0) {
    return ['inspect', 'sign', 'publish'];
  }

  return [
    'inspect',
    ...(plan.upload.kind === 'bundle' ? (['merge'] as const) : []),
    'decode',
    'patch',
    'build',
    'sign',
    'publish',
  ];
}

const make = Effect.gen(function* () {
  const context = yield* RuntimeContext;
  const tls = yield* TlsService;
  const log = context.world.lifecycle.log;
  const job = new BuildLog(log, 'companion', 'Zwift Companion');
  const apk = new ApkRepository();
  const releases = new AppReleaseRepository();
  const crypto = new CryptoRepository();
  const certificates = new CertificateRepository();
  const files = new AssetFiles();
  const folder = resolve(context.config.storageDir, 'companion');
  const appPath = resolve(folder, 'zwift-companion.apk');
  const metaPath = resolve(folder, 'companion.json');
  const signerPath = resolve(folder, 'signer.pem');
  const originalFolder = resolve(folder, 'original');
  const originalPath = resolve(originalFolder, 'upload');
  const originalNamePath = resolve(originalFolder, 'name');
  const toolchain = context.accounts.repositories.toolchainRepository;

  let activity: CompanionActivity | null = null;
  let abort: AbortController | null = null;
  let reserved = false;
  let rekeyAfter = false;

  let pending: Job | null = null;

  async function original() {
    const [name, info] = await Promise.all([files.readAsync(originalNamePath), files.statAsync(originalPath)]);

    if (!name || !info || info.directory) {
      return null;
    }

    return { name: name.toString('utf8'), bytes: info.bytes, uploadedAt: new Date(info.modified).toISOString() };
  }

  async function keepOriginal(path: string, name: string) {
    for (const entry of await files.entriesAsync(folder)) {
      if (entry.isDirectory() && entry.name.startsWith('upload-')) {
        await files.removeTreeAsync(resolve(folder, entry.name));
      }
    }

    const staged = await apk.workspace(folder);

    try {
      await apk.copy(path, resolve(staged, 'upload'));
      await files.writeDurableAsync(resolve(staged, 'name'), name);
      await files.removeTreeAsync(originalFolder);
      await apk.retainUpload(staged, originalFolder);
      await files.syncDirectoryAsync(folder);
    } catch (error) {
      await files.removeTreeAsync(staged);
      throw error;
    }
  }

  const published = () => apk.published(publishedSchema, metaPath, appPath);

  function serverCertificate() {
    const mode = tls.mode();
    const material = tls.material();

    if (mode === 'legacy') {
      throw new ApplicationError({
        status: 409,
        message: t('companion_shared_certificate_blocked'),
      });
    }

    if (!material) {
      throw new ApplicationError({
        status: 409,
        message: t('companion_certificate_unavailable'),
      });
    }

    const pem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(material.cert)?.[0];
    if (!pem) {
      throw new ApplicationError({
        status: 409,
        message: t('companion_certificate_pem_missing'),
      });
    }

    return { pem: pem + '\n', fingerprint: crypto.certificateFacts(pem).fingerprint256 };
  }

  async function signer() {
    const { signer, created } = await certificates.apkSigner(signerPath);

    if (created) {
      log.info('companion.signer_created', 'Created the key that signs the Zwift Companion app', { path: signerPath });
    }

    return signer;
  }

  async function status(): Promise<CompanionStatus> {
    const app = await published();
    let fingerprint: string | null;

    try {
      fingerprint = serverCertificate().fingerprint;
    } catch {
      fingerprint = null;
    }

    return {
      app: app && {
        versionName: app.versionName,
        versionCode: app.versionCode,
        bytes: app.bytes,
        createdAt: app.createdAt,
        current: app.certificate === fingerprint,
      },
      tlsMode: tls.mode(),
      serverAddress: context.config.server.advertisedIp,
    };
  }

  async function adminStatus(): Promise<CompanionAdminStatus> {
    return {
      ...(await status()),
      toolchain: { ...(await toolchain.state()), folder: toolchain.folder },
      activity,
      pending: pending !== null,
      original: await original(),
      uploadLimit: companionUploadLimit,
    };
  }

  const busy = () => reserved || activity?.state === 'running';

  function assertIdle() {
    if (busy()) {
      throw new ApplicationError({
        status: 409,
        message: t('companion_job_busy'),
      });
    }
  }

  async function whileIdle(action: () => Promise<void>) {
    assertIdle();
    reserved = true;

    try {
      await action();
    } finally {
      reserved = false;
      rekeyIfPostponed();
    }
  }

  function begin(kind: CompanionActivity['kind'], steps: Steps) {
    abort = new AbortController();
    job.started(kind, steps);
    activity = {
      kind,
      state: 'running',
      steps,
      step: steps[0],
      progress: null,
      message: null,
      outOfMemory: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };

    return abort.signal;
  }

  function advance(step: CompanionStep, progress: number | null = null) {
    if (!activity) {
      return;
    }
    job.step(step);
    activity = { ...activity, step, progress };
  }

  function finish(failure?: string, outOfMemory: MemoryFailure | null = null) {
    if (!activity) {
      return;
    }

    activity = {
      ...activity,
      state: failure === undefined ? 'done' : 'failed',
      progress: null,
      message: failure ?? null,
      outOfMemory,
      finishedAt: new Date().toISOString(),
    };
    abort = null;
    job.finished(failure);
    rekeyIfPostponed();
  }

  function rekeyIfPostponed() {
    if (!rekeyAfter || busy()) {
      return;
    }

    rekeyAfter = false;
    void rekeyPublished();
  }

  function logMemory(memory: JavaMemory | null) {
    job.info('memory', 'Memory for the Java tools', {
      heapMiB: mebibytes(memory?.heapBytes ?? null),
      heapSetBy: memory?.heapSetBy ?? null,
      limitMiB: mebibytes(memory?.limitBytes ?? null),
      totalMiB: mebibytes(memory?.totalBytes ?? null),
      availableMiB: mebibytes(process.availableMemory()),
      risk: memory?.risk ?? null,
    });
  }

  async function sign(
    input: string,
    certificatesIn: ReadonlyArray<string>,
    pem: string,
    workspace: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const output = resolve(workspace, 'signed.apk');
    const replace = new Map(certificatesIn.map((name) => [name, Buffer.from(pem, 'utf8')]));

    await apk.rewrite(input, output, await signer(), { replace });

    const trusted = await apk.trustedCertificates(output);
    job.info('signed', 'Signed the app', {
      replaced: certificatesIn.join(', '),
      trusted: trusted.join(', '),
      bytes: (await apk.size(output)) ?? 0,
    });

    if (trusted.length === 0) {
      throw new Error(t('companion_build_certificate_verification_failed'));
    }

    return output;
  }

  async function publish(output: string, fingerprint: string, method: Published['method'], signal: AbortSignal) {
    const manifest = await apk.manifest(output);
    if (manifest.packageName !== standaloneCompanionPackage) {
      throw new Error(t('companion_patched_app_package_expected', { value1: standaloneCompanionPackage }));
    }

    signal.throwIfAborted();
    advance('publish');
    await apk.publish(output, appPath);

    const record: Published = {
      packageName: manifest.packageName,
      versionName: manifest.versionName,
      versionCode: manifest.versionCode,
      bytes: (await apk.size(appPath)) ?? 0,
      createdAt: new Date().toISOString(),
      certificate: fingerprint,
      method,
    };

    await files.writeDurableAsync(metaPath, JSON.stringify(record, null, 2), true);
    log.info('companion.published', 'Published a Zwift Companion app for this server', {
      version: record.versionName,
      method,
      fingerprint,
    });
  }

  async function inspect(path: string): Promise<Plan> {
    const upload = await apk.inspect(path);

    if (upload.kind === 'unknown') {
      throw new ApplicationError({ status: 400, message: t('companion_file_type_unsupported') });
    }

    if (upload.kind === 'bundle') {
      job.info('inspected', 'The upload is a bundle of split APKs', { splits: upload.apks.join(', ') });

      return { upload, rekey: [] };
    }
    const manifest = await apk.manifest(path);
    job.info('inspected', 'The upload is a single APK', {
      package: manifest.packageName,
      versionName: manifest.versionName,
      versionCode: manifest.versionCode,
      minSdk: manifest.minSdk,
    });

    if (manifest.packageName !== originalCompanionPackage && manifest.packageName !== standaloneCompanionPackage) {
      throw new ApplicationError({
        status: 400,
        message: t('companion_apk_app_mismatch', {
          value1: manifest.packageName || t('companion_unknown_app'),
          value2: originalCompanionPackage,
        }),
      });
    }

    if (manifest.minSdk < 24) {
      throw new ApplicationError({
        status: 400,
        message: t('companion_version_unsupported'),
      });
    }

    if (manifest.packageName === originalCompanionPackage) {
      return { upload, rekey: [] };
    }
    const rekey = await apk.trustedCertificates(path);
    job.info('already_patched', 'The upload is already a Zluggish build, so only its certificate is swapped', {
      certificates: rekey.join(', '),
    });

    if (rekey.length === 0) {
      throw new ApplicationError({ status: 400, message: t('companion_patched_certificate_missing') });
    }

    return { upload, rekey };
  }

  function start(next: Job) {
    const signal = begin(next.kind, stepsFor(next.plan));
    void patch(next.path, next.workspace, next.plan, signal);
  }

  async function queue(next: Job) {
    const tools = await toolchain.state();

    if (next.plan.rekey.length > 0 || (tools.java && tools.editor)) {
      start(next);
    } else {
      hold(next, tools);
    }
  }

  function hold(next: Job, tools: ToolchainState) {
    job.info('waiting_for_tools', 'The Companion job waits for the Java tools', {
      java: tools.java?.version ?? null,
      editor: tools.editor,
      supported: tools.supported,
      downloadBytes: tools.downloadBytes,
    });
    pending = next;
    activity = {
      kind: next.kind,
      state: 'waiting',
      steps: stepsFor(next.plan),
      step: 'decode',
      progress: null,
      message: null,
      outOfMemory: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };

    if (tools.supported) {
      installTools();
    }
  }

  function installTools() {
    const signal = begin('toolchain', ['runtime', 'editor']);

    void (async () => {
      try {
        const before = await toolchain.state();
        job.info('installing_tools', 'Downloading the Java tools', {
          java: before.java?.version ?? null,
          editor: before.editor,
          downloadBytes: before.downloadBytes,
          folder: toolchain.folder,
        });
        await toolchain.install(signal, (step, fraction) => advance(step, fraction));
        log.info('companion.toolchain_installed', 'Downloaded the Java tools for the Zwift Companion app', {
          folder: toolchain.folder,
        });
        finish();

        const held = pending;
        pending = null;

        if (held) {
          start(held);
        }
      } catch (error) {
        log.warn('companion.toolchain_failed', 'Downloading the Java tools failed', {
          error: error instanceof Error ? error : String(error),
        });
        finish(error instanceof Error ? error.message : String(error));
      }
    })();
  }

  async function discardPending() {
    const held = pending;
    pending = null;

    if (activity?.state === 'waiting') {
      activity = null;
    }

    if (held) {
      await files.removeTreeAsync(held.workspace);
    }
  }

  async function patch(path: string, workspace: string, plan: Plan, signal: AbortSignal) {
    try {
      const { pem, fingerprint } = serverCertificate();

      if (plan.rekey.length > 0) {
        advance('sign');
        const output = await sign(path, plan.rekey, pem, workspace, signal);
        await publish(output, fingerprint, 'rekey', signal);
        finish();

        return;
      }

      const tools = await toolchain.state();
      job.info('tools', 'Using these Java tools', {
        java: tools.java?.version ?? null,
        javaSource: tools.java?.source ?? null,
        javaCommand: tools.java?.command ?? null,
        editor: tools.editor,
      });
      logMemory(tools.memory);

      if (!tools.java || !tools.editor) {
        throw new Error(t('companion_toolchain_missing'));
      }

      const editor = (args: ReadonlyArray<string>) =>
        job.tool('APKEditor', args, () => toolchain.editor(args, { cwd: workspace, signal }));
      let source = path;

      if (plan.upload.kind === 'bundle') {
        advance('merge');
        const splits = resolve(workspace, 'splits');
        await apk.extractApks(path, splits, signal);
        source = resolve(workspace, 'merged.apk');
        await editor(['m', '-i', splits, '-o', source, '-f']);
        const merged = await apk.manifest(source);
        job.info('merged', 'Merged the split APKs', {
          package: merged.packageName,
          versionName: merged.versionName,
          versionCode: merged.versionCode,
          minSdk: merged.minSdk,
          bytes: (await apk.size(source)) ?? 0,
        });

        if (merged.packageName !== originalCompanionPackage) {
          throw new Error(
            t('companion_bundle_app_mismatch', {
              value1: merged.packageName || t('companion_unknown_app'),
            }),
          );
        }

        if (merged.minSdk < 24) {
          throw new Error(t('companion_version_unsupported'));
        }
      }

      advance('decode');
      const decoded = resolve(workspace, 'decoded');
      await editor(['d', '-dex-lib', 'jf', '-i', source, '-o', decoded, '-f']);
      advance('patch');
      await apk.patchDecoded(decoded, pem, certificateResource);
      job.info('patched', 'Pointed the decoded app at the server certificate', {
        resource: certificateResource,
        fingerprint,
      });
      advance('build');
      const built = resolve(workspace, 'built.apk');
      await editor(['b', '-dex-lib', 'jf', '-i', decoded, '-o', built, '-f']);
      job.info('rebuilt', 'Rebuilt the app', { bytes: (await apk.size(built)) ?? 0 });
      advance('sign');
      const output = await sign(built, [], pem, workspace, signal);
      await publish(output, fingerprint, 'rebuild', signal);
      finish();
    } catch (error) {
      const outOfMemory = error instanceof ToolchainProcessError ? error.memory : null;
      log.warn('companion.patch_failed', 'Patching the Zwift Companion app failed', {
        error: error instanceof Error ? error : String(error),
        outOfMemory,
      });

      if (outOfMemory) {
        const tools = await toolchain.state();
        logMemory(tools.memory);
      }
      finish(error instanceof Error ? error.message : String(error), outOfMemory);
    } finally {
      await files.removeTreeAsync(workspace);
    }
  }

  async function downloadLatest(signal: AbortSignal) {
    let workspace: string | undefined;
    let next: Job;

    try {
      const folder = await apk.workspace();
      workspace = folder;
      const path = resolve(folder, 'upload');
      const release = await releases.apkpure(releaseSources.companion.packageName, signal);

      if (!release) {
        throw new Error(t('app_release_unavailable', { value1: 'APKPure' }));
      }
      job.info('download_started', 'Downloading Zwift Companion from APKPure', {
        version: release.versionName,
        bytes: release.bytes,
        file: release.filename,
      });
      const bytes = await releases.download(release.url, path, companionUploadLimit, signal, (fraction) =>
        advance('download', fraction),
      );
      job.info('downloaded', 'Downloaded Zwift Companion from APKPure', { bytes });
      advance('inspect');
      await AppReleaseRepository.checkDownload('companion', release.filename, job, () =>
        apk.downloadSigners(path, resolve(folder, 'verify'), signal),
      );
      const plan = await inspect(path);

      if (plan.rekey.length > 0) {
        throw new Error(
          t('companion_apk_app_mismatch', { value1: standaloneCompanionPackage, value2: originalCompanionPackage }),
        );
      }

      try {
        await keepOriginal(path, release.filename);
      } catch (error) {
        log.warn('companion.original_not_saved', 'Could not save the Zwift Companion download', {
          error: error instanceof Error ? error : String(error),
        });
      }
      next = { path, workspace: folder, plan, kind: 'download' };
      const tools = await toolchain.state();

      if (!tools.java || !tools.editor) {
        finish();
        hold(next, tools);

        return;
      }

      if (activity) {
        activity = { ...activity, steps: ['download', ...stepsFor(plan)] };
      }
    } catch (error) {
      const reason = signal.aborted
        ? t('companion_cancelled_by_admin')
        : error instanceof Error
          ? error.message
          : String(error);
      log.warn('companion.download_failed', 'Downloading Zwift Companion failed', { error: reason });
      finish(reason);

      if (workspace) {
        await files.removeTreeAsync(workspace);
      }

      return;
    }

    await patch(next.path, next.workspace, next.plan, signal);
  }

  async function rekeyPublished() {
    if (busy()) {
      rekeyAfter = true;

      return;
    }
    const app = await published();

    if (!app) {
      return;
    }

    if (busy()) {
      rekeyAfter = true;

      return;
    }

    let current: { pem: string; fingerprint: string };

    try {
      current = serverCertificate();
    } catch {
      return;
    }

    if (app.certificate === current.fingerprint) {
      return;
    }
    const signal = begin('rekey', ['sign', 'publish']);
    let workspace: string | undefined;
    try {
      workspace = await apk.workspace();
      const inside = await apk.trustedCertificates(appPath);
      const output = await sign(appPath, inside, current.pem, workspace, signal);
      await publish(output, current.fingerprint, app.method, signal);
      finish();
    } catch (error) {
      log.warn('companion.rekey_failed', 'Updating the certificate in the Zwift Companion app failed', {
        error: error instanceof Error ? error : String(error),
      });
      finish(error instanceof Error ? error.message : String(error));
    } finally {
      if (workspace) {
        await files.removeTreeAsync(workspace);
      }
    }
  }

  async function receiveUpload(body: ReadableStream<Uint8Array>, name: string, allowed: () => boolean) {
    serverCertificate();
    await discardPending();

    const workspace = await apk.workspace();
    const path = resolve(workspace, 'upload');
    let plan: Plan;

    try {
      await apk.receive(body, path, companionUploadLimit);

      if (!allowed()) {
        throw new ApplicationError({ status: 401, message: t('sign_in_again') });
      }
      job.info('upload_received', 'Received a Zwift Companion upload', {
        upload: name,
        bytes: (await apk.size(path)) ?? 0,
      });
      plan = await inspect(path);
    } catch (error) {
      await files.removeTreeAsync(workspace);

      throw error instanceof ApplicationError
        ? error
        : new ApplicationError({
            status: 400,
            message: error instanceof Error ? error.message : t('companion_upload_failed'),
          });
    }

    try {
      await keepOriginal(path, name);
      job.info('original_saved', 'Saved the upload to build from again', { upload: name, folder: originalFolder });
    } catch (error) {
      log.warn('companion.original_not_saved', 'Could not save the Zwift Companion upload', {
        error: error instanceof Error ? error : String(error),
      });
    }
    await queue({ path, workspace, plan, kind: 'patch' });
  }

  tls.subscribe(() => {
    void rekeyPublished();
  });

  return {
    status: Effect.fn('CompanionService.status')(function* () {
      return yield* Effect.promise(status);
    }),
    adminStatus: Effect.fn('CompanionService.adminStatus')(function* () {
      return yield* Effect.promise(adminStatus);
    }),
    download: Effect.fn('CompanionService.download')(function* () {
      const app = yield* Effect.promise(published);

      return app
        ? { path: appPath, filename: `zwift-companion-${app.versionName.replaceAll(/[^\w.-]/g, '')}-zluggish.apk` }
        : null;
    }),
    upload: Effect.fn('CompanionService.upload')(function* (
      body: ReadableStream<Uint8Array>,
      name: string,
      allowed: () => boolean,
    ) {
      yield* Effect.promise(() => whileIdle(() => receiveUpload(body, name, allowed)));

      return yield* Effect.promise(adminStatus);
    }),
    fetchLatest: Effect.fn('CompanionService.fetchLatest')(function* () {
      yield* Effect.promise(() =>
        whileIdle(async () => {
          serverCertificate();
          await discardPending();
          const signal = begin('download', ['download', 'inspect', 'decode', 'patch', 'build', 'sign', 'publish']);
          void downloadLatest(signal);
        }),
      );

      return yield* Effect.promise(adminStatus);
    }),
    rebuild: Effect.fn('CompanionService.rebuild')(function* () {
      yield* Effect.promise(() =>
        whileIdle(async () => {
          serverCertificate();

          if (!(await original())) {
            throw new ApplicationError({ status: 404, message: t('companion_upload_missing') });
          }
          await discardPending();
          const plan = await inspect(originalPath);
          log.info('companion.rebuild_started', 'Building Zwift Companion from the saved upload');
          await queue({ path: originalPath, workspace: await apk.workspace(), plan, kind: 'rebuild' });
        }),
      );

      return yield* Effect.promise(adminStatus);
    }),
    remove: Effect.fn('CompanionService.remove')(function* () {
      yield* Effect.promise(() =>
        whileIdle(async () => {
          await files.removeAsync(appPath);
          await files.removeAsync(metaPath);
        }),
      );
      log.info('companion.removed', 'Removed the Zwift Companion app from this server');

      return yield* Effect.promise(adminStatus);
    }),
    installToolchain: Effect.fn('CompanionService.installToolchain')(function* () {
      assertIdle();
      installTools();

      return yield* Effect.promise(adminStatus);
    }),
    discard: Effect.fn('CompanionService.discard')(function* () {
      if (reserved || (activity?.state === 'running' && activity.kind !== 'toolchain')) {
        throw new ApplicationError({
          status: 409,
          message: t('companion_job_busy'),
        });
      }
      yield* Effect.promise(discardPending);

      return yield* Effect.promise(adminStatus);
    }),
    removeToolchain: Effect.fn('CompanionService.removeToolchain')(function* () {
      yield* Effect.promise(() =>
        whileIdle(async () => {
          await toolchain.remove();
          activity = null;
        }),
      );
      log.info('companion.toolchain_removed', 'Removed the Java tools', { folder: toolchain.folder });

      return yield* Effect.promise(adminStatus);
    }),
    cancel: Effect.fn('CompanionService.cancel')(function* () {
      abort?.abort(new Error(t('companion_cancelled_by_admin')));

      return yield* Effect.promise(adminStatus);
    }),
  };
});

export class CompanionService extends Context.Service<CompanionService, Effect.Success<typeof make>>()(
  'zluggish/CompanionService',
) {
  static readonly layer = Layer.effect(CompanionService, make);
}
