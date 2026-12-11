import { t } from '#src/i18n/index';
import type { PlayerProfile } from '#src/protocol/generated/profile_pb';
import { AttributeSchema, PlayerProfileSchema, Sport } from '#src/protocol/generated/profile_pb';
import type { Ghost, PlayerState } from '#src/protocol/generated/udp-node-msgs_pb';
import { GhostSchema, PlayerStateSchema } from '#src/protocol/generated/udp-node-msgs_pb';
import { clamp, Random } from '#src/world/geometry';
import { clone, create, fromBinary } from '@bufbuild/protobuf';
import { Schema } from 'effect';
import { XMLParser } from 'fast-xml-parser';
import { crc32 } from 'node:zlib';

export class RoutePacerError extends Error {}

export const WORLDS = {
  Watopia: { world: '1', course: 6 },
  Richmond: { world: '2', course: 2 },
  London: { world: '3', course: 7 },
  'New York': { world: '4', course: 8 },
  Innsbruck: { world: '5', course: 9 },
  Bologna: { world: '6', course: 10 },
  Yorkshire: { world: '7', course: 11 },
  'Crit City': { world: '8', course: 12 },
  'Makuri Islands': { world: '9', course: 13 },
  France: { world: '10', course: 14 },
  Paris: { world: '11', course: 15 },
  'Gravel Mountain': { world: '12', course: 16 },
  Scotland: { world: '13', course: 17 },
} as const;

const WORLD_ENTRIES = Object.entries(WORLDS);

export const WORLD_NAMES = WORLD_ENTRIES.map(([name]) => name);

export function worldName(world: string) {
  return WORLD_ENTRIES.find(([, entry]) => entry.world === world)?.[0];
}

export function worldCourse(world: string) {
  return WORLD_ENTRIES.find(([, entry]) => entry.world === world)?.[1].course;
}

export function courseWorld(course: number) {
  return Object.values(WORLDS).find((entry) => entry.course === course)?.world;
}

const BUILTIN_PROFILES = {
  A:
    'COWbhQIQASICQS4qCEFucXVldGlsMABI6PsDUABYAGAAaLTasOcDcAB4porvvQOAAQCI' +
    'AQCQAbeU4aAEmAEApQF66WMFtQG1UCzwvQGT1JX2xQHv389WzQEAAAAA1QEAAAAA2QHr' +
    'AAAAcNteGeEBAAAAAAAAAADpAQAAAAAAAAAA8QEAAAAAAAAAAPkBAAAAAAAAAACBAgAA' +
    'AAAAAAAAkAL6AZgC/DygAiGoAg6wAgC4AgDAAgDIAibQAvQN4AIA8AKNr+IE+ALUk/4E' +
    'iAOIJ5ADAaADAKgDALADALgDGcgDANIDOmh0dHBzOi8vc3RhdGljLWNkbi56d2lmdC5j' +
    'b20vcHJvZC9wcm9maWxlLzAzZjRiZTg0LTIxNTQ0NzDZAwkAAAAAAAAA8AMF0AQA2AQA' +
    '/QQAAAAAgAUAiAUAoAVkqAUAuAXc/P//D8oFAmVukAYDwAYK4gYZMDgvMTkvMjAyMSAx' +
    'ODoxMTo0NSArMDAwMJIHCAiM2/WaARAAkgcMCKCeyMoGELHg1J4KkgcICJzX2TIqAUGo' +
    'B+MDsAfkDLgHkBzAB/dByAeslAHoBwGAAwo=',
  B:
    'CPnnpAIQASICQi4qBkJyZXZldDABSOj4BFAAWABgUGi9wNOpCHDCj8ugB3jOyIfTBIAB' +
    'AIgBAJABAJgBAKUBE/CsFbUBtVAs8L0Bk9SV9sUB79/PVs0BAAAAANUBAAAAANkBVgAA' +
    'AAIAAADhAQAAAAAAAAAA6QEAAAAAAAAAAPEBAAAAAAAAAAD5AQAAAAAAAAAAgQIAAAAA' +
    'AAAAAJACugaYAph1oAIAqAIAsAIAuAIAwAIAyAIC0ALWDeACAPACkPEe+AKIqaYBiAOI' +
    'J5ADAaADAKgDALADALgDHsgDANIDOmh0dHBzOi8vc3RhdGljLWNkbi56d2lmdC5jb20v' +
    'cHJvZC9wcm9maWxlL2RlNmQ4MzExLTIxNTg3NTnZAwAAAAAAAAAA8AMF0AQA2AQA/QQA' +
    'AAAAgAUAiAUAoAVkqAUAuAXc/P//D8oFAmVu0AUC2AUCwAYK4gYZMDgvMjYvMjAyMSAx' +
    'ODo0NDoxMiArMDAwMJIHCAiM2/WaARAAkgcMCKCeyMoGENyQ/J8DkgcICJzX2TIqAUKo' +
    'B+MDsAfkDLgHkBzAB/dByAeslAHoBwCAAwo=',
  C:
    'CPvBhwIQASICQy4qB0NhZGVuY2UwAEjo+wNQAFgAYABo5fXy9QtwAHgAgAEAiAEAkAEA' +
    'mAEApQGbByX7tQG1UCzwvQGT1JX2xQHv389WzQEAAAAA1QEAAAAA2QGSAAAAAAAAAOEB' +
    'AAAAAAAAAADpAQAAAAAAAAAA8QEAAAAAAAAAAPkBAAAAAAAAAACBAgAAAAAAAAAAkAIk' +
    'mAKYdaACAagCALACALgCAMACAMgCCdAC8gzgAgDwAvDRHvgC6JImiAOIJ5ADAaADAKgD' +
    'ALADALgDG8gDANIDOmh0dHBzOi8vc3RhdGljLWNkbi56d2lmdC5jb20vcHJvZC9wcm9m' +
    'aWxlLzdiZTg0YTUwLTIxNTg3NzTZA0kAAAAAAAAA8AMF0AQA2AQA/QQAAAAAgAUAiAUA' +
    'oAVkqAUAuAXc/P//D8oFAmVu0AUBwAYK4gYZMDgvMjYvMjAyMSAyMTowMzoxMyArMDAw' +
    'MJIHCAiM2/WaARAAkgcLCKCeyMoGEMuP0HKSBwgInNfZMioBQ6gH4wOwB+QMuAeQHMAH' +
    '90HIB6yUAegHAYADCg==',
  D:
    'CNylhgIQASICRC4qBkRpZXNlbDABSOj4BFAAWABgAGgAcAB4AIABAIgBAJABAJgBAKUB' +
    'Y39M3bUBtVAs8L0Bk9SV9sUB79/PVs0BAAAAANUBAAAAANkBHAAAAAAAAADhAQAAAAAA' +
    'AAAA6QEAAAAAAAAAAPEBAAAAAAAAAAD5AQAAAAAAAAAAgQIAAAAAAAAAAJACyAaYAph1' +
    'oAIAqAIAsAIAuAIAwAIAyAIA0ALWDeACAPACwN4f+ALokiaIA4gnkAMBoAMAqAMAsAMA' +
    'uAMlyAMA0gM6aHR0cHM6Ly9zdGF0aWMtY2RuLnp3aWZ0LmNvbS9wcm9kL3Byb2ZpbGUv' +
    'MzU4MzE3ZmUtMjE1ODc4NNkDSQAAAAAAAADwAwXQBADYBAD9BAAAAACABQCIBQCgBWSo' +
    'BQC4Bdz8//8PygUCZW7ABgriBhkwOC8yNi8yMDIxIDIxOjI2OjI0ICswMDAwkgcICIzb' +
    '9ZoBEACSBwwIoJ7IygYQstLIsw6SBwgInNfZMioBRKgH4wOwB+QMuAeQHMAH90HIB6yU' +
    'AegHAYADCg==',
} as const;

