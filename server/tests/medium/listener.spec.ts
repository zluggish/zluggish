import { CertificateRepository } from '#src/repositories/certificate.repository';
import { startHttp } from '#src/node/network/http';
import { getConnInfo } from '@hono/node-server/conninfo';
import { runtimeFixture } from '#tests/support/runtime';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Schema } from 'effect';

await test('Node adapter serves HTTPS, binary bodies, forms, and actual peer addresses', async (t) => {
  const app = new Hono();
  app.get('/peer', (c) => c.text(getConnInfo(c).remote.address ?? ''));
  app.post('/binary', async (c) => c.body(new Uint8Array(await c.req.arrayBuffer())));
  app.post('/form', async (c) => c.json(await c.req.parseBody()));
  const tls = await new CertificateRepository().create({ serverId: '0123456789ab', years: 5, now: new Date() });

  const server = startHttp(app, {
    host: '127.0.0.1',
    port: 0,
    tls,
  });

  t.after(
    () =>
      new Promise<void>((done, fail) => {
        server.close((error) => (error ? fail(error) : done()));
      }),
  );

  if (!server.listening) {
    await once(server, 'listening');
  }
  const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Finite }))(server.address());

  const send = (path: string, body?: Uint8Array, contentType = 'application/octet-stream') =>
    new Promise<Buffer>((done, fail) => {
      const response = request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: body ? 'POST' : 'GET',
          ca: tls.cert,
          servername: 'us-or-rly101.zwift.com',
          headers: {
            'Content-Type': contentType,
            'X-Forwarded-For': '198.51.100.1',
          },
        },
        (incoming) => {
          const chunks: Array<Buffer> = [];
          incoming.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
          });
          incoming.on('end', () => done(Buffer.concat(chunks)));
          incoming.on('error', fail);
        },
      );

      response.on('error', fail);
      response.end(body);
    });

  const response1 = await send('/peer');
  assert.equal(response1.toString(), '127.0.0.1');
  const binary = Buffer.from([0, 255, 2, 0]);
  assert.deepEqual(await send('/binary', binary), binary);

  const form = Buffer.from('--test\r\nContent-Disposition: form-data; name="name"\r\n\r\nRider\r\n--test--\r\n');

  const response2 = await send('/form', form, 'multipart/form-data; boundary=test');
  assert.deepEqual(JSON.parse(response2.toString()), { name: 'Rider' });
});

const respond = (client: ClientRequest) =>
  new Promise<IncomingMessage>((done, fail) => {
    client.once('response', done).once('error', fail).end();
  });

await test('file responses leave no file open after HEAD requests and aborted downloads', async (t) => {
  const f = runtimeFixture(t);
  const size = 8 * 1024 * 1024;
  mkdirSync(resolve(f.config.storageDir, 'mochi'));
  writeFileSync(resolve(f.config.storageDir, 'mochi/large.png'), new Uint8Array(size));
  const { filesRepository } = f.accounts.repositories;
  const opened = t.mock.method(filesRepository, 'createReadStream', filesRepository.createReadStream);
  const server = startHttp(f.app, { host: '127.0.0.1', port: 0 });

  t.after(
    () =>
      new Promise<void>((done, fail) => {
        server.close((error) => (error ? fail(error) : done()));
      }),
  );

  if (!server.listening) {
    await once(server, 'listening');
  }
  const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Finite }))(server.address());
  const url = `http://127.0.0.1:${port}/mochi/large.png`;

  for (const [range, status, length] of [
    [undefined, 200, size],
    ['bytes=10-19', 206, 10],
  ] as const) {
    const head = httpRequest(url, { method: 'HEAD', agent: false, headers: range ? { Range: range } : {} });
    const response = await respond(head);
    response.resume();
    await once(response, 'end');
    assert.equal(response.statusCode, status);
    assert.equal(response.headers['content-length'], String(length));
    assert.equal(response.headers['content-type'], 'image/png');
  }
  assert.equal(opened.mock.callCount(), 0);

  const midway = httpRequest(url, { agent: false });
  const response = await respond(midway);
  await once(response, 'data');
  midway.destroy();

  const early = httpRequest(url, { agent: false }).end();
  early.on('error', () => {});
  await once(early, 'finish');
  early.destroy();

  for (let i = 0; i < 100 && opened.mock.calls.some((call) => !call.result?.closed); i++) {
    await sleep(20);
  }
  assert.ok(opened.mock.callCount() > 0);
  assert.ok(opened.mock.calls.every((call) => call.result?.closed));
});
