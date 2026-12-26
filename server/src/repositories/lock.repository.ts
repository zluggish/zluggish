import { t } from '#src/i18n/index';
import { ConfigError } from '#src/config/index';
import { constants, fcntlSync, flockSync, lockFileExSync, unlockFileExSync } from 'fs-ext-extra-prebuilt';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { resolve } from 'node:path';

export class LockRepository {
  assertDatabaseUnused(path: string) {
    if (process.platform === 'win32') {
      return;
    }
    const descriptor = openSync(path, 'r+');

    try {
      fcntlSync(descriptor, 'setlk', constants.F_WRLCK);
    } catch {
      throw new ConfigError(t('backup_database_busy'));
    } finally {
      closeSync(descriptor);
    }
  }

  acquireStorageLock(storage: string): Promise<() => Promise<void>> {
    return Promise.try(() => {
      mkdirSync(storage, { recursive: true });
      const descriptor = openSync(resolve(storage, '.server.lock'), 'a+', 0o600);

      try {
        if (process.platform === 'win32') {
          lockFileExSync(
            descriptor,
            constants.LOCKFILE_EXCLUSIVE_LOCK | constants.LOCKFILE_FAIL_IMMEDIATELY,
            0,
            0,
            1,
            0,
          );
        } else {
          flockSync(descriptor, 'exnb');
        }
      } catch {
        closeSync(descriptor);
        throw new ConfigError(t('lock_storage_lock_failed'));
      }

      let closed = false;

      return () =>
        Promise.try(() => {
          if (closed) {
            return;
          }
          closed = true;

          try {
            if (process.platform === 'win32') {
              unlockFileExSync(descriptor, 0, 0, 1, 0);
            } else {
              flockSync(descriptor, 'un');
            }
          } finally {
            closeSync(descriptor);
          }
        });
    });
  }
}
