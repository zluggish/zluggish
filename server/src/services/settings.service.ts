import { Context, Effect, Layer } from 'effect';
import { RuntimeContext } from '#src/context';
import type { RiderSettings } from '#src/config/index';
import { validateRiderSettings } from '#src/config/index';
import type { SettingsStore } from '#src/repositories/settings.repository';
import type { Overrides } from '#src/dtos/settings.dto';
import { UploadsService } from '#src/services/uploads.service';

function resolveRiderSettings(defaults: RiderSettings, overrides: Overrides) {
  return validateRiderSettings({
    ghosts: { enabled: overrides['ghosts.enabled'] ?? defaults.ghosts.enabled },
    uploads: {
      intervals: {
        enabled: overrides['uploads.intervals.enabled'] ?? defaults.uploads.intervals.enabled,
      },
      zwift: {
        enabled: overrides['uploads.zwift.enabled'] ?? defaults.uploads.zwift.enabled,
      },
      kondis: {
        enabled: overrides['uploads.kondis.enabled'] ?? defaults.uploads.kondis.enabled,
      },
      strava: {
        method: overrides['uploads.strava.method'] ?? defaults.uploads.strava.method,
      },
      garmin: {
        photos: {
          enabled: overrides['uploads.garmin.photos.enabled'] ?? defaults.uploads.garmin.photos.enabled,
        },
        device: {
          enabled: overrides['uploads.garmin.device.enabled'] ?? defaults.uploads.garmin.device.enabled,
        },
      },
    },
    devices: {
      zwiftClick: {
        enabled: overrides['devices.zwiftClick.enabled'] ?? defaults.devices.zwiftClick.enabled,
      },
    },
    workouts: {
      trainingpeaks: {
        bridgeFolder: overrides['workouts.trainingpeaks.bridgeFolder'] ?? defaults.workouts.trainingpeaks.bridgeFolder,
      },
    },
  });
}

const make = Effect.gen(function* () {
  const context = yield* RuntimeContext;
  const repositories = context.accounts.repositories;
  const uploadsService = yield* UploadsService;

  return {
    read: Effect.fn('SettingsService.read')(function* (...args: Parameters<SettingsStore['read']>) {
      return repositories.settingsRepository.read(...args);
    }),

    save: Effect.fn('SettingsService.save')(function* (...args: Parameters<SettingsStore['save']>) {
      repositories.settingsRepository.save(...args);
      yield* uploadsService.revoke(args[0]);
    }),

    resolveRiderSettings: Effect.fn('resolveRiderSettings')(function* (
      ...args: Parameters<typeof resolveRiderSettings>
    ) {
      return resolveRiderSettings(...args);
    }),
  };
});

export class SettingsService extends Context.Service<SettingsService, Effect.Success<typeof make>>()(
  'zluggish/SettingsService',
) {
  static readonly layer = Layer.effect(SettingsService, make);

  static readonly resolveRiderSettings = resolveRiderSettings;
}
