import { z } from 'zod';

export const userSchema = z.object({
  player_id: z.number(),
  username: z.string(),
  first_name: z.string(),
  last_name: z.string(),
  role: z.string(),
  enabled: z.number(),
  revision: z.number(),
  has_password: z.boolean(),
  password_change_required: z.boolean(),
  connected: z.boolean(),
  avatar: z.number().nullable(),
  completion_deadline: z.number().nullable().optional(),
  last_login: z.number().nullable().optional(),
  last_ride: z.number().nullable().optional(),
});

export type User = z.infer<typeof userSchema>;

export const issuedUserSchema = userSchema.extend({ one_time_password: z.string().optional() });

export const setupUserSchema = userSchema.pick({
  player_id: true,
  username: true,
  first_name: true,
  last_name: true,
  enabled: true,
  has_password: true,
});

export type SetupUser = z.infer<typeof setupUserSchema>;

export const setupResponse = z.object({ complete: z.boolean(), version: z.string(), zwiftVersion: z.string() });

export const signedInResponse = z.object({ user: userSchema });

export const setupKeyResponse = z.object({ users: z.array(setupUserSchema) });

export const deletionFootprint = z.object({
  player_id: z.number(),
  revision: z.number(),
  connected: z.boolean(),
  activities: z.number(),
  distance_m: z.number(),
  moving_ms: z.number(),
  first_ride: z.string().nullable(),
  last_ride: z.string().nullable(),
});

export type DeletionFootprint = z.infer<typeof deletionFootprint>;

export const deletedUserResponse = z.object({ player_id: z.number(), username: z.string() });

export const usersResponse = z.object({ users: z.array(userSchema) });

export const profileResponse = z.object({ user: userSchema, birthday: z.string(), avatar: z.number().nullable() });

export const avatarResponse = z.object({ avatar: z.number().nullable() });

const worldValue = z.union([z.string(), z.number(), z.boolean()]);

export const worldSettingSchema = z.object({
  id: z.string(),
  revision: z.number(),
  overrides: z.record(z.string(), z.json()),
  fields: z.array(z.object({ name: z.string(), kind: z.enum(['boolean', 'number', 'string']), value: worldValue })),
});

export type WorldSetting = z.infer<typeof worldSettingSchema>;

export const zwiftUpdatesResponse = z.object({ allowed: z.boolean(), available: z.boolean() });
export type ZwiftUpdates = z.infer<typeof zwiftUpdatesResponse>;

export const segmentJerseysResponse = z.object({ enabled: z.boolean() });

export const serverSettingsResponse = z.object({
  worldSettings: z.array(worldSettingSchema),
  configuration: z.array(z.tuple([z.string(), z.string()])),
  zwiftUpdates: zwiftUpdatesResponse,
  segmentJerseys: segmentJerseysResponse,
});

export const savedWorldSettingResponse = worldSettingSchema.pick({ id: true, revision: true, overrides: true });

export const managedEventSchema = z.object({
  id: z.number(),
  name: z.string(),
  description: z.string(),
  eventStart: z.string(),
  updateDate: z.string(),
});

export type ManagedEvent = z.infer<typeof managedEventSchema>;

export const eventsResponse = z.object({ events: z.array(managedEventSchema) });

export const backupResponse = z.object({ state: z.string(), name: z.string() });

export const outcomeResponse = z.object({ ok: z.boolean(), message: z.string().nullable() });

export const serverLogsResponse = z.object({ entries: z.array(z.string()) });

export const userSettingsSchema = z.object({
  revision: z.number(),
  overrides: z.record(z.string(), z.union([z.boolean(), z.string()])),
  defaults: z.object({
    ghosts: z.object({ enabled: z.boolean() }),
    uploads: z.object({
      intervals: z.object({ enabled: z.boolean() }),
      kondis: z.object({ enabled: z.boolean() }),
      strava: z.object({ method: z.string() }),
      garmin: z.object({ device: z.object({ enabled: z.boolean() }), photos: z.object({ enabled: z.boolean() }) }),
    }),
    workouts: z.object({ trainingpeaks: z.object({ bridgeFolder: z.string() }) }),
  }),
});

export type UserSettings = z.infer<typeof userSettingsSchema>;

export type Confirmation = {
  title: string;
  detail: string;
  label: string;
  destructive: boolean;
  confirm: () => Promise<void>;
};

export function preferences(body: UserSettings) {
  return {
    ghosts: Boolean(body.overrides['ghosts.enabled'] ?? body.defaults.ghosts.enabled),
    stravaMethod: String(body.overrides['uploads.strava.method'] ?? body.defaults.uploads.strava.method),
    garminPhotos: Boolean(
      body.overrides['uploads.garmin.photos.enabled'] ?? body.defaults.uploads.garmin.photos.enabled,
    ),
    garminDevice: Boolean(
      body.overrides['uploads.garmin.device.enabled'] ?? body.defaults.uploads.garmin.device.enabled,
    ),
    intervalsUpload: Boolean(body.overrides['uploads.intervals.enabled'] ?? body.defaults.uploads.intervals.enabled),
    kondisUpload: Boolean(body.overrides['uploads.kondis.enabled'] ?? body.defaults.uploads.kondis.enabled),
    bridgeFolder: String(
      body.overrides['workouts.trainingpeaks.bridgeFolder'] ?? body.defaults.workouts.trainingpeaks.bridgeFolder,
    ),
  };
}

export type Preferences = ReturnType<typeof preferences>;