export type Letter = keyof typeof BUILTIN_PROFILES;

export const LETTERS: ReadonlyArray<Letter> = ['A', 'B', 'C', 'D'];

const ROAD_POSITION_CENTER = 10_000_000;
const ROAD_POSITION_UNITS_PER_METER = 100_000;
const ROAD_TIME_OFFSET = 5000;
const Y_UNITS_PER_METER_BY_WORLD = new Map<string, number>([
  ['1', 200],
  ['2', 100],
  ['3', 100],
  ['4', 400 / 3],
  ['5', 100],
  ['6', 100],
  ['7', 100],
  ['8', 100],
  ['9', 100],
  ['10', 100],
  ['11', 200],
  ['12', 200],
  ['13', 200],
]);
const DEFAULT_Y_UNITS_PER_METER = 100;
const Y_RIDER_OFFSET_M = 0.08;
const LEFT_TRAFFIC_COURSES = new Set([7, 11, 13, 17]);
const MM_PER_HOUR_PER_M_PER_S = 3_600_000;
const MICRO_HZ_PER_RPM = 1_000_000 / 60;

const POWER_CLIMB_RATIO = 1.1;
const POWER_DESCENT_RATIO = 0.8;
export const SLOPE_THRESHOLD = 3;

const EXTRA_MASS_KG = 4;
export const CRR_BY_SURFACE = { paved: 0.0074, rough: 0.0091, dirt: 0.0235 } as const;
export type Surface = keyof typeof CRR_BY_SURFACE;
export const SURFACES: ReadonlyArray<Surface> = ['paved', 'rough', 'dirt'];
export const CDA = 0.242;
export const CDA_TT_FACTOR = 0.89;
const AIR_DENSITY = 1.225;
const SIM_STEP_S = 0.25;

const CALORIES_PER_WATT_PER_S = 0.2542;
const CALORIES_BASE_PER_S = 4.263;
const CADENCE_BASE_RPM = 50.71;
const CADENCE_RPM_PER_MPS = 1.6477;
const LEAN_PER_HEADING_RATE_SPEED = 8090;

export const LANE_POSITION = 0.5;
export const WANDER = 0.65;
const FALLBACK_LIMITS: readonly [number, number] = [0.8, 3.2];
const LANE_MARGIN_M = 0.25;
const LANE_LOOKAHEAD = 6;
const LANE_MAX_SPEED_MPS = 0.35;

const TURN_SIGNAL = new Map<string, number>([
  ['0', 1],
  ['1', 2],
  ['3', 4],
  ['right', 1],
  ['left', 2],
  ['forward', 4],
]);

const PACE_PARTNER_ROUTE_ATTR = 1_766_985_504;
const PACE_PARTNER_LETTER_ATTR = 106_326_940;

const RIDER_ID_BASE = 7_000_000;
const RIDER_ID_RANGE = 900_000;
const MAX_CLOSURE_GAP_M = 15;
const MAX_BRIDGE_SEGMENT_M = 100;
const MAX_BRIDGE_M = 250;

export interface Point {
  road: number;
  fwd: boolean;
  time: number;
  x: number;
  y: number;
  z: number;
}

export interface Decision {
  markerId: number;
  turn: string;
  forward: boolean;
}

export interface Route {
  name: string;
  nameHash: number;
  distance: number;
  ascent: number;
  leadinDistance: number;
  leadinAscent: number;
  points: Array<Point>;
  leadinPoints: Array<Point>;
  checkpoints: Array<Point>;
  decisions: Array<Decision>;
}

export interface TurnZone {
  start: number;
  end: number;
  nibble: number;
  index: number;
}

export type TurnZones = Map<string, Array<TurnZone>>;

export interface RoadData {
  limits: Readonly<Record<string, readonly [number, number]>>;
  widths: Readonly<Record<string, ReadonlyArray<readonly [number, number, number]>>>;
}

export interface PacerOptions {
  wkg: number;
  weight: number;
  watts?: number | undefined;
  slopeThreshold: number;
  cda: number;
  lane?: number | undefined;
  lanePosition: number;
  wander: number;
  startDistance?: number | undefined;
}

export const mod = (value: number, divisor: number) => ((value % divisor) + divisor) % divisor;

export function roundHalfEven(value: number) {
  const floor = Math.floor(value);
  const fraction = value - floor;

  if (fraction < 0.5) {
    return floor;
  }

  if (fraction > 0.5) {
    return floor + 1;
  }

  return floor % 2 === 0 ? floor : floor + 1;
}

export function bisectRight(values: ReadonlyArray<number>, target: number) {
  let low = 0;
  let high = values.length;

  while (low < high) {
    const middle = (low + high) >>> 1;

    if (target < (values[middle] ?? 0)) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }

  return low;
}

export function bisectLeft(values: ReadonlyArray<number>, target: number) {
  let low = 0;
  let high = values.length;

  while (low < high) {
    const middle = (low + high) >>> 1;

    if ((values[middle] ?? 0) < target) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return low;
}

function at<T>(values: ReadonlyArray<T>, index: number): T {
  const value = values[index];

  if (value === undefined) {
    throw new RoutePacerError(t('robopacer_index_out_of_range', { index, length: values.length }));
  }

  return value;
}

const zoneKey = (road: number, fwd: boolean) => `${road}:${fwd ? 1 : 0}`;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseAttributeValue: false,
  parseTagValue: false,
  isArray: (_name, _path, _leaf, isAttribute) => !isAttribute,
});

const xmlNode = Schema.Record(Schema.String, Schema.Json);

type XmlNode = typeof xmlNode.Type;

const isXmlNode = Schema.is(xmlNode);

function children(node: XmlNode | undefined, name: string): Array<XmlNode> {
  const value = node?.[name];

  const items: ReadonlyArray<unknown> = Array.isArray(value) ? value : [];

  return items.filter((item) => isXmlNode(item));
}

