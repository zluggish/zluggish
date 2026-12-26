import { t } from '#src/i18n/index';
import { ConfigError } from '#src/config/index';
import { immediate } from '#src/db/transaction';
import { decodeOverrides, decodePreference } from '#src/dtos/settings.dto';
import type { Overrides, Preference } from '#src/dtos/settings.dto';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Schema } from 'effect';

const settingsRow = Schema.UndefinedOr(Schema.Struct({ value: Schema.String }));

export function mergeImported(stored: Overrides, imported: Overrides, player: number): Overrides {
  const saved = new Map<string, unknown>(Object.entries(stored));

  if (Object.entries(imported).some(([key, value]) => saved.has(key) && saved.get(key) !== value)) {
    throw new ConfigError(t('migrate_preferences_conflict', { value1: player }));
  }

  return { ...stored, ...imported };
}

export class MigrationSettings {
  private readonly versioned: boolean;

  constructor(readonly db: DatabaseSync) {
    this.versioned = db
      .prepare('PRAGMA table_info(rider_settings)')
      .all()
      .some((row) => row.name === 'revision');
  }

  static legacy(storage: string, readOnly = false) {
    const path = resolve(storage, 'settings.db');

    if (readOnly && !existsSync(path)) {
      throw new ConfigError(t('settings_storage_uninitialized'));
    }

    if (!readOnly) {
      mkdirSync(storage, { recursive: true });
    }

    const db = new DatabaseSync(path, { readOnly, timeout: 5000 });

    const version = Schema.decodeUnknownSync(Schema.Struct({ user_version: Schema.Number }))(
      db.prepare('PRAGMA user_version').get(),
    ).user_version;

    if (version > 1 || (readOnly && version !== 1)) {
      db.close();
      throw new ConfigError(t('unsupported_settings_database_version'));
    }

    if (!readOnly) {
      db.exec(`PRAGMA synchronous=FULL;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS rider_settings (player_id INTEGER PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS config_migration (id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS world_settings (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        PRAGMA user_version=1;
        COMMIT;`);
    }

    return new MigrationSettings(db);
  }

  static open(storage: string) {
    return MigrationSettings.merged(storage, false) ?? MigrationSettings.legacy(storage);
  }

  static openReadOnly(storage: string) {
    return (
      MigrationSettings.merged(storage, true) ??
      (existsSync(resolve(storage, 'settings.db')) ? MigrationSettings.legacy(storage, true) : null)
    );
  }

  private static merged(storage: string, readOnly: boolean) {
    const path = resolve(storage, 'zluggish.db');

    if (!existsSync(path)) {
      return null;
    }

    const db = new DatabaseSync(path, { readOnly, timeout: 5000 });

    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rider_document'").get()) {
        if (!readOnly) {
          db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
        }

        return new MigrationSettings(db);
      }
    } catch (error) {
      db.close();
      throw error;
    }

    db.close();

    return null;
  }

  read(player: number): Overrides {
    const row = Schema.decodeUnknownSync(settingsRow)(
      this.db.prepare('SELECT value FROM rider_settings WHERE player_id=?').get(player),
    );

    return row ? decodeOverrides(JSON.parse(row.value)) : {};
  }

  save(player: number, overrides: Overrides) {
    const preference = decodePreference({ playerId: player, overrides });

    this.db
      .prepare(
        `INSERT INTO rider_settings (player_id, value) VALUES (?, ?)
          ON CONFLICT (player_id) DO UPDATE SET value=excluded.value${this.versioned ? ', revision=revision+1' : ''}`,
      )
      .run(preference.playerId, JSON.stringify(preference.overrides));
  }

  import(id: string, preferences: ReadonlyArray<Preference>) {
    immediate(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM config_migration WHERE id=?').get(id)) {
        return;
      }

      for (const { playerId, overrides } of preferences) {
        this.save(playerId, mergeImported(this.read(playerId), overrides, playerId));
      }

      this.db.prepare('INSERT INTO config_migration VALUES (?)').run(id);
    });
  }

  close() {
    this.db.close();
  }
}
