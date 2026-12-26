import { t } from '#src/i18n/index';
import { Context, Effect, Layer, Schema } from 'effect';
import type { Relay, RelayHistory } from '#src/world/state';
import { RuntimeContext } from '#src/context';
import { immediate } from '#src/db/transaction';
import { ApplicationError } from '#src/errors';

interface ActiveRide {
  activity: bigint;
  token: string;
  generation: number;
  key: Buffer;
}

interface Permission extends ActiveRide {
  deadline: number;
  lastSeen: number;
}

interface Receipt {
  token: string;
  activity: bigint;
  body: string;
  until: number;
  result: string;
}

const make = Effect.gen(function* () {
  const context = yield* RuntimeContext;
  const repositories = context.accounts.repositories;

  const active = new Map<number, ActiveRide>();

  const permissions = new Map<number, Permission>();

  const receipts = new Map<number, Receipt>();

  const protectedRelays = new WeakSet<Relay>();
  const historySchema = Schema.Struct({
    tcp: Schema.Array(Schema.Int),
    udp: Schema.Array(Schema.Tuple([Schema.Int, Schema.Int, Schema.Int])),
  });

  const protectRelay = Effect.fn('RideCompletionService.protectRelay')(function* (
    player: number,
    relay: Relay,
    fresh: boolean = false,
  ) {
    if (protectedRelays.has(relay)) {
      return;
    }
    const documents = repositories.riderDocuments;
    const digest = repositories.cryptoRepository.sha256(relay.key);
    const write = (history: RelayHistory) => {
      const db = context.accounts.db;
      if (db.isTransaction) {
        throw new Error(t('ride_completion_nonce_reservation_uncommitted'));
      }
      const mode = db.prepare('PRAGMA synchronous').get()?.synchronous;
      if (mode !== 0 && mode !== 1 && mode !== 2 && mode !== 3) {
        throw new Error(t('unknown_database_durability_mode'));
      }
      try {
        if (mode < 2) {
          db.exec('PRAGMA synchronous=FULL');
        }
        documents.putRelayHistory(player, digest, JSON.stringify(history));
      } finally {
        if (mode < 2) {
          db.exec(mode === 0 ? 'PRAGMA synchronous=OFF' : 'PRAGMA synchronous=NORMAL');
        }
      }
    };
    const stored = documents.relayHistory(player, digest);
    const decoded = stored === null ? null : Schema.decodeUnknownSync(historySchema)(JSON.parse(stored));
    const history: RelayHistory | null = decoded && {
      tcp: [...decoded.tcp],
      udp: decoded.udp.map(([connection, read, write]): [number, number, number] => [connection, read, write]),
    };
    const oldKey = documents.get(player, 'encryption_key.bin');
    if (!history && (!fresh || (oldKey && Buffer.from(oldKey).equals(relay.key)))) {
      throw new ApplicationError({
        status: 409,
        message: t('ride_completion_nonce_history_unavailable'),
      });
    }
    const current = history ?? { tcp: [], udp: [] };
    relay.protect(current, write);
    write(current);
    protectedRelays.add(relay);
  });

  const persistRelay = Effect.fn('RideCompletionService.persistRelay')(function* (
    player: number,
    key: Uint8Array,
    version: number,
  ) {
    immediate(context.accounts.db, () => {
      const rider = context.accounts.get(player);

      if (!rider?.enabled || rider.auth_version !== version) {
        throw new ApplicationError({ status: 401, message: t('ride_completion_relay_revoked') });
      }
      repositories.riderDocuments.put(player, 'encryption_key.bin', key);
      repositories.riderDocuments.put(player, 'relay-auth-version', String(version));
    });
  });

  const register = Effect.fn('RideCompletionService.register')(function* (
    player: number,
    activity: bigint,
    bearer: string,
  ) {
    const relay = context.world.relays.get(BigInt(player));

    if (!relay || !bearer) {
      return;
    }
    active.set(player, {
      activity,
      token: repositories.cryptoRepository.sha256(bearer),
      generation: context.world.generation(BigInt(player)),
      key: Buffer.from(relay.key),
    });
  });

  const capture = Effect.fn('RideCompletionService.capture')(function* (player: number) {
    const ride = active.get(player);

    if (!ride || context.world.generation(BigInt(player)) !== ride.generation) {
      return null;
    }

    return { ...ride, deadline: Date.now() + 4 * 60 * 60_000, lastSeen: Date.now() };
  });

  const grant = Effect.fn('RideCompletionService.grant')(function* (player: number, permission: Permission | null) {
    cancel(player, false);

    if (permission) {
      permissions.set(player, permission);
    } else {
      context.world.logout(BigInt(player));
    }
  });

  function cancel(player: number, close = true) {
    active.delete(player);
    permissions.delete(player);
    receipts.delete(player);

    if (close) {
      context.world.logout(BigInt(player));
    }
  }

  const end = Effect.fn('RideCompletionService.end')(function* (player: number, activity: bigint) {
    if (active.get(player)?.activity === activity) {
      active.delete(player);
    }

    if (permissions.get(player)?.activity === activity) {
      permissions.delete(player);
    }
  });

  const riding = Effect.fn('RideCompletionService.riding')(function* (player: number, activity: bigint) {
    return active.get(player)?.activity === activity || permissions.get(player)?.activity === activity;
  });

  function permissionNow(player: number) {
    const permission = permissions.get(player);

    if (!permission) {
      return null;
    }

    if (
      Date.now() >= permission.deadline ||
      Date.now() >= permission.lastSeen + context.config.recovery.resumeMinutes * 60_000 ||
      context.world.generation(BigInt(player)) !== permission.generation
    ) {
      cancel(player);

      return null;
    }

    return permission;
  }

  const relayNow = Effect.fn('RideCompletionService.relay')(function* (player: number) {
    const permission = permissionNow(player);
    const current = context.world.relays.get(BigInt(player));

    return !!(permission && current && permission.key.equals(current.key));
  });

  const touch = Effect.fn('RideCompletionService.touch')(function* (player: number) {
    const permission = permissionNow(player);

    if (permission) {
      permission.lastSeen = Date.now();
    }
  });

  const authorize = Effect.fn('RideCompletionService.authorize')(function* (
    player: number,
    activity: bigint,
    bearer: string,
    bytes: Uint8Array,
  ) {
    const digest = repositories.cryptoRepository.sha256(bearer);
    const receipt = receipts.get(player);
    const body = repositories.cryptoRepository.sha256(bytes);

    if (receipt && receipt.until > Date.now() && receipt.token === digest && receipt.activity === activity) {
      if (receipt.body !== body) {
        throw new ApplicationError({ status: 409, message: t('final_save_data_changed') });
      }

      return { receipt: receipt.result };
    }

    const permission = permissionNow(player);

    if (!permission || permission.token !== digest || permission.activity !== activity) {
      throw new ApplicationError({
        status: 401,
        message: t('ride_completion_permission_expired'),
      });
    }

    return { receipt: null };
  });

  const finish = Effect.fn('RideCompletionService.finish')(function* (
    player: number,
    activity: bigint,
    bearer: string,
    bytes: Uint8Array,
    result: string,
  ) {
    const token = repositories.cryptoRepository.sha256(bearer);
    const body = repositories.cryptoRepository.sha256(bytes);
    cancel(player);
    receipts.set(player, { token, activity, body, result, until: Date.now() + 300_000 });
  });

  const sweep = Effect.fn('RideCompletionService.sweep')(function* () {
    for (const player of permissions.keys()) {
      permissionNow(player);
    }

    for (const [player, receipt] of receipts) {
      if (receipt.until <= Date.now()) {
        receipts.delete(player);
      }
    }
  });

  context.accounts.onRevoke = (id) => cancel(id);

  return {
    protectRelay,
    persistRelay,
    register,
    capture,
    grant,
    cancel: Effect.fn('RideCompletionService.cancel')(function* (player: number, close: boolean = true) {
      return cancel(player, close);
    }),
    end,
    riding,
    permission: Effect.fn('RideCompletionService.permission')(function* (player: number) {
      return permissionNow(player);
    }),
    relay: relayNow,
    touch,
    authorize,
    finish,
    sweep,
  };
});

export class RideCompletionService extends Context.Service<RideCompletionService, Effect.Success<typeof make>>()(
  'zluggish/RideCompletionService',
) {
  static readonly layer = Layer.effect(RideCompletionService, make);
}