function attribute(node: XmlNode, name: string) {
  const value = node[name];

  return typeof value === 'string' ? value : undefined;
}

function entries(root: XmlNode, ...path: Array<string>) {
  let nodes = [root];

  for (const name of path) {
    nodes = nodes.flatMap((node) => children(node, name));
  }

  return nodes;
}

function toPoint(entry: XmlNode): Point {
  return {
    road: Math.trunc(Number(attribute(entry, 'road'))),
    fwd: Math.trunc(Number(attribute(entry, 'dir'))) === 1,
    time: Number(attribute(entry, 'time')),
    x: Number(attribute(entry, 'x')),
    y: Number(attribute(entry, 'y')),
    z: Number(attribute(entry, 'z')),
  };
}

export function parseRouteXml(text: string, fallbackName = 'route'): Route {
  const body = text.replace(/^\u{FEFF}/u, '').replace(/^\s*<\?xml[^>]*\?>/, '');
  const parsed: unknown = parser.parse(`<root>${body}</root>`);
  const root = (isXmlNode(parsed) ? children(parsed, 'root')[0] : undefined) ?? {};
  const head = children(root, 'route')[0];

  if (head === undefined) {
    throw new RoutePacerError(t('robopacer_no_route_element'));
  }
  const number = (key: string) => Number(attribute(head, key) ?? 0) || 0;
  const name = (attribute(head, 'name') ?? '').trim() || fallbackName;
  const points = entries(root, 'highrescheckpoint', 'entry').map((entry) => toPoint(entry));

  if (points.length === 0) {
    throw new RoutePacerError(t('robopacer_no_checkpoints', { route: name }));
  }

  return {
    name,
    nameHash: Math.trunc(number('nameHash')),
    distance: number('distanceInMeters'),
    ascent: number('ascentInMeters'),
    leadinDistance: number('leadinDistanceInMeters'),
    leadinAscent: number('leadinAscentInMeters'),
    points,
    leadinPoints: entries(root, 'leadinhighrescheckpoint', 'entry').map((entry) => toPoint(entry)),
    checkpoints: entries(root, 'checkpoint', 'entry').map((entry) => toPoint(entry)),
    decisions: entries(root, 'decision', 'normal', 'entry').map((entry) => {
      const turn = (attribute(entry, 'turn') ?? '').trim();

      return {
        markerId: Math.trunc(Number(attribute(entry, 'markerId'))),
        turn: /^-?\d+$/.test(turn) ? String(Number(turn)) : turn.toLowerCase(),
        forward: Math.trunc(Number(attribute(entry, 'forward') ?? 1)) !== 0,
      };
    }),
  };
}

export interface RouteHead {
  name: string;
  nameHash: string;
  distance: string;
}

export function routeHead(text: string): RouteHead | undefined {
  const tag = /<route\b[^>]*>/.exec(text.slice(0, 4096))?.[0];

  if (tag === undefined) {
    return undefined;
  }
  const value = (key: string) => new RegExp(String.raw`\b${key}="([^"]*)"`).exec(tag)?.[1] ?? '';

  return { name: value('name').trim(), nameHash: value('nameHash'), distance: value('distanceInMeters') };
}

export interface Candidate<T> {
  label: string;
  name: string;
  nameHash: string;
  payload: T;
}

export function pickRoute<T>(spec: string, candidates: ReadonlyArray<Candidate<T>>): Candidate<T> {
  const wanted = spec.trim().toLowerCase();
  let found = candidates.filter((item) => item.nameHash === spec.trim() || item.name.toLowerCase() === wanted);

  if (found.length === 0 && wanted.length >= 3) {
    found = candidates.filter((item) => item.name.toLowerCase().includes(wanted));
  }

  if (found.length === 0) {
    throw new RoutePacerError(t('robopacer_route_not_found', { route: spec }));
  }

  if (found.length > 1) {
    throw new RoutePacerError(
      t('robopacer_route_ambiguous', {
        route: spec,
        matches: found.map((item) => `  ${item.label}  ${item.name} (nameHash ${item.nameHash})`).join('\n'),
      }),
    );
  }

  return at(found, 0);
}

const compact = (value: string) => value.toLowerCase().replaceAll(/[^a-z0-9]/g, '');

export function worldNumber(spec: string) {
  let key = compact(spec);

  if (key.startsWith('world') && /^\d+$/.test(key.slice(5))) {
    key = key.slice(5);
  }

  for (const [name, { world }] of WORLD_ENTRIES) {
    if (key === world || key === compact(name)) {
      return world;
    }
  }

  throw new RoutePacerError(t('robopacer_unknown_world', { world: spec, known: WORLD_NAMES.join(', ') }));
}

export function worldOf(path: string) {
  return /world(\d+)/.exec(path.replaceAll('\\', '/'))?.[1];
}

function tagAttribute(tag: string, key: string) {
  return new RegExp(String.raw`\b${key}="([^"]*)"`).exec(tag)?.[1];
}

export function intersectionMarkers(roadXml: string) {
  const markers = new Map<number, { road: number; start: number; end: number }>();

  for (const [tag] of roadXml.matchAll(/<ent type="ENTITY_TYPE_INTERSECTIONMARKER"[^>]*?\/?>/g)) {
    const markerId = tagAttribute(tag, 'm_markerId');
    const start = tagAttribute(tag, 'm_roadTime1');
    const end = tagAttribute(tag, 'm_roadTime2');

    if (markerId === undefined || start === undefined || end === undefined) {
      continue;
    }
    const roadId = tagAttribute(tag, 'm_roadId');
    const road = roadId ? Math.trunc(Number(roadId)) : Math.floor(Math.trunc(Number(markerId)) / 10_000);
    markers.set(Math.trunc(Number(markerId)), { road, start: Number(start), end: Number(end) });
  }

  return markers;
}

export function turnZones(route: Route, markers: ReturnType<typeof intersectionMarkers>): TurnZones {
  const zones: TurnZones = new Map();

  for (const [index, decision] of route.decisions.entries()) {
    const marker = markers.get(decision.markerId);

    if (!marker) {
      continue;
    }
    const key = zoneKey(marker.road, decision.forward);
    const list = zones.get(key) ?? [];
    list.push({ start: marker.start, end: marker.end, nibble: TURN_SIGNAL.get(decision.turn) ?? 0, index });
    zones.set(key, list);
  }

  return zones;
}

