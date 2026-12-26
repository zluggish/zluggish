import { packageVersion } from '#src/config/load';
import { createGameApp } from '#src/http/app';
import { FeatureRequestSchema, FeatureResponseSchema } from '#src/protocol/generated/variants_pb';
import { runtimeFixture } from '#tests/support/runtime';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const metadata = {
  gameInfo: '{"gameInfoHash":"abc"}',
  gameInfoHash: 'abc',
  variants: '{"variants":[{"name":"enabled","value":true}]}',
};

await test('public metadata routes preserve response values and content types', async (t) => {
  const app = createGameApp(metadata, runtimeFixture(t));
  const version = await app.request('/api/game_info/version');
  assert.deepEqual(await version.json(), { version: 'abc' });
  const info = await app.request('/api/game_info');
  assert.equal(info.headers.get('Content-Type'), 'application/json');
  assert.equal(await info.text(), metadata.gameInfo);
  const health = await app.request('/health');
  assert.deepEqual(await health.json(), { name: 'zluggish', version: packageVersion(), status: 'ok' });
});

await test('machine variant endpoint consumes and returns protobuf, including unknown names', async (t) => {
  const request = toBinary(
    FeatureRequestSchema,
    create(FeatureRequestSchema, {
      params: [{ param: ['enabled', 'missing'] }],
    }),
  );

  const response = await createGameApp(metadata, runtimeFixture(t)).request('/experimentation/v1/machine-id-variant', {
    method: 'POST',
    body: request,
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'text/html; charset=utf-8');

  const decoded = fromBinary(FeatureResponseSchema, new Uint8Array(await response.arrayBuffer()));

  assert.equal(decoded.variants[0]?.value, true);
  assert.equal(decoded.variants[1]?.name, 'missing');
});

await test('variant responses that echo request names cannot run as a document in a browser', async (t) => {
  const request = toBinary(
    FeatureRequestSchema,
    create(FeatureRequestSchema, { params: [{ param: ['<i>markup</i>'] }] }),
  );

  const response = await createGameApp(metadata, runtimeFixture(t)).request('/experimentation/v1/machine-id-variant', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Origin: 'https://other.invalid' },
    body: request,
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox; frame-ancestors 'none'");
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(
    fromBinary(FeatureResponseSchema, new Uint8Array(await response.arrayBuffer())).variants[0]?.name,
    '<i>markup</i>',
  );
});

await test('machine variant endpoint answers each repeated name once', async (t) => {
  const request = toBinary(
    FeatureRequestSchema,
    create(FeatureRequestSchema, {
      params: [{ param: Array.from({ length: 1000 }, () => 'enabled') }, { param: ['missing', 'enabled', 'missing'] }],
    }),
  );

  const response = await createGameApp(metadata, runtimeFixture(t)).request('/experimentation/v1/machine-id-variant', {
    method: 'POST',
    body: request,
  });

  assert.equal(response.status, 200);

  const decoded = fromBinary(FeatureResponseSchema, new Uint8Array(await response.arrayBuffer()));

  assert.deepEqual(
    decoded.variants.map((variant) => variant.name),
    ['enabled', 'missing'],
  );
});

await test('machine variant endpoint rejects oversized requests', async (t) => {
  const request = toBinary(
    FeatureRequestSchema,
    create(FeatureRequestSchema, {
      params: [{ param: Array.from({ length: 8000 }, (_, index) => `flag_${index}`) }],
    }),
  );

  assert.ok(request.length > 64 * 1024);

  const response = await createGameApp(metadata, runtimeFixture(t)).request('/experimentation/v1/machine-id-variant', {
    method: 'POST',
    body: request,
  });

  assert.equal(response.status, 413);
});

await test('malformed binary input fails without a stack trace', async (t) => {
  const response = await createGameApp(metadata, runtimeFixture(t)).request('/experimentation/v1/machine-id-variant', {
    method: 'POST',
    body: new Uint8Array([255]),
  });

  assert.equal(response.status, 400);
  assert.equal(await response.text(), 'Invalid request');
});

await test('malformed protobuf and missing required fields return 400 without changing stored data', async (t) => {
  const f = runtimeFixture(t);
  const user = await f.accounts.create('Invalid Input', 'test-password');
  const headers = { Authorization: `Bearer ${f.sessions.tokens(user, f.tokens).access_token}` };

  for (const path of ['/api/segment-results', `/api/profiles/${user.player_id}/in-game-fields`, '/api/users/login']) {
    const response = await f.app.request(path, {
      method: path.includes('in-game-fields') ? 'PUT' : 'POST',
      headers,
      body: new Uint8Array([255]),
    });

    assert.equal(response.status, 400, path);
    assert.equal(await response.text(), 'Invalid request');
  }

  const missing = await f.app.request('/api/segment-results', { method: 'POST', headers, body: new Uint8Array() });
  assert.equal(missing.status, 400);
  assert.equal(f.accounts.db.prepare('SELECT count(*) AS count FROM segment_result').get()?.count, 0);
  assert.equal(f.profiles.get(user.player_id).firstName, 'Invalid');
});

await test('unexpected failures are logged while responses omit error details', async (t) => {
  const f = runtimeFixture(t);
  const user = await f.accounts.create('Broken Profile', 'test-password');
  f.accounts.repositories.riderDocuments.put(user.player_id, 'profile.bin', new Uint8Array([255]));
  const logged = t.mock.method(console, 'error', () => {});

  const response = await f.app.request('/api/profiles/me', {
    headers: { Authorization: `Bearer ${f.sessions.tokens(user, f.tokens).access_token}` },
  });

  assert.equal(response.status, 500);
  assert.equal(await response.text(), 'Request failed');
  assert.equal(logged.mock.callCount(), 1);
  const line = String(logged.mock.calls[0]?.arguments[0]);
  assert.match(line, /ERROR Request failed unexpectedly\n/);
  assert.ok(f.world.lifecycle.log.recentEntries().some((entry) => /http\.failed .*requestId/.test(entry)));
  assert.doesNotMatch(line, /Bearer|access_token|profile.bin/);
});
