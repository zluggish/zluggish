import { PlayerProfileSchema } from '#src/protocol/generated/profile_pb';
import { GhostSchema } from '#src/protocol/generated/udp-node-msgs_pb';
import { Recording } from '#src/world/recording';
import type { PacerOptions } from '#src/world/route-pacer';
import {
  buildGhost,
  buildProfile,
  builtinProfile,
  categoryLetter,
  CDA,
  choosePacerId,
  closeLoop,
  intersectionMarkers,
  LETTERS,
  parseRouteXml,
  Polyline,
  powerLevels,
  profileLetter,
  roadSurfaces,
  RoutePacerError,
  turnZones,
  worldNumber,
  worldOf,
  yUnitsPerMeter,
} from '#src/world/route-pacer';
import { course, forward, road } from '#src/world/state';
import { ROAD_STYLE_XML, ROAD_XML, routeXml, TEST_ROUTE_HASH } from '#tests/support/route-xml';
import { fromBinary, toBinary } from '@bufbuild/protobuf';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const options: PacerOptions = {
  wkg: 2.5,
  weight: 65,
  slopeThreshold: 3,
  cda: CDA,
  lanePosition: 0.5,
  wander: 0,
};

function pacer(overrides: Partial<PacerOptions> = {}) {
  const route = parseRouteXml(routeXml());
  const polyline = new Polyline(
    route.points,
    yUnitsPerMeter(route, '1', () => {}),
  );
  polyline.setSurfaces(roadSurfaces(ROAD_XML, ROAD_STYLE_XML));
  const zones = turnZones(route, intersectionMarkers(ROAD_XML));

  return {
    route,
    polyline,
    ...buildGhost(route, polyline, { ...options, ...overrides }, 7_000_001, 6, undefined, zones),
  };
}

await test('parseRouteXml reads the route, its checkpoints and its decisions', () => {
  const route = parseRouteXml(routeXml());

  assert.equal(route.name, 'Test Loop');
  assert.equal(route.nameHash, TEST_ROUTE_HASH);
  assert.equal(route.leadinDistance, 200);
  assert.equal(route.points.length, 101);
  assert.equal(route.checkpoints.length, 5);
  assert.deepEqual(route.decisions, [{ markerId: 50_001, turn: '1', forward: true }]);
  assert.throws(() => parseRouteXml('<other/>'), RoutePacerError);
});

await test('Polyline closes a loop whose list repeats the first checkpoint', () => {
  const { polyline } = pacer();

  assert.equal(polyline.closed, true);
  assert.equal(polyline.count, 100);
  assert.ok(Math.abs(polyline.length - 1000) < 1);
  assert.ok(Math.abs(polyline.ascent - 10) < 0.01);
  assert.deepEqual(new Set(polyline.surfaces), new Set(['paved', 'dirt']));
});

await test('buildGhost writes one state per second of a lap that a Recording can replay', () => {
  const { ghost, duration } = pacer();
  const states = ghost.states;
  const [descent, flat, climb] = powerLevels(2.5 * 65);

  assert.equal(states.length, Math.round(duration));
  assert.deepEqual(new Set(states.map((state) => state.power)), new Set([descent, flat, climb]));
  assert.ok(states.every((state) => course(state) === 6 && road(state) === 5 && forward(state)));
  assert.ok(states.every((state) => state.route === TEST_ROUTE_HASH - 2 ** 32));
  assert.equal(states[0]?.distance, 200);
  assert.equal(states[0]?.climbing, 2);
  assert.equal(new Recording(toBinary(GhostSchema, ghost)).length, states.length);
});

await test('buildGhost signals the turn inside the intersection zone and moves the decision pointer after it', () => {
  const { ghost } = pacer();
  const inside = ghost.states.filter((state) => state.roadTime >= 205_000 && state.roadTime <= 305_000);
  const outside = ghost.states.filter((state) => state.roadTime > 310_000 || state.roadTime < 200_000);

  assert.ok(inside.length > 0);
  assert.ok(inside.every((state) => ((state.aux3 >>> 4) & 0xf) === 2));
  assert.ok(outside.every((state) => ((state.aux3 >>> 4) & 0xf) === 0));
  assert.ok(ghost.states.every((state) => state.psF37 === 0));
  assert.ok(ghost.states.some((state) => state.psF36 > 1));
});