export function yUnitsPerMeter(route: Route, world: string | undefined, report: (message: string) => void) {
  let rawAscent = 0;

  for (let index = 1; index < route.points.length; index++) {
    rawAscent += Math.max(0, at(route.points, index).y - at(route.points, index - 1).y);
  }
  const measured = route.ascent >= 40 ? rawAscent / route.ascent : undefined;
  const known = world === undefined ? undefined : Y_UNITS_PER_METER_BY_WORLD.get(world);

  if (known && (measured === undefined || Math.abs(measured - known) / known < 0.1)) {
    return known;
  }

  if (measured) {
    report(
      known === undefined
        ? t('robopacer_y_scale_measured', { units: measured.toFixed(0) })
        : t('robopacer_y_scale_measured_table', { units: measured.toFixed(0), table: known.toFixed(0) }),
    );

    return measured;
  }
  report(t('robopacer_y_scale_unknown', { units: DEFAULT_Y_UNITS_PER_METER }));

  return DEFAULT_Y_UNITS_PER_METER;
}

export function widthFactor(data: RoadData, course: number, road: number, time: number) {
  for (const [start, end, factor] of data.widths[`${course}:${road}`] ?? []) {
    if (start <= time && time <= end) {
      return factor;
    }
  }

  return 1;
}

const flatGap = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.z - b.z) / 100;

export function closeLoop(route: Route) {
  const points = route.points;
  const leadin = route.leadinPoints;

  if (points.length < 3 || leadin.length === 0) {
    return 0;
  }
  const first = at(points, 0);
  const last = at(points, points.length - 1);
  const gap = flatGap(first, last);

  if (
    gap < MAX_CLOSURE_GAP_M ||
    gap > MAX_BRIDGE_M ||
    flatGap(at(leadin, leadin.length - 1), first) >= MAX_CLOSURE_GAP_M
  ) {
    return 0;
  }
  let nearest = 0;

  for (let index = 1; index < leadin.length; index++) {
    if (flatGap(at(leadin, index), last) < flatGap(at(leadin, nearest), last)) {
      nearest = index;
    }
  }
  let extra: Array<Point>;

  if (flatGap(at(leadin, nearest), last) < MAX_CLOSURE_GAP_M && nearest < leadin.length - 1) {
    extra = leadin.slice(nearest + 1);
  } else {
    let start = leadin.length;

    while (start > 0 && at(leadin, start - 1).road === first.road && at(leadin, start - 1).fwd === first.fwd) {
      start--;
    }

    if (
      start === leadin.length ||
      last.road !== first.road ||
      last.fwd !== first.fwd ||
      flatGap(last, at(leadin, start)) > MAX_BRIDGE_SEGMENT_M
    ) {
      return 0;
    }
    extra = leadin.slice(start);
  }
  route.points = [...points, ...extra];

  return extra.length;
}

export function surfaceOf(style: string): Surface {
  const name = style.toUpperCase();

  if (['DIRT', 'GRAVEL', 'TRAIL'].some((key) => name.includes(key))) {
    return 'dirt';
  }

  if (['COBBLE', 'BRICK', 'WOODEN'].some((key) => name.includes(key))) {
    return 'rough';
  }

  return 'paved';
}

export function roadSurfaces(roadXml: string, roadStyleXml: string) {
  const names = roadStyleXml
    .matchAll(/<segment\b([^>]*)\/?>/g)
    .map((match) => /\bstyle="([^"]*)"/.exec(match[1] ?? '')?.[1] ?? 'NORMAL')
    .toArray();
  const defaults = new Map<number, number>();
  const marks = new Map<number, Array<[number, number, number]>>();

  for (const [, road = ''] of roadXml.matchAll(/<road>(.*?)<\/road>/gs)) {
    const id = /<id>(\d+)<\/id>/.exec(road)?.[1];

    if (id === undefined) {
      continue;
    }
    const roadId = Number(id);
    const style = /<defaultStyle>(\d+)<\/defaultStyle>/.exec(road)?.[1];
    defaults.set(roadId, style === undefined ? 0 : Number(style));

    for (const [tag] of road.matchAll(/<ent type="ENTITY_TYPE_ROADMARKER"[^>]*?\/?>/g)) {
      const markStyle = tagAttribute(tag, 'm_style');
      const start = tagAttribute(tag, 'm_roadTime1');
      const end = tagAttribute(tag, 'm_roadTime2');

      if (!markStyle || !start || !end) {
        continue;
      }
      const list = marks.get(roadId) ?? [];
      list.push([Number(start), Number(end), Math.trunc(Number(markStyle))]);
      marks.set(roadId, list);
    }
  }

  return (road: number, time: number): Surface => {
    let index = defaults.get(road) ?? 0;

    for (const [start, end, style] of marks.get(road) ?? []) {
      if (start <= time && time <= end) {
        index = style;
      }
    }

    return index < names.length ? surfaceOf(at(names, index)) : 'paved';
  };
}

export class Polyline {
  readonly points: Array<Point>;

  readonly closed: boolean;

  readonly count: number;

  readonly cumulative: Array<number>;

  readonly length: number;

  readonly segments: number;

  readonly vertexGrade: Array<number>;

  readonly ascentCumulative: Array<number>;

  readonly ascent: number;

  surfaces: Array<Surface> | undefined;

  constructor(
    points: ReadonlyArray<Point>,
    readonly yUnits = DEFAULT_Y_UNITS_PER_METER,
  ) {
    const kept = [at(points, 0)];

    for (const point of points.slice(1)) {
      const previous = at(kept, kept.length - 1);

      if (Math.hypot(point.x - previous.x, point.z - previous.z) > 1) {
        kept.push(point);
      }
    }
    const gap = flatGap(at(kept, 0), at(kept, kept.length - 1));
    this.closed = kept.length > 2 && gap < MAX_CLOSURE_GAP_M;

    if (this.closed && gap < 0.05) {
      kept.pop();
    }
    this.points = kept;
    this.count = kept.length;
    this.cumulative = [0];
    const end = this.count + (this.closed ? 1 : 0);

    for (let index = 1; index < end; index++) {
      const a = at(kept, index - 1);
      const b = at(kept, index % this.count);
      this.cumulative.push(at(this.cumulative, this.cumulative.length - 1) + this.segmentLength(a, b));
    }
    this.length = at(this.cumulative, this.cumulative.length - 1);
    this.segments = this.cumulative.length - 1;
    this.vertexGrade = kept.map((_, index) => this.gradeAtVertex(index));
    this.ascentCumulative = [0];

    for (let index = 0; index < this.segments; index++) {
      const a = at(kept, index);
      const b = at(kept, (index + 1) % this.count);
      this.ascentCumulative.push(
        at(this.ascentCumulative, this.ascentCumulative.length - 1) + Math.max(0, (b.y - a.y) / this.yUnits),
      );
    }
    this.ascent = at(this.ascentCumulative, this.ascentCumulative.length - 1);
  }

  setSurfaces(surface: (road: number, time: number) => Surface) {
    this.surfaces = this.points.map((point) => surface(point.road, point.time));
  }

