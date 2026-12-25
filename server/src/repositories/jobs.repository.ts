import { JobState, JobType } from '#src/enum';
import { query, SqliteExecutor } from '#src/db/query';
import { immediate } from '#src/db/transaction';
import { JobError } from '#src/errors';
import { CryptoRepository } from '#src/repositories/crypto.repository';
import { sql } from 'kysely';
import type { DatabaseSync } from 'node:sqlite';
import { Schema } from 'effect';

export type JobPayload = Record<string, number | string>;

const payloadSchema = Schema.Record(Schema.String, Schema.Union([Schema.Finite, Schema.String]));

const jobSchema = Schema.Struct({
  id: Schema.Finite,
  type: Schema.Enum(JobType),
  payload: Schema.String,
  state: Schema.String,
  attempts: Schema.Finite,
  next_run_at: Schema.Finite,
  lease_expires_at: Schema.NullOr(Schema.Finite),
  claim_token: Schema.NullOr(Schema.String),
  last_error: Schema.NullOr(Schema.String),
  created_at: Schema.Finite,
  finished_at: Schema.NullOr(Schema.Finite),
});

export type Claim = {
  id: number;
  type: JobType;
  payload: JobPayload;
  attempts: number;
  token: string;
};

export class JobsRepository {
  private readonly executor: SqliteExecutor;

  notify: () => void = () => {};

  constructor(
    private readonly db: DatabaseSync,
    readonly now: () => number = Date.now,
  ) {
    this.executor = new SqliteExecutor(db);
  }

  enqueue(type: JobType, payload: JobPayload, delayMs = 0) {
    const now = this.now();

    const id = this.executor.run(
      query.insertInto('job').values({
        type,
        payload: JSON.stringify(payload),
        next_run_at: now + delayMs,
        created_at: now,
      }),
    ).lastInsertRowid;

    this.notify();

    return id;
  }

  enqueueOnce(type: JobType, payload: JobPayload, delayMs = 0) {
    const serialized = JSON.stringify(payload);

    const queued = this.executor.get(
      query
        .selectFrom('job')
        .select('id')
        .where('type', '=', type)
        .where('payload', '=', serialized)
        .where('state', 'in', ['queued', 'running']),
    );

    return queued ? queued.id : this.enqueue(type, payload, delayMs);
  }

  replaceQueued(type: JobType, payload: JobPayload, delayMs = 0) {
    return immediate(this.db, () => {
      this.executor.run(query.deleteFrom('job').where('type', '=', type).where('state', '=', 'queued'));

      return this.enqueue(type, payload, delayMs);
    });
  }

  stateFor(type: JobType, payload: JobPayload): JobState | null {
    const job = this.executor.get(
      query
        .selectFrom('job')
        .select('state')
        .where('type', '=', type)
        .where('payload', '=', JSON.stringify(payload))
        .orderBy('id', 'desc')
        .limit(1),
    );

    return job ? Schema.decodeUnknownSync(Schema.Enum(JobState))(job.state) : null;
  }

  ready(): Set<JobType> {
    const now = this.now();

    return new Set(
      this.executor
        .all(
          query
            .selectFrom('job')
            .select('type')
            .distinct()
            .where(({ eb, or, and }) =>
              or([
                and([eb('state', '=', 'queued'), eb('next_run_at', '<=', now)]),
                and([eb('state', '=', 'running'), eb('lease_expires_at', '<=', now)]),
              ]),
            ),
        )
        .map((row) => Schema.decodeUnknownSync(Schema.Enum(JobType))(row.type)),
    );
  }

  claim(type: JobType, leaseMs: number): Claim | null {
    const token = new CryptoRepository().randomUUID();

    return immediate(this.db, () => {
      const now = this.now();

      const candidate = this.executor.get(
        query
          .selectFrom('job')
          .select('id')
          .where('type', '=', type)
          .where(({ eb, or, and }) =>
            or([
              and([eb('state', '=', 'queued'), eb('next_run_at', '<=', now)]),
              and([eb('state', '=', 'running'), eb('lease_expires_at', '<=', now)]),
            ]),
          )
          .orderBy('next_run_at')
          .orderBy('id')
          .limit(1),
      );

      if (!candidate) {
        return null;
      }

      this.executor.run(
        query
          .updateTable('job')
          .set({
            state: 'running',
            claim_token: token,
            lease_expires_at: now + leaseMs,
            attempts: sql`attempts + 1`,
          })
          .where('id', '=', candidate.id),
      );

      const job = Schema.decodeUnknownSync(jobSchema)(
        this.executor.get(query.selectFrom('job').selectAll().where('id', '=', candidate.id)),
      );

      return {
        id: job.id,
        type: job.type,
        payload: Schema.decodeUnknownSync(payloadSchema)(JSON.parse(job.payload)),
        attempts: job.attempts,
        token,
      };
    });
  }

