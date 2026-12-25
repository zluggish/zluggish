import { run } from '#src/cli/cli';
import { ConfigError } from '#src/config/index';
import { PlayerProfileSchema } from '#src/protocol/generated/profile_pb';
import { GhostSchema } from '#src/protocol/generated/udp-node-msgs_pb';
import { profileLetter } from '#src/world/route-pacer';
import { ROAD_STYLE_XML, ROAD_XML, routeXml } from '#tests/support/route-xml';
import { fromBinary } from '@bufbuild/protobuf';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { test } from 'node:test';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zluggish-robopacer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const world = join(root, 'xml', 'world1');
  mkdirSync(join(world, 'routes'), { recursive: true });
  const route = join(world, 'routes', 'routes1.xml');
  writeFileSync(route, routeXml());
  writeFileSync(join(world, 'road.xml'), ROAD_XML);
  writeFileSync(join(world, 'roadstyle.xml'), ROAD_STYLE_XML);

  return { root, route };
}

async function cli(...args: Array<string>) {
  const lines: Array<string> = [];
  const code = await run(['robopacer', ...args], (line) => {
    lines.push(line);
  });

  return { code, text: lines.join('\n') };
}

const load = (folder: string) => ({
  ghost: fromBinary(GhostSchema, readFileSync(join(folder, 'route.bin'))),
  profile: fromBinary(PlayerProfileSchema, readFileSync(join(folder, 'profile.bin'))),
});

await test('robopacer create writes one RoboPacer per W/kg value and keeps their IDs on a rerun', async (t) => {
  const { root, route } = fixture(t);
  const output = join(root, 'robopacers');
  const first = await cli(
    'create',
    '--route',
    'test loop',
    '--routes-dir',
    join(root, 'xml'),
    '--wkg',
    '2.5,3.5',
    '--output',
    output,
    '--peloton',
    '12',
  );

  assert.equal(first.code, 0);
  assert.match(first.text, /Turn signals: 1 of 1 decisions placed on the road/);
  assert.match(first.text, /pacer: "2\.5 WKG - Test Loop", bots: 12/);
  assert.deepEqual(readdirSync(output).toSorted(), ['2.5 WKG - Test Loop', '3.5 WKG - Test Loop']);
  const slow = load(join(output, '2.5 WKG - Test Loop'));
  const fast = load(join(output, '3.5 WKG - Test Loop'));

  assert.equal(profileLetter(slow.profile), 'C');
  assert.equal(profileLetter(fast.profile), 'B');
  assert.notEqual(slow.profile.id, fast.profile.id);
  assert.equal(BigInt(slow.ghost.playerId), slow.profile.id);
  assert.ok(fast.ghost.states.length < slow.ghost.states.length);

  await cli('create', '--route', route, '--output', output);

  assert.equal(load(join(output, '2.5 WKG - Test Loop')).profile.id, slow.profile.id);
});

await test('robopacer create --dry-run writes nothing', async (t) => {
  const { root, route } = fixture(t);
  const output = join(root, 'dry');
  const result = await cli('create', '--route', route, '--output', output, '--dry-run');

  assert.equal(result.code, 0);
  assert.equal(existsSync(output), false);
});

await test('robopacer create needs a course when the route path does not name a world', async (t) => {
  const { root } = fixture(t);
  const loose = join(root, 'loose.xml');
  writeFileSync(loose, routeXml());

  await assert.rejects(cli('create', '--route', loose, '--dry-run'), ConfigError);
  const result = await cli('create', '--route', loose, '--course', '6', '--dry-run');

  assert.equal(result.code, 0);
});

await test('robopacer create uses --world for a loose route file and to choose between two worlds', async (t) => {
  const { root, route } = fixture(t);
  const loose = join(root, 'loose.xml');
  writeFileSync(loose, routeXml());
  const second = join(root, 'xml', 'world2', 'routes');
  mkdirSync(second, { recursive: true });
  writeFileSync(join(second, 'routes1.xml'), readFileSync(route));
  const search = ['create', '--route', 'test loop', '--routes-dir', join(root, 'xml'), '--dry-run'];

  const single = await cli('create', '--route', loose, '--world', 'watopia', '--dry-run');
  assert.equal(single.code, 0);
  await assert.rejects(cli(...search), ConfigError);
  const chosen = await cli(...search, '--world', 'watopia');
  assert.equal(chosen.code, 0);
});

await test('robopacer rejects bad options and unknown commands', async (t) => {
  const { root, route } = fixture(t);

  await assert.rejects(cli('create', '--route', route, '--wkg', 'fast', '--dry-run'), ConfigError);
  await assert.rejects(cli('create', '--route', route, '--bike', 'gravel', '--dry-run'), ConfigError);
  await assert.rejects(cli('create', '--route', route, '--wkg', '2,3', '--id', '5', '--dry-run'), ConfigError);
  await assert.rejects(cli('create', '--route', 'nowhere', '--routes-dir', join(root, 'xml')), ConfigError);
  await assert.rejects(cli('create'), ConfigError);
  await assert.rejects(cli('remove'), ConfigError);
  const help = await cli('--help');

  assert.match(help.text, /zluggish robopacer create --route NAME/);
});
