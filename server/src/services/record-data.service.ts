import { Context, Effect, Layer } from 'effect';
import { RuntimeContext } from '#src/context';
import type { ProtobufTable } from '#src/enum';
import type { ProtobufMessage, ProtobufRows } from '#src/repositories/protobuf.repository';
import type { DescMessage } from '@bufbuild/protobuf';

const make = Effect.gen(function* () {
  const context = yield* RuntimeContext;
  const repositories = context.accounts.repositories;

  const insert = Effect.fn('RecordDataService.insert')(function* <Schema extends DescMessage>(
    table: ProtobufTable,
    schema: Schema,
    message: ProtobufMessage<Schema>,
    exclude: Array<string> = [],
  ) {
    return repositories.protobufRepository.insert(table, schema, message, exclude);
  });

  const decode = Effect.fn('RecordDataService.decode')(function* <Schema extends DescMessage>(
    schema: Schema,
    row: Parameters<ProtobufRows['decode']>[1],
  ) {
    return repositories.protobufRepository.decode(schema, row);
  });

  return { insert, decode };
});

export class RecordDataService extends Context.Service<RecordDataService, Effect.Success<typeof make>>()(
  'zluggish/RecordDataService',
) {
  static readonly layer = Layer.effect(RecordDataService, make);
}
