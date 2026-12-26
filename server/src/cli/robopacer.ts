import { t } from '#src/i18n/index';
import { parseArguments } from '#src/cli/arguments';
import { ConfigError } from '#src/config/index';
import type { PlayerProfile } from '#src/protocol/generated/profile_pb';
import { PlayerProfileSchema } from '#src/protocol/generated/profile_pb';
import { GhostSchema } from '#src/protocol/generated/udp-node-msgs_pb';
import { Blob } from '#src/world/blob';
import type { Candidate, Letter, PacerOptions, RoadData, Route, TurnZones } from '#src/world/route-pacer';
import {
  buildGhost,
  buildProfile,
  builtinProfile,
  categoryLetter,
  CDA,
  CDA_TT_FACTOR,
  choosePacerId,
  closeLoop,
  compareWithRecording,
  courseWorld,
  intersectionMarkers,
  LANE_POSITION,
  LETTERS,
  pacerFolder,
  parseRouteXml,
  pickRoute,
  Polyline,
  powerLevels,
  profileLetter,
  roadSurfaces,
  routeHead,
  RoutePacerError,
  SLOPE_THRESHOLD,
  SURFACES,
  turnZones,
  WANDER,
  WORLD_NAMES,
  worldCourse,
  worldName,
  worldNumber,
  worldOf,
  yUnitsPerMeter,
} from '#src/world/route-pacer';
import { readWad, WadError, wadEntries } from '#src/world/wad';
import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { parseArgs } from 'node:util';

interface RobopacerContext {
  assets: string;
  robopacers: (config: string | undefined, storageDir: string | undefined) => Promise<string>;
  output: (message: string) => void;
}

const ROBOPACER_OPTIONS = {
  route: { type: 'string' },
  world: { type: 'string' },
  assets: { type: 'string' },
  'routes-dir': { type: 'string' },
  wkg: { type: 'string', multiple: true },
  weight: { type: 'string' },
  watts: { type: 'string' },
  'slope-threshold': { type: 'string' },
  bike: { type: 'string' },
  cda: { type: 'string' },
  height: { type: 'string' },
  'first-name': { type: 'string' },
  'last-name': { type: 'string' },
  letter: { type: 'string' },
  course: { type: 'string' },
  template: { type: 'string' },
  output: { type: 'string' },
  folder: { type: 'string' },
  id: { type: 'string' },
  'lane-position': { type: 'string' },
  lane: { type: 'string' },
  wander: { type: 'string' },
  'start-distance': { type: 'string' },
  peloton: { type: 'string' },
  compare: { type: 'string' },
  'dry-run': { type: 'boolean' },
  config: { type: 'string' },
  'storage-dir': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof ROBOPACER_OPTIONS; allowPositionals: true }>>['values'];

function number(values: Values, option: keyof Values) {
  const raw = values[option];

  if (raw === undefined || typeof raw !== 'string') {
    return;
  }
  const value = Number(raw);

  if (raw.trim() === '' || !Number.isFinite(value)) {
    throw new ConfigError(t('robopacer_invalid_number', { option }));
  }

  return value;
}

function integer(values: Values, option: keyof Values) {
  const value = number(values, option);

  if (value !== undefined && !Number.isSafeInteger(value)) {
    throw new ConfigError(t('robopacer_invalid_integer', { option }));
  }

  return value;
}

function wkgValues(values: Values) {
  const raw = (values.wkg ?? ['2.5']).flatMap((item) => item.split(',')).map((item) => item.trim());

  return raw.map((item) => {
    const value = Number(item);

    if (item === '' || !Number.isFinite(value) || value <= 0) {
      throw new ConfigError(t('robopacer_invalid_number', { option: 'wkg' }));
    }

    return value;
  });
}

const assetDirectories = () => [
  join(process.env['ProgramFiles(x86)'] ?? String.raw`C:\Program Files (x86)`, 'Zwift', 'assets'),
  join(homedir(), 'Library/Application Support/Zwift/assets'),
  join(homedir(), 'Documents', 'Zwift', 'assets'),
];

const isDirectory = (path: string) => existsSync(path) && statSync(path).isDirectory();

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