  crrAt(distance: number) {
    return this.surfaces === undefined
      ? CRR_BY_SURFACE.paved
      : CRR_BY_SURFACE[at(this.surfaces, this.locate(distance)[0])];
  }

  private segmentLength(a: Point, b: Point) {
    return Math.hypot(Math.hypot(b.x - a.x, b.z - a.z) / 100, (b.y - a.y) / this.yUnits);
  }

  private gradeAtVertex(index: number) {
    const n = this.count;
    let a: Point;
    let b: Point;
    let run: number;

    if (this.closed) {
      a = at(this.points, mod(index - 1, n));
      b = at(this.points, (index + 1) % n);
      run =
        mod(at(this.cumulative, index) - at(this.cumulative, mod(index - 1, n)), this.length) +
        mod(at(this.cumulative, (index + 1) % n) - at(this.cumulative, index), this.length);
    } else {
      a = at(this.points, Math.max(0, index - 1));
      b = at(this.points, Math.min(n - 1, index + 1));
      run = at(this.cumulative, Math.min(n - 1, index + 1)) - at(this.cumulative, Math.max(0, index - 1));
    }
    const rise = (b.y - a.y) / this.yUnits;
    const horizontal = Math.sqrt(Math.max(run * run - rise * rise, 1));

    return run > 0 ? rise / horizontal : 0;
  }

  locate(distance: number): [number, number] {
    const s = this.closed ? mod(distance, this.length) : clamp(distance, 0, this.length);
    const index = Math.min(bisectRight(this.cumulative, s) - 1, this.segments - 1);
    const segment = at(this.cumulative, index + 1) - at(this.cumulative, index);

    return [index, segment > 0 ? (s - at(this.cumulative, index)) / segment : 0];
  }

  grade(distance: number) {
    const [index, fraction] = this.locate(distance);
    const here = at(this.vertexGrade, index);

    return here + (at(this.vertexGrade, (index + 1) % this.count) - here) * fraction;
  }

  slope(distance: number) {
    return roundHalfEven(this.grade(distance) * this.yUnits);
  }

  ascentAt(distance: number) {
    const [index, fraction] = this.locate(distance);
    const a = at(this.points, index);
    const b = at(this.points, (index + 1) % this.count);

    return at(this.ascentCumulative, index) + Math.max(0, ((b.y - a.y) / this.yUnits) * fraction);
  }

  pointAt(distance: number): Point {
    const [index, fraction] = this.locate(distance);
    const a = at(this.points, index);
    const b = at(this.points, (index + 1) % this.count);
    const near = fraction < 0.5 ? a : b;
    const sameRoad = a.road === b.road && a.fwd === b.fwd && Math.abs(a.time - b.time) < 0.5;

    return {
      road: near.road,
      fwd: near.fwd,
      time: sameRoad ? a.time + (b.time - a.time) * fraction : near.time,
      x: a.x + (b.x - a.x) * fraction,
      y: a.y + (b.y - a.y) * fraction,
      z: a.z + (b.z - a.z) * fraction,
    };
  }

  tangentHeading(distance: number, halfWindow = 10) {
    const a = this.pointAt(distance - halfWindow);
    const b = this.pointAt(distance + halfWindow);

    return mod(Math.PI / 2 + Math.atan2(b.x - a.x, b.z - a.z), 2 * Math.PI);
  }

  tangentUnit(distance: number, halfWindow = 10): [number, number] {
    const a = this.pointAt(distance - halfWindow);
    const b = this.pointAt(distance + halfWindow);
    const norm = Math.hypot(b.x - a.x, b.z - a.z) || 1;

    return [(b.x - a.x) / norm, (b.z - a.z) / norm];
  }

  nearestArc(x: number, z: number, hint?: number, window = 60): [number, number] {
    const n = this.segments;
    const indexes =
      hint === undefined
        ? Array.from({ length: n }, (_, index) => index)
        : Array.from({ length: window * 2 + 1 }, (_, k) => mod(hint + k - window, n));
    let best: [number, number, number] | undefined;

    for (const index of indexes) {
      const a = at(this.points, index);
      const b = at(this.points, (index + 1) % this.count);
      const abx = b.x - a.x;
      const abz = b.z - a.z;
      const denominator = abx * abx + abz * abz;
      const fraction = denominator ? clamp(((x - a.x) * abx + (z - a.z) * abz) / denominator, 0, 1) : 0;
      const distance = (a.x + abx * fraction - x) ** 2 + (a.z + abz * fraction - z) ** 2;

      if (best === undefined || distance < best[0]) {
        best = [distance, index, fraction];
      }
    }
    const [, index, fraction] = best ?? [0, 0, 0];

    return [
      at(this.cumulative, index) + (at(this.cumulative, index + 1) - at(this.cumulative, index)) * fraction,
      index,
    ];
  }
}

export type PowerLevels = readonly [descent: number, flat: number, climb: number];

export function powerLevels(flatWatts: number): PowerLevels {
  const flat = Math.trunc(flatWatts + 0.5);

  return [Math.trunc(flat * POWER_DESCENT_RATIO + 0.5), flat, Math.trunc(flat * POWER_CLIMB_RATIO + 0.5)];
}

export function powerAt(polyline: Polyline, distance: number, levels: PowerLevels, threshold: number) {
  const slope = polyline.slope(distance);

  if (slope >= threshold) {
    return levels[2];
  }

  if (slope <= -threshold) {
    return levels[0];
  }

  return levels[1];
}

export interface SpeedSample {
  distance: number;
  speed: number;
}

export function simulateSpeed(polyline: Polyline, levels: PowerLevels, mass: number, threshold: number, cda = CDA) {
  const laps = polyline.closed ? 2 : 1;
  const total = polyline.length * laps;
  let s = 0;
  let v = 8;
  let time = 0;
  const times = [0];
  const distances = [0];
  const speeds = [v];

  while (s < total) {
    const theta = Math.atan(polyline.grade(s));
    const power = powerAt(polyline, s, levels, threshold);
    const resistance =
      polyline.crrAt(s) * mass * 9.81 * Math.cos(theta) +
      mass * 9.81 * Math.sin(theta) +
      0.5 * AIR_DENSITY * cda * v * v;
    v = Math.max(0.5, v + ((power / Math.max(v, 1) - resistance) / mass) * SIM_STEP_S);
    s += v * SIM_STEP_S;
    time += SIM_STEP_S;
    times.push(time);
    distances.push(s);
    speeds.push(v);
  }

  const timeAt = (distance: number) => {
    const k = clamp(bisectLeft(distances, distance), 1, distances.length - 1);
    const d0 = at(distances, k - 1);

    return (
      at(times, k - 1) + ((at(times, k) - at(times, k - 1)) * (distance - d0)) / Math.max(at(distances, k) - d0, 1e-9)
    );
  };

  const lookup = (tau: number, series: ReadonlyArray<number>) => {
    const k = clamp(bisectLeft(times, tau), 1, times.length - 1);
    const fraction = (tau - at(times, k - 1)) / SIM_STEP_S;

    return at(series, k - 1) + (at(series, k) - at(series, k - 1)) * fraction;
  };

  const startDistance = polyline.closed ? polyline.length : 0;
  const start = timeAt(startDistance);
  const duration = timeAt(startDistance + polyline.length) - start;
  const count = Math.max(2, roundHalfEven(duration));
  const step = duration / count;
  const samples: Array<SpeedSample> = [];

  for (let index = 0; index < count; index++) {
    const tau = start + index * step;
    samples.push({ distance: Math.max(0, lookup(tau, distances) - startDistance), speed: lookup(tau, speeds) });
  }

  return { duration, samples };
}

