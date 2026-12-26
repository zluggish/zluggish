import { t } from '#src/i18n/index';
import { archiveSuffix, compressBackup, withBackupDirectory } from '#src/migrations/backup-archive';
import {
  abandonedStage,
  backupDirectory,
  backupManifest,
  backupPath,
  excludedStorageEntry,
  legacyDatabases,
  nightlyArchive,
} from '#src/migrations/backup-paths';
import { BackupSnapshotWorker } from '#src/migrations/backup-snapshot-worker';
import { ConfigError } from '#src/config/index';
import { hasCode } from '#src/errors';
import { configureConnection, SCHEMA_VERSION } from '#src/db/open';
import { removeAbandonedStages, removeDatabase, StorageFile, syncFile } from '#src/migrations/storage';
import { CryptoRepository } from '#src/repositories/crypto.repository';
import { AssetFiles } from '#src/repositories/files.repository';
import { LockRepository } from '#src/repositories/lock.repository';
import { SystemFlag, SystemFlagsRepository } from '#src/repositories/system-flag.repository';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { Schema } from 'effect';

const crypto = new CryptoRepository();

const files = new AssetFiles();

const SqliteError = { Corrupt: 11, NotADatabase: 26 } as const;

const hasSqliteCode = Schema.is(Schema.Struct({ errcode: Schema.Int }));

const CONFIG = 'config';
const RESTORING = 'zluggish.db.restoring';

const manifestSchema = Schema.Struct({
  version: Schema.Literal(2),
  created: Schema.String,
  schemaVersion: Schema.Finite,
  config: Schema.NullOr(Schema.String),
  checksums: Schema.Record(Schema.String, Schema.String),
});

async function flush(path: string, directory = false) {
  if (process.platform === 'win32' && directory) {
    return;
  }
  const file = await open(path, process.platform === 'win32' ? 'r+' : 'r');

  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function snapshotDatabase(source: string, target: string, signal?: AbortSignal, current = false) {
  const db = new DatabaseSync(source, { readOnly: true, timeout: 5000 });

  try {
    if (current) {
      db.exec('BEGIN');
    }

    const version = current
      ? Schema.decodeUnknownSync(Schema.Finite)(db.prepare('SELECT version FROM version').get()?.version)
      : null;

    if (current && version !== SCHEMA_VERSION) {
      throw new ConfigError(t('backup_storage_upgrade_required'));
    }

    signal?.throwIfAborted();
    await backup(db, target, { progress: () => signal?.throwIfAborted() });
    const destination = new DatabaseSync(target);

    try {
      destination.exec('PRAGMA journal_mode=DELETE');
    } finally {
      destination.close();
    }

    return version;
  } finally {
    db.close();
  }
}

async function copyTree(
  source: string,
  target: string,
  root: string,
  checksums: Record<string, string>,
  durable: boolean,
  signal?: AbortSignal,
) {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    signal?.throwIfAborted();
    const top = source === root;

    if (/\.[a-f0-9-]{36}\.tmp$/.test(entry.name)) {
      continue;
    }

    if (top && (excludedStorageEntry(entry.name) || entry.name === StorageFile.Database)) {
      continue;
    }

    const from = resolve(source, entry.name);
    const to = resolve(target, entry.name);

    if (entry.isDirectory()) {
      await mkdir(to);
      await copyTree(from, to, root, checksums, durable, signal);

      if (durable) {
        await flush(to, true);
      }
    } else if (entry.isFile()) {
      if (top && legacyDatabases.includes(entry.name)) {
        await snapshotDatabase(from, to, signal);
      } else {
        await copyFile(from, to);
      }

      if (durable) {
        await flush(to);
      }
      checksums[relative(root, from)] = await crypto.sha256FileAsync(to);
    }
  }
}

function requireSafeBackupOutput(storage: string, output: string) {
  const location = relative(storage, output);

  if (location.startsWith(`backups${sep}`)) {
    return;
  }

  if (!isAbsolute(location) && location !== '..' && !location.startsWith(`..${sep}`)) {
    throw new ConfigError(t('backup_destination_invalid'));
  }
}

export function backupStorage(storage: string, output: string, config: string | null) {
  return writeSnapshot(storage, output, config, true);
}

export function stageBackup(storage: string, output: string, config: string | null, signal?: AbortSignal) {
  return writeSnapshot(storage, output, config, false, signal);
}