function findAssets(given: string | undefined) {
  if (given) {
    let folder = resolve(given);

    if (basename(folder).toLowerCase() === 'worlds') {
      folder = dirname(folder);
    }

    if (!isDirectory(join(folder, 'Worlds/'))) {
      throw new ConfigError(t('robopacer_assets_no_worlds', { path: given }));
    }

    return folder;
  }
  const found = assetDirectories().find((folder) => isDirectory(join(folder, 'Worlds/')));

  if (found === undefined) {
    throw new ConfigError(t('robopacer_assets_missing'));
  }

  return found;
}

class WorldFiles {
  private readonly cache = new Map<string, Map<string, Uint8Array>>();

  constructor(private readonly output: (message: string) => void) {}

  files(assets: string, world: string) {
    const cached = this.cache.get(world);

    if (cached) {
      return cached;
    }
    const wad = join(assets, `Worlds/world${world}/data_1.wad`);
    const files = new Map<string, Uint8Array>();

    if (isFile(wad)) {
      const prefixes = [
        `Worlds/world${world}/routes/routes`,
        `Worlds/world${world}/road.xml`,
        `Worlds/world${world}/roadstyle.xml`,
      ];

      try {
        for (const [name, data] of wadEntries(readWad(readFileSync(wad)))) {
          if (prefixes.some((prefix) => name.startsWith(prefix)) && name.endsWith('.xml')) {
            files.set(name, data);
          }
        }
      } catch (error) {
        if (error instanceof WadError) {
          throw new ConfigError(t('robopacer_wad_unreadable', { path: wad, reason: error.message }));
        }
        throw error;
      }
    } else {
      this.output(t('robopacer_wad_missing', { path: wad }));
    }
    this.cache.set(world, files);

    return files;
  }

  candidates(assets: string, worlds: ReadonlyArray<string>) {
    const candidates: Array<Candidate<{ world: string; data: Uint8Array; distance: string }>> = [];
    const decoder = new TextDecoder();

    for (const world of worlds) {
      const name = worldName(world) ?? world;
      this.output(t('robopacer_reading_world', { name, world }));

      for (const [file, data] of this.files(assets, world)) {
        if (!file.includes('/routes/routes')) {
          continue;
        }
        const head = routeHead(decoder.decode(data.subarray(0, 4096)));

        if (head) {
          candidates.push({
            label: t('robopacer_world_label', { world, name }),
            name: head.name,
            nameHash: head.nameHash,
            payload: { world, data, distance: head.distance },
          });
        }
      }
    }

    return candidates;
  }
}

function filesUnder(directory: string): Array<string> {
  return readdirSync(directory, { withFileTypes: true })
    .toSorted((a, b) => a.name.localeCompare(b.name, 'en'))
    .flatMap((entry) => (entry.isDirectory() ? filesUnder(join(directory, entry.name)) : join(directory, entry.name)));
}

function findRouteXml(spec: string, routesDir: string, world: string | undefined) {
  const candidates: Array<Candidate<string>> = [];

  for (const path of filesUnder(routesDir)) {
    if (!/^routes\d+\.xml$/.test(basename(path))) {
      continue;
    }

    if (world !== undefined && (worldOf(resolve(path)) ?? world) !== world) {
      continue;
    }
    const head = routeHead(readFileSync(path, 'utf8').slice(0, 4096));

    if (head) {
      candidates.push({ label: path, name: head.name, nameHash: head.nameHash, payload: path });
    }
  }

  return pickRoute(spec, candidates).payload;
}

function loadRouteXml(path: string) {
  return parseRouteXml(readFileSync(path, 'utf8'), basename(path, extname(path)));
}

function loadProfile(path: string) {
  return fromBinary(PlayerProfileSchema, readFileSync(path));
}

function findTemplate(template: string | undefined, letter: Letter, output: (message: string) => void) {
  if (!template) {
    return;
  }

  if (isFile(template)) {
    return template;
  }
  const candidates = new Map<string, string>();

  for (const path of filesUnder(template)) {
    const name = basename(path).toLowerCase();

    if (!name.endsWith('.bin') || name.includes('route')) {
      continue;
    }

    try {
      const found = profileLetter(loadProfile(path));

      if (found && !candidates.has(found)) {
        candidates.set(found, path);
      }
    } catch {
      continue;
    }
  }
  const exact = candidates.get(letter);

  if (exact) {
    return exact;
  }
  const letters = candidates.keys().toArray().toSorted();
  const nearest = letters[0];

  if (nearest !== undefined) {
    output(
      t('robopacer_template_missing_letter', {
        letter,
        path: template,
        found: letters.join(', '),
        using: nearest,
      }),
    );

    return candidates.get(nearest);
  }

  throw new ConfigError(t('robopacer_template_none', { path: template }));
}

