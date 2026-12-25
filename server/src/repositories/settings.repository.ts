import { t } from '#src/i18n/index';
import { decodeOverrides, decodePreference } from '#src/dtos/settings.dto';
import type { Overrides } from '#src/dtos/settings.dto';

import { ApplicationError } from '#src/errors';
import { sql } from 'kysely';
import { query, SqliteExecutor } from '#src/db/query';
import type { DatabaseSync } from 'node:sqlite';
import { Schema } from 'effect';

const decodeJsonRecord = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)));

type Json = typeof Schema.Json.Type;

export class SettingsStore {
  private readonly executor: SqliteExecutor;

  private readonly riders = new Map<number, Overrides>();

  private readonly worlds = new Map<string, Record<string, Json>>();

  constructor(readonly db: DatabaseSync) {
    this.executor = new SqliteExecutor(db);
  }

  read(playerId: number): Overrides {
    const cached = this.riders.get(playerId);

    if (cached) {
      return { ...cached };
    }
    const row = this.executor.get(query.selectFrom('rider_settings').select('value').where('player_id', '=', playerId));
    const overrides = row ? decodeOverrides(JSON.parse(row.value)) : {};

    if (!this.db.isTransaction) {
      this.riders.set(playerId, overrides);
    }

    return { ...overrides };
  }

  forget(playerId: number) {
    this.riders.delete(playerId);
  }

  revision(playerId: number) {
    return (
      this.executor.get(query.selectFrom('rider_settings').select('revision').where('player_id', '=', playerId))
        ?.revision ?? 0
    );
  }

  worldRevision(id: string) {
    return this.executor.get(query.selectFrom('world_settings').select('revision').where('id', '=', id))?.revision ?? 0;
  }

  save(playerId: number, overrides: Overrides, expected?: number) {
    if (expected !== undefined && this.revision(playerId) !== expected) {
      throw new ApplicationError({
        status: 409,
        message: t('settings_settings_conflict'),
      });
    }
    const candidate = decodePreference({ playerId, overrides });
    const value = JSON.stringify(candidate.overrides);
    this.executor.run(
      query
        .insertInto('rider_settings')
        .values({ player_id: candidate.playerId, value })
        .onConflict((conflict) =>
          conflict.column('player_id').doUpdateSet({ value, revision: sql`rider_settings.revision + 1` }),
        ),
    );

    if (this.db.isTransaction) {
      this.riders.delete(candidate.playerId);
    } else {
      this.riders.set(candidate.playerId, candidate.overrides);
    }
  }

  world(id: string): Record<string, Json> {
    const cached = this.worlds.get(id);

    if (cached) {
      return structuredClone(cached);
    }

    const row = this.executor.get(query.selectFrom('world_settings').select('value').where('id', '=', id));
    const value = row ? decodeJsonRecord(row.value) : {};

    if (!this.db.isTransaction) {
      this.worlds.set(id, value);
    }

    return structuredClone(value);
  }

  worldIds() {
    return this.executor.all(query.selectFrom('world_settings').select('id').orderBy('id')).map((row) => row.id);
  }

  saveWorld(id: string, value: Record<string, Json>, expected?: number) {
    if (expected !== undefined && this.worldRevision(id) !== expected) {
      throw new ApplicationError({
        status: 409,
        message: t('settings_settings_conflict'),
      });
    }
    const serialized = JSON.stringify(value);
    this.executor.run(
      query
        .insertInto('world_settings')
        .values({ id, value: serialized })
        .onConflict((conflict) =>
          conflict.column('id').doUpdateSet({ value: serialized, revision: sql`world_settings.revision + 1` }),
        ),
    );

    if (this.db.isTransaction) {
      this.worlds.delete(id);
    } else {
      this.worlds.set(id, structuredClone(value));
    }
  }
}
