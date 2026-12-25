import { t } from '#src/i18n/index';
import { Context, Effect, Layer } from 'effect';
import { RuntimeContext } from '#src/context';
import { MessageService } from '#src/services/message.service';

export interface Bridge {
  send(content: string, sender?: string): void;
  online(id: bigint, joining: boolean): void;
  close(): Promise<void>;
}

export interface ChatTransport {
  deliver(content: string, sender: string): Promise<void>;
  presence(count: number): void;
  close(): Promise<void>;
}

export interface ChatSettings {
  readonly helpMessage: string;
  readonly announcePlayers: boolean;
}

const make = Effect.gen(function* () {
  const context = yield* RuntimeContext;
  const messages = yield* MessageService;

  const open = Effect.fn('ChatService.open')(function* (
    transport: ChatTransport,
    name: string,
    settings: () => ChatSettings,
  ) {
    let pending = 0;
    let stopped = false;

    const send = (content: string, sender = t('server')) => {
      if (stopped || pending >= 100) {
        return;
      }
      pending++;
      void transport
        .deliver(content, sender)
        .catch((error: unknown) => {
          context.world.lifecycle.log.warn(`${name.toLowerCase()}.delivery_failed`, `${name} delivery failed`, {
            error: error instanceof Error ? error.name : typeof error,
          });
        })
        .finally(() => {
          pending--;
        });
    };

    return {
      get closed() {
        return stopped;
      },

      relay(author: string, content: string) {
        const current = settings();

        if (content === '!online') {
          const count = context.world.online.size;
          send(t('rider_online', { value1: count, value2: count === 1 ? '' : 's' }));
        } else if (content === '!ping') {
          send('pong');
        } else if (content === '!help' && current.helpMessage) {
          send(current.helpMessage);
        } else if (!content.startsWith('!')) {
          Effect.runSync(messages.sendMessage(content.slice(0, 2000), undefined, author));
        }
      },

      send,

      online: (id: bigint, joining: boolean) => {
        transport.presence(context.world.online.size);

        if (!settings().announcePlayers) {
          return;
        }
        const profile = context.profiles.get(Number(id));
        send(joining ? t('riding') : t('leaving'), `${profile.firstName} ${profile.lastName}`);
      },

      close: async () => {
        stopped = true;
        await transport.close();
      },
    };
  });

  return { open };
});

export class ChatService extends Context.Service<ChatService, Effect.Success<typeof make>>()('zluggish/ChatService') {
  static readonly layer = Layer.effect(ChatService, make);
}