export function checkpointArcs(polyline: Polyline, checkpoints: ReadonlyArray<Point>) {
  const arcs: Array<number> = [];
  let hint = 0;

  for (const checkpoint of checkpoints) {
    let best: [number, number, number] | undefined;

    for (let k = -5; k < 400; k++) {
      let index = hint + k;

      if (polyline.closed) {
        index = mod(index, polyline.segments);
      } else if (index < 0 || index >= polyline.segments) {
        continue;
      }
      const a = at(polyline.points, index);
      const b = at(polyline.points, (index + 1) % polyline.count);
      const abx = b.x - a.x;
      const abz = b.z - a.z;
      const denominator = abx * abx + abz * abz;
      const fraction = denominator
        ? clamp(((checkpoint.x - a.x) * abx + (checkpoint.z - a.z) * abz) / denominator, 0, 1)
        : 0;
      let distance = (a.x + abx * fraction - checkpoint.x) ** 2 + (a.z + abz * fraction - checkpoint.z) ** 2;

      if (a.road !== checkpoint.road || a.fwd !== checkpoint.fwd) {
        distance += 1e12;
      }

      if (best !== undefined && distance >= best[0]) {
        continue;
      }
      const start = at(polyline.cumulative, index);
      best = [distance, index, start + (at(polyline.cumulative, index + 1) - start) * fraction];
    }

    if (best === undefined) {
      continue;
    }
    arcs.push(best[2]);
    hint = best[1];
  }

  if (polyline.closed && arcs.length > 0 && at(arcs, 0) > polyline.length / 2) {
    arcs[0] = at(arcs, 0) - polyline.length;
  }

  for (let index = 1; index < arcs.length; index++) {
    if (at(arcs, index) < at(arcs, index - 1)) {
      arcs[index] = polyline.closed ? polyline.length : at(arcs, index - 1);
    }
  }

  return arcs;
}

export function progressPointers(
  points: ReadonlyArray<Point>,
  samples: ReadonlyArray<SpeedSample>,
  route: Route,
  zones: TurnZones | undefined,
  arcs: ReadonlyArray<number>,
): [Array<number>, Array<number>] {
  const count = points.length;
  const checkpoints = Array.from({ length: count }, () => 1);

  if (arcs.length > 2) {
    const ahead = arcs.slice(1);

    for (const [index, sample] of samples.entries()) {
      const passed = bisectRight(ahead, sample.distance);
      checkpoints[index] = passed < ahead.length ? passed + 1 : 1;
    }
  }
  const decisions = Array.from({ length: count }, () => 0);

  if (zones && zones.size > 0 && route.decisions.length > 0) {
    const inside = (point: Point) =>
      new Set(
        (zones.get(zoneKey(point.road, point.fwd)) ?? [])
          .filter((zone) => zone.start <= point.time && point.time <= zone.end)
          .map((zone) => zone.index),
      );
    const states = points.map((point) => inside(point));
    const events: Array<[number, number]> = [];
    let previous = states.length > 0 ? at(states, states.length - 1) : new Set<number>();

    for (const [index, now] of states.entries()) {
      for (const left of previous) {
        if (!now.has(left)) {
          events.push([index, left]);
        }
      }
      previous = now;
    }

    if (events.length > 0) {
      let pointer = at(events, 0)[1];
      const byState = new Map<number, Array<number>>();

      for (const [index, left] of events) {
        byState.set(index, [...(byState.get(index) ?? []), left]);
      }

      for (let index = 0; index < count; index++) {
        const left = byState.get(index);

        if (left) {
          pointer = (Math.max(...left) + 1) % route.decisions.length;
        }
        decisions[index] = pointer;
      }
    }
  }

  return [checkpoints, decisions];
}

export function turnSignal(zones: TurnZones | undefined, point: Point) {
  if (!zones) {
    return 0;
  }
  let best: [number, number] | undefined;

  for (const zone of zones.get(zoneKey(point.road, point.fwd)) ?? []) {
    if (!(zone.start <= point.time && point.time <= zone.end && zone.nibble)) {
      continue;
    }

    const candidate: [number, number] = [zone.end - zone.start, zone.nibble];

    if (best === undefined || candidate[0] < best[0] || (candidate[0] === best[0] && candidate[1] < best[1])) {
      best = candidate;
    }
  }

  return best?.[1] ?? 0;
}

export function laneOffsets(
  points: ReadonlyArray<Point>,
  options: PacerOptions,
  course: number,
  roadData: RoadData | undefined,
  wander: ReadonlyArray<number>,
  closed: boolean,
): [Array<number>, number] {
  const count = points.length;
  const leftTraffic = LEFT_TRAFFIC_COURSES.has(course);
  const sign = leftTraffic ? -1 : 1;

  if (options.lane !== undefined || roadData === undefined) {
    return [Array.from({ length: count }, () => sign * (options.lane ?? 0)), 1];
  }
  const inner: Array<number> = [];
  const outer: Array<number> = [];
  let known = 0;

  for (const point of points) {
    const plusSide = point.fwd !== leftTraffic;
    const limit = roadData.limits[`${course}:${point.road}:${plusSide ? 'f' : 'r'}`];

    if (limit) {
      known++;
      const low = limit[0];
      inner.push(low);
      outer.push(Math.max(limit[1] * widthFactor(roadData, course, point.road, point.time), low + 1));
    } else {
      inner.push(FALLBACK_LIMITS[0]);
      outer.push(FALLBACK_LIMITS[1]);
    }
  }

  const window = (index: number) =>
    Array.from({ length: LANE_LOOKAHEAD + 2 }, (_, k) =>
      closed ? mod(index + k - 1, count) : Math.min(count - 1, Math.max(0, index + k - 1)),
    );

  const desired: Array<number> = [];

  for (let index = 0; index < count; index++) {
    const ks = window(index);
    const low = Math.max(...ks.map((k) => at(inner, k)));
    const high = Math.min(...ks.map((k) => at(outer, k)));

    if (high - low < 2 * LANE_MARGIN_M + 0.2) {
      desired.push((low + high) / 2);
      continue;
    }
    const target = low + options.lanePosition * (high - low) + at(wander, index);
    desired.push(clamp(target, low + LANE_MARGIN_M, high - LANE_MARGIN_M));
  }
  const lanes = Array.from({ length: count }, () => 0);
  let current = at(desired, count - 1);

  for (const pass of [0, 1]) {
    for (let index = 0; index < count; index++) {
      current += clamp(at(desired, index) - current, -LANE_MAX_SPEED_MPS, LANE_MAX_SPEED_MPS);

      if (pass) {
        lanes[index] = sign * current;
      }
    }
  }

  return [lanes, known / points.length];
}

