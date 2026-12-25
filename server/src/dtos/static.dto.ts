import { Schema } from 'effect';
import { HttpMethod, ResponseMode } from '#src/enum';

export const staticResponseSchema = Schema.Struct({
  methods: Schema.Array(Schema.Enum(HttpMethod)),
  path: Schema.String,
  body: Schema.Json,
  mode: Schema.Enum(ResponseMode),
  authenticated: Schema.Boolean,
  status: Schema.Literals([200, 204, 404, 500]),
});
