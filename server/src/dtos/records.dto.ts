import { IsoDateTime } from '#src/schema';
import { Schema } from 'effect';

export const routeCompletionStatsSchema = Schema.Struct({
  route_hash: Schema.Finite,
  first: Schema.NullOr(Schema.Finite),
  last: Schema.NullOr(Schema.Finite),
});

export const meetupAccessSchema = Schema.Struct({
  eventStart: IsoDateTime,
  organizerProfileId: Schema.Finite,
  invitedProfileIds: Schema.Array(Schema.Finite),
});
