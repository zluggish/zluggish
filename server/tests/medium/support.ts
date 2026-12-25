import { ActivitySchema } from '#src/protocol/generated/activity_pb';
import type { Activity } from '#src/protocol/generated/activity_pb';
import { ActivitiesService } from '#src/services/activities.service';
import { DocumentsService } from '#src/services/documents.service';
import { ManagementService } from '#src/services/management.service';
import { UploadsService } from '#src/services/uploads.service';
import { WebSessionsService } from '#src/services/web-session.service';
import type { WebSession } from '#src/services/web-session.service';
import { inputValue } from '#tests/support/html';
import { Schema } from 'effect';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { DescMessage, MessageInitShape } from '@bufbuild/protobuf';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { runtimeFixture } from '#tests/support/runtime';
import type { createGameApp } from '#src/http/app';
import { createWebApp } from '#src/http/web-app';
import type { User } from '#src/repositories/accounts.repository';
import type { UploadProvider } from '#src/enum';
import type { JsonValue } from '#src/dtos/management.dto';
import { activityFolder } from '#src/activity-storage';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const fit = readFileSync(new URL('../fixtures/ride.fit', import.meta.url));

export async function mediumFixture(
  t: TestContext,
  publicUrl: string | null = null,
  webEnabled = true,
  web: Parameters<typeof runtimeFixture>[3] = {},
) {
  const network = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('Unexpected external request in medium test');
  });

  t.after(() => assert.equal(network.mock.callCount(), 0, 'External providers must be explicitly mocked'));
  const f = runtimeFixture(t, publicUrl, webEnabled, web);
  const empty = { apkmirror: null, apkpure: null, errors: { apkmirror: null, apkpure: null } };
  writeFileSync(
    resolve(f.config.storageDir, 'app-releases.json'),
    JSON.stringify({
      enabled: false,
      checkedAt: null,
      apps: { zwift: empty, companion: empty },
    }),
  );
  const rider = await f.accounts.create('Medium Rider', 'test-password');
  const other = await f.accounts.create('Other Rider', 'test-password');
  const headers = (user = rider) => ({ Authorization: `Bearer ${f.sessions.tokens(user, f.tokens).access_token}` });

  const request = (path: string, init: RequestInit = {}, user = rider) => {
    const requestHeaders = new Headers(headers(user));

    for (const [name, value] of new Headers(init.headers)) {
      requestHeaders.set(name, value);
    }

    return f.app.request(path, { ...init, headers: requestHeaders });
  };

  return { ...f, rider, other, headers, request };
}

export function binary<S extends DescMessage>(schema: S, value: Parameters<typeof create<S>>[1]) {
  return { headers: { 'Content-Type': 'application/x-protobuf-lite' }, body: toBinary(schema, create(schema, value)) };
}

export async function decode<S extends DescMessage>(response: Response, schema: S, status = 200) {
  assert.equal(response.status, status);

  return fromBinary(schema, new Uint8Array(await response.arrayBuffer()));
}

export function launcherBrowser(app: ReturnType<typeof createGameApp>) {
  const jar = new Map<string, string>();
  let csrf = '';

  const request = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Cookie', Array.from(jar, ([name, value]) => `${name}=${value}`).join('; '));
    const response = await app.request(path, { ...init, headers });

    for (const set of response.headers.getSetCookie()) {
      const pair = set.split(';', 1)[0] ?? '';
      const name = pair.slice(0, pair.indexOf('='));
      const value = pair.slice(pair.indexOf('=') + 1);

      if (value && !/max-age=0/i.test(set)) {
        jar.set(name, value);
      } else {
        jar.delete(name);
      }
    }
    csrf = inputValue(await response.clone().text(), 'csrf_token') ?? csrf;

    return response;
  };

  const form = (path: string, fields: Record<string, string> = {}, init: RequestInit = {}) =>
    request(path, {
      ...init,
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: csrf,
        ...fields,
      }),
    });

  return { jar, request, form };
}

export async function mediumBrowser(f: Awaited<ReturnType<typeof mediumFixture>>, rider = f.rider) {
  const { request, form } = launcherBrowser(f.app);

  const picker = await request('/login/');
  assert.equal(picker.status, 200);

  const selected = await form('/login/', {
    player_id: String(rider.player_id),
    step: 'password',
    password: 'test-password',
  });

  assert.equal(selected.status, 302);
  const dashboard = await request(selected.headers.get('Location')!);
  assert.equal(dashboard.status, 200);

  return { request, form };
}

export function gatedBody(bytes: Uint8Array) {
  const { promise: reading, resolve: started } = Promise.withResolvers<void>();
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const half = bytes.length >> 1;
  let sent = false;

  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(bytes.slice(0, half));
          started();

          return;
        }
        await released;
        controller.enqueue(bytes.slice(half));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );

  return { body, reading, release: () => release() };
}

