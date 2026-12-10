import { t } from '#src/i18n/index';
import { BackupService } from '#src/services/backup.service';
import { TlsService } from '#src/services/tls.service';
import { AppReleasesService } from '#src/services/app-releases.service';
import { CompanionService, companionUploadLimit } from '#src/services/companion.service';
import { linuxSetupScript, macosSetupScript, setupFileName, windowsSetupScript } from '#src/http/client-setup';
import { AccountsService } from '#src/services/auth.service';
import { ManagementService } from '#src/services/management.service';
import { WebSessionsService } from '#src/services/web-session.service';
import { ActivitiesService } from '#src/services/activities.service';
import { RideCompletionService } from '#src/services/ride-completion.service';
import { DurabilityService } from '#src/services/durability.service';
import { FilesService } from '#src/services/files.service';
import { effectRoutes } from '#src/http/effect';
import { ZwiftAndroidService, zwiftAndroidChunkSize } from '#src/services/zwift-android.service';
import { fileResponse } from '#src/http/file-response';
import { RecordsService } from '#src/services/records.service';
import { ZwiftUpdatesService } from '#src/services/zwift-updates.service';
import { AccessGroupsService } from '#src/services/access-groups.service';
import { accessEmail, accessGroupInput } from '#src/dtos/access.dto';
import { webConnectionRoutes } from '#src/http/web-connections';
import { webProfileRoutes } from '#src/http/web-profile';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Context, Next } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { Effect, Schema } from 'effect';
import { fieldErrors, NumberFromInput, satisfies, Strict } from '#src/schema';
import { ApplicationError, UnreadableCredentialsError } from '#src/errors';
import { credentials, password, newUser, normalizeLoginName } from '#src/dtos/management.dto';
import { AttemptBudget } from '#src/http/password-limits';
import type { HttpRuntime } from '#src/http/runtime';
import { climbDetails, climbFacts, readClimbProfiles, readClimbSegments, readClimbs } from '#src/http/climbs';
import { peerAddress } from '#src/http/routes/accounts';
import { WORLD_TIME_EPOCH_MS } from '#src/world/state';
import { BlockList, isIP } from 'node:net';
import { resolve } from 'node:path';
import { packageRoot, packageVersion, supportedZwiftVersion } from '#src/config/load';

export type WebEnv = { Variables: { sessionId: string; csrf: string } };

/** The only requests a rider with a one-time password may make until they choose their own. */
const passwordChangeRoutes = new Set([
  'GET /api/setup',
  'GET /api/me',
  'POST /api/me/password',
  'POST /api/session',
  'DELETE /api/session',
]);

/** Matches the public URL exactly, or else the host only: a TLS proxy forwards https requests over http. */
function sameOrigin(origin: string | undefined, url: string, publicUrl: string | null) {
  if (publicUrl) {
    return origin === publicUrl;
  }

  try {
    return !!origin && new URL(origin).host === new URL(url).host;
  } catch {
    return false;
  }
}

/** An IPv4 client written as IPv4-mapped IPv6 counts as the same client. */
function plainAddress(address: string) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];

  return mapped ?? address.toLowerCase();
}

/** The address that sign-in attempts are counted by. Behind a configured trusted proxy this is the client address
the proxy forwards. A forwarded header from any other peer is ignored, and a missing or malformed one leaves the
request counted under the proxy's own address.
*/
function attemptAddress(trustedProxy: HttpRuntime['config']['network']['web']['trustedProxy']) {
  if (!trustedProxy) {
    return peerAddress;
  }

  const proxies = new BlockList();

  for (const entry of trustedProxy.addresses) {
    const [address = '', prefix] = entry.split('/', 2);
    const family = isIP(address) === 4 ? 'ipv4' : 'ipv6';

    if (prefix === undefined) {
      proxies.addAddress(address, family);
    } else {
      proxies.addSubnet(address, Number(prefix), family);
    }
  }

  return (c: Context) => {
    const peer = peerAddress(c);
    const family = isIP(peer);

    if (family === 0 || !proxies.check(peer, family === 4 ? 'ipv4' : 'ipv6')) {
      return peer;
    }

    // A proxy appends the address it received the request from, so only the last entry is the proxy's own word.
    const forwarded = c.req.header(trustedProxy.header)?.split(',').at(-1)?.trim() ?? '';

    return isIP(forwarded) ? plainAddress(forwarded) : peer;
  };
}