export function toInt32(value: number) {
  const wrapped = mod(value, 2 ** 32);

  return wrapped >= 2 ** 31 ? wrapped - 2 ** 32 : wrapped;
}

export function buildGhost(
  route: Route,
  polyline: Polyline,
  options: PacerOptions,
  pacerId: number,
  course: number,
  roadData?: RoadData,
  zones?: TurnZones,
) {
  const levels = powerLevels(options.watts ?? options.wkg * options.weight);
  const { duration, samples } = simulateSpeed(
    polyline,
    levels,
    options.weight + EXTRA_MASS_KG,
    options.slopeThreshold,
    options.cda,
  );
  const count = samples.length;
  const averageSpeed = polyline.length / duration;
  const startDistance = options.startDistance ?? route.leadinDistance;
  const totalDistance = route.leadinDistance + route.distance || startDistance + polyline.length;
  const t0 = roundHalfEven(startDistance / averageSpeed);
  const rng = new Random(route.nameHash || 1);
  const phi = 0.97;
  const drift = [0];

  for (let index = 0; index < count; index++) {
    drift.push(phi * at(drift, drift.length - 1) + rng.gaussian(options.wander * Math.sqrt(1 - phi * phi)));
  }
  const closing = at(drift, drift.length - 1) - at(drift, 0);
  const wander = drift.slice(0, -1).map((value, index) => value - (closing * index) / count);

  const headings = samples.map((sample) => polyline.tangentHeading(sample.distance));
  const points = samples.map((sample) => polyline.pointAt(sample.distance));
  const [lanes, known] = laneOffsets(points, options, course, roadData, wander, polyline.closed);
  const [checkpoints, decisions] = progressPointers(
    points,
    samples,
    route,
    zones,
    route.checkpoints.length > 0 ? checkpointArcs(polyline, route.checkpoints) : [],
  );
  let calories = t0 * (CALORIES_PER_WATT_PER_S * levels[1] + CALORIES_BASE_PER_S);
  const states: Array<PlayerState> = [];

  for (const [index, sample] of samples.entries()) {
    const point = at(points, index);
    const v = sample.speed;
    const power = powerAt(polyline, sample.distance, levels, options.slopeThreshold);
    const heading = at(headings, index);
    const rate = mod(at(headings, (index + 1) % count) - heading + Math.PI, 2 * Math.PI) - Math.PI;
    const lean = roundHalfEven(clamp(1_000_000 + LEAN_PER_HEADING_RATE_SPEED * rate * v, 960_000, 1_040_000));
    const lane = at(lanes, index);
    const roadPosition =
      ROAD_POSITION_CENTER + (point.fwd ? 1 : -1) * roundHalfEven(lane * ROAD_POSITION_UNITS_PER_METER);
    const [tx, tz] = polyline.tangentUnit(sample.distance);
    const distance = startDistance + sample.distance;
    const rpm = power > 0 ? CADENCE_BASE_RPM + CADENCE_RPM_PER_MPS * v : 0;

    states.push(
      create(PlayerStateSchema, {
        id: BigInt(pacerId),
        worldTime: BigInt(index * 1000),
        distance: Math.trunc(distance),
        roadTime: roundHalfEven(point.time * 1e6) + ROAD_TIME_OFFSET,
        laps: 0,
        speed: roundHalfEven(v * MM_PER_HOUR_PER_M_PER_S),
        roadPosition,
        cadenceUHz: roundHalfEven(rpm * MICRO_HZ_PER_RPM),
        psF10: 0,
        heartrate: 0,
        power,
        heading: BigInt(roundHalfEven(heading * 1e6)),
        lean: BigInt(lean),
        climbing: Math.trunc(route.leadinAscent + polyline.ascentAt(sample.distance)),
        time: t0 + index,
        f19: ((course << 16) | 0x11 | (point.fwd ? 4 : 0)) >>> 0,
        aux3:
          (0x0f | (turnSignal(zones, point) << 4) | (point.road << 8) | (point.fwd ? 0x2_00_00_00 : 0x1_00_00_00)) >>>
          0,
        progress: Math.min(255, Math.trunc((255 * distance) / totalDistance)) << 8,
        justWatching: false,
        calories: roundHalfEven(calories),
        x: point.x + lane * 100 * -tz,
        yAltitude: point.y + Y_RIDER_OFFSET_M * polyline.yUnits,
        z: point.z + lane * 100 * tx,
        watchingRiderId: BigInt(pacerId),
        groupId: 0n,
        sport: Sport.CYCLING,
        distLat: distance * 100,
        world: course,
        psF36: at(checkpoints, index),
        psF37: at(decisions, index),
        canSteer: false,
        route: toInt32(route.nameHash),
        activeSteer: false,
        portal: false,
      }),
    );
    calories += CALORIES_PER_WATT_PER_S * power + CALORIES_BASE_PER_S;
  }

  return { ghost: create(GhostSchema, { playerId: pacerId, states }), duration, known };
}

export function categoryLetter(wkg: number): Letter {
  if (wkg > 4) {
    return 'A';
  }

  if (wkg >= 3.3) {
    return 'B';
  }

  if (wkg >= 2.5) {
    return 'C';
  }

  return 'D';
}

export function profileLetter(profile: PlayerProfile) {
  for (const item of profile.publicAttributes) {
    if (item.id === PACE_PARTNER_LETTER_ATTR && item.stringValue) {
      return item.stringValue.trim().toUpperCase().slice(0, 1);
    }
  }

  return;
}

export function builtinProfile(letter: Letter) {
  return fromBinary(PlayerProfileSchema, Buffer.from(BUILTIN_PROFILES[letter], 'base64'));
}

export interface ProfileOptions {
  weight: number;
  firstName?: string | undefined;
  lastName?: string | undefined;
  height?: number | undefined;
}

