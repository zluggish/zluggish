export const TEST_ROUTE_HASH = 3_000_000_000;

export const TEST_MARKER = 50_001;

interface Corner {
  x: number;
  z: number;
  rise: number;
}

const corners: ReadonlyArray<Corner> = [
  { x: 0, z: 0, rise: 10 },
  { x: 400, z: 0, rise: 0 },
  { x: 400, z: 100, rise: -10 },
  { x: 0, z: 100, rise: 0 },
];

export function loopPoints(step = 10) {
  const points: Array<{ x: number; y: number; z: number; time: number }> = [];
  let altitude = 0;
  let travelled = 0;
  const perimeter = 1000;

  for (const [index, corner] of corners.entries()) {
    const next = corners[(index + 1) % corners.length] ?? corner;
    const length = Math.hypot(next.x - corner.x, next.z - corner.z);

    for (let d = 0; d < length; d += step) {
      const fraction = d / length;
      points.push({
        x: (corner.x + (next.x - corner.x) * fraction) * 100,
        y: (altitude + corner.rise * fraction) * 200,
        z: (corner.z + (next.z - corner.z) * fraction) * 100,
        time: (travelled + d) / perimeter,
      });
    }
    altitude += corner.rise;
    travelled += length;
  }

  return points;
}

const entry = (point: { x: number; y: number; z: number; time: number }) =>
  `<entry road="5" dir="1" time="${point.time}" x="${point.x}" y="${point.y}" z="${point.z}"/>`;

export function routeXml(name = 'Test Loop') {
  const points = loopPoints();
  const checkpoints = [0, 25, 50, 75].flatMap((index) => points[index] ?? []);
  const first = points[0];

  return [
    '<?xml version="1.0"?>',
    `<route name="${name}" nameHash="${TEST_ROUTE_HASH}" distanceInMeters="1000" ascentInMeters="10" leadinDistanceInMeters="200" leadinAscentInMeters="2"/>`,
    `<highrescheckpoint>${points.map((point) => entry(point)).join('')}${first ? entry(first) : ''}</highrescheckpoint>`,
    `<checkpoint>${[...checkpoints, first].map((point) => (point ? entry(point) : '')).join('')}</checkpoint>`,
    `<decision><normal><entry markerId="${TEST_MARKER}" turn="1" forward="1"/></normal></decision>`,
  ].join('\n');
}

export const ROAD_XML = [
  '<roads>',
  '<road><id>5</id><defaultStyle>0</defaultStyle>',
  '<ent type="ENTITY_TYPE_ROADMARKER" m_style="1" m_roadTime1="0.55" m_roadTime2="0.75"/>',
  `<ent type="ENTITY_TYPE_INTERSECTIONMARKER" m_markerId="${TEST_MARKER}" m_roadId="5" m_roadTime1="0.2" m_roadTime2="0.3"/>`,
  '</road>',
  '</roads>',
].join('\n');

export const ROAD_STYLE_XML = '<styles><segment style="NORMAL"/><segment style="GRAVEL_DIRT"/></styles>';