await test('buildGhost rides slower on dirt than on asphalt, and faster with more power', () => {
  const dirt = pacer();
  const asphalt = new Polyline(dirt.route.points, 200);
  const paved = buildGhost(dirt.route, asphalt, options, 1, 6);

  assert.ok(paved.duration < dirt.duration);
  assert.ok(pacer({ wkg: 4 }).duration < dirt.duration);
});

await test('buildGhost keeps a fixed lane on the left side of left-traffic courses', () => {
  const route = parseRouteXml(routeXml());
  const polyline = new Polyline(route.points, 200);
  const right = buildGhost(route, polyline, { ...options, lane: 2 }, 1, 6).ghost.states;
  const left = buildGhost(route, polyline, { ...options, lane: 2 }, 1, 13).ghost.states;

  assert.ok(right.every((state) => state.roadPosition === 10_200_000));
  assert.ok(left.every((state) => state.roadPosition === 9_800_000));
});

await test('closeLoop finishes a loop whose checkpoint list stops short with the lead-in', () => {
  const route = parseRouteXml(routeXml());
  const full = route.points.slice(0, -1);
  route.points = full.slice(0, 95);
  route.leadinPoints = full.slice(80);

  assert.equal(closeLoop(route), 5);
  assert.deepEqual(route.points, full);
  assert.equal(closeLoop(route), 0);
});

await test('built-in profiles carry their category and buildProfile sets the pacer fields', () => {
  for (const letter of LETTERS) {
    assert.equal(profileLetter(builtinProfile(letter)), letter);
  }
  const route = parseRouteXml(routeXml());
  const profile = buildProfile({ weight: 70.5, firstName: 'Pace' }, 7_000_002, route, builtinProfile('C'), 'B');
  const decoded = fromBinary(PlayerProfileSchema, toBinary(PlayerProfileSchema, profile));

  assert.equal(decoded.id, 7_000_002n);
  assert.equal(decoded.weightInGrams, 70_500);
  assert.equal(decoded.firstName, 'Pace');
  assert.equal(profileLetter(decoded), 'B');
  assert.ok(decoded.publicAttributes.some((item) => item.numberValue === BigInt(TEST_ROUTE_HASH)));
});

await test('categoryLetter follows the RoboPacer categories', () => {
  assert.deepEqual(
    [4.5, 4, 3.3, 3.2, 2.5, 2].map((wkg) => categoryLetter(wkg)),
    ['A', 'B', 'B', 'C', 'C', 'D'],
  );
});

await test('choosePacerId keeps the ID of a regenerated folder and avoids taken IDs', () => {
  const fresh = choosePacerId('2.5 WKG - Test Loop', new Map());

  assert.ok(fresh >= 7_000_000 && fresh < 7_900_000);
  assert.equal(choosePacerId('2.5 WKG - Test Loop', new Map([[fresh, 'other']])), fresh + 1);
  assert.equal(choosePacerId('2.5 WKG - Test Loop', new Map([[42, '2.5 WKG - Test Loop']])), 42);
  assert.equal(choosePacerId('mine', new Map([[42, 'mine']]), 42), 42);
  assert.throws(() => choosePacerId('mine', new Map([[42, 'other']]), 42), RoutePacerError);
});

await test('worldNumber accepts names, numbers and world folders', () => {
  assert.equal(worldNumber('makuri islands'), '9');
  assert.equal(worldNumber('Makuri Islands'), '9');
  assert.equal(worldNumber('world9'), '9');
  assert.equal(worldNumber('13'), '13');
  assert.throws(() => worldNumber('atlantis'), RoutePacerError);
});

await test('worldOf reads the innermost world folder of a path', () => {
  assert.equal(worldOf('/home/me/world10-backup/world1/routes/routes1.xml'), '1');
  assert.equal(worldOf('/home/me/world3/world1/r.xml'), '1');
  assert.equal(worldOf(String.raw`C:\Zwift\assets\Worlds\world9\routes\r.xml`), '9');
  assert.equal(worldOf('/x/helloworld3/r.xml'), undefined);
  assert.equal(worldOf('/x/world3.xml'), undefined);
});
