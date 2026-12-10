import { t } from '#src/i18n/index';
import { RideCompletionService } from '#src/services/ride-completion.service';
import { DocumentsService } from '#src/services/documents.service';
import type { Runtime } from '#src/http/runtime';
import type { InitializationVector } from '#src/node/network/packet';
import { decodePacket, encodePacket, FrameDecoder } from '#src/node/network/packet';
import {
  ClientToServerSchema,
  PlayerStateSchema,
  ServerToClientSchema,
} from '#src/protocol/generated/udp-node-msgs_pb';
import type { Relay } from '#src/world/state';
import { expired, RelayLimitError, worldTime } from '#src/world/state';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { createSocket } from 'node:dgram';
import type { Socket } from 'node:net';
import { createServer } from 'node:net';

export function startRideListeners(runtime: Runtime) {
  const { world, config } = runtime;
  const clients = new Map<string, bigint>();
  const host = config.network.host;

  const udp = createSocket((config.network.udp.host ?? host).includes(':') ? 'udp6' : 'udp4');

  let udpListening = false;
  udp.once('listening', () => {
    udpListening = true;
  });
  udp.on('error', (error) => {
    if (udpListening) {
      world.lifecycle.log.error('network.udp_failed', 'UDP listener failed', { error });
    }
  });
  udp.on('message', (data, address) => {
    try {
      const endpoint = `${address.address}:${address.port}`;
      const flags = data[0] ?? 0;

      const id = clients.get(endpoint) ?? (flags & 4 && data.length >= 5 ? BigInt(data.readUInt32BE(1)) : null);

      if (id === null) {
        return;
      }
      const relay = world.relays.get(id);

      if (!relay) {
        return;
      }

      runtime.effects.runSync(RideCompletionService.use((service) => service.protectRelay(Number(id), relay, true)));
      const iv: InitializationVector = {
        device: 1,
        channel: 1,
        connection: relay.udpConnection,
        sequence: relay.udpRead,
      };

      const decoded = decodePacket(data, relay.key, iv);

      const incoming = fromBinary(ClientToServerSchema, decoded.payload.subarray(1));

      if (incoming.playerId !== id) {
        return;
      }

      relay.acceptUdp(decoded.iv.connection, decoded.fields.connection, decoded.iv.sequence);
      clients.set(endpoint, id);
      world.lifecycle.connected(id);

      runtime.effects.runSync(RideCompletionService.use((service) => service.touch(Number(id))));

      if (incoming.state) {
        world.receive(id, incoming.state);
      }

      // Legacy protobuf exposes an empty message for an omitted state. Reply to
      // these authenticated packets too, without inventing riding presence.
      const state = incoming.state ?? create(PlayerStateSchema);

      for (const payload of world.responses(id, state, incoming.worldTime)) {
        const sequence = relay.nextUdp();

        const packet = encodePacket(
          payload,
          relay.key,
          { device: 1, channel: 2, connection: relay.udpConnection, sequence },
          { sequence },
        );

        udp.send(packet, address.port, address.address);
      }
    } catch (error) {
      if (error instanceof RelayLimitError) {
        world.lifecycle.diagnostic('network.relay_connection_limit', error.message, true);
      } else {
        world.lifecycle.diagnostic('network.udp_rejected', t('dropped_invalid_datagram'));
      }
      /* Malformed/unordered datagrams must not terminate the ride listener. */
    }
  });
  udp.bind(config.network.udp.port, config.network.udp.host ?? host);

  const sockets = new Set<Socket>();
  // Validated socket ownership is the connection generation. Accept -> identify ->
  // validate -> activate (superseding old owner) -> close. Every send/tick/close
  // checks ownership; TCP close alone never removes relay credentials or ends a ride.
  const active = new Map<bigint, Socket>();
  world.disconnect = (id) => active.get(id)?.destroy();

  const tcp = createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.setTimeout(30_000, () => socket.destroy());
    const framing = new FrameDecoder();
    let playerId: bigint | null = null;
    let ownerRelay: Relay | null = null;
    let timer: NodeJS.Timeout | null = null;

    const send = (payload: Uint8Array) => {
      const relay = playerId === null ? null : world.relays.get(playerId);

      if (!relay || relay !== ownerRelay || socket.destroyed || playerId === null || active.get(playerId) !== socket) {
        return;
      }

      if (socket.writableLength > 1024 * 1024) {
        socket.destroy();

        return;
      }

      // Channel 4 has a one-byte header and a four-byte authentication tag.
      // Drop unrepresentable messages without consuming a sequence number.
      if (payload.length > 0xff_ff - 5) {
        world.lifecycle.diagnostic('network.tcp_oversized', t('dropped_oversized_relay_message'));

        return;
      }
      try {
        const packet = encodePacket(
          payload,
          relay.key,
          {
            device: 1,
            channel: 4,
            connection: relay.tcpConnection,
            sequence: relay.nextTcp(),
          },
          {},
        );

        const length = Buffer.alloc(2);
        length.writeUInt16BE(packet.length);
        socket.write(Buffer.concat([length, packet]));
      } catch {
        socket.destroy();
      }
    };

    socket.on('data', (chunk) => {
      try {
        for (const packet of framing.push(Buffer.from(chunk))) {
          const first = playerId === null;

          if (playerId !== null && active.get(playerId) !== socket) {
            throw new Error(t('superseded_relay_connection'));
          }

          if (playerId === null) {
            if (!((packet[0] ?? 0) & 4) || packet.length < 5) {
              throw new Error(t('missing_relay_identity'));
            }

            playerId = BigInt(packet.readUInt32BE(1));
            const id = Number(playerId);

            const rider = runtime.accounts.get(id);

            if (
              !rider ||
              (!rider.enabled && !runtime.effects.runSync(RideCompletionService.use((service) => service.relay(id))))
            ) {
              throw new Error(t('unknown_rider'));
            }

            // The stored relay key lets a restarted server accept the existing session.
            const current = world.relays.get(playerId);

            if (current && rider.enabled) {
              runtime.effects.runSync(RideCompletionService.use((service) => service.protectRelay(id, current, true)));
              runtime.effects.runSync(
                RideCompletionService.use((service) => service.persistRelay(id, current.key, rider.auth_version)),
              );
            } else {
              const key = runtime.effects.runSync(
                DocumentsService.use((documents) => documents.get(id, 'encryption_key.bin')),
              );

              if (
                key &&
                rider.enabled &&
                runtime.effects.runSync(
                  DocumentsService.use((documents) => documents.text(id, 'relay-auth-version')),
                ) === String(rider.auth_version)
              ) {
                const restored = world.login(playerId, key);
                runtime.effects.runSync(RideCompletionService.use((service) => service.protectRelay(id, restored)));
              }
            }
          }

          const relay = playerId === null ? null : world.relays.get(playerId);

          if (!relay || (!first && relay !== ownerRelay)) {
            throw new Error(t('missing_relay_key'));
          }

          runtime.effects.runSync(
            RideCompletionService.use((service) => service.protectRelay(Number(playerId), relay, true)),
          );
          const decoded = decodePacket(packet, relay.key, {
            device: 1,
            channel: 3,
            connection: relay.tcpConnection,
            sequence: first ? 0 : relay.tcpRead,
          });

          const incoming = fromBinary(ClientToServerSchema, decoded.payload.subarray(2));

          if (incoming.playerId !== playerId) {
            throw new Error(t('mismatched_relay_identity'));
          }
          const account = runtime.accounts.get(Number(playerId));

          if (
            !account?.enabled &&
            !runtime.effects.runSync(RideCompletionService.use((service) => service.relay(Number(playerId))))
          ) {
            throw new Error(t('relay_revoked'));
          }

          const hello = first || decoded.iv.connection !== relay.tcpConnection;

          if (hello) {
            relay.acceptTcp(decoded.iv.connection, true, decoded.iv.sequence);
            ownerRelay = relay;
            const previous = active.get(playerId);

            world.lifecycle.log.verbose('network.tcp_connected', t('validated_relay_connection'), {
              playerId,
              replaced: !!previous && previous !== socket,
            });

            if (previous && previous !== socket) {
              previous.destroy();
            }
            active.set(playerId, socket);

            const ip =
              socket.remoteAddress === '127.0.0.1' || socket.remoteAddress === '::1'
                ? socket.remoteAddress
                : config.server.advertisedIp;

            const addresses = [
              { lbRealm: 1, lbCourse: 6, ip, port: config.network.udp.port },
              { lbRealm: 0, lbCourse: 0, ip, port: config.network.udp.port },
            ];

            const response = create(ServerToClientSchema, {
              playerId,
              worldTime: 0n,
              udpConfig: {
                relayAddresses: addresses,
                ucF2: 10,
                ucF3: 30,
                ucF4: 3,
              },
              udpConfigVod1: {
                relayAddressesVod: addresses.map((address) => ({
                  lbRealm: address.lbRealm,
                  lbCourse: address.lbCourse,
                  relayAddresses: [address],
                })),
                port: config.network.udp.port,
              },
            });

            send(toBinary(ServerToClientSchema, response));

            if (!timer) {
              timer = setInterval(() => {
                try {
                  if (playerId === null || active.get(playerId) !== socket) {
                    return;
                  }
                  const updates = world.updates.get(playerId) ?? [];
                  const phone = world.phones.get(playerId);

                  if (phone) {
                    send(toBinary(ServerToClientSchema, phone));
                    world.phones.delete(playerId);
                  }

                  world.updates.delete(playerId);

                  let response = create(ServerToClientSchema, {
                    serverRealm: 1n,
                    playerId,
                    worldTime: worldTime(),
                  });

                  for (const update of updates) {
                    response.updates.push(update);

                    if (toBinary(ServerToClientSchema, response).length > 0xff_ff - 5) {
                      response.updates.pop();
                      send(toBinary(ServerToClientSchema, response));
                      response = create(ServerToClientSchema, {
                        playerId,
                        worldTime: worldTime(),
                        updates: [update],
                      });
                    }

                    if (!(toBinary(ServerToClientSchema, response).length >= 1300)) {
                      continue;
                    }

                    send(toBinary(ServerToClientSchema, response));
                    response = create(ServerToClientSchema, {
                      playerId,
                      worldTime: worldTime(),
                    });
                  }

                  send(toBinary(ServerToClientSchema, response));
                } catch {
                  world.lifecycle.diagnostic('network.tcp_send_failed', t('closed_failed_relay_stream'));
                  socket.destroy();
                }
              }, 1000);
            }
          } else {
            relay.acceptTcp(decoded.iv.connection, false, decoded.iv.sequence);

            if (incoming.subsSegments.length > 0) {
              send(
                toBinary(
                  ServerToClientSchema,
                  create(ServerToClientSchema, {
                    serverRealm: 1n,
                    playerId,
                    worldTime: worldTime(),
                    ackSubsSegm: incoming.subsSegments,
                  }),
                ),
              );
            }
          }
          runtime.effects.runSync(RideCompletionService.use((service) => service.touch(Number(playerId))));
          world.lifecycle.connected(playerId);
        }
      } catch (error) {
        if (error instanceof RelayLimitError) {
          world.lifecycle.diagnostic('network.relay_connection_limit', error.message, true);
        } else {
          world.lifecycle.diagnostic('network.tcp_rejected', t('closed_invalid_relay_stream'));
        }
        socket.destroy();
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      world.lifecycle.log.verbose('network.tcp_closed', t('relay_socket_closed'), {
        playerId,
        superseded: playerId !== null && active.get(playerId) !== socket,
      });
      sockets.delete(socket);

      if (playerId !== null && active.get(playerId) === socket) {
        active.delete(playerId);
      }

      if (timer) {
        clearInterval(timer);
      }
    });
  });

  tcp.listen(config.network.tcp.port, config.network.tcp.host ?? host);

  const cleanup = setInterval(() => {
    world.lifecycle.prune();

    for (const [id, state] of world.online) {
      if (expired(state)) {
        world.logout(id, 'inactivity_timeout');
      }
    }

    for (const [endpoint, id] of clients) {
      if (!world.relays.has(id)) {
        clients.delete(endpoint);
      }
    }
  }, 5000);

  let closing: Promise<void> | null = null;

  return {
    tcp,
    udp,
    close: () =>
      (closing ??= Promise.try(async () => {
        world.disconnect = undefined;
        world.lifecycle.close();
        clearInterval(cleanup);

        for (const socket of sockets) {
          socket.destroy();
        }
        await Promise.all([
          new Promise<void>((resolve, reject) => {
            tcp.close((error) => {
              if (error && (!('code' in error) || error.code !== 'ERR_SERVER_NOT_RUNNING')) {
                reject(error);
              } else {
                resolve();
              }
            });
          }),
          new Promise<void>((resolve) => {
            udp.close(resolve);
          }),
        ]);
      })),
  };
}
