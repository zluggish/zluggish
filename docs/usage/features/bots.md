---
sidebar_position: 2
description: Load ghosts as bots that ride the world.
---

# Bots

Bots are ghosts that continue to ride, on all routes.

## Turn on bots

1. Set `bots.enabled` to `true` in `zluggish.config.ts`.
2. To make copies of each bot, set `bots.multiplier` to an integer from 1 to 100.
3. Start the server again.

A large multiplier can decrease the performance.

## Control the bots

An administrator controls the bots from the web app. The game chat does not accept these commands.

1. Open **Manage → Server** and find **Bots**.
2. Select a **User** who is riding now.
3. Select a **Command**, then select **Send to bots**.

| Command                                | Result                                                                  |
| -------------------------------------- | ----------------------------------------------------------------------- |
| Group bots around the rider            | Group the bots.                                                         |
| Group all bots around the rider        | Group the bots and their copies.                                        |
| Keep bots grouped around the rider     | Group the bots each time that the rider changes roads.                  |
| Keep all bots grouped around the rider | Group the bots and their copies each time that the rider changes roads. |
| Stop automatic grouping                | Stop the automatic grouping.                                            |
| Spread the bots out                    | Put the bots at random positions.                                       |
| Set the RoboPacer peloton size         | Change a [peloton](pelotons.md).                                        |

## Names and equipment

To set the names, nationalities and equipment of bots, make a JSON file and set `bots.ridersFile` to its path in `zluggish.config.ts`. A relative path starts from the folder of the config file. Then start the server again.

```json
{
  "riders": [{ "first_name": "Ana", "last_name": "Lopez", "is_male": false, "country_code": 724 }]
}
```

Without this setting, bots get random names from the built-in list.

If you have a `bot.txt` catalogue from zwift-offline, set `bots.ridersFile` to its path. The format is the same. The old Python catalogue helper is not included.

For random bots, see the [zoffline-bots repository](https://github.com/oldnapalm/zoffline-bots).
