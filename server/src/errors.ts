import { t } from '#src/i18n/index';
import { Effect, Schema } from 'effect';

const emptyMessage = Schema.String.pipe(Schema.optionalKey, Schema.withConstructorDefault(Effect.succeed('')));

export class ApplicationError extends Schema.TaggedError<ApplicationError>()('ApplicationError', {
  status: Schema.Literals([400, 401, 403, 404, 409, 503]),
  message: emptyMessage,
}) {}

export class UnreadableCredentialsError extends Schema.TaggedError<UnreadableCredentialsError>()(
  'UnreadableCredentialsError',
  { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

export class DeliveryRefusedError extends Schema.TaggedError<DeliveryRefusedError>()('DeliveryRefusedError', {
  code: Schema.String,
}) {
  override get message() {
    return this.code;
  }
}

export function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function refused(status: number) {
  return status >= 400 && status < 500 && ![408, 425, 429].includes(status);
}

export class JobError extends Schema.TaggedError<JobError>()('JobError', {
  code: Schema.String,
  retry: Schema.Boolean.pipe(Schema.optionalKey, Schema.withConstructorDefault(Effect.succeed(true))),
}) {
  override get message() {
    return this.code;
  }
}

export class FitTooLargeError extends Schema.TaggedError<FitTooLargeError>()('FitTooLargeError', {}) {
  override get message() {
    return t('errors_fit_too_large');
  }
}

export class FitQueueFullError extends Schema.TaggedError<FitQueueFullError>()('FitQueueFullError', {}) {
  override get message() {
    return t('errors_fit_queue_full');
  }
}
