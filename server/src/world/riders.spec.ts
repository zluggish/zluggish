import { packageRoot } from '#src/config/load';
import { PlayerProfileSchema } from '#src/protocol/generated/profile_pb';
import { RiderPool } from '#src/world/riders';
import { isFieldSet } from '@bufbuild/protobuf';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

await test('synthetic rider profiles make their weight public', () => {
  const pool = new RiderPool(resolve(packageRoot(), '../assets'), '');
  const profile = pool.profile(8_000_001n);

  assert.ok(profile.weightInGrams > 0);
  assert.equal(profile.privacyBits & 4n, 4n);
});

await test('riders file entries carry their rank, specialty and a build that fits it', (t) => {
  const folder = mkdtempSync(resolve(tmpdir(), 'riders-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = resolve(folder, 'riders.json');
  writeFileSync(
    file,
    JSON.stringify({
      riders: [
        {
          first_name: 'Giulio',
          last_name: 'Climber',
          is_male: true,
          specialty: 'climber',
          rank: 17,
          body_type: 6194,
          weight_in_grams: 58_000,
          height_in_millimeters: 1760,
        },
        {
          first_name: 'Tim',
          last_name: 'Sprinter',
          is_male: true,
          specialty: 'sprinter',
          weight_in_grams: 64_000,
          height_in_millimeters: 1760,
        },
      ],
    }),
  );
  const pool = new RiderPool(resolve(packageRoot(), '../assets'), file);

  const climber = pool.profile(8_000_001n);
  assert.deepEqual(pool.traitsOf(climber.id), { rank: 17, specialty: 'climber' });
  assert.equal(climber.weightInGrams, 58_000);
  assert.equal(climber.bodyType, (6194 & ~0x18_00) | 0x8_00);

  const sprinter = pool.profile(8_000_002n);
  assert.deepEqual(pool.traitsOf(sprinter.id), { rank: 1, specialty: 'sprinter' });
  assert.ok(sprinter.weightInGrams >= 70_000 && sprinter.weightInGrams <= 80_000);
});

await test('facial hair from the riders file is kept, and random without it', (t) => {
  const folder = mkdtempSync(resolve(tmpdir(), 'riders-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = resolve(folder, 'riders.json');
  writeFileSync(
    file,
    JSON.stringify({
      riders: [
        { first_name: 'Bearded', is_male: true, facial_hair_type: 2222, facial_hair_colour: 77 },
        { first_name: 'Shaven', is_male: true, facial_hair_type: 0 },
        { first_name: 'Random', is_male: true },
      ],
    }),
  );
  const pool = new RiderPool(resolve(packageRoot(), '../assets'), file);

  const bearded = pool.profile(8_000_001n);
  assert.deepEqual([bearded.facialHairType, bearded.facialHairColour], [2222, 77]);
  assert.equal(pool.profile(8_000_002n).facialHairType, 0);
  assert.ok(isFieldSet(pool.profile(8_000_003n), PlayerProfileSchema.field.facialHairType));
});