function existingPacerIds(robopacers: string) {
  const ids = new Map<number, string>();

  if (!isDirectory(robopacers)) {
    return ids;
  }

  for (const folder of readdirSync(robopacers)) {
    const path = join(robopacers, folder, 'profile.bin');

    if (!isFile(path)) {
      continue;
    }

    try {
      ids.set(Number(loadProfile(path).id), folder);
    } catch {
      continue;
    }
  }

  return ids;
}

function findWorldFile(
  name: string,
  world: string | undefined,
  xmlPath: string | undefined,
  assetsArgument: string | undefined,
  worlds: WorldFiles,
) {
  if (xmlPath) {
    const folder = dirname(resolve(xmlPath));

    for (const candidate of [join(folder, '..', name), join(folder, name)]) {
      if (isFile(candidate)) {
        return readFileSync(candidate, 'utf8');
      }
    }
  }

  if (world) {
    let assets: string;

    try {
      assets = findAssets(assetsArgument);
    } catch {
      return;
    }
    const data = worlds.files(assets, world).get(`Worlds/world${world}/${name}`);

    if (data) {
      return new TextDecoder().decode(data);
    }
  }

  return;
}

function roadData(assets: string): RoadData {
  const { roadLimits, roadWidths } = Blob.roads(assets);

  return { limits: roadLimits, widths: roadWidths };
}

function pelotonEntry(folder: string, bots: number) {
  const id = folder
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-|-$/g, '');

  return `  { id: ${JSON.stringify(id)}, pacer: ${JSON.stringify(folder)}, bots: ${bots} },`;
}

const percent = (value: number) => (value * 100).toFixed(1);

function reportComparison(
  output: (message: string) => void,
  path: string,
  comparison: ReturnType<typeof compareWithRecording>,
) {
  output(t('robopacer_compare_header', { path }));
  output(
    t('robopacer_compare_states', {
      synthetic: comparison.syntheticStates,
      recorded: comparison.recordedStates,
    }),
  );
  output(
    t('robopacer_compare_lap', { synthetic: comparison.duration.toFixed(0), recorded: comparison.recordedStates }),
  );
  output(t('robopacer_compare_speed', { rmse: comparison.speedRmse.toFixed(2) }));
  output(
    t('robopacer_compare_power', {
      match: percent(comparison.powerMatch),
      synthetic: comparison.syntheticFlat,
      recorded: comparison.recordedFlat,
    }),
  );
  output(t('robopacer_compare_heading', { error: comparison.headingError.toFixed(2) }));
  output(
    t('robopacer_compare_position', {
      median: comparison.positionMedian.toFixed(2),
      high: comparison.position95.toFixed(2),
    }),
  );

  if (comparison.signals) {
    output(
      t('robopacer_compare_signals', {
        agree: percent(comparison.signals.agree),
        hit: percent(comparison.signals.hit),
        recorded: comparison.signals.recorded,
      }),
    );
  }

  if (comparison.pointers) {
    output(
      t('robopacer_compare_pointers', {
        checkpoint: percent(comparison.pointers.checkpoint),
        decision: percent(comparison.pointers.decision),
      }),
    );
  }
  const [syntheticFirst, syntheticLast, recordedFirst, recordedLast] = comparison.climbing;
  output(t('robopacer_compare_climbing', { syntheticFirst, syntheticLast, recordedFirst, recordedLast }));
}

function choice<T extends string>(values: Values, option: keyof Values, choices: ReadonlyArray<T>) {
  const raw = values[option];

  if (raw === undefined) {
    return;
  }

  const found = choices.find((item) => item === raw);

  if (found === undefined) {
    throw new ConfigError(t('robopacer_invalid_choice', { option, choices: choices.join(', ') }));
  }

  return found;
}

function listRoutes(values: Values, context: RobopacerContext) {
  const world = values.world ? worldNumber(values.world) : undefined;
  const assets = findAssets(values.assets);
  const worlds = new WorldFiles(context.output);

  for (const number of world ? [world] : WORLD_NAMES.map((name) => worldNumber(name))) {
    for (const candidate of worlds.candidates(assets, [number])) {
      context.output(
        t('robopacer_list_row', {
          label: candidate.label.padEnd(26),
          hash: candidate.nameHash.padEnd(12),
          distance: (Number(candidate.payload.distance) || 0).toFixed(0).padStart(8),
          name: candidate.name,
        }),
      );
    }
  }

  return 0;
}

