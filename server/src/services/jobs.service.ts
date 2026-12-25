import { t } from '#src/i18n/index';
import { Context, Effect, Fiber, Layer } from 'effect';
import type { JobType } from '#src/enum';
import { RuntimeContext } from '#src/context';
import { JobError } from '#src/errors';
import { RunningJob } from '#src/repositories/jobs.repository';
import type { Claim } from '#src/repositories/jobs.repository';
import { SystemFlag } from '#src/repositories/system-flag.repository';

export type JobHandler = {
  concurrency: number;
  attempts: number;
  timeoutMs: number;
  excludes?: ReadonlyArray<JobType>;
  run: (job: RunningJob) => Effect.Effect<void, unknown>;
};

const leaseMs = 30_000;

const make = Effect.gen(function* () {
  const context = yield* RuntimeContext;
  const repositories = context.accounts.repositories;
  const jobs = repositories.jobsRepository;
  const handlers = new Map<JobType, JobHandler>();
  const active = new Map<JobType, number>();
  const running = new Map<number, Promise<void>>();
  const controllers = new Set<AbortController>();
  let poller: Fiber.Fiber<unknown> | null = null;
  let status: 'idle' | 'running' | 'stopped' = 'idle';
  let kicked = false;

  const paused = (type: JobType) =>
    type === 'delivery' && repositories.systemFlagsRepository.get(SystemFlag.UploadPause) !== null;

  const excluded = (type: JobType) =>
    handlers
      .entries()
      .some(
        ([other, handler]) =>
          (active.get(other) ?? 0) > 0 &&
          (handler.excludes?.includes(type) === true || handlers.get(type)?.excludes?.includes(other) === true),
      );

  function kick() {
    if (status !== 'running' || kicked) {
      return;
    }
    kicked = true;
    setImmediate(() => {
      kicked = false;
      tryPoll();
    });
  }

  function tryPoll() {
    try {
      poll();
    } catch (error) {
      context.world.lifecycle.log.warn('job.poll_failed', 'Background job poll failed', {
        error: error instanceof Error ? error : String(error),
      });
    }
  }

  function poll() {
    if (status !== 'running') {
      return;
    }
    const ready = jobs.ready();

    for (const [type, handler] of handlers) {
      if (!ready.has(type) || paused(type)) {
        continue;
      }

      while ((active.get(type) ?? 0) < handler.concurrency && !excluded(type)) {
        const claim = jobs.claim(type, leaseMs, running.keys());

        if (!claim) {
          break;
        }
        launch(claim, handler);
      }
    }
  }

  function launch(claim: Claim, handler: JobHandler) {
    active.set(claim.type, (active.get(claim.type) ?? 0) + 1);

    const run = execute(claim, handler).finally(() => {
      active.set(claim.type, (active.get(claim.type) ?? 1) - 1);
      running.delete(claim.id);
      kick();
    });

    running.set(claim.id, run);
  }

  async function execute(claim: Claim, handler: JobHandler) {
    const controller = new AbortController();
    controllers.add(controller);
    const job = new RunningJob(claim, controller.signal, jobs);
    let renewalFailure: JobError | undefined;

    const renewal = setInterval(() => {
      if (renewalFailure) {
        return;
      }
      try {
        if (!jobs.renew(claim, leaseMs)) {
          controller.abort(new JobError({ code: 'lease_lost' }));
        }
      } catch (error) {
        renewalFailure = new JobError({ code: 'lease_renewal_failed' });
        controller.abort(renewalFailure);
        context.world.lifecycle.log.warn('job.renewal_failed', 'Background job lease renewal failed', {
          jobId: claim.id,
          type: claim.type,
          error: error instanceof Error ? error : String(error),
        });
      }
    }, leaseMs / 3);

    const timeout = setTimeout(() => controller.abort(new JobError({ code: 'timeout' })), handler.timeoutMs);

    try {
      await Effect.runPromise(handler.run(job));

      if (renewalFailure) {
        throw renewalFailure;
      }

      if (!job.done) {
        job.commit();
      }
    } catch (error) {
      const code = error instanceof JobError ? error.code : error instanceof Error ? error.name : 'error';
      const retry = !(error instanceof JobError) || error.retry;

      context.world.lifecycle.log.warn('job.failed', 'Background job failed', {
        jobId: claim.id,
        type: claim.type,
        attempts: claim.attempts,
        code,
        error: error instanceof Error ? error : String(error),
      });

      try {
        if (status === 'stopped') {
          jobs.retry(claim, code, 0);
        } else if (retry && claim.attempts < handler.attempts) {
          jobs.retry(claim, code, Math.min(3_600_000, 1000 * 4 ** claim.attempts));
        } else {
          jobs.fail(claim, code);
        }
      } catch (storeError) {
        context.world.lifecycle.log.warn('job.result_failed', 'Background job result could not be saved', {
          jobId: claim.id,
          type: claim.type,
          error: storeError instanceof Error ? storeError : String(storeError),
        });
      }
    } finally {
      clearInterval(renewal);
      clearTimeout(timeout);
      controllers.delete(controller);
    }
  }

  async function drainNow() {
    const before = status;
    status = 'running';

    try {
      for (;;) {
        poll();

        if (running.size === 0) {
          return;
        }
        await Promise.all(running.values());
      }
    } finally {
      if (status === 'running') {
        status = before;
      }
    }
  }

  jobs.notify = kick;

  return {
    register: Effect.fn('JobsService.register')(function* (type: JobType, handler: JobHandler) {
      handlers.set(type, handler);
    }),

    start: Effect.fn('JobsService.start')(function* (intervalMs: number = 1000) {
      if (status === 'stopped' || poller) {
        return;
      }
      status = 'running';
      poller = yield* Effect.sleep(intervalMs).pipe(
        Effect.andThen(Effect.sync(tryPoll)),
        Effect.forever,
        Effect.forkDetach,
      );
      tryPoll();
    }),

    busy: Effect.fn('JobsService.busy')(function* () {
      if (running.size > 0) {
        return true;
      }
      const ready = jobs.ready();

      return handlers.keys().some((type) => ready.has(type) && !paused(type));
    }),

    run: Effect.fn('JobsService.run')(function* (claim: Claim) {
      const handler = handlers.get(claim.type);

      if (!handler) {
        return yield* Effect.die(new Error(t('jobs_handler_missing')));
      }

      yield* Effect.promise(() => execute(claim, handler));
    }),

    drain: Effect.fn('JobsService.drain')(function* () {
      yield* Effect.promise(drainNow);
    }),

    close: Effect.fn('JobsService.close')(function* () {
      status = 'stopped';

      if (poller) {
        yield* Fiber.interrupt(poller);
      }
      poller = null;

      for (const controller of controllers) {
        controller.abort(new JobError({ code: 'shutdown' }));
      }
      yield* Effect.promise(() => Promise.allSettled(running.values()));
    }),
  };
});

export class JobsService extends Context.Service<JobsService, Effect.Success<typeof make>>()('zluggish/JobsService') {
  static readonly layer = Layer.effect(JobsService, make);
}
