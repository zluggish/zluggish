import { t } from '#src/i18n/index';
import { RuntimeContext } from '#src/context';
import { blobSettings } from '#src/world/blob';
import { resolve } from 'node:path';
import { configSchema } from '#src/config/schema';
import { EventsService } from '#src/services/events.service';
import { decodeMeetupInput } from '#src/dtos/meetup.dto';
import {
  eventRequest,
  worldRequest,
  editUserRequest,
  ownProfileRequest,
  settingsRequest,
  newUser,
  setupRequest,
  mutationRequest,
  deleteUserRequest,
  serverRequest,
} from '#src/dtos/management.dto';
import { UploadsService } from '#src/services/uploads.service';
import type { JsonValue } from '#src/dtos/management.dto';
import { Context, Effect, Layer, Schema } from 'effect';
import { RideCompletionService } from '#src/services/ride-completion.service';
import type { User } from '#src/repositories/accounts.repository';
import { ManagementRepository } from '#src/repositories/management.repository';
import { ApplicationError } from '#src/errors';
import { WebSessionsService } from '#src/services/web-session.service';

const isFailure = Schema.is(Schema.Struct({ error: Schema.String }));

const isString = Schema.is(Schema.String);

const isNumber = Schema.is(Schema.Finite);

const isBoolean = Schema.is(Schema.Boolean);

const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));

const isJsonArray = Schema.is(Schema.Array(Schema.Json));

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

function outcome(status: string, result: JsonValue) {
  if (status !== 'complete') {
    return { status, ok: false, message: t('management_result_unknown') };
  }

  if (isFailure(result)) {
    return { status, ok: false, message: result.error };
  }

  return {
    status,
    ok: true,
    message: isString(result) ? result : null,
  };
}

function configuration(value: JsonValue, prefix = ''): Array<[string, string]> {
  if (isJsonObject(value) && !Array.isArray(value)) {
    return Object.entries(value).flatMap(([key, item]) => configuration(item, prefix ? `${prefix}.${key}` : key));
  }

  return [[prefix, isJsonArray(value) ? value.join(', ') : String(value ?? '')]];
}

type ServerAction = 'reload-bots' | 'bots';

interface DeletedUser {
  player_id: number;
  username: string;
}