interface LoadedRoute {
  route: Route;
  world: string | undefined;
  xmlPath: string | undefined;
}

function loadRoute(values: Values, spec: string, worlds: WorldFiles): LoadedRoute {
  const world = values.world ? worldNumber(values.world) : undefined;

  if (isFile(spec)) {
    return { route: loadRouteXml(spec), world: world ?? worldOf(resolve(spec)), xmlPath: spec };
  }

  if (values['routes-dir']) {
    const xmlPath = findRouteXml(spec, values['routes-dir'], world);

    return { route: loadRouteXml(xmlPath), world: world ?? worldOf(resolve(xmlPath)), xmlPath };
  }
  const assets = findAssets(values.assets);
  const picked = pickRoute(
    spec,
    worlds.candidates(assets, world ? [world] : WORLD_NAMES.map((name) => worldNumber(name))),
  );

  return {
    route: parseRouteXml(new TextDecoder().decode(picked.payload.data)),
    world: picked.payload.world,
    xmlPath: undefined,
  };
}

async function createPacers(values: Values, context: RobopacerContext) {
  const { output } = context;
  const spec = values.route;

  if (!spec) {
    throw new ConfigError(t('robopacer_route_required'));
  }
  const wkgs = wkgValues(values);

  if ((values.folder !== undefined || values.id !== undefined) && wkgs.length > 1) {
    throw new ConfigError(t('robopacer_single_wkg'));
  }
  const weightOption = number(values, 'weight');
  const watts = number(values, 'watts');
  const slopeThreshold = integer(values, 'slope-threshold') ?? SLOPE_THRESHOLD;
  const bike = choice(values, 'bike', ['road', 'tt'] as const) ?? 'road';
  const cdaOption = number(values, 'cda');
  const height = number(values, 'height');
  const letterOption = choice(values, 'letter', LETTERS);
  const courseOption = integer(values, 'course');
  const requestedId = integer(values, 'id');
  const lanePosition = number(values, 'lane-position') ?? LANE_POSITION;
  const lane = number(values, 'lane');
  const wander = number(values, 'wander') ?? WANDER;
  const startDistance = number(values, 'start-distance');
  const peloton = integer(values, 'peloton');
  const dryRun = values['dry-run'] ?? false;
  const worlds = new WorldFiles(output);
  const { route, xmlPath, world: routeWorld } = loadRoute(values, spec, worlds);
  let world = routeWorld;
  let course: number;
  let courseName: string;

  if (courseOption === undefined) {
    const known = world === undefined ? undefined : worldCourse(world);

    if (known === undefined || world === undefined) {
      throw new ConfigError(t('robopacer_course_required'));
    }
    course = known;
    courseName = worldName(world) ?? world;
  } else {
    course = courseOption;
    courseName = t('robopacer_course_number', { course: courseOption });
    world ??= courseWorld(courseOption);
  }
  const closedWith = closeLoop(route);
  const roadXml = findWorldFile('road.xml', world, xmlPath, values.assets, worlds);
  const styleXml = findWorldFile('roadstyle.xml', world, xmlPath, values.assets, worlds);
  let zones: TurnZones | undefined;

  if (route.decisions.length === 0) {
    output(t('robopacer_no_decisions'));
  } else if (roadXml === undefined) {
    output(t('robopacer_no_road_xml'));
  } else {
    zones = turnZones(route, intersectionMarkers(roadXml));
    output(
      t('robopacer_turn_signals', {
        placed: zones.values().reduce((sum, list) => sum + list.length, 0),
        total: route.decisions.length,
      }),
    );
  }
  const roads = lane === undefined ? roadData(context.assets) : undefined;
  const polyline = new Polyline(route.points, yUnitsPerMeter(route, world, output));

  if (roadXml && styleXml) {
    polyline.setSurfaces(roadSurfaces(roadXml, styleXml));
    const surfaces = polyline.surfaces ?? [];
    const shares = SURFACES.map(
      (surface) => [surface, surfaces.filter((item) => item === surface).length / surfaces.length] as const,
    )
      .filter(([, share]) => share > 0)
      .map(([surface, share]) => t('robopacer_surface_share', { share: (share * 100).toFixed(0), surface }));
    output(t('robopacer_surfaces', { surfaces: shares.join(', ') }));
  } else {
    output(t('robopacer_no_surfaces'));
  }

  if (closedWith) {
    output(t('robopacer_loop_closed', { count: closedWith }));
  }
  output(
    t('robopacer_route_summary', {
      name: route.name,
      hash: route.nameHash,
      course: courseName,
      checkpoints: polyline.count,
      length: polyline.length.toFixed(1),
      distance: route.distance.toFixed(1),
      ascent: polyline.ascent.toFixed(1),
      xmlAscent: route.ascent.toFixed(1),
      shape: polyline.closed ? t('robopacer_closed_loop') : t('robopacer_open_route'),
    }),
  );

  const robopacers = values.output
    ? resolve(values.output)
    : await context.robopacers(values.config, values['storage-dir']);

  for (const wkg of wkgs) {
    const letter = letterOption ?? categoryLetter(wkg);
    const templatePath = findTemplate(values.template, letter, output);
    const base: PlayerProfile = templatePath ? loadProfile(templatePath) : builtinProfile(letter);
    const weight = weightOption || base.weightInGrams / 1000 || 65;
    const folder = values.folder ?? pacerFolder(wkg, route);
    const pacerId = choosePacerId(folder, existingPacerIds(robopacers), requestedId);
    const options: PacerOptions = {
      wkg,
      weight,
      watts: watts || undefined,
      slopeThreshold,
      cda: cdaOption || CDA * (bike === 'tt' ? CDA_TT_FACTOR : 1),
      lane,
      lanePosition,
      wander,
      startDistance,
    };
    const { ghost, duration, known } = buildGhost(route, polyline, options, pacerId, course, roads, zones);
    const profile = buildProfile(
      { weight, firstName: values['first-name'], lastName: values['last-name'], height },
      pacerId,
      route,
      base,
      letter,
    );
    const routeBin = toBinary(GhostSchema, ghost);
    const profileBin = toBinary(PlayerProfileSchema, profile);
    const [descent, flat, climb] = powerLevels(options.watts ?? wkg * weight);
    const speeds = ghost.states.map((state) => state.speed / 3_600_000);
    output(
      t('robopacer_category', {
        letter,
        weight: weight.toFixed(1),
        descent,
        flat,
        climb,
        template: templatePath ?? t('robopacer_builtin_profile'),
      }),
    );

    if (lane === undefined) {
      output(t('robopacer_lane', { share: (known * 100).toFixed(0), position: lanePosition.toFixed(2) }));
    }
    output(
      t('robopacer_result', {
        folder,
        id: pacerId,
        states: ghost.states.length,
        seconds: duration.toFixed(0),
        minutes: Math.floor(duration / 60),
        rest: String(Math.floor(duration % 60)).padStart(2, '0'),
        speed: ((speeds.reduce((sum, value) => sum + value, 0) / speeds.length) * 3.6).toFixed(1),
        size: Math.floor(routeBin.length / 1024),
      }),
    );

    if (values.compare) {
      reportComparison(
        output,
        values.compare,
        compareWithRecording(polyline, ghost, duration, fromBinary(GhostSchema, readFileSync(values.compare))),
      );
    }

    if (dryRun) {
      continue;
    }
    const target = join(robopacers, folder);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'route.bin'), routeBin);
    writeFileSync(join(target, 'profile.bin'), profileBin);
    output(t('robopacer_written', { path: target }));

    if (peloton !== undefined) {
      output(t('robopacer_peloton', { entry: pelotonEntry(folder, peloton) }));
    }
  }

  if (!dryRun) {
    output(t('robopacer_reload'));
  }

  return 0;
}

export async function robopacerCommand(argv: Array<string>, context: RobopacerContext) {
  const { values, positionals } = parseArguments({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: ROBOPACER_OPTIONS,
  });
  const [, action, ...extra] = positionals;

  if (values.help || action === undefined) {
    context.output(t('robopacer_usage'));

    return 0;
  }

  if (extra.length > 0) {
    throw new ConfigError(t('unexpected_arguments'));
  }

  try {
    switch (action) {
      case 'list': {
        return listRoutes(values, context);
      }

      case 'create': {
        return await createPacers(values, context);
      }

      default: {
        throw new ConfigError(t('robopacer_unknown_command'));
      }
    }
  } catch (error) {
    if (error instanceof RoutePacerError) {
      throw new ConfigError(error.message);
    }
    throw error;
  }
}
