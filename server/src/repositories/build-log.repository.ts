import type { LoggingRepository } from '#src/repositories/logging.repository';
import { ToolchainProcessError } from '#src/repositories/toolchain.repository';
import { performance } from 'node:perf_hooks';

function tail(output: string, lines = 6) {
  return output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-lines)
    .join('\n');
}

const since = (from: number) => Math.round(performance.now() - from);

export class BuildLog {
  private startedAt = 0;

  private stepStartedAt = 0;

  private current: string | null = null;

  constructor(
    private readonly log: LoggingRepository,
    private readonly prefix: string,
    private readonly app: string,
  ) {}

  started(kind: string, steps: ReadonlyArray<string>) {
    this.startedAt = performance.now();
    this.stepStartedAt = this.startedAt;
    this.current = steps[0] ?? null;
    this.log.info(`${this.prefix}.job_started`, `Started a ${this.app} ${kind} job`, {
      kind,
      steps: steps.join(', '),
      step: this.current,
    });
  }

  step(next: string) {
    if (next === this.current) {
      return;
    }
    this.log.info(`${this.prefix}.job_step`, `${this.app} job: ${next}`, {
      step: next,
      previous: this.current,
      previousMs: since(this.stepStartedAt),
    });
    this.current = next;
    this.stepStartedAt = performance.now();
  }

  finished(failure?: string) {
    const fields = { step: this.current, stepMs: since(this.stepStartedAt), durationMs: since(this.startedAt) };

    if (failure === undefined) {
      this.log.info(`${this.prefix}.job_done`, `Finished the ${this.app} job`, fields);
    } else {
      this.log.warn(`${this.prefix}.job_failed`, `The ${this.app} job stopped`, { ...fields, error: failure });
    }
    this.current = null;
  }

  info(event: string, message: string, fields: Parameters<LoggingRepository['info']>[2]) {
    this.log.info(`${this.prefix}.${event}`, message, fields);
  }

  warn(event: string, message: string, fields: Parameters<LoggingRepository['warn']>[2]) {
    this.log.warn(`${this.prefix}.${event}`, message, fields);
  }

  async tool(name: string, args: ReadonlyArray<string>, run: () => Promise<string>) {
    const begun = performance.now();
    this.log.info(`${this.prefix}.tool_started`, `Running ${name}`, { tool: name, args: args.join(' ') });

    try {
      const output = await run();
      this.log.info(`${this.prefix}.tool_done`, `${name} finished`, {
        tool: name,
        durationMs: since(begun),
        output: tail(output),
      });

      return output;
    } catch (error) {
      this.log.warn(
        `${this.prefix}.tool_failed`,
        `${name} failed`,
        { tool: name, durationMs: since(begun), error: error instanceof Error ? error : String(error) },
        error instanceof ToolchainProcessError ? error.stderr : undefined,
      );
      throw error;
    }
  }
}