export function createWebApp(runtime: HttpRuntime) {
  const app = new Hono<WebEnv>();
  const appRoutes = effectRoutes(app, runtime);
  const accounts = runtime.effects.runSync(AccountsService);
  const management = runtime.effects.runSync(ManagementService);
  const durability = runtime.effects.runSync(DurabilityService);
  const sessions = runtime.effects.runSync(WebSessionsService);
  const attempts = new Map<string, { count: number; until: number }>();
  // Password checks per account, from any number of addresses, as on the game listener. Signing in and checking the
  // password of a signed-in account use separate budgets: guesses at sign-in cannot stop a signed-in owner from
  // changing their password, and guesses through a borrowed session cannot stop the owner from signing in.
  const signInAttempts = new AttemptBudget<string>();
  const sessionAttempts = new AttemptBudget<number>();
  const cookie = 'zluggish_web_session';
  const csrfCookie = 'zluggish_web_csrf';
  const { publicUrl } = runtime.config.network.web;
  const clientAddress = attemptAddress(runtime.config.network.web.trustedProxy);

  const cookieOptions = (c: Context<WebEnv>) => ({
    httpOnly: true,
    sameSite: 'Lax' as const,
    path: '/',
    secure: new URL(publicUrl ?? c.req.url).protocol === 'https:',
    maxAge: 86_400,
  });

  // A pre-authentication request fails if the caller's session changed while the password work ran.
  const unchanged = (c: Context<WebEnv>) => {
    const id = c.get('sessionId');
    const before = id ? sessions.sessions.get(id) : undefined;

    return () => !id || sessions.sessions.get(id) === before;
  };

  /** The Companion app upload: raw APK bytes, streamed to disk. */
  const companionUpload = (c: Context<WebEnv>) => c.req.method === 'PUT' && c.req.path === '/api/manage/companion/app';

  /** Checks, once a streamed upload's bytes are in, that its session still belongs to an administrator. */
  const stillAdministrator = (c: Context<WebEnv>) => {
    const id = c.get('sessionId');
    const identity = sessions.sessions.get(id)?.identity;

    return () =>
      !!identity &&
      runtime.effects.runSync(sessions.current(id, identity)) &&
      runtime.effects.runSync(sessions.user(id))?.role === 'administrator';
  };

  /** One piece of a Zwift for Android upload: raw bytes, streamed to disk and counted there. */
  const androidChunk = (c: Context<WebEnv>) =>
    c.req.method === 'PUT' && /^\/api\/manage\/zwift-android\/uploads\/[^/]+$/.test(c.req.path);

  app.use('*', async (c: Context<WebEnv, string>, next: Next) => {
    // Raw uploads are streamed to disk and counted there. bodyLimit would hold the whole file in memory before the
    // administrator check below runs, so only the declared length is checked here.
    if (androidChunk(c) || companionUpload(c)) {
      const length = Number(c.req.header('Content-Length'));

      if (companionUpload(c) && length > companionUploadLimit) {
        return c.json({ message: t('apk_upload_size_limit') }, 413);
      }

      if (androidChunk(c) && length > zwiftAndroidChunkSize) {
        return c.json({ message: t('web_app_upload_chunk_size_limit') }, 413);
      }

      return next();
    }

    // bodyLimit reads a body sent without Content-Length into memory before the session and CSRF checks, so the
    // larger caps are only for callers who are already signed in.
    const upload = c.req.method === 'POST' && c.req.path === '/api/me/import';
    const avatar =
      c.req.method === 'PUT' &&
      (c.req.path === '/api/me/avatar' || /^\/api\/manage\/users\/\d+\/avatar$/.test(c.req.path));
    const signedIn = (upload || avatar) && !!runtime.effects.runSync(sessions.find(getCookie(c, cookie)));

    return bodyLimit({
      maxSize: signedIn && upload ? 81 * 1024 * 1024 : signedIn && avatar ? 2 * 1024 * 1024 : 64 * 1024,
    })(c, next);
  });
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );
    const before = runtime.effects.runSync(durability.changes());
    await next();

    if (runtime.effects.runSync(durability.changes()) !== before) {
      await runtime.effects.runPromise(durability.flush());
    }
  });
  app.get('/health', (c) => c.json({ name: 'zluggish', version: packageVersion(), status: 'ok' }));

  // A launcher's Cloudflare Access sign-in. Access has checked the person before the request gets here; the
  // token it adds says who, and the launcher gets a one-time ticket for that email back on secure.zwift.com.
  app.get('/launcher/link', async (c) => {
    const access = runtime.effects.runSync(AccessGroupsService);

    if (!access.configured()) {
      return c.notFound();
    }
    const state = c.req.query('state') ?? '';
    const email = access.isState(state) ? await access.accessEmail(c.req.header('Cf-Access-Jwt-Assertion')) : null;

    if (!email) {
      runtime.world.lifecycle.log.warn('auth.access_link_refused', 'Launcher sign-in without a valid Access token', {});

      return c.text(t('access_link_refused'), 403);
    }

    return c.redirect(access.ticketUrl(email, state), 302);
  });

  app.use('/api/*', async (c: Context<WebEnv>, next: Next) => {
    // This listener accepts only its own opaque session store. Bearer tokens are never used.
    const id = getCookie(c, cookie);
    const session = runtime.effects.runSync(sessions.find(id));
    let token = session?.csrf ?? getCookie(c, csrfCookie);

    // Anonymous requests get a double-submit token and allocate nothing on the server.
    if (!session && !/^[\w-]{43}$/.test(token ?? '')) {
      token = runtime.effects.runSync(sessions.token());
      setCookie(c, csrfCookie, token, cookieOptions(c));
    }

    c.set('sessionId', session && id ? id : '');
    c.set('csrf', token ?? '');

    if (!['GET', 'HEAD'].includes(c.req.method)) {
      if (!sameOrigin(c.req.header('Origin'), c.req.url, publicUrl) || c.req.header('X-CSRF-Token') !== c.get('csrf')) {
        throw new ApplicationError({ status: 403, message: t('web_app_reload_required') });
      }

      if (
        !(c.req.method === 'POST' && c.req.path === '/api/me/import'
          ? c.req.header('Content-Type')?.startsWith('multipart/form-data;')
          : companionUpload(c) || androidChunk(c)
            ? c.req.header('Content-Type') === 'application/octet-stream'
            : c.req.method === 'PUT' &&
                (c.req.path === '/api/me/avatar' || /^\/api\/manage\/users\/\d+\/avatar$/.test(c.req.path))
              ? c.req.header('Content-Type') === 'image/jpeg'
              : c.req.header('Content-Type')?.startsWith('application/json'))
      ) {
        throw new ApplicationError({ status: 400, message: t('json_required') });
      }
    }

    if (
      ['/api/setup', '/api/setup/key', '/api/session', '/api/session/confirm'].includes(c.req.path) &&
      c.req.method === 'POST'
    ) {
      const now = Date.now();

      for (const [key, value] of attempts) {
        if (value.until <= now) {
          attempts.delete(key);
        }
      }
      const key = clientAddress(c);
      const limit = attempts.get(key) ?? { count: 0, until: now + 60_000 };

      if (limit.count >= 10 || attempts.size >= 10_000) {
        return c.json({ message: t('web_app_retry_later') }, 429);
      }
      limit.count++;
      attempts.set(key, limit);
    }

    // A rider with a one-time password reaches only what choosing their own password needs.
    const signedIn = session ? accounts.identity(session.identity) : null;

    if (signedIn?.password_change_required && !passwordChangeRoutes.has(`${c.req.method} ${c.req.path}`)) {
      throw new ApplicationError({ status: 403, message: t('password_change_required') });
    }

    // A body can take as long as the client likes to arrive. Read it first, then check that the session survived
    // it, so a write held open across a password change, disable or sign-out is refused. The streamed app
    // uploads check again once their bytes are in.
    if (session && signedIn && !['GET', 'HEAD'].includes(c.req.method) && !companionUpload(c) && !androidChunk(c)) {
      await c.req.arrayBuffer();

      if (!runtime.effects.runSync(sessions.current(c.get('sessionId'), session.identity))) {
        throw new ApplicationError({ status: 401, message: t('sign_in_again') });
      }
    }

    await next();
  });

  const passwordRateLimited = (c: Context<WebEnv>) => {
    c.header('Retry-After', '60');

    return c.json({ message: t('accounts_password_rate_limit') }, 429);
  };

  /** The account behind the caller's web session, if it is still valid. */
  const sessionUser = (c: Context<WebEnv>) => {
    const session = sessions.sessions.get(c.get('sessionId'));

    return session ? accounts.identity(session.identity) : null;
  };

  function login(c: Context<WebEnv>, user: NonNullable<ReturnType<typeof accounts.get>>, confirmed = false) {
    runtime.effects.runSync(sessions.end(c.get('sessionId')));
    accounts.recordLogin(user.player_id);

    const fresh = runtime.effects.runSync(
      sessions.create(accounts.identityOf(user), confirmed ? Date.now() + 900_000 : 0),
    );

    setCookie(c, cookie, fresh.id, cookieOptions(c));

    return c.json({ user: runtime.effects.runSync(management.publicUser(user)), csrf: fresh.session.csrf });
  }

  appRoutes.get('/api/setup', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json({
        complete: managementService.store.complete(),
        csrf: c.get('csrf'),
        version: packageVersion(),
        zwiftVersion: supportedZwiftVersion(),
      });
    }),
  );
  appRoutes.post('/api/setup', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const user = yield* managementService.setup(yield* Effect.promise(() => c.req.json()), unchanged(c));

      return login(c, user, true);
    }),
  );
  appRoutes.post('/api/setup/key', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const input = Schema.decodeUnknownSync(Strict({ key: Schema.String.check(Schema.isMaxLength(200)) }))(
        yield* Effect.promise(() => c.req.json()),
      );

      yield* managementService.checkSetupKey(input.key);

      return c.json({
        users: accounts.list().map(({ player_id, username, first_name, last_name, enabled, pass_hash }) => ({
          player_id,
          username,
          first_name,
          last_name,
          enabled,
          has_password: !!pass_hash,
        })),
      });
    }),
  );
  appRoutes.post('/api/session', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const input = Schema.decodeUnknownSync(credentials)(yield* Effect.promise(() => c.req.json()));

      // Keyed by login name whether or not the account exists, so the limit does not reveal which names exist.
      if (!signInAttempts.take(normalizeLoginName(input.username))) {
        return passwordRateLimited(c);
      }
      const live = unchanged(c);
      const user = yield* managementService.signIn(input.username, input.password);

      if (!live()) {
        throw new ApplicationError({ status: 401, message: t('session_changed') });
      }

      return login(c, user);
    }),
  );
  appRoutes.delete('/api/session', (c) =>
    Effect.gen(function* () {
      const webSessionsService = yield* WebSessionsService;

      yield* webSessionsService.end(c.get('sessionId'));
      deleteCookie(c, cookie, { path: '/' });

      return c.json({ ok: true });
    }),
  );
  appRoutes.get('/api/me', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const webSessionsService = yield* WebSessionsService;

      return c.json({
        user: yield* managementService.publicUser(yield* webSessionsService.require(c.get('sessionId'))),
        csrf: c.get('csrf'),
      });
    }),
  );
  appRoutes.post('/api/session/confirm', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const webSessionsService = yield* WebSessionsService;

      const input = Schema.decodeUnknownSync(Strict({ password }))(yield* Effect.promise(() => c.req.json()));
      const user = sessionUser(c);

      if (user && !sessionAttempts.take(user.player_id)) {
        return passwordRateLimited(c);
      }
      yield* managementService.confirm(c.get('sessionId'), input.password);

      return c.json({ confirmedUntil: (yield* webSessionsService.session(c.get('sessionId'))).confirmedUntil });
    }),
  );
  appRoutes.post('/api/me/password', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const webSessionsService = yield* WebSessionsService;

      const input = Schema.decodeUnknownSync(Strict({ current_password: Schema.optional(password), password }))(
        yield* Effect.promise(() => c.req.json()),
      );

      const user = sessionUser(c);

      // Administrators are not asked for their current password, so only other riders spend attempts.
      if (user && user.role !== 'administrator' && !sessionAttempts.take(user.player_id)) {
        return passwordRateLimited(c);
      }
      yield* managementService.changeOwnPassword(c.get('sessionId'), input.current_password, input.password);
      yield* webSessionsService.end(c.get('sessionId'));

      return c.json({ ok: true });
    }),
  );
  appRoutes.get('/api/me/profile', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(yield* managementService.ownProfile(c.get('sessionId')));
    }),
  );
  appRoutes.patch('/api/me/profile', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.editOwnProfile(c.get('sessionId'), yield* Effect.promise(() => c.req.json())),
      );
    }),
  );
  appRoutes.get('/api/me/avatar', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const webSessionsService = yield* WebSessionsService;

      const filesService = yield* FilesService;

      const path = yield* managementService.avatarPath(
        (yield* webSessionsService.require(c.get('sessionId'))).player_id,
      );

      if (!(yield* filesService.isFile(path))) {
        throw new ApplicationError({ status: 404, message: t('photo_missing') });
      }

      return yield* fileResponse(c, path, { 'Content-Type': 'image/jpeg' });
    }),
  );
  appRoutes.put('/api/me/avatar', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.saveAvatar(
          c.get('sessionId'),
          new Uint8Array(yield* Effect.promise(() => c.req.arrayBuffer())),
        ),
      );
    }),
  );
  appRoutes.delete('/api/me/avatar', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(yield* managementService.removeAvatar(c.get('sessionId')));
    }),
  );
  appRoutes.get('/api/me/settings', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const webSessionsService = yield* WebSessionsService;

      return c.json(
        yield* managementService.settings((yield* webSessionsService.require(c.get('sessionId'))).player_id),
      );
    }),
  );
  appRoutes.patch('/api/me/settings', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const webSessionsService = yield* WebSessionsService;

      const player = (yield* webSessionsService.require(c.get('sessionId'))).player_id;

      return c.json(
        yield* managementService.saveSettings(c.get('sessionId'), player, yield* Effect.promise(() => c.req.json())),
      );
    }),
  );
  webConnectionRoutes(app, runtime);
  webProfileRoutes(app, runtime);

  appRoutes.get('/api/tls', (c) =>
    Effect.gen(function* () {
      const tls = yield* TlsService;
      yield* sessions.require(c.get('sessionId'));

      return c.json(yield* tls.status());
    }),
  );

  /** The certificate that the server presents, without its key. */
  const installable = Effect.fn('web.tls.installable')(function* (c: Context<WebEnv>) {
    const tls = yield* TlsService;
    yield* sessions.require(c.get('sessionId'));
    const status = yield* tls.status();
    const material = tls.material();

    if (status.mode === 'legacy') {
      throw new ApplicationError({
        status: 409,
        message: t('web_app_shared_certificate_blocked'),
      });
    }

    if (!status.certificate || !material) {
      throw new ApplicationError({ status: 409, message: t('web_app_certificate_unavailable') });
    }

    // A configured file may hold a chain. Take the first certificate only.
    const certificate = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(material.cert)?.[0];

    if (!certificate) {
      throw new ApplicationError({ status: 409, message: t('web_app_certificate_unavailable') });
    }

    return { pem: certificate + '\n', certificate: status.certificate };
  });

  appRoutes.get('/api/tls/certificate', (c) =>
    Effect.gen(function* () {
      const der = c.req.query('format') === 'der';
      const { pem, certificate } = yield* installable(c);

      const body = der ? Buffer.from(pem.replaceAll(/-----[A-Z ]+-----|\s/g, ''), 'base64') : Buffer.from(pem, 'utf8');

      return c.body(new Uint8Array(body), 200, {
        'Content-Type': der ? 'application/pkix-cert' : 'application/x-pem-file',
        'Content-Disposition': `attachment; filename="${setupFileName(certificate, der ? 'cer' : 'crt')}"`,
      });
    }),
  );

  appRoutes.get('/api/install/android', (c) =>
    Effect.gen(function* () {
      yield* sessions.require(c.get('sessionId'));
      const android = yield* ZwiftAndroidService;

      return c.json(yield* Effect.promise(() => android.status()));
    }),
  );

  appRoutes.get('/api/install/android/app', (c) =>
    Effect.gen(function* () {
      const user = yield* sessions.require(c.get('sessionId'));
      const android = yield* ZwiftAndroidService;
      const app = yield* Effect.promise(() => android.download());

      if (!app) {
        throw new ApplicationError({ status: 404, message: t('web_app_zwift_android_unavailable') });
      }
      runtime.world.lifecycle.log.info('android.download', 'A rider downloaded Zwift for Zluggish', {
        player: user.player_id,
      });

      return yield* fileResponse(c, app.path, {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Disposition': `attachment; filename="${app.filename}"`,
      });
    }),
  );

  appRoutes.get('/api/manage/zwift-android', (c) =>
    Effect.gen(function* () {
      yield* sessions.require(c.get('sessionId'), true);
      const android = yield* ZwiftAndroidService;

      return c.json(yield* Effect.promise(() => android.adminStatus()));
    }),
  );

  appRoutes.post('/api/manage/zwift-android/uploads', (c) =>
    Effect.gen(function* () {
      yield* sessions.require(c.get('sessionId'), true);
      const android = yield* ZwiftAndroidService;
      const input = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, size: Schema.Number }))(
        yield* Effect.promise(() => c.req.json()),
      );

      return c.json(yield* Effect.promise(() => android.begin(c.get('sessionId'), input.name, input.size)), 201);
    }),
  );

  appRoutes.put('/api/manage/zwift-android/uploads/:id', (c) =>
    Effect.gen(function* () {
      yield* sessions.require(c.get('sessionId'), true);
      const android = yield* ZwiftAndroidService;
      const body = c.req.raw.body;
      const offset = c.req.query('offset');

      if (!body || offset === undefined) {
        throw new ApplicationError({
          status: 400,
          message: t('web_app_upload_chunk_invalid'),
        });
      }

      return c.json(
        yield* Effect.promise(() =>
          android.chunk(c.get('sessionId'), c.req.param('id'), Number(offset), body, stillAdministrator(c)),
        ),
      );
    }),
  );

  appRoutes.delete('/api/manage/zwift-android/uploads/:id', (c) =>
    Effect.gen(function* () {
      yield* sessions.require(c.get('sessionId'), true);
      const android = yield* ZwiftAndroidService;
      yield* Effect.promise(() => android.cancel(c.get('sessionId'), c.req.param('id')));

      return c.json({ cancelled: true });
    }),
  );

  appRoutes.post('/api/manage/zwift-android/rebuild', (c) =>
    Effect.gen(function* () {
      yield* sessions.require(c.get('sessionId'), true);
      const android = yield* ZwiftAndroidService;

      return c.json(yield* Effect.promise(() => android.rebuild()), 202);
    }),
  );

  appRoutes.post('/api/manage/zwift-android/download', (c) =>
    Effect.gen(function* () {
      yield* sessions.require(c.get('sessionId'), true);
      const android = yield* ZwiftAndroidService;

      return c.json(yield* Effect.promise(() => android.fetchLatest()), 202);
    }),
  );

  appRoutes.post('/api/manage/zwift-android/stop', (c) =>
    Effect.gen(function* () {
      yield* sessions.require(c.get('sessionId'), true);
      const android = yield* ZwiftAndroidService;

      return c.json(yield* Effect.promise(() => android.stop()));
    }),
  );

  appRoutes.delete('/api/manage/zwift-android/app', (c) =>
    Effect.gen(function* () {
      yield* sessions.require(c.get('sessionId'), true);
      const android = yield* ZwiftAndroidService;

      return c.json(yield* Effect.promise(() => android.remove()));
    }),
  );

  const setupAddress = Schema.String.check(
    Schema.isMaxLength(45),
    satisfies((value: string) => value === '' || isIP(value) !== 0, t('web_app_ip_address_invalid')),
  );

  const setupPlatform = Schema.Literals(['windows', 'linux', 'macos']);

  appRoutes.get('/api/tls/setup/:platform', (c) =>
    Effect.gen(function* () {
      const platform = Schema.decodeUnknownSync(setupPlatform)(c.req.param('platform'));
      const address = Schema.decodeUnknownSync(setupAddress)(c.req.query('address') ?? '');
      const { pem, certificate } = yield* installable(c);
      const script = { pem, certificate, address, version: packageVersion(), now: new Date() };

      if (platform === 'windows') {
        return c.body(windowsSetupScript(script), 200, {
          'Content-Type': 'application/x-bat; charset=us-ascii',
          'Content-Disposition': `attachment; filename="${setupFileName(certificate, 'bat')}"`,
        });
      }

      return c.body(platform === 'macos' ? macosSetupScript(script) : linuxSetupScript(script), 200, {
        'Content-Type': 'application/x-sh; charset=us-ascii',
        'Content-Disposition': `attachment; filename="${setupFileName(certificate, 'sh')}"`,
      });
    }),
  );

  appRoutes.get('/api/companion', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;
      yield* sessions.require(c.get('sessionId'));

      return c.json(yield* companion.status());
    }),
  );
  appRoutes.get('/api/companion/app', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;
      const user = yield* sessions.require(c.get('sessionId'));
      const app = yield* companion.download();

      if (!app) {
        throw new ApplicationError({ status: 404, message: t('web_app_companion_unavailable') });
      }
      runtime.world.lifecycle.log.info('companion.download', 'A rider downloaded the Zwift Companion app', {
        player: user.player_id,
      });

      return yield* fileResponse(c, app.path, {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Disposition': `attachment; filename="${app.filename}"`,
      });
    }),
  );

  const activityId = Schema.String.check(Schema.isPattern(/^\d{1,19}$/));
  appRoutes.get('/api/me/activities', (c) =>
    Effect.gen(function* () {
      const webSessionsService = yield* WebSessionsService;

      const activitiesService = yield* ActivitiesService;

      const page = Schema.decodeUnknownSync(
        NumberFromInput.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1_000_000)),
      )(c.req.query('page') ?? '0');

      const rows = yield* activitiesService.own(
        (yield* webSessionsService.require(c.get('sessionId'))).player_id,
        undefined,
        page,
      );

      return c.json({ activities: rows.slice(0, 20), hasMore: rows.length > 20 });
    }),
  );
  appRoutes.get('/api/me/climbs', (c) =>
    Effect.gen(function* () {
      const webSessionsService = yield* WebSessionsService;

      const recordsService = yield* RecordsService;

      const player = (yield* webSessionsService.require(c.get('sessionId'))).player_id;

      const stats = new Map(
        (yield* recordsService.climbPortalStats(player)).map((row) => [String(row.route_hash), row]),
      );

      const climbs = [];
      const segments = yield* readClimbSegments(runtime);

      const profiles = yield* readClimbProfiles(runtime);
      const all = yield* readClimbs(runtime);

      for (const climb of all) {
        const row = stats.get(climb.road);

        if (!row) {
          continue;
        }

        const facts = climbFacts(climb.name);

        climbs.push({
          road: climb.road,
          ...facts,
          rides: row.rides,
          bestMs: row.best_ms,
          strava: segments[climb.road] ?? null,
          lastRide:
            row.last_world_time === null ? null : new Date(row.last_world_time + WORLD_TIME_EPOCH_MS).toISOString(),
          ...climbDetails(facts, profiles[climb.road]),
        });
      }

      return c.json({ climbs, total: all.length });
    }),
  );
  appRoutes.get('/api/me/activities/:id', (c) =>
    Effect.gen(function* () {
      const webSessionsService = yield* WebSessionsService;

      const activitiesService = yield* ActivitiesService;

      return c.json(
        yield* activitiesService.ownDetail(
          (yield* webSessionsService.require(c.get('sessionId'))).player_id,
          Schema.decodeUnknownSync(activityId)(c.req.param('id')),
        ),
      );
    }),
  );
  appRoutes.delete('/api/me/activities/:id', (c) =>
    Effect.gen(function* () {
      const webSessionsService = yield* WebSessionsService;

      const activitiesService = yield* ActivitiesService;

      const rideCompletionService = yield* RideCompletionService;

      const player = (yield* webSessionsService.require(c.get('sessionId'))).player_id;
      const id = BigInt(Schema.decodeUnknownSync(activityId)(c.req.param('id')));

      // The game saves the ride again when it ends; deleting it underneath would lose the whole ride.
      if (yield* rideCompletionService.riding(player, id)) {
        throw new ApplicationError({ status: 409, message: t('activity_delete_in_progress') });
      }
      yield* activitiesService.deleteActivity(id, player);

      return c.json({ deleted: true });
    }),
  );
  appRoutes.get('/api/me/activities/:id/fit', (c) =>
    Effect.gen(function* () {
      const webSessionsService = yield* WebSessionsService;

      const activitiesService = yield* ActivitiesService;

      const { fit, filename } = yield* activitiesService.ownFit(
        (yield* webSessionsService.require(c.get('sessionId'))).player_id,
        Schema.decodeUnknownSync(activityId)(c.req.param('id')),
      );

      return c.body(new Uint8Array(fit), 200, {
        'Content-Type': 'application/vnd.ant.fit',
        'Content-Disposition': `attachment; filename="${filename}"`,
      });
    }),
  );
  appRoutes.get('/api/me/activities/:id/images/:image', (c) =>
    Effect.gen(function* () {
      const webSessionsService = yield* WebSessionsService;

      const activitiesService = yield* ActivitiesService;

      const id = Schema.decodeUnknownSync(activityId)(c.req.param('id'));

      const image = Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(
        c.req.param('image'),
      );

      const path = yield* activitiesService.ownImagePath(
        (yield* webSessionsService.require(c.get('sessionId'))).player_id,
        id,
        image,
      );

      return yield* fileResponse(c, path, {
        'Content-Type': 'image/jpeg',
        ...(c.req.query('download') !== undefined && {
          'Content-Disposition': `attachment; filename="${id}-${image}.jpg"`,
        }),
      });
    }),
  );
  app.use('/api/manage/*', async (c, next) => {
    runtime.effects.runSync(sessions.require(c.get('sessionId'), true));
    await next();
  });
  appRoutes.get('/api/manage/users', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const recency = managementService.store.recency();

      return c.json({
        users: yield* Effect.forEach(accounts.list(), (user) =>
          managementService.publicUser(user).pipe(
            Effect.map((listed) => ({
              ...listed,
              ...(recency.get(user.player_id) ?? { last_login: null, last_ride: null }),
            })),
          ),
        ),
      });
    }),
  );
  appRoutes.post('/api/manage/users', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const input = Schema.decodeUnknownSync(
        Strict({ operation: Schema.String.check(Schema.isUUID()), user: Schema.Record(Schema.String, Schema.Json) }),
      )(yield* Effect.promise(() => c.req.json()));

      return c.json(
        yield* managementService.create(
          c.get('sessionId'),
          Schema.decodeUnknownSync(newUser)(input.user),
          input.operation,
        ),
        201,
      );
    }),
  );
  appRoutes.get('/api/manage/users/:id', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const user = accounts.get(
        Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
      );

      if (!user) {
        throw new ApplicationError({ status: 404, message: t('user_not_found_error') });
      }

      return c.json(yield* managementService.publicUser(user));
    }),
  );

  appRoutes.get('/api/manage/users/:id/profile', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.ownProfile(
          c.get('sessionId'),
          Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
        ),
      );
    }),
  );
  appRoutes.patch('/api/manage/users/:id/profile', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.editOwnProfile(
          c.get('sessionId'),
          yield* Effect.promise(() => c.req.json()),
          Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
        ),
      );
    }),
  );
  appRoutes.put('/api/manage/users/:id/avatar', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.saveAvatar(
          c.get('sessionId'),
          new Uint8Array(yield* Effect.promise(() => c.req.arrayBuffer())),
          Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
        ),
      );
    }),
  );
  appRoutes.delete('/api/manage/users/:id/avatar', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.removeAvatar(
          c.get('sessionId'),
          Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
        ),
      );
    }),
  );

  appRoutes.get('/api/manage/users/:id/avatar', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      const filesService = yield* FilesService;

      const id = Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(
        c.req.param('id'),
      );

      const path = yield* managementService.avatarPath(id);

      if (!accounts.get(id) || !(yield* filesService.isFile(path))) {
        throw new ApplicationError({ status: 404, message: t('photo_missing') });
      }

      return yield* fileResponse(c, path, { 'Content-Type': 'image/jpeg' });
    }),
  );

  appRoutes.get('/api/manage/users/:id/deletion', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.footprint(
          c.get('sessionId'),
          Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
        ),
      );
    }),
  );
  appRoutes.delete('/api/manage/users/:id', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.remove(
          c.get('sessionId'),
          Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
          yield* Effect.promise(() => c.req.json()),
        ),
      );
    }),
  );

  for (const action of ['password', 'one-time-password', 'disable', 'enable', 'revoke-sessions', 'role']) {
    appRoutes.on(action === 'role' ? 'PUT' : 'POST', `/api/manage/users/:id/${action}`, (c) =>
      Effect.gen(function* () {
        const managementService = yield* ManagementService;

        return c.json(
          yield* managementService.mutate(
            c.get('sessionId'),
            Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
            action,
            yield* Effect.promise(() => c.req.json()),
          ),
        );
      }),
    );
  }

  appRoutes.patch('/api/manage/users/:id', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.edit(
          c.get('sessionId'),
          Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
          yield* Effect.promise(() => c.req.json()),
        ),
      );
    }),
  );
  appRoutes.get('/api/manage/users/:id/settings', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.settings(
          Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
        ),
      );
    }),
  );
  appRoutes.patch('/api/manage/users/:id/settings', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.saveSettings(
          c.get('sessionId'),
          Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
          yield* Effect.promise(() => c.req.json()),
          true,
        ),
      );
    }),
  );
  appRoutes.get('/api/manage/settings', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json({
        configuration: yield* managementService.configuration({
          network: runtime.config.network,
          riderDefaults: runtime.config.riderDefaults,
        }),
        worldSettings: yield* managementService.worldSettings(),
        zwiftUpdates: {
          allowed: yield* (yield* ZwiftUpdatesService).allowed(),
          available: runtime.config.proxy.mode !== 'disabled',
        },
        readOnly: true,
      });
    }),
  );

  appRoutes.patch('/api/manage/server/zwift-updates', (c) =>
    Effect.gen(function* () {
      const { allowed } = Schema.decodeUnknownSync(Strict({ allowed: Schema.Boolean }))(
        yield* Effect.promise(() => c.req.json()),
      );

      const available = runtime.config.proxy.mode !== 'disabled';
      const zwiftUpdates = yield* ZwiftUpdatesService;

      if (allowed && !available) {
        throw new ApplicationError({ status: 409, message: t('cdn_proxy_disabled') });
      }

      yield* zwiftUpdates.setAllowed(allowed);

      return c.json({ allowed, available });
    }),
  );

  const backupOperation = Schema.String.check(Schema.isUUID());

  appRoutes.post('/api/manage/server/backups', (c) =>
    Effect.gen(function* () {
      const input = Schema.decodeUnknownSync(Strict({ operation: backupOperation }))(
        yield* Effect.promise(() => c.req.json()),
      );

      const service = yield* BackupService;
      yield* sessions.require(c.get('sessionId'), true);

      return c.json(yield* service.request(input.operation), 202);
    }),
  );
  appRoutes.get('/api/manage/server/backups/:operation', (c) =>
    Effect.gen(function* () {
      const operation = Schema.decodeUnknownSync(backupOperation)(c.req.param('operation'));
      const service = yield* BackupService;
      const backup = yield* service.status(operation);

      if (!backup) {
        throw new ApplicationError({ status: 404, message: t('backup_request_not_found') });
      }

      return c.json(backup);
    }),
  );

  appRoutes.post('/api/manage/server/certificate', (c) =>
    Effect.gen(function* () {
      const input = Schema.decodeUnknownSync(Strict({ operation: backupOperation }))(
        yield* Effect.promise(() => c.req.json()),
      );

      const tls = yield* TlsService;
      yield* sessions.require(c.get('sessionId'), true);

      return c.json(yield* tls.rotate(input.operation));
    }),
  );

  appRoutes.get('/api/manage/companion', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;

      return c.json(yield* companion.adminStatus());
    }),
  );
  appRoutes.put('/api/manage/companion/app', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;
      const body = c.req.raw.body;

      if (!body) {
        throw new ApplicationError({ status: 400, message: t('web_app_upload_file_required') });
      }

      // The file's name, shown beside the saved upload. Only the last path segment, as browsers send.
      const name = (c.req.query('name') ?? '').split(/[\\/]/).pop()?.slice(0, 255) || 'upload';

      return c.json(yield* companion.upload(body, name, stillAdministrator(c)), 202);
    }),
  );
  appRoutes.post('/api/manage/companion/download', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;

      return c.json(yield* companion.fetchLatest(), 202);
    }),
  );
  appRoutes.get('/api/manage/app-releases', (c) =>
    Effect.gen(function* () {
      const releases = yield* AppReleasesService;

      return c.json(yield* releases.status());
    }),
  );
  appRoutes.post('/api/manage/app-releases/check', (c) =>
    Effect.gen(function* () {
      const releases = yield* AppReleasesService;

      return c.json(yield* releases.check());
    }),
  );
  appRoutes.put('/api/manage/app-releases/settings', (c) =>
    Effect.gen(function* () {
      const input = Schema.decodeUnknownSync(Strict({ enabled: Schema.Boolean }))(
        yield* Effect.promise(() => c.req.json()),
      );
      const releases = yield* AppReleasesService;

      return c.json(yield* releases.setEnabled(input.enabled));
    }),
  );
  appRoutes.post('/api/manage/companion/rebuild', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;

      return c.json(yield* companion.rebuild(), 202);
    }),
  );
  appRoutes.delete('/api/manage/companion/app', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;

      return c.json(yield* companion.remove());
    }),
  );
  appRoutes.delete('/api/manage/companion/pending', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;

      return c.json(yield* companion.discard());
    }),
  );
  appRoutes.post('/api/manage/companion/toolchain', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;

      return c.json(yield* companion.installToolchain(), 202);
    }),
  );
  appRoutes.delete('/api/manage/companion/toolchain', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;

      return c.json(yield* companion.removeToolchain());
    }),
  );
  appRoutes.post('/api/manage/companion/cancel', (c) =>
    Effect.gen(function* () {
      const companion = yield* CompanionService;

      return c.json(yield* companion.cancel());
    }),
  );

  app.get('/api/manage/server/logs', (c) => c.json({ entries: runtime.world.lifecycle.log.recentEntries() }));

  for (const action of ['reload-bots', 'bots']) {
    appRoutes.post(`/api/manage/server/${action}`, (c) =>
      Effect.gen(function* () {
        const managementService = yield* ManagementService;

        return c.json(
          yield* managementService.serverOperation(
            c.get('sessionId'),
            action,
            yield* Effect.promise(() => c.req.json()),
            () => runtime.effects.runPromise(durability.flush()),
            {
              reload: async () => {
                await runtime.world.simulation?.reload();
              },
              bots: (user, command) =>
                runtime.world.simulation?.command(BigInt(user), command, true) ?? t('bots_unavailable'),
            },
          ),
        );
      }),
    );
  }

  // Launcher access groups: which Cloudflare emails see which riders in the launcher picker.
  const groupId = (c: Context<WebEnv>) =>
    Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id'));

  appRoutes.get('/api/manage/access', (c) =>
    Effect.gen(function* () {
      return c.json(yield* (yield* AccessGroupsService).overview());
    }),
  );
  appRoutes.post('/api/manage/access/groups', (c) =>
    Effect.gen(function* () {
      const { name } = Schema.decodeUnknownSync(accessGroupInput)(yield* Effect.promise(() => c.req.json()));

      return c.json(yield* (yield* AccessGroupsService).create(name), 201);
    }),
  );
  appRoutes.patch('/api/manage/access/groups/:id', (c) =>
    Effect.gen(function* () {
      const { name } = Schema.decodeUnknownSync(accessGroupInput)(yield* Effect.promise(() => c.req.json()));

      return c.json(yield* (yield* AccessGroupsService).rename(groupId(c), name));
    }),
  );
  appRoutes.delete('/api/manage/access/groups/:id', (c) =>
    Effect.gen(function* () {
      return c.json(yield* (yield* AccessGroupsService).remove(groupId(c)));
    }),
  );
  appRoutes.on(['PUT', 'DELETE'], '/api/manage/access/groups/:id/emails/:email', (c) =>
    Effect.gen(function* () {
      const service = yield* AccessGroupsService;
      const email = Schema.decodeUnknownSync(accessEmail)(c.req.param('email'));

      return c.json(
        yield* c.req.method === 'PUT' ? service.addEmail(groupId(c), email) : service.removeEmail(groupId(c), email),
      );
    }),
  );
  appRoutes.on(['PUT', 'DELETE'], '/api/manage/access/groups/:id/riders/:playerId', (c) =>
    Effect.gen(function* () {
      const service = yield* AccessGroupsService;
      const player = Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(
        c.req.param('playerId'),
      );

      return c.json(
        yield* c.req.method === 'PUT' ? service.addRider(groupId(c), player) : service.removeRider(groupId(c), player),
      );
    }),
  );

  appRoutes.patch('/api/manage/settings', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(yield* managementService.saveWorld(c.get('sessionId'), yield* Effect.promise(() => c.req.json())));
    }),
  );
  appRoutes.get('/api/manage/events', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json({ events: yield* managementService.events() });
    }),
  );
  appRoutes.on(['PATCH', 'DELETE'], '/api/manage/events/:id', (c) =>
    Effect.gen(function* () {
      const managementService = yield* ManagementService;

      return c.json(
        yield* managementService.editEvent(
          c.get('sessionId'),
          Schema.decodeUnknownSync(NumberFromInput.check(Schema.isInt(), Schema.isGreaterThan(0)))(c.req.param('id')),
          c.req.method === 'DELETE' ? 'delete-event' : 'edit-event',
          yield* Effect.promise(() => c.req.json()),
        ),
      );
    }),
  );
  const clientRoot = resolve(packageRoot(), '../web/dist/app');
  appRoutes.get('/assets/:file', (c) =>
    Effect.gen(function* () {
      const filesService = yield* FilesService;

      const name = c.req.param('file');

      if (!/^[\w.-]+\.(?:js|css|woff2|png|jpg|svg)$/.test(name)) {
        return c.notFound();
      }
      const path = resolve(clientRoot, 'assets', name);

      if (!(yield* filesService.isFile(path))) {
        return c.notFound();
      }
      const ext = name.slice(name.lastIndexOf('.') + 1);

      const types = {
        js: 'text/javascript',
        css: 'text/css',
        woff2: 'font/woff2',
        png: 'image/png',
        jpg: 'image/jpeg',
        svg: 'image/svg+xml',
      };

      // SAFETY: the filename extension was restricted to these MIME types above.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      return yield* fileResponse(c, path, { 'Content-Type': types[ext as keyof typeof types] });
    }),
  );

  for (const path of [
    '/',
    '/setup',
    '/sign-in',
    '/settings',
    '/profile',
    '/profile/:id',
    '/integrations',
    '/profile-data',
    '/profile-data/local',
    '/zwift',
    '/activities',
    '/activities/*',
    '/climbs',
    '/apps',
    '/install',
    '/install/*',
    '/companion',
    '/companion/*',
    '/manage',
    '/manage/*',
  ]) {
    appRoutes.get(path, (c) =>
      Effect.gen(function* () {
        const filesService = yield* FilesService;

        const index = resolve(clientRoot, 'index.html');

        return (yield* filesService.exists(index))
          ? c.html(yield* filesService.readText(index))
          : c.text(t('web_app_web_build_missing'), 503);
      }),
    );
  }
  app.onError((error, c) => {
    if (Schema.isSchemaError(error)) {
      return c.json({ message: t('web_app_validation_error'), fieldErrors: fieldErrors(error) }, 400);
    }

    if (error instanceof HTTPException) {
      return c.json({ message: error.message }, error.status);
    }

    if (error instanceof ApplicationError) {
      return c.json({ message: error.message }, error.status);
    }

    const route = c.req.routePath === '*' ? 'unmatched' : c.req.routePath;

    if (error instanceof UnreadableCredentialsError) {
      runtime.world.lifecycle.log.warn('connections.unreadable', 'Saved credentials cannot be decrypted', {
        method: c.req.method,
        route,
        error,
      });

      return c.json({ message: t('web_app_credentials_unreadable') }, 409);
    }

    runtime.world.lifecycle.log.error('web.failed', 'Web request failed unexpectedly', {
      method: c.req.method,
      route,
      error: error instanceof Error ? error : String(error),
    });

    return c.json({ message: t('web_app_unexpected_error') }, 500);
  });

  return app;
}
