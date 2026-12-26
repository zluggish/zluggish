import { hasCode } from '#src/errors';
import { serve } from '@hono/node-server';
import { createServer } from 'node:https';
import type { Server } from 'node:net';
import type { Hono } from 'hono';

export interface HttpListenerOptions {
  host: string;
  port: number;
  requestTimeout?: number;
  tls?: { cert: Buffer | string; key: Buffer | string };
}

export function startHttp(app: Pick<Hono, 'fetch'>, options: HttpListenerOptions) {
  const common = {
    fetch: app.fetch,
    hostname: options.host,
    port: options.port,
  };

  if (options.tls) {
    return serve({
      ...common,
      createServer,
      serverOptions: { ...options.tls, requestTimeout: options.requestTimeout },
    });
  }

  return serve({ ...common, serverOptions: { requestTimeout: options.requestTimeout } });
}

export function closeServer(server: Pick<Server, 'close'>) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error && !hasCode(error, 'ERR_SERVER_NOT_RUNNING')) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}
