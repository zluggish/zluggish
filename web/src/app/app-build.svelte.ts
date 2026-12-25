import { t } from '../lib/i18n/index';

export class AppBuild<Status extends { activity: { state: string } | null }> {
  admin = $state<Status | null>(null);

  failure = $state('');

  notice = $state('');

  working = $state(false);

  upload = $state<{ name: string; size: number; sent: number; rate: number | null; startedAt: number } | null>(null);

  readonly #running = $derived(this.admin?.activity?.state === 'running');

  readonly busy = $derived(!!this.upload || this.#running);

  readonly #load: () => Promise<Status>;

  readonly #loadError: string;

  #sample = { at: 0, bytes: 0 };

  constructor(load: () => Promise<Status>, loadError: string) {
    this.#load = load;
    this.#loadError = loadError;

    $effect(() => {
      if (!this.#running) {
        return undefined;
      }

      const timer = setInterval(() => void this.refresh(), 1000);

      return () => clearInterval(timer);
    });
  }

  async refresh() {
    try {
      this.admin = await this.#load();
      this.failure = '';
    } catch (error) {
      this.failure = error instanceof Error ? error.message : this.#loadError;
    }
  }

  async act(work: () => Promise<Status>, done = '') {
    if (this.working) {
      return;
    }
    this.working = true;
    this.notice = '';
    this.failure = '';

    try {
      this.admin = await work();
      this.notice = done;
    } catch (error) {
      this.failure = error instanceof Error ? error.message : t('request_error');
    } finally {
      this.working = false;
    }
  }

  startUpload(file: File) {
    this.upload = { name: file.name, size: file.size, sent: 0, rate: null, startedAt: Date.now() };
    this.#sample = { at: performance.now(), bytes: 0 };
  }

  sent(bytes: number) {
    if (!this.upload) {
      return;
    }

    const at = performance.now();
    const seconds = (at - this.#sample.at) / 1000;
    let { rate } = this.upload;

    if (seconds >= 0.5) {
      const measured = (bytes - this.#sample.bytes) / seconds;
      rate = rate === null ? measured : rate * 0.8 + measured * 0.2;
      this.#sample = { at, bytes };
    }

    this.upload = { ...this.upload, sent: Math.max(this.upload.sent, bytes), rate };
  }
}
