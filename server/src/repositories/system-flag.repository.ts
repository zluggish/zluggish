import { query, SqliteExecutor } from '#src/db/query';
import { CryptoRepository } from '#src/repositories/crypto.repository';
import type { DatabaseSync } from 'node:sqlite';

export const SystemFlag = {
  UploadPause: 'uploads.paused',
  ZwiftUpdatesAllowed: 'zwift.updates_allowed',
  SegmentJerseysDisabled: 'leaderboards.segment_jerseys_disabled',
  RetiredPlayerId: 'accounts.retired_player_id',
  InstanceId: 'instance.id',
} as const;

export type SystemFlag = (typeof SystemFlag)[keyof typeof SystemFlag];

export class SystemFlagsRepository {
  private readonly executor: SqliteExecutor;

  constructor(db: DatabaseSync) {
    this.executor = new SqliteExecutor(db);
  }

  get(name: SystemFlag) {
    return this.executor.get(query.selectFrom('system_flag').select('value').where('name', '=', name))?.value ?? null;
  }

  set(name: SystemFlag, value: string) {
    this.executor.run(
      query
        .insertInto('system_flag')
        .values({ name, value })
        .onConflict((conflict) => conflict.column('name').doUpdateSet({ value })),
    );
  }

  instanceId() {
    this.executor.run(
      query
        .insertInto('system_flag')
        .values({ name: SystemFlag.InstanceId, value: new CryptoRepository().randomUUID() })
        .onConflict((conflict) => conflict.column('name').doNothing()),
    );

    return this.get(SystemFlag.InstanceId) ?? '';
  }

  retiredPlayerId() {
    return Number(this.get(SystemFlag.RetiredPlayerId) ?? 0);
  }

  retirePlayerId(player: number) {
    this.set(SystemFlag.RetiredPlayerId, String(Math.max(this.retiredPlayerId(), player)));
  }

  clear(name: SystemFlag) {
    this.executor.run(query.deleteFrom('system_flag').where('name', '=', name));
  }
}
