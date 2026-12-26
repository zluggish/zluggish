import type { RiderDocumentName } from '#src/enum';
import { importFilenameSchema } from '#src/dtos/profile-import.dto';
import { importStages, restoreNames } from '#src/migrations/storage';
import { AssetFiles } from '#src/repositories/files.repository';
import { RiderDocuments } from '#src/repositories/rider-document.repository';
import { WorkoutPublication } from '#src/repositories/workout-publication.repository';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Schema } from 'effect';

const files = new AssetFiles();

const pythonStage = /^\.import-/;

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)));

const documentRow = Schema.Struct({ player_id: Schema.Finite });

function firstLine(text: string) {
  return text.split(/\r?\n/, 1)[0]?.trim() ?? '';
}

function withoutNulls(text: string) {
  const token: unknown = JSON.parse(text);

  return isRecord(token)
    ? JSON.stringify(Object.fromEntries(Object.entries(token).filter(([, value]) => value !== null)))
    : text;
}

function convertDocument(
  db: DatabaseSync,
  documents: RiderDocuments,
  name: RiderDocumentName,
  convert: (text: string) => string,
) {
  for (const row of db.prepare('SELECT player_id FROM rider_document WHERE name=?').all(name)) {
    const player = Schema.decodeUnknownSync(documentRow)(row).player_id;
    let text;
    let converted;

    try {
      text = documents.text(player, name) ?? '';
      converted = convert(text);
    } catch {
      continue;
    }

    if (!converted) {
      documents.remove(player, name);
    } else if (converted !== text) {
      documents.put(player, name, converted);
    }
  }
}

function workoutEntry(entry: unknown) {
  if (!isRecord(entry)) {
    return entry;
  }

  const { synced_for_date: day, ...converted } = entry;

  if (converted.event_id === undefined && converted.id !== undefined) {
    converted.event_id = converted.id;
  }

  if (day && !converted.start_date_local && !converted.start_date) {
    converted.start_date_local = day;
  }

  return converted;
}

function convertWorkouts(path: string) {
  let stored: unknown;

  try {
    stored = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return;
  }

  if (!isRecord(stored)) {
    return;
  }

  const { workouts, settings, ...entry } = stored;

  const converted = (Array.isArray(workouts) ? workouts : [entry]).map((item) => workoutEntry(item));

  files.writeDurable(
    path,
    JSON.stringify(isRecord(settings) ? { workouts: converted, settings } : { workouts: converted }),
    true,
  );
}

function restoreInterruptedImports(db: DatabaseSync, documents: RiderDocuments, storage: string) {
  for (const { player, path, manifest } of importStages(storage)) {
    if (
      !pythonStage.test(basename(path)) ||
      manifest?.state !== 'publishing' ||
      !db.prepare('SELECT 1 FROM user WHERE player_id=?').get(player)
    ) {
      continue;
    }

    for (const name of Schema.decodeUnknownSync(Schema.Array(importFilenameSchema))(manifest.files)) {
      const old = resolve(path, `old-${name}`);

      if (existsSync(old)) {
        documents.put(player, name, readFileSync(old));
      } else {
        documents.remove(player, name);
      }
    }

    restoreNames(db, player, manifest);
  }
}

export function removePythonImports(storage: string) {
  for (const { path } of importStages(storage)) {
    if (pythonStage.test(basename(path))) {
      rmSync(path, { recursive: true });
    }
  }
}

export function migrateRiderData(db: DatabaseSync, storage: string) {
  const documents = new RiderDocuments(db, storage);
  restoreInterruptedImports(db, documents, storage);

  if (existsSync(resolve(storage, 'credentials-key.bin'))) {
    convertDocument(db, documents, 'garth/oauth1_token.json', withoutNulls);
    convertDocument(db, documents, 'strava4_session.txt', firstLine);
    convertDocument(db, documents, 'runalyze_token.txt', firstLine);
  }

  new WorkoutPublication(db, storage).recover();

  for (const rider of readdirSync(storage)) {
    const workouts = resolve(storage, rider, 'intervals_icu_workout.json');

    if (/^\d+$/.test(rider) && existsSync(workouts)) {
      convertWorkouts(workouts);
    }
  }

  db.exec(`DELETE FROM job WHERE type='artifact_cleanup' AND json_extract(payload, '$.directory') IS NULL;
    UPDATE job SET payload=json_set(payload, '$.playbacks', '')
      WHERE type='rider_cleanup' AND json_extract(payload, '$.playbacks') IS NULL;
    DELETE FROM activity_file WHERE "full"!=0;
    ALTER TABLE activity_file DROP COLUMN "full";`);
}