export function buildProfile(
  options: ProfileOptions,
  pacerId: number,
  route: Route,
  base: PlayerProfile,
  letter: Letter,
) {
  const profile = clone(PlayerProfileSchema, base);
  profile.id = BigInt(pacerId);
  profile.weightInGrams = roundHalfEven(options.weight * 1000);

  if (options.firstName) {
    profile.firstName = options.firstName;
  }

  if (options.lastName) {
    profile.lastName = options.lastName;
  }

  if (options.height) {
    profile.heightInMillimeters = roundHalfEven(options.height * 10);
  }

  const attributeFor = (id: number) => {
    const found = profile.publicAttributes.find((item) => item.id === id);

    if (found) {
      return found;
    }
    const added = create(AttributeSchema, { id });
    profile.publicAttributes.push(added);

    return added;
  };

  attributeFor(PACE_PARTNER_ROUTE_ATTR).numberValue = BigInt(route.nameHash);
  attributeFor(PACE_PARTNER_LETTER_ATTR).stringValue = letter;

  return profile;
}

export function choosePacerId(folder: string, taken: ReadonlyMap<number, string>, requested?: number) {
  if (requested) {
    const owner = taken.get(requested);

    if (owner !== undefined && owner !== folder) {
      throw new RoutePacerError(t('robopacer_id_taken', { id: requested, folder: owner }));
    }

    return requested;
  }

  for (const [id, owner] of taken) {
    if (owner === folder) {
      return id;
    }
  }
  let candidate = RIDER_ID_BASE + (crc32(Buffer.from(folder, 'utf8')) % RIDER_ID_RANGE);

  while (taken.has(candidate)) {
    candidate++;
  }

  return candidate;
}

export function pacerFolder(wkg: number, route: Route) {
  return `${wkg} WKG - ${route.name.replaceAll(/[\\/:*?"<>|]/g, '')}`;
}

export interface Comparison {
  syntheticStates: number;
  recordedStates: number;
  duration: number;
  speedRmse: number;
  powerMatch: number;
  syntheticFlat: number;
  recordedFlat: number;
  headingError: number;
  positionMedian: number;
  position95: number;
  signals?: { agree: number; hit: number; recorded: number } | undefined;
  pointers?: { checkpoint: number; decision: number } | undefined;
  climbing: readonly [number, number, number, number];
}

function mostCommon(values: ReadonlyArray<number>) {
  const counts = new Map<number, number>();

  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  let best = at(values, 0);

  for (const [value, count] of counts) {
    if (count > (counts.get(best) ?? 0)) {
      best = value;
    }
  }

  return best;
}

const powerLevel = (power: number, flat: number) => (power < flat * 0.9 ? 0 : power > flat * 1.05 ? 2 : 1);

const nibble = (state: PlayerState) => (state.aux3 >>> 4) & 0xf;

export function compareWithRecording(polyline: Polyline, ghost: Ghost, duration: number, recording: Ghost): Comparison {
  const recorded = recording.states;
  const states = ghost.states;

  if (recorded.length === 0 || states.length < 2) {
    throw new RoutePacerError(t('robopacer_compare_empty'));
  }
  const arcs: Array<number> = [];
  let hint: number | undefined;

  for (const state of recorded) {
    const [arc, index] = polyline.nearestArc(state.x, state.z, hint);
    arcs.push(arc);
    hint = index;
  }
  const first = at(states, 0).distLat;
  const syntheticArc = states.map((state) => (state.distLat - first) / 100);
  const syntheticSpeed = states.map((state) => state.speed / MM_PER_HOUR_PER_M_PER_S);
  const indexAt = (arc: number) => clamp(bisectLeft(syntheticArc, arc), 1, syntheticArc.length - 1);

  const speedAt = (arc: number) => {
    const k = indexAt(arc);
    const a0 = at(syntheticArc, k - 1);
    const fraction = (arc - a0) / Math.max(at(syntheticArc, k) - a0, 1e-9);

    return at(syntheticSpeed, k - 1) + (at(syntheticSpeed, k) - at(syntheticSpeed, k - 1)) * clamp(fraction, 0, 1);
  };

  const syntheticFlat = mostCommon(states.map((state) => state.power));
  const recordedFlat = mostCommon(recorded.map((state) => state.power));
  const pairs = recorded.map((state, index) => ({ arc: at(arcs, index), state }));
  const synthetic = (arc: number) => at(states, indexAt(arc));
  const count = recorded.length;
  let squared = 0;
  let samePower = 0;
  const headingErrors: Array<number> = [];
  const positionErrors: Array<number> = [];

  for (const { arc, state } of pairs) {
    squared += (speedAt(arc) - state.speed / MM_PER_HOUR_PER_M_PER_S) ** 2;

    if (powerLevel(synthetic(arc).power, syntheticFlat) === powerLevel(state.power, recordedFlat)) {
      samePower++;
    }
    const difference = mod(polyline.tangentHeading(arc) - Number(state.heading) / 1e6 + Math.PI, 2 * Math.PI) - Math.PI;
    headingErrors.push(Math.abs(difference));
    const point = polyline.pointAt(arc);
    const [tx, tz] = polyline.tangentUnit(arc);
    const lane = ((state.roadPosition - ROAD_POSITION_CENTER) / ROAD_POSITION_UNITS_PER_METER) * (point.fwd ? 1 : -1);
    positionErrors.push(Math.hypot(point.x + lane * 100 * -tz - state.x, point.z + lane * 100 * tx - state.z) / 100);
  }
  positionErrors.sort((a, b) => a - b);
  const signalled = pairs.filter(({ state }) => nibble(state));
  let signals: Comparison['signals'];

  if (signalled.length > 0 || states.some((state) => nibble(state))) {
    signals = {
      agree: pairs.filter(({ arc, state }) => nibble(synthetic(arc)) === nibble(state)).length / count,
      hit:
        signalled.filter(({ arc, state }) => nibble(synthetic(arc)) === nibble(state)).length /
        Math.max(signalled.length, 1),
      recorded: signalled.length,
    };
  }
  let pointers: Comparison['pointers'];

  if (recorded.some((state) => state.psF37 || state.psF36 > 1)) {
    pointers = {
      checkpoint: pairs.filter(({ arc, state }) => Math.abs(synthetic(arc).psF36 - state.psF36) <= 1).length / count,
      decision: pairs.filter(({ arc, state }) => synthetic(arc).psF37 === state.psF37).length / count,
    };
  }

  return {
    syntheticStates: states.length,
    recordedStates: count,
    duration,
    speedRmse: Math.sqrt(squared / count),
    powerMatch: samePower / count,
    syntheticFlat,
    recordedFlat,
    headingError: (headingErrors.reduce((sum, value) => sum + value, 0) / count) * (180 / Math.PI),
    positionMedian: at(positionErrors, Math.floor(count / 2)),
    position95: at(positionErrors, Math.floor(count * 0.95)),
    signals,
    pointers,
    climbing: [
      at(states, 0).climbing,
      at(states, states.length - 1).climbing,
      at(recorded, 0).climbing,
      at(recorded, count - 1).climbing,
    ],
  };
}
