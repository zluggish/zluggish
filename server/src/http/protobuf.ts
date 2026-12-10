import { t } from '#src/i18n/index';
import type { DescMessage } from '@bufbuild/protobuf';
import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { HTTPException } from 'hono/http-exception';

export function parseProtobuf<Schema extends DescMessage>(schema: Schema, bytes: Uint8Array) {
  try {
    const message = fromBinary(schema, bytes);
    toBinary(schema, message);

    return message;
  } catch {
    throw new HTTPException(400, { message: t('invalid_request') });
  }
}
