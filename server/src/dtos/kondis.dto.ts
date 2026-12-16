import { Option, Schema } from 'effect';

export const KondisApiKey = Schema.String.check(Schema.isPattern(/^kondis_[\da-f]{64}$/));

export const isKondisApiKey = Schema.is(KondisApiKey);

export function kondisBaseUrl(input: string): string | null {
  let url: URL;

  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }

  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    return null;
  }

  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

const kondisId = Schema.Union([
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  Schema.Int.check(Schema.isGreaterThan(0)),
]);

const kondisUpload = Schema.Struct({
  uploadId: kondisId,
  status: Schema.Literals(['queued', 'processing', 'parsed', 'failed', 'duplicate']),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  activityId: Schema.optional(Schema.NullOr(kondisId)),
});

const kondisLookup = Schema.Struct({ uploads: Schema.Array(Schema.Unknown) });

export type KondisUpload = {
  readonly uploadId: string;
  readonly status: (typeof kondisUpload.Type)['status'];
  readonly error: string | null;
  readonly activityId: string | null;
};

export function decodeKondisUpload(body: unknown): KondisUpload | null {
  return Option.match(Schema.decodeUnknownOption(kondisUpload)(body), {
    onNone: () => null,
    onSome: (upload) => ({
      uploadId: String(upload.uploadId),
      status: upload.status,
      error: upload.error ?? null,
      activityId: upload.activityId === null || upload.activityId === undefined ? null : String(upload.activityId),
    }),
  });
}

export const isKondisLookup = Schema.is(kondisLookup);

export function kondisSettled(upload: KondisUpload) {
  return upload.status === 'parsed' || upload.status === 'failed' || upload.status === 'duplicate';
}

export function kondisFailure(error: string | null) {
  const reason = (error ?? '').replaceAll(/\s+/g, ' ').trim().slice(0, 200);

  return reason ? `kondis_failed: ${reason}` : 'kondis_failed';
}

export const KondisRefusal = {
  InvalidToken: 'invalid_token',
  InsufficientScope: 'insufficient_scope',
  SessionRequired: 'session_required',
} as const;

export type KondisRefusal = (typeof KondisRefusal)[keyof typeof KondisRefusal];

export function kondisRefusal(status: number, authenticate: string | null): KondisRefusal | null {
  if (status === 401) {
    return KondisRefusal.InvalidToken;
  }

  if (status !== 403) {
    return null;
  }

  return /error="?insufficient_scope/.test(authenticate ?? '')
    ? KondisRefusal.InsufficientScope
    : KondisRefusal.SessionRequired;
}

export type KondisStep = { readonly kind: string; readonly generation: number };

export function kondisStep(kind: 'upload' | 'activity' | 'failed', generation: number) {
  return generation > 0 ? `${kind}#${generation}` : kind;
}

export function parseKondisStep(step: string | null | undefined): KondisStep {
  const match = /^(\w+)(?:#(\d+))?$/.exec(step ?? '');

  return { kind: match?.[1] ?? '', generation: Number(match?.[2] ?? 0) };
}

export function kondisGeneration(step: string | null | undefined) {
  const previous = parseKondisStep(step);

  return previous.kind === 'failed' ? previous.generation + 1 : previous.generation;
}

export function kondisExternalId(instance: string, activity: number | bigint, generation: number) {
  return generation > 0 ? `zluggish:${instance}:${activity}:${generation}` : `zluggish:${instance}:${activity}`;
}
