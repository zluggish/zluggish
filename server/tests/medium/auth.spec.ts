import { ACCESS_SECONDS, REFRESH_SECONDS } from '#src/services/browser-session.service';
import { createHmac } from 'node:crypto';
import { ManagementService } from '#src/services/management.service';
import { decodeOwned } from '#src/schema';
import { Schema } from 'effect';
import { mediumBrowser, mediumFixture, mediumWeb } from '#tests/medium/support';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { responseStatus } from '#tests/support/html';

const tokenPath = '/auth/realms/zwift/protocol/openid-connect/token';
const tokenSchema = Schema.Struct({ access_token: Schema.String, refresh_token: Schema.String });

await test('credential login rejects wrong, missing and unknown credentials without issuing tokens', async (t) => {
  const f = await mediumFixture(t);
  await f.accounts.changePassword(f.rider.player_id, 'secret');

  for (const fields of [
    { username: f.rider.username, password: 'wrong' },
    { username: f.rider.username, password: '' },
    { username: 'missing@example.test', password: 'secret' },
    { username: f.other.username, password: '' },
  ]) {
    const response = await f.app.request(tokenPath, { method: 'POST', body: new URLSearchParams(fields) });
    assert.equal(response.status, 401);
    const body = await response.text();
    assert.equal(body.includes('access_token'), false);
  }

  const response = await f.app.request(tokenPath, {
    method: 'POST',
    body: new URLSearchParams({ username: f.rider.username, password: 'secret' }),
  });

  assert.equal(response.status, 200);
  const tokens = Schema.decodeUnknownSync(tokenSchema)(await response.json());

  const profile = await f.app.request('/api/profiles/me', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });

  assert.equal(profile.status, 200);
  assert.equal(f.sessions.bearer(tokens.access_token)?.player_id, f.rider.player_id);
});

