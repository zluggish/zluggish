import { RuntimeContext } from '#src/context';
import { SystemFlag } from '#src/repositories/system-flag.repository';
import { Context, Effect, Layer } from 'effect';

const make = Effect.gen(function* () {
  const context = yield* RuntimeContext;
  const flags = context.accounts.repositories.systemFlagsRepository;

  return {
    enabled: Effect.fn('SegmentJerseysService.enabled')(() =>
      Effect.sync(() => flags.get(SystemFlag.SegmentJerseysDisabled) !== 'true'),
    ),
    setEnabled: Effect.fn('SegmentJerseysService.setEnabled')((enabled: boolean) =>
      Effect.sync(() => {
        if (enabled) {
          flags.clear(SystemFlag.SegmentJerseysDisabled);
        } else {
          flags.set(SystemFlag.SegmentJerseysDisabled, 'true');
        }
      }),
    ),
  };
});

export class SegmentJerseysService extends Context.Service<SegmentJerseysService, Effect.Success<typeof make>>()(
  'zluggish/SegmentJerseysService',
) {
  static readonly layer = Layer.effect(SegmentJerseysService, make);
}
