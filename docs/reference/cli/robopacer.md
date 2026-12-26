---
sidebar_position: 6
description: Create a RoboPacer from a route in the Zwift game files.
---

# RoboPacer commands

`robopacer create` makes a [RoboPacer](../../usage/features/robopacers.md) from a route of the game, instead of a ride that you record. It reads the route from the game files, simulates a rider at the power that you select, and writes `profile.bin` and `route.bin` to `storage/robopacers/<folder>/`.

The command does not lock the storage, so the server can run. To load the new RoboPacers, select **Reload bots** in the web app, or restart the server.

| Command                                        | Result                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| `robopacer list [--world NAME] [--assets DIR]` | Show the routes of one world, or of all worlds, with their length. |
| `robopacer create --route NAME [options]`      | Create one RoboPacer for each `--wkg` value.                       |
| `robopacer --help`                             | Show all options.                                                  |

```sh
node server/dist/src/cli/bin.js robopacer list --world watopia
node server/dist/src/cli/bin.js robopacer create --world "makuri islands" --route "wandering flats" --wkg 2.5 --peloton 20
node server/dist/src/cli/bin.js robopacer create --world watopia --route "sugar cookie" --wkg 2,2.5,3.5,4.5
```

## Find the route

The routes are in `Worlds/worldN/data_1.wad` of the Zwift game assets. The command looks for the assets in the usual install folders on Windows and macOS. In other places, give the folder that holds `Worlds` with `--assets DIR`.

- `--route` takes the route name, its `nameHash`, or a part of the name that matches one route only.
- `--world` searches one world only, which is much faster than searching all of them. With a route XML file, it sets the world instead of the `worldN` folder in the path.
- `--route` can also be the path of a route XML file. With `--routes-dir DIR`, the command searches a folder of route XML files that you already took out of the game files.

If the path of a route XML file does not contain `worldN`, give the course ID with `--course`. Put `road.xml` and `roadstyle.xml` of the world next to the `routes` folder. Without them, the pacer shows no turn signals and rides on asphalt everywhere.

The Docker image does not contain the game files. Mount the assets, or a folder of route XML files, into the container and give its container path.

## How the pacer rides

- **Power:** the flat power is W/kg times the weight. The pacer pushes 10% harder on climbs and eases 20% on descents. `--slope-threshold` sets where a climb starts.
- **Speed:** a physics model turns the power into speed, with gravity, rolling resistance, drag and inertia. Dirt and gravel roll about 3 times slower than asphalt. `--bike tt` lowers the drag by 11%. The speed may not exactly match the Zwift model.
- **Lane:** the pacer rides in the lane of each road, from the road limits of the server. `--lane-position` moves it in the lane, `--wander` sets how much it moves sideways, and `--lane` keeps it at a fixed distance from the center line.
- **Turns:** the pacer shows the turn signals of the route at each intersection, so a rider who follows it takes the same turns.

## Profile and folder

The pacer uses a built-in profile for its category. The category comes from W/kg: A above 4, B from 3.3 to 4, C from 2.5 to 3.2 and D below 2.5. `--letter` selects another category. `--template` uses your own `profile.bin`, or a folder with one for each category.

The folder name is `<W/kg> WKG - <route name>`. `--folder` and `--id` select another folder or player ID when you create one pacer. When you create a pacer again in the same folder, it keeps its player ID.

`--output DIR` writes to another RoboPacers folder. Without it, the command uses `robopacers` in the storage of the selected config, or `--storage-dir`.

With `--peloton N`, the command also shows an entry with N bots to add to `pelotons` in `zluggish.config.ts`. See [Pelotons](../../usage/features/pelotons.md).

## Check a pacer

`--compare PATH` compares the new pacer with a `route.bin` recorded in the game on the same route. It shows the difference in lap time, speed, power, heading, position, turn signals and climbing. Use it with `--dry-run` to write no files.
