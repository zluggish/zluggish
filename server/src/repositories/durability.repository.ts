import { Metric, metrics } from '#src/repositories/metrics.repository';
import { open } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { Schema } from 'effect';

export class DurabilityRepository {
  private active = false;

  private current: Promise<void> | null = null;

  private next: Promise<void> | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly path: string,
  ) {}

  start() {
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.active = true;
  }

  changes() {
    return Schema.decodeUnknownSync(Schema.Finite)(this.db.prepare('SELECT total_changes() AS n').get()?.n);
  }

  flush(): Promise<void> {
    if (!this.active) {
      return Promise.resolve();
    }

    if (this.current) {
      // eslint-disable-next-line unicorn/prefer-then-catch -- A catch would also handle the recursive flush and could clear its newer queue.
      this.next ??= this.current.then(
        () => {
          this.next = null;

          return this.flush();
        },
        (error: unknown) => {
          this.next = null;
          throw error;
        },
      );

      return this.next;
    }

    this.current = metrics
      .timeAsync(Metric.Flush, () => this.sync())
      .finally(() => {
        this.current = null;
      });

    return this.current;
  }

  private async sync() {
    let handle;

    try {
      handle = await open(`${this.path}-wal`, 'r+');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return;
      }
      throw error;
    }

    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async close() {
    if (!this.active) {
      return;
    }
    await this.flush();
    this.active = false;

    if (this.db.isOpen) {
      this.db.exec('PRAGMA synchronous=FULL');
    }
  }
}
