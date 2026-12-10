import type { PlayerState } from '#src/protocol/generated/udp-node-msgs_pb';
import { PlayerStateSchema } from '#src/protocol/generated/udp-node-msgs_pb';
import { Metric, metrics } from '#src/repositories/metrics.repository';
import { fromBinary } from '@bufbuild/protobuf';
import { BinaryWriter, sizeDelimitedPeek } from '@bufbuild/protobuf/wire';
import { mkdir, open, readFile, rm, stat, truncate } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

function decode(data: Uint8Array) {
  const states: Array<PlayerState> = [];
  let length = 0;

  for (;;) {
    const rest = data.subarray(length);
    const peek = sizeDelimitedPeek(rest);

    if (peek.eof || peek.offset + peek.size > rest.length) {
      break;
    }

    try {
      states.push(fromBinary(PlayerStateSchema, rest.subarray(peek.offset, peek.offset + peek.size)));
    } catch {
      break;
    }

    length += peek.offset + peek.size;
  }

  return { states, length };
}

export class RideRecoveryRepository {
  private readonly writes = new Map<number, Promise<void>>();

  private readonly whole = new Set<number>();

  constructor(
    readonly storage: string,
    private readonly maxBytes: number,
  ) {}

  path(player: number) {
    return resolve(this.storage, String(player), 'ride-recovery.bin');
  }

  append(player: number, states: ReadonlyArray<Uint8Array>) {
    const writer = new BinaryWriter();

    for (const state of states) {
      writer.bytes(state);
    }
    const data = writer.finish();

    return this.enqueue(player, () =>
      metrics.timeAsync(Metric.RecoveryAppend, async () => {
        const path = this.path(player);
        const size = await this.repair(player);

        if (size + data.length > this.maxBytes) {
          return;
        }
        await mkdir(dirname(path), { recursive: true });
        this.whole.delete(player);
        const handle = await open(path, 'a', 0o600);

        try {
          await handle.write(data);
          await handle.sync();
        } finally {
          await handle.close();
        }
        this.whole.add(player);

        metrics.record(Metric.RecoveryBytes, size + data.length);
      }),
    );
  }

  async read(player: number) {
    await this.writes.get(player);
    const path = this.path(player);
    let data: Uint8Array;
    let modified: number;

    try {
      [data, modified] = await Promise.all([readFile(path), stat(path).then((info) => info.mtimeMs)]);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return null;
      }
      throw error;
    }

    return { states: decode(data).states, modified };
  }

  private async repair(player: number) {
    const path = this.path(player);

    if (this.whole.has(player)) {
      return stat(path)
        .then((info) => info.size)
        .catch(() => 0);
    }

    let data: Uint8Array;

    try {
      data = await readFile(path);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        this.whole.add(player);

        return 0;
      }
      throw error;
    }

    const { length } = decode(data);

    if (length < data.length) {
      await truncate(path, length);
    }
    this.whole.add(player);

    return length;
  }

  remove(player: number) {
    return this.enqueue(player, async () => {
      await rm(this.path(player), { force: true });
      this.whole.add(player);
    });
  }

  private enqueue(player: number, task: () => Promise<void>): Promise<void> {
    const write = (this.writes.get(player) ?? Promise.resolve()).then(task);
    const settled = write.catch(() => {});
    this.writes.set(player, settled);
    void settled.finally(() => {
      if (this.writes.get(player) === settled) {
        this.writes.delete(player);
      }
    });
    return write;
  }

  async idle() {
    await Promise.all(this.writes.values());
  }
}