export function mediumWeb(f: ReturnType<typeof runtimeFixture>, rider: User) {
  const app = createWebApp(f);

  const { id, session } = f.effects.runSync(
    WebSessionsService.use((sessions) => sessions.create(f.accounts.identityOf(rider))),
  );

  const headersFor = (data: unknown, csrf = session.csrf) => {
    const headers = new Headers({
      Cookie: `zluggish_web_session=${id}`,
      Origin: f.config.network.web.publicUrl ?? 'http://local:8080',
      'X-CSRF-Token': csrf,
    });

    if (data instanceof Uint8Array) {
      headers.set('Content-Type', 'application/octet-stream');
    } else if (!(data instanceof FormData)) {
      headers.set('Content-Type', 'application/json');
    }

    return headers;
  };

  const request = (
    path: string,
    method = 'GET',
    data?: FormData | Uint8Array<ArrayBuffer> | Record<string, JsonValue>,
    csrf = session.csrf,
  ) =>
    app.request(`http://local:8080${path}`, {
      method,
      headers: headersFor(data, csrf),
      ...(data && {
        body: data instanceof FormData || data instanceof Uint8Array ? data : JSON.stringify(data),
      }),
    });

  const hold = (path: string, method: string, data: Uint8Array<ArrayBuffer> | Record<string, JsonValue>) => {
    const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(JSON.stringify(data));
    const { body, reading, release } = gatedBody(bytes);
    const headers = headersFor(data);
    headers.set('Content-Length', String(bytes.length));
    const init = { method, headers, body, duplex: 'half' };

    return {
      response: app.request(`http://local:8080${path}`, init),
      reading,
      release,
    };
  };

  return { app, request, hold, id, session, cookie: `zluggish_web_session=${id}` };
}

export async function anonymousPost(app: ReturnType<typeof createWebApp>) {
  const origin = 'http://local:8080';
  const state = await app.request(`${origin}/api/setup`);
  const { csrf } = Schema.decodeUnknownSync(Schema.Struct({ csrf: Schema.String }))(await state.json());
  const cookie = state.headers.getSetCookie()[0]!.split(';', 1)[0]!;

  return (path: string, data: Record<string, JsonValue>, peer?: string, headers: Record<string, string> = {}) =>
    app.request(
      origin + path,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
          Cookie: cookie,
          'X-CSRF-Token': csrf,
          ...headers,
        },
        body: JSON.stringify(data),
      },
      peer && { incoming: { socket: { remoteAddress: peer, remotePort: 12_345, remoteFamily: 'IPv4' } } },
    );
}

export function activityFolderOf(
  f: Pick<ReturnType<typeof runtimeFixture>, 'accounts' | 'profiles'>,
  activity: number | bigint,
) {
  const stored = f.accounts.repositories.activitiesRepository.storageDirectory(activity);
  assert.ok(stored, `activity ${activity} exists`);

  return activityFolder(f.profiles.folder(stored.player), stored.directory);
}

type Runtime = Pick<ReturnType<typeof runtimeFixture>, 'accounts' | 'effects'>;

export function storeActivity(f: Runtime, player: number, activity: Activity) {
  const stored = create(ActivitySchema, {
    ...activity,
    playerId: BigInt(player),
    courseId: activity.courseId || 6n,
    startDate: activity.startDate || '2026-11-01T10:00:00Z',
    endDate: activity.endDate || '2026-11-01T11:00:00Z',
  });

  return Number(f.accounts.repositories.protobufRepository.insert('activity', ActivitySchema, stored));
}

export async function deliver(f: Runtime, player: number, activity: number, provider: UploadProvider) {
  await f.effects.runPromise(UploadsService.use((uploads) => uploads.request(player, activity, provider, false)));
  const delivery = f.accounts.repositories.uploadsRepository.get(activity, provider);
  assert.ok(delivery);

  return delivery;
}

export async function administrator(
  f: Runtime,
  fields: Partial<Record<'username' | 'first_name' | 'last_name' | 'password', string>> = {},
): Promise<{ service: ManagementService['Service']; owner: User; opened: { id: string; session: WebSession } }> {
  const service = f.effects.runSync(ManagementService);

  const owner = await f.effects.runPromise(
    service.setup({
      mode: 'new',
      key: f.effects.runSync(service.issueSetupKey())!,
      username: 'owner',
      first_name: 'First',
      last_name: 'Rider',
      password: 'test-password',
      ...fields,
    }),
  );
  const opened = f.effects.runSync(service.sessions.create(f.accounts.identityOf(owner)));

  return { service, owner, opened };
}

export async function completedActivity(
  f: Awaited<ReturnType<typeof mediumFixture>>,
  fields: MessageInitShape<typeof ActivitySchema> = {},
) {
  const data = {
    playerId: BigInt(f.rider.player_id),
    courseId: 6n,
    name: 'Watopia loop',
    startDate: new Date().toISOString(),
    distanceInMeters: 3000,
    fitFilename: 'ride.fit',
    fit,
    ...fields,
  };

  const response = await f.request(`/api/profiles/${f.rider.player_id}/activities`, {
    method: 'POST',
    ...binary(ActivitySchema, data),
  });

  const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(await response.json());
  f.effects.runSync(
    ActivitiesService.use((service) => service.finalize(create(ActivitySchema, { ...data, id: BigInt(id) }))),
  );

  return id;
}

export function connectGarmin(f: Awaited<ReturnType<typeof mediumFixture>>) {
  for (const [name, tokens] of [
    ['garth/oauth1_token.json', { oauth_token: 't', oauth_token_secret: 's' }],
    [
      'garth/oauth2_token.json',
      {
        scope: '',
        jti: '',
        token_type: 'Bearer',
        access_token: 'a',
        refresh_token: 'r',
        expires_in: 3600,
        refresh_token_expires_in: 7200,
        expires_at: 9_999_999_999,
        refresh_token_expires_at: 9_999_999_999,
      },
    ],
  ] as const) {
    f.effects.runSync(DocumentsService.use((service) => service.put(f.rider.player_id, name, JSON.stringify(tokens))));
  }
}
