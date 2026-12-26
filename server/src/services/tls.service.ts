import { t } from '#src/i18n/index';
import { RuntimeContext } from '#src/context';
import { ApplicationError } from '#src/errors';
import type { CertificateMaterial } from '#src/repositories/certificate.repository';
import { CertificateRepository } from '#src/repositories/certificate.repository';
import { CryptoRepository } from '#src/repositories/crypto.repository';
import { Context, Effect, Layer } from 'effect';
import { resolve } from 'node:path';

export type TlsMode = 'managed' | 'legacy' | 'custom';

interface TlsState {
  readonly source: Exclude<TlsMode, 'legacy'>;
  readonly material: CertificateMaterial | null;
}

export interface CertificateStatus {
  readonly fingerprint256: string;
  readonly thumbprint: string;
  readonly subject: string;
  readonly notBefore: string;
  readonly notAfter: string;
  readonly hosts: ReadonlyArray<string>;
  readonly key: string;
}

export interface TlsStatus {
  readonly mode: TlsMode;
  readonly canRotate: boolean;
  readonly certificate: CertificateStatus | null;
  readonly serverAddress: string;
  readonly zwiftHostNames: ReadonlyArray<string>;
}

interface InstallRefusals {
  readonly legacy: string;
  readonly unavailable: string;
  readonly unreadable?: string;
}

export const zwiftHostNames: ReadonlyArray<string> = [
  'us-or-rly101.zwift.com',
  'secure.zwift.com',
  'cdn.zwift.com',
  'launcher.zwift.com',
];

export const legacyCertificateThumbprint = '9FF8BF63AAB8B21B6A45BAEC612A6DB6531CDE88';

const expiryWarningMs = 90 * 86_400_000;

const refusal = (message: string) => new ApplicationError({ status: 409, message });

const make = Effect.gen(function* () {
  const context = yield* RuntimeContext;
  const { config } = context;
  const log = context.world.lifecycle.log;
  const certificates = new CertificateRepository();
  const crypto = new CryptoRepository();
  const path = resolve(config.storageDir, 'tls', 'zwift-server.pem');
  const listeners = new Set<(material: CertificateMaterial) => void>();

  function initial(): TlsState {
    if (config.tls.certFile) {
      return { source: 'custom', material: certificates.readFiles(config.tls.certFile, config.tls.keyFile) };
    }

    return { source: 'managed', material: certificates.read(path) };
  }

  const { source, material: stored } = initial();
  let material = stored;
  let rotating: Promise<void> | null = null;
  let lastOperation: string | null = null;

  const facts = () => (material ? crypto.certificateFacts(material.cert) : null);
  let legacy = facts()?.thumbprint === legacyCertificateThumbprint;
  const mode = (): TlsMode => (legacy ? 'legacy' : source);

  function serverId() {
    const current = mode() === 'managed' ? /OU=Zluggish server ([\da-f]+)/.exec(facts()?.subject ?? '')?.[1] : null;

    return current ?? crypto.randomBytes(6).toString('hex');
  }

  async function generate() {
    const created = await certificates.create({
      serverId: serverId(),
      years: config.tls.lifetimeYears,
      now: new Date(),
    });

    await certificates.write(path, created);
    const previous = mode() === 'managed' ? facts()?.fingerprint256 : undefined;
    legacy = false;
    material = created;

    for (const listener of listeners) {
      listener(created);
    }

    return { previous, fingerprint: crypto.certificateFacts(created.cert).fingerprint256 };
  }

  function describe(pem: string): CertificateStatus {
    const described = crypto.certificateFacts(pem);

    return {
      fingerprint256: described.fingerprint256,
      thumbprint: described.thumbprint,
      subject: described.subject,
      notBefore: described.notBefore.toISOString(),
      notAfter: described.notAfter.toISOString(),
      hosts: described.hosts,
      key: described.key,
    };
  }

  function status(): TlsStatus {
    return {
      mode: mode(),
      canRotate: source === 'managed',
      certificate: material && describe(material.cert),
      serverAddress: config.server.advertisedIp,
      zwiftHostNames,
    };
  }

  function installable(refusals: InstallRefusals) {
    if (legacy) {
      throw refusal(refusals.legacy);
    }

    if (!material) {
      throw refusal(refusals.unavailable);
    }

    const certificate = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(material.cert)?.[0];

    if (!certificate) {
      throw refusal(refusals.unreadable ?? refusals.unavailable);
    }

    return { pem: certificate + '\n', certificate: describe(certificate) };
  }

  function warnLegacy() {
    log.warn(
      'tls.legacy_certificate',
      'The Zwift API uses the shared zwift.com certificate. Its private key is public, so anyone on the network can read and change Zwift traffic, passwords included. Replace it with a new certificate, then install the replacement on every client.',
    );
  }

  function checkExpiry() {
    const current = facts();

    if (!current) {
      return;
    }
    const left = current.notAfter.getTime() - Date.now();
    const fields = { mode: mode(), notAfter: current.notAfter.toISOString(), fingerprint: current.fingerprint256 };

    if (left <= 0) {
      log.error('tls.certificate_expired', 'The Zwift API certificate has expired', fields);
    } else if (left < expiryWarningMs) {
      log.warn(
        'tls.certificate_expiring',
        'The Zwift API certificate expires soon. Rotate it and reinstall it on every client.',
        fields,
      );
    }
  }

  return {
    material: () => material,
    mode,
    installable,
    status: Effect.fn('TlsService.status')(function* () {
      return status();
    }),
    subscribe: (listener: (material: CertificateMaterial) => void) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    start: Effect.fn('TlsService.start')(function* () {
      if (source === 'managed' && !material) {
        const { fingerprint } = yield* Effect.promise(generate);
        log.info('tls.generated', 'Generated a server certificate for the Zwift API', { fingerprint, path });
      }

      if (legacy) {
        warnLegacy();
      }
      checkExpiry();
    }),
    rotate: Effect.fn('TlsService.rotate')(function* (operation: string) {
      if (source !== 'managed') {
        throw new ApplicationError({
          status: 409,
          message: t('tls_configured_certificate_notice'),
        });
      }

      if (operation !== lastOperation) {
        rotating ??= generate()
          .then(({ previous, fingerprint }) => {
            log.info(
              'tls.rotated',
              'Rotated the Zwift API certificate. Install it again on every client.',
              previous ? { fingerprint, previous } : { fingerprint },
            );
          })
          .finally(() => {
            rotating = null;
          });
        const pending = rotating;
        yield* Effect.promise(() => pending);
        lastOperation = operation;
      }

      return status();
    }),
  };
});

export class TlsService extends Context.Service<TlsService, Effect.Success<typeof make>>()('zluggish/TlsService') {
  static readonly layer = Layer.effect(TlsService, make);
}
