import { LoggingRepository } from '#src/repositories/logging.repository';
import type { Answer } from 'dns-packet';
import { decode, encode, RECURSION_DESIRED } from 'dns-packet';
import { createSocket } from 'node:dgram';
import type { RemoteInfo } from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';

const redirected = new Set(['secure.zwift.com', 'us-or-rly101.zwift.com', 'cdn.zwift.com', 'launcher.zwift.com']);

export function startDns(advertisedIp: string, host: string, port = 53, log = new LoggingRepository()) {
  const socket = createSocket(host.includes(':') ? 'udp6' : 'udp4');
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  resolver.setServers(['1.1.1.1', '1.0.0.1']);
  // Redirected names and fresh cache hits never wait; only upstream lookups take one of 64 slots.
  const cache = new Map<string, { ip: string; expires: number }>();
  let pending = 0;

  async function resolveUpstream(name: string, type: 'A' | 'AAAA') {
    if (pending >= 64) {
      return;
    }
    pending++;

    try {
      return (type === 'A' ? await resolver.resolve4(name) : await resolver.resolve6(name))[0] ?? null;
    } catch {
      return null;
    } finally {
      pending--;
    }
  }

  async function handleMessage(bytes: Buffer, peer: RemoteInfo) {
    if (bytes.length > 4096) {
      return;
    }

    try {
      const query = decode(bytes);

      // Stub resolvers send one question per query, which bounds each datagram to one upstream lookup.
      const [question, ...extra] = query.questions ?? [];

      if (query.type !== 'query' || !question || extra.length > 0) {
        return;
      }
      const answers: Array<Answer> = [];

      if (question.type === 'A' || question.type === 'AAAA') {
        const name = question.name.toLowerCase().replace(/\.$/, '');
        let ip: string | null | undefined = redirected.has(name) ? advertisedIp : undefined;

        if (!ip) {
          const key = `${name}:${question.type}`;
          const cached = cache.get(key);

          if (cached && cached.expires > Date.now()) {
            ip = cached.ip;
          } else {
            ip = await resolveUpstream(name, question.type);

            if (ip === undefined) {
              // Every upstream slot is busy; drop the query so the client retries.
              return;
            }

            if (ip) {
              if (cache.size >= 10_000) {
                cache.clear();
              }
              cache.set(key, { ip, expires: Date.now() + 3_600_000 });
            }
          }
        }

        if (ip && isIP(ip) === (question.type === 'A' ? 4 : 6)) {
          answers.push({
            type: question.type,
            name: question.name,
            class: 'IN',
            ttl: 3600,
            data: ip,
          });
        }
      }

      socket.send(
        encode({
          type: 'response',
          id: query.id,
          flags: (query.flags ?? 0) & RECURSION_DESIRED,
          questions: query.questions,
          answers,
        }),
        peer.port,
        peer.address,
      );
    } catch {
      /* Malformed DNS questions do not terminate the listener. */
    }
  }

  socket.on('message', (bytes, peer) => {
    void handleMessage(bytes, peer);
  });
  let listening = false;
  socket.once('listening', () => {
    listening = true;
  });
  socket.on('error', (error) => {
    if (listening) {
      log.error('network.dns_failed', 'DNS listener failed', { error });
    }
  });
  socket.bind(port, host);

  return {
    socket,
    close: () => {
      resolver.cancel();

      return new Promise<void>((resolve) => {
        socket.close(resolve);
      });
    },
  };
}
