import { startDns } from '#src/node/network/dns';
import type { Question } from 'dns-packet';
import { decode, encode, RECURSION_DESIRED } from 'dns-packet';
import assert from 'node:assert/strict';
import type { Socket } from 'node:dgram';
import { createSocket } from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

function send(client: Socket, port: number, id: number, questions: Array<Question>) {
  client.send(encode({ type: 'query', id, flags: RECURSION_DESIRED, questions }), port, '127.0.0.1');
}

async function ask(client: Socket, port: number, id: number, question: Question) {
  const received = once(client, 'message');
  send(client, port, id, [question]);
  const [bytes] = await received;
  const response = decode(bytes);
  assert.equal(response.id, id);

  return response.answers?.map((answer) => (answer.type === 'A' || answer.type === 'AAAA' ? answer.data : null));
}

await test(
  'DNS redirects Zwift hosts, filters address families and survives malformed packets',
  { timeout: 5000 },
  async (t) => {
    const listener = startDns('192.0.2.42', '127.0.0.1', 0);
    await once(listener.socket, 'listening');
    t.after(() => listener.close());
    const client = createSocket('udp4');
    t.after(() => client.close());
    const port = listener.socket.address().port;
    client.send(Buffer.from([255]), port, '127.0.0.1');

    const names = ['SECURE.ZWIFT.COM.', 'us-or-rly101.zwift.com', 'cdn.zwift.com', 'launcher.zwift.com'];
    for (const [index, name] of names.entries()) {
      assert.deepEqual(await ask(client, port, 40 + index, { type: 'A', name }), ['192.0.2.42']);
    }
    assert.deepEqual(await ask(client, port, 50, { type: 'AAAA', name: 'secure.zwift.com' }), []);
  },
);

await test(
  'DNS caches upstream answers and resolves IPv6 redirects without upstream access',
  { timeout: 5000 },
  async (t) => {
    const upstream = t.mock.method(Resolver.prototype, 'resolve4', () => Promise.resolve(['192.0.2.7']));
    const listener = startDns('2001:db8::1', '127.0.0.1', 0);
    await once(listener.socket, 'listening');
    t.after(() => listener.close());
    const client = createSocket('udp4');
    t.after(() => client.close());
    const port = listener.socket.address().port;

    for (const id of [1, 2]) {
      assert.deepEqual(await ask(client, port, id, { type: 'A', name: 'example.test' }), ['192.0.2.7']);
      assert.deepEqual(await ask(client, port, id + 10, { type: 'AAAA', name: 'secure.zwift.com' }), ['2001:db8::1']);
    }

    assert.equal(upstream.mock.callCount(), 1);
  },
);

await test(
  'DNS keeps answering redirected and cached names while upstream lookups are stuck',
  { timeout: 5000 },
  async (t) => {
    const { promise: stuck, resolve: release } = Promise.withResolvers<Array<string>>();
    const upstream = t.mock.method(Resolver.prototype, 'resolve4', (name: string) =>
      name === 'cached.test' ? Promise.resolve(['192.0.2.9']) : stuck,
    );
    const listener = startDns('192.0.2.42', '127.0.0.1', 0);
    await once(listener.socket, 'listening');
    t.after(() => listener.close());
    t.after(() => release([]));
    const client = createSocket('udp4');
    t.after(() => client.close());
    const port = listener.socket.address().port;

    assert.deepEqual(await ask(client, port, 1, { type: 'A', name: 'cached.test' }), ['192.0.2.9']);

    for (let index = 0; index < 64; index++) {
      send(client, port, 100 + index, [{ type: 'A', name: `slow-${index}.invalid` }]);
    }
    while (upstream.mock.callCount() < 65) {
      await setImmediate();
    }

    // A query with several questions is dropped rather than resolved one by one.
    send(client, port, 200, [
      { type: 'A', name: 'slow-a.invalid' },
      { type: 'A', name: 'slow-b.invalid' },
    ]);
    // With every slot held, a further upstream name is dropped without another lookup.
    send(client, port, 201, [{ type: 'A', name: 'slow-extra.invalid' }]);

    assert.deepEqual(await ask(client, port, 2, { type: 'A', name: 'secure.zwift.com' }), ['192.0.2.42']);
    assert.deepEqual(await ask(client, port, 3, { type: 'A', name: 'cached.test' }), ['192.0.2.9']);
    assert.equal(upstream.mock.callCount(), 65);
  },
);