await test('malformed and forged session identities are rejected by API and token exchange', async (t) => {
  const f = await mediumFixture(t);
  const valid = f.sessions.tokens(f.rider, f.tokens).refresh_token;
  const parts = valid.split('.');

  const payload = decodeOwned(
    Schema.StructWithRest(Schema.Struct({ session_cookie: Schema.String }), [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
  )(JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString()));

  payload.session_cookie = `${f.other.player_id}:${f.other.auth_version}|forged`;
  const forged = `${parts[0]}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${parts[2]}`;

  for (const token of ['garbage', 'header.e30.signature', 'header.bm90LWpzb24.signature', forged]) {
    const profile = await f.app.request('/api/profiles/me', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(profile.status, 401);

    for (const fields of [{ refresh_token: token }, { code: `zwift_refresh_token${token}` }]) {
      const response = await f.app.request(tokenPath, { method: 'POST', body: new URLSearchParams(fields) });
      assert.equal(response.status, 401);
    }
  }

  const response = await f.app.request(tokenPath, { method: 'POST', body: new URLSearchParams({ code: valid }) });
  assert.equal(response.status, 401);
});

await test('password reset validates current password and confirmation before changing credentials', async (t) => {
  const f = await mediumFixture(t);
  await f.accounts.changePassword(f.rider.player_id, 'original');
  const rider = f.accounts.get(f.rider.player_id);
  assert.ok(rider);
  const headers = f.headers(rider);

  for (const [current, confirmation, status] of [
    ['wrong', 'new', 403],
    ['original', 'different', 400],
  ] as const) {
    const response = await f.app.request('/api/users/password-reset/', {
      method: 'POST',
      headers,
      body: new URLSearchParams({ current_password: current, 'password-new': 'new', 'password-confirm': confirmation }),
    });

    assert.equal(response.status, status);
    assert.deepEqual(f.accounts.get(rider.player_id), rider);
    const profile = await f.app.request('/api/profiles/me', { headers });
    assert.equal(profile.status, 200);
  }

  const response = await f.app.request('/api/users/password-reset/', {
    method: 'POST',
    headers,
    body: new URLSearchParams({ current_password: 'original', 'password-new': 'new', 'password-confirm': 'new' }),
  });

  assert.equal(response.status, 204);
  const updated = f.accounts.get(rider.player_id);
  assert.ok(updated);
  assert.equal(updated.auth_version, rider.auth_version + 1);
  assert.equal(await f.accounts.verify(updated, 'original'), false);
  assert.equal(await f.accounts.verify(updated, 'new'), true);
  const profile = await f.app.request('/api/profiles/me', { headers });
  assert.equal(profile.status, 401);
});

await test('setting a password revokes all of that rider’s sessions and refresh tokens only', async (t) => {
  const f = await mediumFixture(t);
  const one = await mediumBrowser(f);
  const two = await mediumBrowser(f);
  const other = await mediumBrowser(f, f.other);
  const tokens = f.sessions.tokens(f.rider, f.tokens);

  const web = mediumWeb(f, f.rider);
  const rejected = await web.request('/api/me/password', 'POST', { current_password: 'wrong', password: 'secret' });
  assert.equal(rejected.status, 403);
  assert.equal(f.accounts.get(f.rider.player_id)?.auth_version, f.rider.auth_version);

  const response = await web.request('/api/me/password', 'POST', {
    current_password: 'test-password',
    password: 'secret',
  });

  assert.equal(response.status, 200);

  for (const browser of [one, two]) {
    const profile = await browser.request('/api/profiles/me');
    assert.equal(profile.status, 401);
  }

  const otherBrowser = await other.request('/api/profiles/me');
  const otherToken = await f.request('/api/profiles/me', {}, f.other);

  const revoked = await f.app.request('/api/profiles/me', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });

  assert.equal(otherBrowser.status, 200);
  assert.equal(otherToken.status, 200);
  assert.equal(revoked.status, 401);

  const refresh = await f.app.request(tokenPath, {
    method: 'POST',
    body: new URLSearchParams({ refresh_token: tokens.refresh_token }),
  });

  assert.equal(refresh.status, 401);
});

await test('one rider’s parallel password changes leave password slots for other users’ sign-ins', async (t) => {
  const f = await mediumFixture(t);
  const management = f.effects.runSync(ManagementService);
  const crypto = f.accounts.repositories.cryptoRepository;
  const verify = crypto.verifyPassword.bind(crypto);
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  t.after(() => release());
  let waiting = 0;

  // Wrong current passwords stay in flight until released, like a slow password check.
  t.mock.method(crypto, 'verifyPassword', async (hash: string | null, password: string) => {
    if (password === 'wrong') {
      waiting++;
      await held;
    }

    return verify(hash, password);
  });

  const web = mediumWeb(f, f.rider);
  let settled = 0;

  const changes = Array.from({ length: 8 }, async () => {
    try {
      return await responseStatus(
        web.request('/api/me/password', 'POST', { current_password: 'wrong', password: 'secret' }),
      );
    } finally {
      settled++;
    }
  });

  // Every change has either been answered or is holding a password slot.
  while (settled + waiting < 8) {
    await setImmediate();
  }

  assert.equal(waiting, 1);
  const other = await f.effects.runPromise(management.signIn(f.other.username, 'test-password'));
  assert.equal(other.player_id, f.other.player_id);

  release();
  const statuses = await Promise.all(changes);
  assert.deepEqual(
    statuses.toSorted((a, b) => a - b),
    [403, 409, 409, 409, 409, 409, 409, 409],
  );
});

await test('an administrator changes their own password without the current one', async (t) => {
  const f = await mediumFixture(t);
  const management = f.effects.runSync(ManagementService);

  await f.effects.runPromise(
    management.setup({
      mode: 'existing',
      key: f.effects.runSync(management.issueSetupKey())!,
      username: f.rider.username,
      password: 'test-password',
    }),
  );

  const administrator = f.accounts.get(f.rider.player_id)!;
  const response = await mediumWeb(f, administrator).request('/api/me/password', 'POST', { password: 'secret' });
  assert.equal(response.status, 200);
  assert.equal(await f.accounts.verify(f.accounts.get(administrator.player_id)!, 'secret'), true);

  const rider = await mediumWeb(f, f.other).request('/api/me/password', 'POST', { password: 'secret' });
  assert.equal(rider.status, 403);
});

await test('failed account creation rolls back rows and folders and leaves the service usable', async (t) => {
  const f = await mediumFixture(t);
  const before = f.accounts.list();
  const nextId = Math.max(...before.map((rider) => rider.player_id)) + 1;

  for (const name of ['', ' '.repeat(3), 'x'.repeat(101)]) {
    await assert.rejects(f.accounts.create(name, 'test-password'), /Enter a name/);
  }
  await assert.rejects(f.accounts.create('Duplicate', 'test-password', f.rider.username));
  assert.deepEqual(f.accounts.list(), before);
  assert.equal(f.accounts.db.isTransaction, false);
  assert.equal(existsSync(resolve(f.accounts.storage, String(nextId))), false);

  const created = await f.accounts.create('  New   Rider  ', 'test-password');
  assert.equal(created.player_id, nextId);
  assert.equal(created.first_name, 'New');
  assert.equal(created.last_name, 'Rider');
  assert.equal(created.role, 'rider');
  assert.equal(existsSync(resolve(f.accounts.storage, String(nextId))), true);
});

await test('launcher handoff exchanges its refresh credential for API access', async (t) => {
  const f = await mediumFixture(t);
  const browser = await mediumBrowser(f);
  const launch = await browser.request('/ride');
  assert.equal(launch.status, 302);
  const location = launch.headers.get('Location');
  assert.ok(location);
  assert.ok(location.startsWith('http://zwift/?code=zwift_refresh_token'));
  const code = new URL(location).searchParams.get('code');
  assert.ok(code);
  const response = await f.app.request(tokenPath, { method: 'POST', body: new URLSearchParams({ code }) });
  assert.equal(response.status, 200);
  const tokens = Schema.decodeUnknownSync(tokenSchema)(await response.json());
  const profile = await f.app.request('/api/profiles/me', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  assert.equal(profile.status, 200);
});

await test('game token lifetimes and purposes survive the Zwift template and nosecret wrapper', async (t) => {
  const f = await mediumFixture(t);
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => now);
  const issued = now;
  const tokens = f.sessions.tokens(f.rider, f.tokens);
  const payloadSchema = Schema.StructWithRest(identityClaims(), [Schema.Record(Schema.String, Schema.Json)]);
  const decode = (token: string) =>
    Schema.decodeUnknownSync(payloadSchema)(JSON.parse(Buffer.from(token.split('.', 2)[1]!, 'base64url').toString()));
  const wrap = (payload: ReturnType<typeof decode>) => {
    const header = tokens.access_token.split('.', 1)[0]!;
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const data = `${header}.${body}`;

    return `${data}.${createHmac('sha256', 'nosecret').update(data).digest('base64url')}`;
  };
  const profile = async (token: string, status: number) => {
    const response = await f.app.request('/api/profiles/me', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, status);
  };
  const exchange = async (token: string, status: number) => {
    for (const fields of [{ refresh_token: token }, { code: `zwift_refresh_token${token}` }]) {
      const response = await f.app.request(tokenPath, { method: 'POST', body: new URLSearchParams(fields) });
      assert.equal(response.status, status);
      if (status !== 200) {
        continue;
      }
      const renewed = Schema.decodeUnknownSync(tokenSchema)(await response.json());
      assert.equal(f.sessions.bearer(renewed.access_token)?.player_id, f.rider.player_id);
    }
  };

  assert.equal(tokens.expires_in, ACCESS_SECONDS);
  assert.equal(tokens.refresh_expires_in, REFRESH_SECONDS);
  for (const [token, template, purpose, seconds] of [
    [tokens.access_token, f.tokens.access, 'Bearer', ACCESS_SECONDS],
    [tokens.refresh_token, f.tokens.refresh, 'Refresh', REFRESH_SECONDS],
  ] as const) {
    const body = decode(token);
    const original = JSON.parse(Buffer.from(template.split('.', 2)[1]!, 'base64url').toString());
    assert.equal(body.typ, purpose);
    assert.equal(body.iat, issued / 1000);
    assert.equal(body.exp, issued / 1000 + seconds);
    for (const key of ['iss', 'aud', 'azp', 'sub', 'realm_access', 'resource_access']) {
      assert.deepEqual(body[key], original[key]);
    }
  }
  assert.equal(tokens.id_token, f.tokens.id);
  await profile(tokens.access_token, 200);
  await profile(tokens.refresh_token, 401);
  await exchange(tokens.access_token, 401);
  await exchange(tokens.refresh_token, 200);

  const access = decode(tokens.access_token);
  const refresh = decode(tokens.refresh_token);
  for (const body of [
    { ...access, exp: 1 },
    { ...access, exp: access.exp + REFRESH_SECONDS },
    { ...access, iat: access.iat - 1 },
    { ...refresh, typ: 'Bearer' },
    {
      ...access,
      session_cookie: f.sessions.accounts.repositories.cryptoRepository.signIdentity(
        f.accounts.identityOf(f.rider),
        f.sessions.secret,
      ),
    },
  ]) {
    await profile(wrap(body), 401);
  }
  await exchange(wrap({ ...access, typ: 'Refresh' }), 401);
  await exchange(wrap({ ...refresh, exp: refresh.exp + REFRESH_SECONDS }), 401);

  now = issued + ACCESS_SECONDS * 1000 - 1;
  await profile(tokens.access_token, 200);
  now++;
  await profile(tokens.access_token, 401);
  // Editing the public wrapper cannot extend the authenticated deadline.
  await profile(wrap({ ...access, exp: access.exp + REFRESH_SECONDS }), 401);
  await exchange(tokens.refresh_token, 200);
  now = issued + REFRESH_SECONDS * 1000 - 1;
  await exchange(tokens.refresh_token, 200);
  now++;
  await exchange(tokens.refresh_token, 401);
  await exchange(wrap({ ...refresh, exp: refresh.exp + REFRESH_SECONDS }), 401);
});

function identityClaims() {
  return Schema.Struct({ session_cookie: Schema.String, exp: Schema.Number, iat: Schema.Number, typ: Schema.String });
}

await test('game password routes share throttling while refresh and remembered login still work', async (t) => {
  const f = await mediumFixture(t);
  const browser = await mediumBrowser(f);
  const tokens = f.sessions.tokens(f.rider, f.tokens);
  const verify = t.mock.method(f.accounts, 'verify', () => Promise.resolve(false));

  for (let i = 0; i < 9; i++) {
    const response = await f.app.request(tokenPath, {
      method: 'POST',
      body: new URLSearchParams({ username: f.rider.username.toUpperCase(), password: 'wrong' }),
    });
    assert.equal(response.status, 401);
  }
  const blocked = await browser.form('/login/', {
    player_id: String(f.rider.player_id),
    step: 'password',
    password: 'test-password',
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('Retry-After'), '60');
  assert.equal(verify.mock.callCount(), 9);
  const blockedToken = await f.app.request(tokenPath, {
    method: 'POST',
    body: new URLSearchParams({ username: f.rider.username, password: 'test-password' }),
  });
  assert.equal(blockedToken.status, 429);
  assert.equal(blockedToken.headers.get('Retry-After'), '60');
  const refresh = await f.app.request(tokenPath, {
    method: 'POST',
    body: new URLSearchParams({ refresh_token: tokens.refresh_token }),
  });
  assert.equal(refresh.status, 200);
  const opened = f.sessions.open();
  const remembered = await f.app.request('/login/', {
    method: 'POST',
    headers: {
      Cookie: `zluggish_session=${opened.id}; zluggish_remember_${f.rider.player_id}=${f.sessions.remember(f.rider)}`,
    },
    body: new URLSearchParams({ csrf_token: opened.session.csrf, player_id: String(f.rider.player_id) }),
  });
  assert.equal(remembered.status, 302);
  assert.equal(verify.mock.callCount(), 9);
});

await test('overlapping password requests reject before hashing and release slots after errors', async (t) => {
  const f = await mediumFixture(t);
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const verify = t.mock.method(f.accounts, 'verify', async () => {
    started.resolve();
    await pending.promise;
    throw new Error('hash failure');
  });
  const request = () =>
    f.app.request(tokenPath, {
      method: 'POST',
      body: new URLSearchParams({ username: f.rider.username, password: 'wrong' }),
    });
  const first = request();
  await started.promise;
  const blocked = await request();
  assert.equal(blocked.status, 429);
  assert.equal(verify.mock.callCount(), 1);
  pending.resolve();
  const failed = await first;
  assert.equal(failed.status, 500);
  verify.mock.mockImplementation(() => Promise.resolve(false));
  const retried = await request();
  assert.equal(retried.status, 401);
});

await test('unknown usernames and forged forwarding headers cannot bypass peer limits', async (t) => {
  const f = await mediumFixture(t);
  const verify = t.mock.method(f.accounts, 'verify', () => Promise.resolve(true));
  for (let i = 0; i < 31; i++) {
    const response = await f.app.request(tokenPath, {
      method: 'POST',
      headers: { 'X-Forwarded-For': `192.0.2.${i}`, 'X-Real-IP': `192.0.2.${i}` },
      body: new URLSearchParams({ username: `unknown-${i}`, password: 'wrong' }),
    });
    assert.equal(response.status, i < 30 ? 401 : 429);
  }
  assert.equal(verify.mock.callCount(), 0);
});

await test('game password change shares the password attempt limits', async (t) => {
  const f = await mediumFixture(t);
  const headers = f.headers(f.rider);
  const verify = t.mock.method(f.accounts, 'verify', () => Promise.resolve(false));
  const change = () =>
    f.app.request('/api/users/password-reset/', {
      method: 'POST',
      headers,
      body: new URLSearchParams({ current_password: 'wrong', 'password-new': 'new', 'password-confirm': 'new' }),
    });

  for (let i = 0; i < 10; i++) {
    const response = await change();
    assert.equal(response.status, 403);
  }
  const blocked = await change();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('Retry-After'), '60');
  assert.equal(verify.mock.callCount(), 10);
  assert.equal(f.accounts.get(f.rider.player_id)?.auth_version, f.rider.auth_version);
});

await test('overlapping game password changes reject before hashing', async (t) => {
  const f = await mediumFixture(t);
  const headers = f.headers(f.rider);
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const verify = t.mock.method(f.accounts, 'verify', async () => {
    started.resolve();
    await pending.promise;

    return false;
  });
  const change = () =>
    f.app.request('/api/users/password-reset/', {
      method: 'POST',
      headers,
      body: new URLSearchParams({ current_password: 'wrong', 'password-new': 'new', 'password-confirm': 'new' }),
    });
  const first = change();
  await started.promise;
  const blocked = await change();
  assert.equal(blocked.status, 429);
  assert.equal(verify.mock.callCount(), 1);
  pending.resolve();
  const finished = await first;
  assert.equal(finished.status, 403);
});
