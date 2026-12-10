import { IsoDateTime } from '#src/schema';
import { Schema } from 'effect';

export const routeCompletionStatsSchema = Schema.Struct({
  route_hash: Schema.Finite,
  first: Schema.NullOr(Schema.Finite),
  last: Schema.NullOr(Schema.Finite),
});

/** The parts of a stored private meetup that race results need: its start and who may see it. */
export const meetupAccessSchema = Schema.Struct({
  eventStart: IsoDateTime,
  organizerProfileId: Schema.Finite,
  invitedProfileIds: Schema.Array(Schema.Finite),
});
