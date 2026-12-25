import { Schema } from 'effect';

export const uuid = Schema.String.check(Schema.isUUID());

export const identifier = Schema.Union([Schema.String, Schema.Finite]);

export const storedEntrySchema = Schema.StructWithRest(
  Schema.Struct({
    provider: Schema.optional(Schema.NullOr(Schema.String)),
    event_id: Schema.optional(Schema.NullOr(identifier)),
    id: Schema.optional(Schema.NullOr(identifier)),
    workout_id: Schema.optional(Schema.NullOr(Schema.String)),
    name: Schema.optional(Schema.NullOr(Schema.String)),
    description: Schema.optional(Schema.NullOr(Schema.String)),
    start_date_local: Schema.optional(Schema.NullOr(Schema.String)),
    start_date: Schema.optional(Schema.NullOr(Schema.String)),
    synced_for_date: Schema.optional(Schema.NullOr(Schema.String)),
    synced_at: Schema.optional(Schema.NullOr(Schema.String)),
    icu_training_load: Schema.optional(Schema.NullOr(identifier)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

export type StoredEntry = (typeof storedEntrySchema)['Type'];
