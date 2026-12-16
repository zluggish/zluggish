import { t } from './i18n/shared';
import { writable } from 'svelte/store';
import { z } from 'zod';

const jsonObject = z.record(z.string(), z.json());

export type JsonObject = z.output<typeof jsonObject>;

export const connection = writable({ unavailable: false, checking: false, retryIn: 0 });

export class ConnectionError extends Error {
  constructor() {
    super(t('connection_connection_error'));
  }
}

let unavailable = false;
let checking = false;
let failures = 0;
let retryAt = 0;

function publish() {
  connection.set({ unavailable, checking, retryIn: Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) });
}

function disconnected() {
  if (!unavailable) {
    retryAt = Date.now() + 1000;
  }
  unavailable = true;
  publish();
}

function requestSignal(signal: RequestInit['signal']) {
  const timeout = AbortSignal.timeout(30_000);

  if (!signal) {
    return timeout;
  }

  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([signal, timeout]);
  }

  if (signal.aborted) {
    return signal;
  }

  const controller = new AbortController();
  const options = { once: true, signal: controller.signal };
  signal.addEventListener('abort', () => controller.abort(signal.reason), options);
  timeout.addEventListener('abort', () => controller.abort(timeout.reason), options);

  return controller.signal;
}

export async function request(url: string, init: RequestInit = {}) {
  let response: Response;

  try {
    response = await fetch(url, { ...init, signal: requestSignal(init.signal) });
  } catch (error) {
    if (init.signal?.aborted) {
      throw error;
    }
    disconnected();
    throw new ConnectionError();
  }

  if (response.status >= 500 && !response.headers.get('Content-Type')?.startsWith('application/json')) {
    disconnected();
    throw new ConnectionError();
  }

  return response;
}

export async function requestJson(url: string, init: RequestInit = {}) {
  const response = await request(url, init);

  try {
    const body = jsonObject.parse(await response.json());

    return { response, body };
  } catch (error) {
    if (init.signal?.aborted) {
      throw error;
    }
    disconnected();
    throw new ConnectionError();
  }
}

export async function checkConnection() {
  if (checking) {
    return;
  }
  checking = true;
  publish();

  try {
    const response = await fetch('/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const healthy = z.object({ name: z.literal('zluggish'), status: z.literal('ok') }).safeParse(await response.json());

    if (!response.ok || !healthy.success) {
      throw new Error(t('unavailable'));
    }
    unavailable = false;
    failures = 0;
    retryAt = Date.now() + 30_000;
  } catch {
    unavailable = true;
    retryAt = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)) * (0.8 + Math.random() * 0.4);
  } finally {
    checking = false;
    publish();
  }
}

export function monitorConnection() {
  const tick = () => {
    publish();

    if (Date.now() >= retryAt && !document.hidden) {
      void checkConnection();
    }
  };

  const resume = () => {
    void checkConnection();
  };

  const interval = setInterval(tick, 1000);
  window.addEventListener('online', resume);
  window.addEventListener('focus', resume);
  tick();

  return () => {
    clearInterval(interval);
    window.removeEventListener('online', resume);
    window.removeEventListener('focus', resume);
  };
}
