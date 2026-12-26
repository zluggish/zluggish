import { z } from 'zod';
import type { FormResult, GameField, GameForm, GamePageModel, GameSaved } from './game-app.dto';

const gameField: z.ZodType<GameField> = z.object({
  name: z.string(),
  label: z.string(),
  type: z.enum(['text', 'password', 'checkbox', 'hidden', 'select']).optional(),
  value: z.union([z.string(), z.boolean()]).optional(),
  required: z.boolean().optional(),
  autocomplete: z.enum(['username', 'new-password', 'current-password', 'one-time-code']).optional(),
  autofocus: z.boolean().optional(),
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
});

const gameForm: z.ZodType<GameForm> = z.object({
  id: z.string(),
  action: z.string(),
  fields: z.array(gameField),
  buttons: z.array(z.object({ label: z.string() })),
  navigation: z.boolean().optional(),
  primary: z.boolean().optional(),
  user: z
    .object({
      initials: z.string(),
      photo: z.string().nullable(),
      email: z.string().nullable(),
      workout: z.object({ name: z.string(), minutes: z.number() }).nullable().optional(),
    })
    .optional(),
});

export const gamePageModel: z.ZodType<GamePageModel> = z.object({
  kind: z.enum(['login', 'unlock', 'dashboard', 'message']),
  title: z.string(),
  csrf: z.string(),
  version: z.string(),
  zwiftVersion: z.string().optional(),
  webApp: z.string().nullable().optional(),
  forms: z.array(gameForm),
  back: z.object({ href: z.string(), label: z.string() }).optional(),
  retry: z.object({ href: z.string(), label: z.string() }).optional(),
  signIn: z.object({ href: z.string(), label: z.string() }).optional(),
  accessEmail: z.string().nullable().optional(),
  message: z.string().optional(),
  failed: z.boolean().optional(),
  warning: z.string().optional(),
  errorStatus: z.union([z.literal(400), z.literal(403), z.literal(409)]).optional(),
});

export const savedFormResult: z.ZodType<FormResult<GameSaved>> = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    data: z.object({ page: gamePageModel.optional() }),
    message: z.string().optional(),
    redirectTo: z.string().optional(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
    fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
    reload: z.boolean().optional(),
  }),
]);
