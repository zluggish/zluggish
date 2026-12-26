import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Option } from 'effect';
import {
  decodeGarminImport,
  garminActivityId,
  decodeIntervalsImport,
  intervalsActivityId,
} from '#src/dtos/remote-ids.dto';
import type { GarminImport, IntervalsImport } from '#src/dtos/remote-ids.dto';

const idOf = (decoded: Option.Option<GarminImport>): string | null =>
  Option.match(decoded, { onNone: () => null, onSome: garminActivityId });

const intervalsIdOf = (decoded: Option.Option<IntervalsImport>): string | null =>
  Option.match(decoded, { onNone: () => null, onSome: intervalsActivityId });

const garmin = (...successes: Array<{ internalId: number | string; externalId: string }>) => ({
  detailedImportResult: { uploadId: 1, successes, failures: [] },
});

for (const [name, input, expected] of [
  [
    'full upload response returns first success internalId',
    garmin({ internalId: 123_456_789, externalId: 'x' }),
    '123456789',
  ],
  ['empty successes returns null', garmin(), null],
  ['empty object returns null', {}, null],
  ['null returns null', null, null],
  ['numeric string internalId is accepted', garmin({ internalId: '987', externalId: 'x' }), '987'],
  ['negative internalId returns null', garmin({ internalId: -5, externalId: 'x' }), null],
  [
    'two successes returns the first',
    garmin({ internalId: 111, externalId: 'a' }, { internalId: 222, externalId: 'b' }),
    '111',
  ],
] as const) {
  await test(`garmin: ${name}`, () => {
    assert.equal(idOf(decodeGarminImport(input)), expected);
  });
}

for (const [name, input, expected] of [
  ['object with string id', { id: 'i123456' }, 'i123456'],
  ['object with numeric id', { id: 42 }, '42'],
  ['array returns first element id', [{ id: 'i7' }, { id: 'i8' }], 'i7'],
  ['empty array returns null', [], null],
  ['empty id returns null', { id: '' }, null],
  ['plain text returns null', 'text', null],
] as const) {
  await test(`intervals: ${name}`, () => {
    assert.equal(intervalsIdOf(decodeIntervalsImport(input)), expected);
  });
}
