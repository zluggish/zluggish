import { t } from '#src/i18n/index';
import { RuntimeContext } from '#src/context';
import { ApplicationError } from '#src/errors';
import { resolve } from 'node:path';
import { Context, Effect, Layer, Schema } from 'effect';

export interface WebSession {
  csrf: string;
  identity: string;
  expires: number;
  confirmedUntil: number;
  pendingImport?: string;
  stravaState?: string;
}

const make = Effect.gen(function* () {
  const context = yield* RuntimeContext;
  const repositories = context.accounts.repositories;
  const { accounts } = context;

  const sessions = new Map<string, WebSession>();

  const limit = 10_000;
  const perRider = 20;

  function token() {
    return repositories.cryptoRepository.randomBytes(32).toString('base64url');
  }

  function hash(id: string) {
    return repositories.cryptoRepository.sha256(id);
  }

  function drop(id: string) {
    const session = sessions.get(id);
    sessions.delete(id);

    if (!session?.pendingImport) {
      return;
    }
    const [player = ''] = session.identity.split(':', 1);
    repositories.filesRepository.rmSync(resolve(accounts.storage, player, session.pendingImport), {
      recursive: true,
      force: true,
    });
  }

  function restore(id: string) {
    const row = Schema.decodeUnknownSync(
      Schema.NullOr(Schema.Struct({ csrf: Schema.String, identity: Schema.String, expires: Schema.Finite })),
    )(accounts.db.prepare('SELECT csrf, identity, expires FROM web_session WHERE id_hash = ?').get(hash(id)) ?? null);

    if (!row) {
      return;
    }

    if (!accounts.identity(row.identity)) {
      accounts.db.prepare('DELETE FROM web_session WHERE id_hash = ?').run(hash(id));

      return;
    }
    const session: WebSession = { ...row, confirmedUntil: 0 };
    sessions.set(id, session);

    return session;
  }

  function find(id: string | undefined) {
    if (!id) {
      return null;
    }
    const session = sessions.get(id) ?? restore(id);

    if (!session) {
      return null;
    }

    if (session.expires <= Date.now()) {
      end(id);

      return null;
    }

    return session;
  }

  function prune(player?: number) {
    const prefix = player === undefined ? '' : `${player}:`;
    const identities = new Set(
      Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ identity: Schema.String })))(
        accounts.db
          .prepare('SELECT DISTINCT identity FROM web_session WHERE substr(identity, 1, length(?)) = ?')
          .all(prefix, prefix),
      ).map((row) => row.identity),
    );

    for (const value of sessions.values()) {
      if (value.identity.startsWith(prefix)) {
        identities.add(value.identity);
      }
    }

    for (const identity of identities) {
      if (accounts.identity(identity)) {
        continue;
      }
      accounts.db.prepare('DELETE FROM web_session WHERE identity = ?').run(identity);

      for (const [key, value] of sessions) {
        if (value.identity === identity) {
          drop(key);
        }
      }
    }
  }

  function trim(identity: string) {
    const old = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id_hash: Schema.String })))(
      accounts.db
        .prepare('SELECT id_hash FROM web_session WHERE identity = ? ORDER BY expires DESC LIMIT -1 OFFSET ?')
        .all(identity, perRider - 1),
    ).map((row) => row.id_hash);

    if (old.length === 0) {
      return;
    }
    const evicted = new Set(old);

    for (const id_hash of evicted) {
      accounts.db.prepare('DELETE FROM web_session WHERE id_hash = ?').run(id_hash);
    }

    for (const [key, value] of sessions) {
      if (value.identity === identity && evicted.has(hash(key))) {
        drop(key);
      }
    }
  }

  function create(identity: string, confirmedUntil = 0) {
    const now = Date.now();

    for (const [key, value] of sessions) {
      if (value.expires <= now) {
        drop(key);
      }
    }
    accounts.db.prepare('DELETE FROM web_session WHERE expires <= ?').run(now);

    const player = Number(identity.split(':', 1)[0]);

    if (Number.isSafeInteger(player)) {
      prune(player);
    }
    trim(identity);

    if (sessions.size >= limit) {
      prune();
    }

    if (sessions.size >= limit) {
      throw new ApplicationError({ status: 503, message: t('too_many_web_sessions') });
    }
    const id = token();
    const session: WebSession = { csrf: token(), identity, expires: now + 86_400_000, confirmedUntil };
    sessions.set(id, session);
    accounts.db
      .prepare('INSERT INTO web_session (id_hash, csrf, identity, expires) VALUES (?, ?, ?, ?)')
      .run(hash(id), session.csrf, identity, session.expires);

    return { id, session };
  }

  function end(id: string) {
    drop(id);

    if (id) {
      accounts.db.prepare('DELETE FROM web_session WHERE id_hash = ?').run(hash(id));
    }
  }

  function userNow(id: string) {
    const session = find(id);

    if (!session) {
      return null;
    }
    const user = accounts.identity(session.identity);

    if (!user) {
      end(id);
    }

    return user;
  }

  function requireUser(id: string, manage = false, _confirm = true) {
    const user = userNow(id);

    if (!user) {
      throw new ApplicationError({ status: 401, message: t('sign_in_again') });
    }

    if (manage && user.role !== 'administrator') {
      throw new ApplicationError({ status: 403, message: t('administrator_role_required') });
    }

    return user;
  }

  function current(id: string, identity: string) {
    return !!userNow(id) && sessions.get(id)?.identity === identity;
  }

  return {
    sessions,

    token: Effect.fn('WebSessionsService.token')(function* () {
      return token();
    }),

    find: Effect.fn('WebSessionsService.find')(function* (id: string | undefined) {
      return find(id);
    }),

    session: Effect.fn('WebSessionsService.session')(function* (id: string) {
      const session = find(id);

      if (!session) {
        throw new ApplicationError({ status: 401, message: t('sign_in_again') });
      }

      return session;
    }),

    create: Effect.fn('WebSessionsService.create')(function* (identity: string, confirmedUntil: number = 0) {
      return create(identity, confirmedUntil);
    }),

    end: Effect.fn('WebSessionsService.end')(function* (id: string) {
      return end(id);
    }),

    prune: Effect.fn('WebSessionsService.prune')(function* (player?: number) {
      return prune(player);
    }),

    user: Effect.fn('WebSessionsService.user')(function* (id: string) {
      return userNow(id);
    }),

    require: Effect.fn('WebSessionsService.require')(function* (
      id: string,
      manage: boolean = false,
      _confirm: boolean = true,
    ) {
      return requireUser(id, manage, _confirm);
    }),

    current: Effect.fn('WebSessionsService.current')(function* (id: string, identity: string) {
      return current(id, identity);
    }),
  };
});

export class WebSessionsService extends Context.Service<WebSessionsService, Effect.Success<typeof make>>()(
  'zluggish/WebSessionsService',
) {
  static readonly layer = Layer.effect(WebSessionsService, make);
}