async function writeSnapshot(
  storage: string,
  output: string,
  config: string | null,
  durable: boolean,
  signal?: AbortSignal,
) {
  storage = resolve(storage);
  output = resolve(output);
  requireSafeBackupOutput(storage, output);

  await mkdir(output, { recursive: true, mode: 0o700 });

  const entries = await readdir(output);

  if (entries.length > 0) {
    throw new ConfigError(t('backup_destination_not_empty'));
  }

  // oxlint-disable-next-line typescript/no-unsafe-assignment -- A null prototype keeps file names such as __proto__ ordinary keys; Object.create returns any.
  const checksums: Record<string, string> = Object.create(null);
  const database = resolve(output, StorageFile.Database);
  const schemaVersion = await snapshotDatabase(resolve(storage, StorageFile.Database), database, signal, true);

  if (durable) {
    await flush(database);
  }
  checksums[StorageFile.Database] = await crypto.sha256FileAsync(database);

  await copyTree(storage, output, storage, checksums, durable, signal);

  const configName = config && existsSync(config) ? basename(config) : null;

  if (config && configName) {
    const target = resolve(output, CONFIG, configName);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(config, target);

    if (durable) {
      await flush(target);
      await flush(dirname(target), true);
    }

    checksums[`${CONFIG}/${configName}`] = await crypto.sha256FileAsync(target);
  }

  signal?.throwIfAborted();
  const manifest = resolve(output, backupManifest);
  await writeFile(
    manifest,
    `${JSON.stringify({ version: 2, created: new Date().toISOString(), schemaVersion, config: configName, checksums }, null, 2)}\n`,
    { mode: 0o600 },
  );

  if (durable) {
    await flush(manifest);
    await flush(output, true);
  }

  return Object.keys(checksums).length;
}

