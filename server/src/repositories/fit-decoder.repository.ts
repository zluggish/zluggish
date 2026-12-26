import { t } from '#src/i18n/index';
import { FitTooLargeError } from '#src/errors';
import { Decoder, Stream } from '@garmin/fitsdk';
import { Schema } from 'effect';
import type { Types } from 'effect';

const recordSchema = Schema.Struct({
  power: Schema.optional(Schema.Finite),
  cadence: Schema.optional(Schema.Finite),
  heartRate: Schema.optional(Schema.Finite),
  distance: Schema.optional(Schema.Finite),
  speed: Schema.optional(Schema.Finite),
  enhancedSpeed: Schema.optional(Schema.Finite),
  timestamp: Schema.optional(Schema.Finite),
  altitude: Schema.optional(Schema.Finite),
  enhancedAltitude: Schema.optional(Schema.Finite),
  positionLat: Schema.optional(Schema.Finite),
  positionLong: Schema.optional(Schema.Finite),
});

export const chartSchema = Schema.Struct({
  powerInWatts: Schema.Array(Schema.Finite),
  cadencePerMin: Schema.Array(Schema.Finite),
  heartRate: Schema.Array(Schema.Finite),
  distanceInCm: Schema.Array(Schema.Finite),
  speedInCmPerSec: Schema.Array(Schema.Finite),
  timeInSec: Schema.Array(Schema.Finite),
  altitudeInCm: Schema.Array(Schema.Finite),
  latlng: Schema.Array(Schema.Array(Schema.Finite)),
});

export const bestsSchema = Schema.Struct({
  timestamp: Schema.Finite,
  bests: Schema.Array(Schema.Struct({ time: Schema.Finite, power: Schema.Finite })),
});

export type ActivityChart = Types.DeepMutable<typeof chartSchema.Type>;

export type PowerBests = Types.DeepMutable<typeof bestsSchema.Type>;

export const fitLimits = { bytes: 8 * 1024 * 1024, records: 250_000, values: 2_500_000 };

class BoundedStream extends Stream {
  private records = 0;

  private values = 0;

  constructor(
    buffer: ArrayBuffer,
    private readonly limits: typeof fitLimits,
  ) {
    super(buffer);
  }

  override peekByte() {
    if (++this.records > this.limits.records) {
      throw new FitTooLargeError();
    }

    return super.peekByte();
  }

  override readValue(...args: Parameters<Stream['readValue']>) {
    if (++this.values > this.limits.values) {
      throw new FitTooLargeError();
    }

    return super.readValue(...args);
  }
}

export class FitDecoder {
  constructor(private readonly limits = fitLimits) {}

  decode(bytes: Uint8Array) {
    if (bytes.byteLength > this.limits.bytes) {
      throw new FitTooLargeError();
    }
    const decoder = new Decoder(new BoundedStream(new Uint8Array(bytes).buffer, this.limits));

    if (!decoder.isFIT()) {
      throw new Error(t('invalid_fit_activity'));
    }

    const { messages, errors } = decoder.read({
      convertDateTimesToDates: false,
      convertTypesToStrings: false,
    });

    if (errors.some((error) => error instanceof FitTooLargeError)) {
      throw new FitTooLargeError();
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, t('invalid_fit_activity'), { cause: errors[0] });
    }

    return {
      records: Schema.decodeUnknownSync(Schema.Array(recordSchema))(messages.recordMesgs ?? []),
      timestamp:
        messages.activityMesgs?.at(-1)?.timestamp === undefined
          ? Math.floor(Date.now() / 1000)
          : Schema.decodeUnknownSync(Schema.Finite)(messages.activityMesgs.at(-1)?.timestamp) + 631_065_600,
    };
  }

  chart(bytes: Uint8Array): ActivityChart {
    const { records } = this.decode(bytes);

    const data: ActivityChart = {
      powerInWatts: [],
      cadencePerMin: [],
      heartRate: [],
      distanceInCm: [],
      speedInCmPerSec: [],
      timeInSec: [],
      altitudeInCm: [],
      latlng: [],
    };

    let start: number | undefined;
    const step = Math.max(1, Math.floor(records.length / 1000));

    for (let index = 0; index < records.length; index++) {
      const record = records[index];

      if (!record || record.timestamp === undefined) {
        continue;
      }
      start ??= record.timestamp;

      if (index % step) {
        continue;
      }
      const altitude = record.enhancedAltitude ?? record.altitude;
      const speed = record.enhancedSpeed ?? record.speed;

      data.powerInWatts.push(Math.trunc(record.power ?? 0));
      data.cadencePerMin.push(Math.trunc(record.cadence ?? 0));
      data.heartRate.push(Math.trunc(record.heartRate ?? 0));
      data.distanceInCm.push(Math.trunc((record.distance ?? 0) * 100));
      data.speedInCmPerSec.push(Math.trunc((speed ?? 0) * 100));
      data.timeInSec.push(record.timestamp - start);
      data.altitudeInCm.push(Math.trunc((altitude ?? 0) * 100));
      data.latlng.push([
        Number(((record.positionLat ?? 0) / 11_930_465).toFixed(6)),
        Number(((record.positionLong ?? 0) / 11_930_465).toFixed(6)),
      ]);
    }

    return data;
  }

  powerBests(bytes: Uint8Array): PowerBests {
    const { records, timestamp } = this.decode(bytes);
    const power = records.map((record) => Math.trunc(record.power ?? 0));
    const bests = [];

    for (const time of [5, 60, 300, 1200]) {
      if (power.length < time) {
        continue;
      }
      let sum = power.slice(0, time).reduce((total, value) => total + value, 0);
      let best = Math.floor(sum / time);

      for (let index = time; index < power.length; index++) {
        sum += (power[index] ?? 0) - (power[index - time] ?? 0);
        best = Math.max(best, Math.floor(sum / time));
      }

      bests.push({ time, power: best });
    }

    return { timestamp, bests };
  }
}
