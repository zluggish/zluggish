import { Schema } from 'effect';

export const climbSchema = Schema.Struct({ name: Schema.String, road: Schema.String });