  private current(claim: Claim) {
    return query
      .updateTable('job')
      .where('id', '=', claim.id)
      .where('claim_token', '=', claim.token)
      .where('state', '=', 'running')
      .where('lease_expires_at', '>', this.now());
  }

  valid(claim: Claim) {
    return !!this.executor.get(
      query
        .selectFrom('job')
        .select('id')
        .where('id', '=', claim.id)
        .where('claim_token', '=', claim.token)
        .where('state', '=', 'running')
        .where('lease_expires_at', '>', this.now()),
    );
  }

  renew(claim: Claim, leaseMs: number) {
    return this.executor.run(this.current(claim).set({ lease_expires_at: this.now() + leaseMs })).changes !== 0;
  }

  finish(claim: Claim, commit: () => void = () => {}) {
    return immediate(this.db, () => {
      if (!this.valid(claim)) {
        return false;
      }
      commit();

      const finished = this.executor.run(
        query
          .updateTable('job')
          .where('id', '=', claim.id)
          .where('claim_token', '=', claim.token)
          .where('state', '=', 'running')
          .set({ state: 'done', finished_at: this.now(), lease_expires_at: null, last_error: null }),
      );

      if (finished.changes === 0) {
        throw new JobError({ code: 'stale_claim', retry: true });
      }

      return true;
    });
  }

  retry(claim: Claim, error: string, delayMs: number) {
    return (
      this.executor.run(
        this.current(claim).set({
          state: 'queued',
          next_run_at: this.now() + delayMs,
          lease_expires_at: null,
          claim_token: null,
          last_error: error,
        }),
      ).changes !== 0
    );
  }

  fail(claim: Claim, error: string) {
    return (
      this.executor.run(
        this.current(claim).set({
          state: 'failed',
          finished_at: this.now(),
          lease_expires_at: null,
          last_error: error,
        }),
      ).changes !== 0
    );
  }

  prunable(before: number) {
    return this.executor.all(
      query.selectFrom('job').select('id').where('state', 'in', ['done', 'failed']).where('finished_at', '<', before),
    ).length;
  }

  prune(before: number) {
    return this.executor.run(
      query.deleteFrom('job').where('state', 'in', ['done', 'failed']).where('finished_at', '<', before),
    ).changes;
  }

  list(type?: JobType) {
    let selection = query.selectFrom('job').selectAll().orderBy('id');

    if (type) {
      selection = selection.where('type', '=', type);
    }

    return this.executor.all(selection).map((job) => Schema.decodeUnknownSync(jobSchema)(job));
  }

  pending(type: JobType) {
    return this.executor.all(
      query.selectFrom('job').select('id').where('type', '=', type).where('state', 'in', ['queued', 'running']),
    ).length;
  }
}

export class RunningJob {
  private finished = false;

  constructor(
    readonly claim: Claim,
    readonly signal: AbortSignal,
    private readonly owner: JobsRepository,
  ) {}

  get payload(): JobPayload {
    return this.claim.payload;
  }

  number(key: string) {
    const value = this.claim.payload[key];

    if (!Number.isSafeInteger(value)) {
      throw new JobError({ code: 'invalid_payload', retry: false });
    }

    return Number(value);
  }

  text(key: string) {
    const value = this.claim.payload[key];

    if (value === undefined) {
      throw new JobError({ code: 'invalid_payload', retry: false });
    }

    return String(value);
  }

  valid() {
    return this.owner.valid(this.claim);
  }

  commit(result: () => void = () => {}) {
    const committed = this.owner.finish(this.claim, result);
    this.finished = true;

    return committed;
  }

  get done() {
    return this.finished;
  }
}
