import { GhostSchema, PlayerStateSchema } from '#src/protocol/generated/udp-node-msgs_pb';
import { Recording } from '#src/world/recording';
import { course } from '#src/world/state';
import { create, equals, toBinary } from '@bufbuild/protobuf';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const make = (roadTime: number, courseId: number, roadId: number, fwd: boolean, x = 0) =>
  create(PlayerStateSchema, {
    roadTime,
    x,
    z: x + 1,
    worldTime: BigInt(roadTime),
    f19: (courseId << 16) | (fwd ? 4 : 0),
    aux3: roadId << 8,
  });

const states = [
  make(1000, 6, 3, true, 1.5),
  make(5000, 6, 3, true, 2.5),
  make(3000, 6, 3, true, 3.5),
  make(3000, 6, 3, false),
  make(3000, 6, 4, true),
  make(3000, 7, 3, true),
  make(7000, 6, 3, true),
];

const recording = new Recording(toBinary(GhostSchema, create(GhostSchema, { playerId: 1, states })));

await test('recording decodes states on demand as independent copies', () => {
  assert.equal(recording.length, states.length);

  for (const [i, original] of states.entries()) {
    assert.ok(equals(PlayerStateSchema, recording.state(i), original));
  }
  const copy = recording.state(0);
  copy.roadTime = 42;
  assert.equal(recording.state(0).roadTime, 1000);
  assert.throws(() => recording.state(99), RangeError);
});

await test('recording columns match the decoded states', () => {
  for (const [i, original] of states.entries()) {
    assert.equal(recording.roadTime(i), original.roadTime);
    assert.equal(recording.x(i), original.x);
    assert.equal(recording.z(i), original.z);
    assert.equal(recording.course(i), course(original));
  }
});

await test('recording nearest finds the closest state on the same course, road and direction, first minimum wins', () => {
  for (const [query, expected] of [
    [make(4000, 6, 3, true), 1],
    [make(3000, 6, 3, true), 2],
    [make(3000, 6, 3, false), 3],
    [make(100, 6, 4, true), 4],
    [make(3000, 8, 3, true), null],
    [make(3000, 6, 9, true), null],
    [make(3000, 7, 3, false), null],
  ] as const) {
    assert.equal(recording.nearest(query), expected);
  }
});

await test('recording rejects invalid files and accepts empty ones', () => {
  assert.throws(() => new Recording(Uint8Array.of(0x12, 0x05, 1)));
  assert.equal(new Recording(new Uint8Array()).length, 0);
});