export async function publishBackup(
  storage: string,
  config: string | null,
  name: string,
  signal: AbortSignal,
  assertCurrent: () => void,
) {
  const directory = backupDirectory(storage);
  const archive = backupPath(directory, name) + archiveSuffix;
  await mkdir(directory, { recursive: true, mode: 0o700 });

  const stagingPrefix = `.${name}.tmp-`;

  for (const entry of await readdir(directory)) {
    if (abandonedStage.test(entry) || (entry.startsWith(stagingPrefix) && entry.length === stagingPrefix.length + 6)) {
      await rm(resolve(directory, entry), { recursive: true, force: true });
    }
  }

  if (!existsSync(archive)) {
    const stage = await mkdtemp(resolve(directory, stagingPrefix));

    try {
      const snapshot = resolve(stage, 'snapshot');
      await new BackupSnapshotWorker().run({ storage, config, snapshot }, signal);
      const temporary = await prepareArchive(snapshot, stage, signal);
      signal.throwIfAborted();
      assertCurrent();
      await rename(temporary, archive);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  await flush(directory, true);

  await flush(dirname(directory), true);
}

async function prepareArchive(snapshot: string, stage: string, signal?: AbortSignal) {
  const temporary = resolve(stage, 'backup.tar.gz');
  signal?.throwIfAborted();
  await compressBackup(snapshot, temporary, signal);
  await chmod(temporary, 0o600);
  await flush(temporary);

  return temporary;
}

export async function backupStorageArchive(storage: string, output: string, config: string | null) {
  requireSafeBackupOutput(storage, output);
  const directory = dirname(output);
  await mkdir(directory, { recursive: true, mode: 0o700 });

  if (existsSync(output)) {
    throw new ConfigError(t('backup_exists'));
  }

  if (resolve(directory) === backupDirectory(storage)) {
    removeAbandonedStages(directory);
  }
  const stage = await mkdtemp(resolve(directory, '.backup-'));

  try {
    const snapshot = resolve(stage, 'snapshot');
    const files = await stageBackup(storage, snapshot, config);
    await rename(await prepareArchive(snapshot, stage), output);
    await flush(directory, true);

    return files;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function pruneNightlyBackups(storage: string) {
  const directory = backupDirectory(storage);
  const entries = await readdir(directory);

  const nightly = entries
    .filter((name) => nightlyArchive.test(name))
    .toSorted()
    .toReversed();

  for (const name of nightly.slice(10)) {
    await rm(resolve(directory, name), { force: true });
  }

  await flush(directory, true);
}

function validateBackup(input: string) {
  const path = resolve(input, backupManifest);

  if (!existsSync(path)) {
    throw new ConfigError(t('backup_manifest_missing'));
  }
  const manifest = Schema.decodeUnknownSync(manifestSchema)(JSON.parse(readFileSync(path, 'utf8')));

  if (manifest.config && (basename(manifest.config) !== manifest.config || manifest.config === '..')) {
    throw new ConfigError(t('backup_manifest_config_name_invalid'));
  }

  for (const [name, checksum] of Object.entries(manifest.checksums)) {
    const file = resolve(input, name);
    const location = relative(input, file);

    if (isAbsolute(location) || location === '' || location === '..' || location.startsWith(`..${sep}`)) {
      throw new ConfigError(t('backup_manifest_path_unsafe'));
    }

    if (!existsSync(file) || crypto.sha256File(file) !== checksum) {
      throw new ConfigError(t('backup_file_changed', { value1: name }));
    }
  }

  if (manifest.schemaVersion > SCHEMA_VERSION) {
    throw new ConfigError(t('backup_version_unsupported'));
  }
  const db = new DatabaseSync(resolve(input, StorageFile.Database), { readOnly: true });

  try {
    if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
      throw new ConfigError(t('backup_integrity_check_failed'));
    }

    if (
      db.prepare('SELECT 1 FROM rider_document WHERE encrypted=1 LIMIT 1').get() &&
      !existsSync(resolve(input, StorageFile.CredentialsKey))
    ) {
      throw new ConfigError(t('backup_credentials_key_missing'));
    }
  } finally {
    db.close();
  }

  return manifest;
}

function isDamaged(error: unknown) {
  if (!hasSqliteCode(error)) {
    return false;
  }
  const code = error.errcode % 256;

  return code === SqliteError.Corrupt || code === SqliteError.NotADatabase;
}

function setAside(path: string) {
  const aside = `${path}.damaged-${new Date().toISOString().replaceAll(/[:.]/g, '-')}`;

  try {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      if (existsSync(`${path}${suffix}`)) {
        renameSync(`${path}${suffix}`, `${aside}${suffix}`);
      }
    }
  } catch (error) {
    throw hasCode(error, 'EBUSY') ? new ConfigError(t('backup_database_busy')) : error;
  }
  files.syncDirectory(dirname(path));

  return aside;
}

function closeCurrent(storage: string) {
  const path = resolve(storage, StorageFile.Database);

  if (!existsSync(path)) {
    setAside(path);

    return null;
  }
  let damaged = false;
  const db = new DatabaseSync(path);

  try {
    const result = Schema.decodeUnknownSync(Schema.Struct({ busy: Schema.Finite }))(
      db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(),
    );

    if (result.busy !== 0) {
      throw new ConfigError(t('backup_database_busy'));
    }
    db.exec('PRAGMA journal_mode=DELETE');
  } catch (error) {
    if (!isDamaged(error)) {
      throw error;
    }
    damaged = true;
  } finally {
    db.close();
  }

  if (damaged) {
    new LockRepository().assertDatabaseUnused(path);

    return setAside(path);
  }

  if (existsSync(`${path}-wal`) && statSync(`${path}-wal`).size > 0) {
    throw new ConfigError(t('backup_database_wal_pending'));
  }

  rmSync(`${path}-wal`, { force: true });
  rmSync(`${path}-shm`, { force: true });

  return null;
}

export function restoreStorage(
  storage: string,
  input: string,
  config: string | null,
  reached: (step: 'marked' | 'prepared' | 'published' | 'copied') => void = () => {},
) {
  return withBackupDirectory(input, (directory) => restoreDirectory(storage, directory, config, reached, input));
}

function restoreDirectory(
  storage: string,
  directory: string,
  config: string | null,
  reached: (step: 'marked' | 'prepared' | 'published' | 'copied') => void,
  input: string,
) {
  const manifest = validateBackup(directory);
  mkdirSync(storage, { recursive: true });
  files.writeDurable(
    resolve(storage, StorageFile.RestoreMarker),
    `${JSON.stringify({ input, started: new Date().toISOString() })}\n`,
    true,
  );
  reached('marked');

  const restoring = resolve(storage, RESTORING);
  removeDatabase(restoring);
  copyFileSync(resolve(directory, StorageFile.Database), restoring);
  const db = new DatabaseSync(restoring);

  try {
    db.exec('PRAGMA synchronous=FULL');
    new SystemFlagsRepository(db).set(SystemFlag.UploadPause, `restore ${manifest.created}`);
    db.exec('PRAGMA journal_mode=DELETE');
  } finally {
    db.close();
  }

  syncFile(restoring);
  reached('prepared');
  const damaged = closeCurrent(storage);
  renameSync(restoring, resolve(storage, StorageFile.Database));
  files.syncDirectory(storage);
  reached('published');

  for (const name of Object.keys(manifest.checksums)) {
    if (name === StorageFile.Database || name === StorageFile.SecretKey || name.startsWith(`${CONFIG}/`)) {
      continue;
    }
    const target = resolve(storage, name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(resolve(directory, name), target);
    syncFile(target);
    reached('copied');
  }

  if (config && manifest.config) {
    copyFileSync(resolve(directory, CONFIG, manifest.config), config);
    syncFile(config);
  }

  rmSync(resolve(storage, StorageFile.SecretKey), { force: true });
  files.syncDirectory(storage);
  rmSync(resolve(storage, StorageFile.RestoreMarker));
  files.syncDirectory(storage);

  return damaged;
}

export function pauseUploads(storage: string, reason: string) {
  const db = new DatabaseSync(resolve(storage, StorageFile.Database));

  try {
    configureConnection(db);
    new SystemFlagsRepository(db).set(SystemFlag.UploadPause, reason);
  } finally {
    db.close();
  }
}