const make = Effect.gen(function* () {
  const context = yield* RuntimeContext;
  const repositories = context.accounts.repositories;
  const completion = yield* RideCompletionService;
  const uploadsService = yield* UploadsService;
  const eventsService = yield* EventsService;

  const store = new ManagementRepository(context.accounts.db);

  const sessions = yield* WebSessionsService;

  let setupDigest: Buffer | null = null;

  let passwordWork = 0;

  const changingPassword = new Set<number>();

  function account(player: number) {
    const user = context.accounts.get(player);

    if (!user) {
      throw new ApplicationError({ status: 404, message: t('user_not_found_error') });
    }

    return user;
  }

  function subject(id: string, player?: number) {
    const actor = Effect.runSync(sessions.require(id, player !== undefined));

    return player === undefined ? actor : account(player);
  }

  function replay(actor: User, operation: string, action: string, fingerprint: string) {
    const prior = store.operation(actor.player_id, operation);

    if (!prior) {
      return null;
    }

    if (prior.action !== action || prior.fingerprint !== fingerprint || prior.result === null) {
      throw new ApplicationError({ status: 409, message: t('operation_changed') });
    }

    return { result: JSON.parse(prior.result) };
  }

  function publicUser(user: User) {
    const { pass_hash, auth_version: _authVersion, password_change_required, ...safe } = user;

    return {
      ...safe,
      has_password: !!pass_hash,
      password_change_required: !!password_change_required,
      connected: context.world.active(user.player_id),
      avatar: avatarVersion(user.player_id),
    };
  }

  const issueSetupKey = Effect.fn('ManagementService.issueSetupKey')(function* () {
    if (store.complete()) {
      return null;
    }
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    const bits = [...repositories.cryptoRepository.randomBytes(32)].map((v) => v.toString(2).padStart(8, '0')).join('');
    let key = '';

    for (let i = 0; i < bits.length; i += 5) {
      key += alphabet[Number.parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
    }
    setupDigest = Buffer.from(repositories.cryptoRepository.sha256(key), 'hex');

    return (key.match(/.{1,4}/g) ?? []).join('-');
  });

  function keyValid(key: string) {
    const digest = Buffer.from(repositories.cryptoRepository.sha256(key.toUpperCase().replaceAll(/[-\s]/g, '')), 'hex');

    return setupDigest !== null && repositories.cryptoRepository.timingSafeEqual(digest, setupDigest);
  }

  function checkSetupKey(key: string) {
    if (store.complete() || !keyValid(key)) {
      throw new ApplicationError({ status: 403, message: t('setup_refused') });
    }
  }

  async function passwordTask<T>(work: () => Promise<T>) {
    if (passwordWork >= 4) {
      throw new ApplicationError({ status: 503, message: t('management_retry_later') });
    }
    passwordWork++;

    try {
      return await work();
    } finally {
      passwordWork--;
    }
  }

  function oneTimePassword() {
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const letters = [...repositories.cryptoRepository.randomBytes(15)].map((byte) => alphabet[byte & 31]).join('');

    return (letters.match(/.{5}/g) ?? []).join('-');
  }

  function insert(input: (typeof newUser)['Type'], hash: string) {
    if (context.accounts.loginNameTaken(input.username)) {
      throw new ApplicationError({ status: 409, message: t('login_name_already_exists') });
    }

    const id = context.accounts.nextPlayerId();

    if (id === null) {
      throw new ApplicationError({ status: 409, message: t('user_id_space_exhausted') });
    }
    repositories.accountsRepository.insert({
      player_id: id,
      username: input.username,
      first_name: input.first_name,
      last_name: input.last_name,
      pass_hash: hash,
      password_change_required: 'one_time' in input ? 1 : 0,
    });

    return account(id);
  }

  async function setup(raw: unknown, live: () => boolean = () => true) {
    const input = Schema.decodeUnknownSync(setupRequest)(raw);
    checkSetupKey(input.key);

    const existing =
      input.mode === 'existing'
        ? 'player_id' in input
          ? context.accounts.get(input.player_id)
          : context.accounts.byUsername(input.username)
        : null;

    if (input.mode === 'existing' && existing && !existing.pass_hash) {
      throw new ApplicationError({
        status: 400,
        message: t('management_user_password_missing'),
      });
    }

    const hash = await passwordTask(async () => {
      if (input.mode === 'new') {
        return repositories.cryptoRepository.hashPassword(input.password);
      }

      if (!existing || !(await context.accounts.verify(existing, input.password))) {
        throw new ApplicationError({ status: 403, message: t('setup_refused') });
      }

      return null;
    });

    const user = store.transaction(() => {
      if (!live() || store.complete() || !keyValid(input.key)) {
        throw new ApplicationError({ status: 409, message: t('setup_refused') });
      }
      let target: User;

      if (input.mode === 'new') {
        if (hash === null) {
          throw new ApplicationError({ status: 409, message: t('setup_refused') });
        }
        target = insert(input, hash);
      } else {
        const current = existing && context.accounts.get(existing.player_id);

        if (
          !existing ||
          !current ||
          !current.enabled ||
          current.auth_version !== existing.auth_version ||
          current.pass_hash !== existing.pass_hash ||
          current.username !== existing.username
        ) {
          throw new ApplicationError({ status: 409, message: t('account_changed_retry') });
        }
        target = current;
      }

      store.update(target.player_id, { role: 'administrator' });
      store.finish();
      return account(target.player_id);
    });

    setupDigest = null;

    return user;
  }

  async function signIn(username: string, password: string) {
    const user = context.accounts.byUsername(username);

    const valid = await passwordTask(() =>
      user
        ? context.accounts.verify(user, password)
        : repositories.cryptoRepository.hashPassword(password).then(() => false),
    );

    const current = user && context.accounts.get(user.player_id);

    if (
      !user ||
      !valid ||
      !current?.enabled ||
      current.auth_version !== user.auth_version ||
      current.pass_hash !== user.pass_hash ||
      current.username !== user.username
    ) {
      throw new ApplicationError({ status: 401, message: t('management_credentials_invalid') });
    }

    return user;
  }

  async function confirm(id: string, password: string) {
    const user = Effect.runSync(sessions.require(id, true, false));
    const identity = context.accounts.identityOf(user);

    if (
      !(await passwordTask(() => context.accounts.verify(user, password))) ||
      !Effect.runSync(sessions.current(id, identity))
    ) {
      throw new ApplicationError({ status: 401, message: t('confirmation_refused') });
    }
    Effect.runSync(sessions.require(id, true, false));
    Effect.runSync(sessions.session(id)).confirmedUntil = Date.now() + 900_000;
  }

  async function changeOwnPassword(id: string, current: string | undefined, password: string) {
    const user = Effect.runSync(sessions.require(id));
    const identity = context.accounts.identityOf(user);

    if (changingPassword.has(user.player_id)) {
      throw new ApplicationError({ status: 409, message: t('management_retry_later') });
    }
    changingPassword.add(user.player_id);

    const hash = await passwordTask(async () => {
      if (user.role !== 'administrator' && !(await context.accounts.verify(user, current ?? ''))) {
        throw new ApplicationError({ status: 403, message: t('password_incorrect') });
      }

      if (
        user.password_change_required &&
        user.pass_hash &&
        (await repositories.cryptoRepository.verifyPassword(user.pass_hash, password))
      ) {
        throw new ApplicationError({ status: 400, message: t('one_time_password_reused') });
      }

      return repositories.cryptoRepository.hashPassword(password);
    }).finally(() => changingPassword.delete(user.player_id));

    store.transaction(() => {
      if (!Effect.runSync(sessions.current(id, identity))) {
        throw new ApplicationError({ status: 401, message: t('session_changed') });
      }
      store.update(user.player_id, { pass_hash: hash, password_change_required: 0 });
    });
    Effect.runSync(sessions.prune(user.player_id));
    Effect.runSync(completion.cancel(user.player_id));
  }

  function fingerprintNow(value: JsonValue) {
    const signed = repositories.cryptoRepository.signIdentity(JSON.stringify(value), context.sessions.secret);

    return signed.slice(signed.lastIndexOf('|') + 1);
  }

  async function create(id: string, raw: unknown, operation: string) {
    const input = Schema.decodeUnknownSync(newUser)(raw);
    Effect.runSync(sessions.require(id, true));
    const password = 'one_time' in input ? oneTimePassword() : input.password;
    const code = 'one_time' in input ? password : null;
    const hash = await passwordTask(() => repositories.cryptoRepository.hashPassword(password));

    return store.transaction(() => {
      const actor = Effect.runSync(sessions.require(id, true));
      const fingerprint = fingerprintNow(input);
      const prior = replay(actor, operation, 'create', fingerprint);

      if (prior) {
        return prior.result;
      }

      const user = insert(input, hash);
      const result = publicUser(user);
      store.record(actor.player_id, operation, 'create', user.player_id, fingerprint, result);

      return code ? { ...result, one_time_password: code } : result;
    });
  }

  async function mutate(id: string, targetId: number, action: string, raw: unknown) {
    const input = Schema.decodeUnknownSync(mutationRequest)(raw);
    Effect.runSync(sessions.require(id, true));

    const code = action === 'one-time-password' ? oneTimePassword() : null;
    const password = action === 'password' ? input.password : (code ?? undefined);
    const hash = password ? await passwordTask(() => repositories.cryptoRepository.hashPassword(password)) : undefined;

    let permission: Effect.Success<ReturnType<RideCompletionService['Service']['capture']>> = null;
    let committed = false;

    const result = store.transaction(() => {
      const actor = Effect.runSync(sessions.require(id, true));

      if (actor.player_id === targetId && (action === 'password' || action === 'one-time-password')) {
        throw new ApplicationError({
          status: 403,
          message: t('management_own_password_reset_blocked'),
        });
      }
      const target = account(targetId);
      const fingerprint = fingerprintNow({ action, targetId, input });
      const prior = replay(actor, input.operation, action, fingerprint);

      if (prior) {
        return prior.result;
      }

      if (target.revision !== input.revision) {
        throw new ApplicationError({ status: 409, message: t('management_user_conflict') });
      }

      if (
        target.enabled &&
        target.role === 'administrator' &&
        (action === 'disable' || (action === 'role' && input.role === 'rider')) &&
        store.administrators() <= 1
      ) {
        throw new ApplicationError({
          status: 409,
          message: t('management_last_admin_protected'),
        });
      }

      if (action === 'disable') {
        permission = Effect.runSync(completion.capture(targetId));
      }

      const values =
        action === 'password' && hash
          ? { pass_hash: hash, password_change_required: 0 }
          : action === 'one-time-password' && hash
            ? { pass_hash: hash, password_change_required: 1 }
            : action === 'role' && input.role
              ? { role: input.role }
              : action === 'disable'
                ? { enabled: 0 }
                : action === 'enable'
                  ? { enabled: 1 }
                  : action === 'revoke-sessions'
                    ? {}
                    : null;

      if (!values) {
        throw new ApplicationError({ status: 400, message: t('invalid_action') });
      }
      store.update(targetId, values);
      committed = true;

      const after = {
        ...publicUser(account(targetId)),
        completion_deadline: permission?.deadline ?? null,
      };

      store.record(actor.player_id, input.operation, action, targetId, fingerprint, after);

      return after;
    });

    if (committed) {
      Effect.runSync(sessions.prune(targetId));

      if (action === 'disable') {
        Effect.runSync(completion.grant(targetId, permission));
      } else {
        Effect.runSync(completion.cancel(targetId));
      }
    }

    return committed && code ? { ...result, one_time_password: code } : result;
  }

  const footprint = Effect.fn('ManagementService.footprint')(function* (id: string, player: number) {
    Effect.runSync(sessions.require(id, true));
    const target = account(player);
    const rides = store.footprint(player);

    return {
      player_id: player,
      revision: target.revision,
      connected: context.world.active(player),
      activities: rides.activities,
      distance_m: rides.distance,
      moving_ms: rides.moving,
      first_ride: rides.first,
      last_ride: rides.last,
    };
  });

  const remove = Effect.fn('ManagementService.remove')(function* (id: string, targetId: number, raw: unknown) {
    const input = Schema.decodeUnknownSync(deleteUserRequest)(raw);
    let removed = false;

    const result = store.transaction((): DeletedUser => {
      const actor = Effect.runSync(sessions.require(id, true));
      const fingerprint = fingerprintNow({ action: 'delete', targetId, input });
      const prior = replay(actor, input.operation, 'delete', fingerprint);

      if (prior) {
        return prior.result;
      }

      if (actor.player_id === targetId) {
        throw new ApplicationError({ status: 403, message: t('management_own_delete_blocked') });
      }
      const target = account(targetId);

      if (target.revision !== input.revision) {
        throw new ApplicationError({ status: 409, message: t('management_user_conflict') });
      }

      if (input.username.trim().toLowerCase() !== target.username.toLowerCase()) {
        throw new ApplicationError({ status: 400, message: t('management_delete_name_mismatch') });
      }

      if (context.world.active(targetId)) {
        throw new ApplicationError({ status: 409, message: t('management_active_user_delete_blocked') });
      }

      const playbacks = store.removeRider(targetId);
      repositories.systemFlagsRepository.retirePlayerId(targetId);
      repositories.jobsRepository.enqueue('rider_cleanup', { playerId: targetId, playbacks: playbacks.join(',') });
      const after = { player_id: targetId, username: target.username };
      store.record(actor.player_id, input.operation, 'delete', targetId, fingerprint, after);
      removed = true;

      return after;
    });

    if (removed) {
      Effect.runSync(sessions.prune(targetId));
      Effect.runSync(completion.cancel(targetId));
      context.profiles.invalidate(targetId);
      context.settings.forget(targetId);
    }

    return result;
  });

  const edit = Effect.fn('ManagementService.edit')(function* (id: string, player: number, raw: unknown) {
    const input = Schema.decodeUnknownSync(editUserRequest)(raw);

    return store.transaction(() => {
      const actor = Effect.runSync(sessions.require(id, true));
      const target = account(player);
      const fingerprint = fingerprintNow(input);
      const prior = replay(actor, input.operation, 'edit', fingerprint);

      if (prior) {
        return prior.result;
      }

      if (context.world.active(player)) {
        throw new ApplicationError({
          status: 409,
          message: t('management_active_user_rename_blocked'),
        });
      }

      if (target.revision !== input.revision) {
        throw new ApplicationError({ status: 409, message: t('management_user_conflict') });
      }

      if (context.accounts.loginNameTaken(input.username, player)) {
        throw new ApplicationError({ status: 409, message: t('login_name_already_exists') });
      }

      const profile = context.profiles.get(player);
      profile.firstName = input.first_name;
      profile.lastName = input.last_name;
      profile.email = input.username;
      context.profiles.save(player, profile);
      store.update(player, { username: input.username }, false);
      const result = publicUser(account(player));
      store.record(actor.player_id, input.operation, 'edit', player, fingerprint, result);

      return result;
    });
  });

  function ownProfile(id: string, player?: number) {
    const user = subject(id, player);
    const [month, day, year] = context.profiles.get(user.player_id).dob.split('/', 3);

    return {
      user: publicUser(account(user.player_id)),
      birthday: year && month && day ? `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}` : '',
      avatar: avatarVersion(user.player_id),
    };
  }

  function avatarPath(player: number) {
    return resolve(context.profiles.folder(player), 'avatarLarge.jpg');
  }

  function avatarVersion(player: number) {
    const path = avatarPath(player);

    return repositories.filesRepository.existsSync(path)
      ? Math.trunc(repositories.filesRepository.statSync(path).mtimeMs)
      : null;
  }

  const saveAvatar = Effect.fn('ManagementService.saveAvatar')(function* (
    id: string,
    image: Uint8Array,
    player?: number,
  ) {
    const user = subject(id, player);

    if (image.length < 4 || image[0] !== 0xff || image[1] !== 0xd8 || image.at(-2) !== 0xff || image.at(-1) !== 0xd9) {
      throw new ApplicationError({ status: 400, message: t('avatar_format_error') });
    }
    repositories.filesRepository.write(avatarPath(user.player_id), image);

    return { avatar: avatarVersion(user.player_id) };
  });

  const removeAvatar = Effect.fn('ManagementService.removeAvatar')(function* (id: string, player?: number) {
    const user = subject(id, player);
    const path = avatarPath(user.player_id);

    if (repositories.filesRepository.existsSync(path)) {
      repositories.filesRepository.unlinkSync(path);
    }

    return { avatar: null };
  });

  const editOwnProfile = Effect.fn('ManagementService.editOwnProfile')(function* (
    id: string,
    raw: unknown,
    targetPlayer?: number,
  ) {
    const input = Schema.decodeUnknownSync(ownProfileRequest)(raw);

    return store.transaction(() => {
      const actor = Effect.runSync(sessions.require(id, targetPlayer !== undefined));
      const player = targetPlayer ?? actor.player_id;
      const target = account(player);
      const fingerprint = fingerprintNow({ ...input, player });
      const prior = replay(actor, input.operation, 'profile', fingerprint);

      if (prior) {
        return prior.result;
      }

      if (context.world.active(player)) {
        throw new ApplicationError({
          status: 409,
          message: t('management_active_profile_edit_blocked'),
        });
      }

      if (target.revision !== input.revision) {
        throw new ApplicationError({ status: 409, message: t('management_profile_conflict') });
      }

      if (context.accounts.loginNameTaken(input.username, player)) {
        throw new ApplicationError({ status: 409, message: t('management_email_conflict') });
      }

      const profile = context.profiles.get(player);
      profile.firstName = input.first_name;
      profile.lastName = input.last_name;
      profile.email = input.username;
      profile.dob = input.birthday.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$2/$3/$1');
      context.profiles.save(player, profile);
      store.update(player, { username: input.username }, false);
      const result = ownProfile(id, targetPlayer);
      store.record(actor.player_id, input.operation, 'profile', player, fingerprint, result);

      return result;
    });
  });

  function settings(player: number) {
    return {
      revision: context.settings.revision(player),
      overrides: context.settings.read(player),
      defaults: context.config.riderDefaults,
    };
  }

  const saveSettings = Effect.fn('ManagementService.saveSettings')(function* (
    id: string,
    player: number,
    raw: unknown,
    manage: boolean = false,
  ) {
    const input = Schema.decodeUnknownSync(settingsRequest)(raw);

    return store.transaction(() => {
      const actor = Effect.runSync(sessions.require(id, manage));

      if ((manage && actor.player_id === player) || (!manage && actor.player_id !== player)) {
        throw new ApplicationError({ status: 403, message: t('own_settings_only') });
      }

      account(player);
      const fingerprint = fingerprintNow({ player, input });
      const prior = replay(actor, input.operation, 'settings', fingerprint);

      if (prior) {
        return prior.result;
      }

      context.settings.save(player, input.overrides, input.revision);
      Effect.runSync(uploadsService.revoke(player));
      const after = settings(player);
      store.record(actor.player_id, input.operation, 'settings', player, fingerprint, after);

      return after;
    });
  });

  async function serverOperation(
    id: string,
    action: ServerAction,
    raw: unknown,
    flush: () => Promise<void>,
    dispatch: { reload: () => Promise<void>; bots: (user: number, command: string) => string },
  ) {
    const input = Schema.decodeUnknownSync(serverRequest)(raw);
    let bot: { user: number; command: string } | null = null;

    if (action === 'bots') {
      if (!input.user || !input.command) {
        throw new ApplicationError({ status: 400, message: t('management_bot_command_required') });
      }
      bot = { user: input.user, command: [input.command, input.argument].filter(Boolean).join(' ') };
    }
    const fingerprint = fingerprintNow({ action, input });

    const { actor, prior } = store.transaction(() => {
      const actor = Effect.runSync(sessions.require(id, true));
      const prior = store.operation(actor.player_id, input.operation);

      if (prior) {
        if (prior.action !== action || prior.fingerprint !== fingerprint) {
          throw new ApplicationError({ status: 409, message: t('operation_changed') });
        }

        return { actor, prior };
      }

      if (bot && !context.world.active(bot.user)) {
        throw new ApplicationError({ status: 409, message: t('management_active_rider_required') });
      }
      store.intent(actor.player_id, input.operation, action, fingerprint);

      return { actor, prior: null };
    });

    if (prior) {
      return outcome(prior.status, prior.result ? decodeJson(prior.result) : null);
    }
    await flush();
    let result: JsonValue;

    try {
      Effect.runSync(sessions.require(id, true));
    } catch (error) {
      store.finishOperation(actor.player_id, input.operation, {
        error: t('management_confirmation_required'),
      });

      throw error;
    }

    try {
      if (bot) {
        result = dispatch.bots(bot.user, bot.command);
      } else {
        await dispatch.reload();
        result = true;
      }
    } catch (error) {
      context.world.lifecycle.log.error('management.operation_failed', 'Server operation failed', {
        action,
        error: error instanceof Error ? error : String(error),
      });
      result = { error: t('operation_failed') };
    }

    store.finishOperation(actor.player_id, input.operation, result);

    return outcome('complete', result);
  }

  const editEvent = Effect.fn('ManagementService.editEvent')(function* (
    session: string,
    eventId: number,
    action: string,
    raw: unknown,
  ) {
    const input = Schema.decodeUnknownSync(eventRequest)(raw);
    const actor = Effect.runSync(sessions.require(session, true));
    const fingerprint = fingerprintNow({ eventId, action, input });
    const prior = replay(actor, input.operation, action, fingerprint);

    if (prior) {
      return prior.result;
    }

    const event = Effect.runSync(eventsService.read(String(eventId)));

    if (event.updateDate !== input.revision) {
      throw new ApplicationError({ status: 409, message: t('management_event_conflict') });
    }
    const result = { id: eventId, action };

    const commit = () => {
      Effect.runSync(sessions.require(session, true));
      store.record(actor.player_id, input.operation, action, eventId, fingerprint, result);
    };

    Effect.runSync(
      action === 'delete-event'
        ? eventsService.deleteMeetup(event, commit)
        : eventsService.updateMeetup(event, decodeMeetupInput({ ...event, ...input.changes }), commit),
    );

    return result;
  });

  const worldSettings = Effect.fn('ManagementService.worldSettings')(function* () {
    const keys = new Set([
      ...context.settings.worldIds(),
      ...context.config.pelotons.map((value) => `peloton:${value.id}`),
    ]);

    return [...keys].map((id) => {
      const overrides = context.settings.world(id);

      const effective = id.startsWith('peloton:')
        ? { ...context.config.pelotons.find((value) => value.id === id.slice(8)), ...overrides }
        : blobSettings(context.config.soloBlob, Number(id.slice(5)), overrides);

      type WorldField = { name: string; kind: 'boolean' | 'number' | 'string'; value: boolean | number | string };

      const fields: Array<WorldField> = [];

      for (const [name, value] of Object.entries(effective)) {
        if (isBoolean(value)) {
          fields.push({ name, kind: 'boolean', value });
        } else if (isNumber(value)) {
          fields.push({ name, kind: 'number', value });
        } else if (isString(value)) {
          fields.push({ name, kind: 'string', value });
        }
      }

      return { id, revision: context.settings.worldRevision(id), overrides, fields };
    });
  });

  const saveWorld = Effect.fn('ManagementService.saveWorld')(function* (session: string, raw: unknown) {
    const input = Schema.decodeUnknownSync(worldRequest)(raw);

    return store.transaction(() => {
      const actor = Effect.runSync(sessions.require(session, true));
      const fingerprint = fingerprintNow(input);
      const prior = replay(actor, input.operation, 'world-settings', fingerprint);

      if (prior) {
        return prior.result;
      }

      if (input.id.startsWith('peloton:')) {
        const id = input.id.slice(8);
        const base = context.config.pelotons.find((value) => value.id === id);

        if (!base && !context.settings.worldIds().includes(input.id)) {
          throw new ApplicationError({ status: 404, message: t('unknown_peloton') });
        }
        Schema.decodeUnknownSync(configSchema)({ pelotons: [{ ...base, ...input.values, id }] });
      } else if (input.id.startsWith('blob:') && context.accounts.get(Number(input.id.slice(5)))) {
        Schema.decodeUnknownSync(configSchema)({
          soloBlob: blobSettings(context.config.soloBlob, Number(input.id.slice(5)), input.values),
        });
      } else {
        throw new ApplicationError({ status: 400, message: t('unknown_world_settings') });
      }
      context.settings.saveWorld(input.id, input.values, input.revision);

      const after = {
        id: input.id,
        revision: context.settings.worldRevision(input.id),
        overrides: context.settings.world(input.id),
      };

      store.record(actor.player_id, input.operation, 'world-settings', 0, fingerprint, after);

      return after;
    });
  });

  return {
    store,

    sessions,

    publicUser: Effect.fn('ManagementService.publicUser')(function* (user: User) {
      return publicUser(user);
    }),

    issueSetupKey,
    checkSetupKey: Effect.fn('ManagementService.checkSetupKey')(function* (key: string) {
      return checkSetupKey(key);
    }),

    setup: Effect.fn('ManagementService.setup')(function* (raw: unknown, live: () => boolean = () => true) {
      return yield* Effect.promise(() => setup(raw, live));
    }),

    signIn: Effect.fn('ManagementService.signIn')(function* (username: string, password: string) {
      return yield* Effect.promise(() => signIn(username, password));
    }),

    confirm: Effect.fn('ManagementService.confirm')(function* (id: string, password: string) {
      return yield* Effect.promise(() => confirm(id, password));
    }),
    changeOwnPassword: Effect.fn('ManagementService.changeOwnPassword')(function* (
      id: string,
      current: string | undefined,
      password: string,
    ) {
      return yield* Effect.promise(() => changeOwnPassword(id, current, password));
    }),

    create: Effect.fn('ManagementService.create')(function* (id: string, raw: unknown, operation: string) {
      return yield* Effect.promise(() => create(id, raw, operation));
    }),

    mutate: Effect.fn('ManagementService.mutate')(function* (
      id: string,
      targetId: number,
      action: string,
      raw: unknown,
    ) {
      return yield* Effect.promise(() => mutate(id, targetId, action, raw));
    }),

    footprint,

    remove,

    edit,

    ownProfile: Effect.fn('ManagementService.ownProfile')(function* (id: string, player?: number) {
      return ownProfile(id, player);
    }),
    avatarPath: Effect.fn('ManagementService.avatarPath')(function* (player: number) {
      return avatarPath(player);
    }),
    saveAvatar,

    removeAvatar,

    editOwnProfile,

    settings: Effect.fn('ManagementService.settings')(function* (player: number) {
      return settings(player);
    }),

    saveSettings,

    serverOperation: Effect.fn('ManagementService.serverOperation')(function* (
      id: string,
      action: ServerAction,
      raw: unknown,
      flush: () => Promise<void>,
      dispatch: { reload: () => Promise<void>; bots: (user: number, command: string) => string },
    ) {
      return yield* Effect.promise(() => serverOperation(id, action, raw, flush, dispatch));
    }),
    configuration: Effect.fn('ManagementService.configuration')(function* (value: JsonValue, prefix: string = '') {
      return configuration(value, prefix);
    }),

    editEvent,

    worldSettings,

    saveWorld,
  };
});

export class ManagementService extends Context.Service<ManagementService, Effect.Success<typeof make>>()(
  'zluggish/ManagementService',
) {
  static readonly layer = Layer.effect(ManagementService, make);
}
