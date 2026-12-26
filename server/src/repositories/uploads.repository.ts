import type { UploadState } from '#src/enum';
import { query, SqliteExecutor } from '#src/db/query';
import type { DatabaseSync } from 'node:sqlite';
import { Schema } from 'effect';

const delivery = Schema.Struct({
  activity_id: Schema.Finite,
  provider: Schema.String,
  state: Schema.String,
  attempt: Schema.NullOr(Schema.String),
  remote_id: Schema.NullOr(Schema.String),
  step: Schema.NullOr(Schema.String),
  last_error: Schema.NullOr(Schema.String),
});

export type Delivery = (typeof delivery)['Type'];

export class UploadsRepository {
  private readonly executor: SqliteExecutor;

  constructor(
    db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {
    this.executor = new SqliteExecutor(db);
  }

  status(player: number) {
    return this.executor.all(
      query
        .selectFrom('activity_upload as u')
        .innerJoin('activity as a', 'a.id', 'u.activity_id')
        .select(['u.activity_id', 'u.provider', 'u.state', 'u.last_error'])
        .where('a.player_id', '=', player)
        .orderBy('u.activity_id', 'desc')
        .limit(100),
    );
  }

  waiting() {
    return this.executor.all(
      query
        .selectFrom('activity_upload')
        .select(['activity_id', 'provider', 'state'])
        .where('state', 'in', ['pending', 'sending', 'ambiguous'])
        .orderBy('activity_id')
        .orderBy('provider'),
    );
  }

  insert(activity: number | bigint, provider: string) {
    return (
      this.executor.run(
        query
          .insertInto('activity_upload')
          .values({ activity_id: activity, provider, updated_at: this.now() })
          .onConflict((conflict) => conflict.doNothing()),
      ).changes !== 0
    );
  }

  get(activity: number, provider: string): Delivery | null {
    const row = this.executor.get(
      query
        .selectFrom('activity_upload')
        .select(['activity_id', 'provider', 'state', 'attempt', 'remote_id', 'step', 'last_error'])
        .where('activity_id', '=', activity)
        .where('provider', '=', provider),
    );

    return row ? Schema.decodeUnknownSync(delivery)(row) : null;
  }

  begin(activity: number, provider: string, attempt: string) {
    return this.update(activity, provider, ['pending'], { state: 'sending', attempt, last_error: null });
  }

  abandon(activity: number, provider: string) {
    return this.update(activity, provider, ['sending'], { state: 'ambiguous', last_error: 'interrupted' });
  }

  record(
    activity: number,
    provider: string,
    attempt: string,
    state: 'sent' | 'failed' | 'ambiguous',
    error: string | null,
  ) {
    return this.update(activity, provider, ['sending', 'ambiguous'], { state, last_error: error }, attempt);
  }

  progress(activity: number, provider: string, attempt: string, step: string, remoteId: string) {
    return this.update(activity, provider, ['sending'], { step, remote_id: remoteId }, attempt);
  }

  setRemote(activity: number | bigint, provider: string, attempt: string, remoteId: string): boolean {
    return this.update(activity, provider, ['sending'], { remote_id: remoteId }, attempt);
  }

  private finished(before: number) {
    return query
      .deleteFrom('activity_upload')
      .where('state', 'in', ['sent', 'cancelled'])
      .where('updated_at', '<', before);
  }

  prunable(before: number) {
    return this.executor.all(
      query
        .selectFrom('activity_upload')
        .select('activity_id')
        .where('state', 'in', ['sent', 'cancelled'])
        .where('updated_at', '<', before),
    ).length;
  }

  prune(before: number) {
    return this.executor.run(this.finished(before)).changes;
  }

  pendingFor(player: number) {
    return this.executor.all(
      query
        .selectFrom('activity_upload as u')
        .innerJoin('activity as a', 'a.id', 'u.activity_id')
        .select(['u.activity_id', 'u.provider'])
        .where('a.player_id', '=', player)
        .where('u.state', '=', 'pending'),
    );
  }

  cancel(activity: number, provider: string) {
    return this.update(activity, provider, ['pending', 'failed', 'ambiguous'], { state: 'cancelled' });
  }

  requeue(activity: number, provider: string, from: UploadState) {
    return this.update(activity, provider, [from], {
      state: 'pending',
      last_error: null,
      ...(from === 'sent' && { remote_id: null }),
    });
  }

  interrupted() {
    return this.executor.run(
      query
        .updateTable('activity_upload')
        .set({ state: 'ambiguous', last_error: 'interrupted', updated_at: this.now() })
        .where('state', '=', 'sending'),
    ).changes;
  }

  retry(player: number, ambiguous: boolean) {
    const states: Array<UploadState> = ambiguous ? ['failed', 'ambiguous'] : ['failed'];

    const rows = this.executor.all(
      query
        .selectFrom('activity_upload as u')
        .innerJoin('activity as a', 'a.id', 'u.activity_id')
        .select(['u.activity_id', 'u.provider'])
        .where('a.player_id', '=', player)
        .where('u.state', 'in', states),
    );

    for (const row of rows) {
      this.update(row.activity_id, row.provider, states, { state: 'pending' });
    }

    return rows.map((row) => ({ activity: row.activity_id, provider: row.provider }));
  }

  private update(
    activity: number | bigint,
    provider: string,
    from: Array<UploadState>,
    values: {
      state?: UploadState;
      attempt?: string;
      last_error?: string | null;
      remote_id?: string | null;
      step?: string;
    },
    attempt?: string,
  ) {
    let statement = query
      .updateTable('activity_upload')
      .set({ ...values, updated_at: this.now() })
      .where('activity_id', '=', activity)
      .where('provider', '=', provider)
      .where('state', 'in', from);

    if (attempt !== undefined) {
      statement = statement.where('attempt', '=', attempt);
    }

    return this.executor.run(statement).changes !== 0;
  }
}
