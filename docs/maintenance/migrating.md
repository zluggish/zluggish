---
sidebar_position: 2
description: Move from zwift-offline to Zluggish.
---

# Migrate from zwift-offline

Zluggish is a TypeScript rewrite of the legacy zwift-offline app. It adds a Svelte web app for users, server settings, activities and integrations, and it keeps accounts and settings in SQLite with a typed config file.

You must migrate the zwift-offline accounts with a command before the first start. The server does not start on a zwift-offline database that is not migrated. Each migration command first saves a gzip-compressed snapshot in `storage/backups/`. If the snapshot fails, the migration stops before changing the legacy data. Keep the earliest migration snapshot if you plan to roll back to zwift-offline.

:::danger

Back up your zwift-offline folder before you start.

:::

## Migrate

These steps use Docker Compose. Run the commands from the directory with `docker-compose.yml`. To run the CLI from source, see [Admin CLI](../reference/cli/index.md#run-from-source).

1. Back up the complete zwift-offline folder.
2. Stop zwift-offline.
3. Follow steps 1 and 2 of [Install the server](../install/server.md). Do not start the server yet.
4. Copy the zwift-offline `storage` directory to the `storage` directory of Zluggish.
5. To keep the settings from zwift-offline, [migrate the settings](#migrate-the-settings) now. This step is optional. Do it before you migrate the accounts and before the first start.
6. Migrate the accounts:

   ```sh
   docker compose run --rm --no-deps zluggish zluggish accounts migrate
   ```

   If the command cannot find the solo owner, see [Migrate legacy accounts](../reference/cli/accounts.md#migrate-legacy-accounts).

7. Set a password for the user that becomes the administrator. The migration removes the zwift-offline passwords. The user ID is the name of the user's folder in `storage`. Put the new password in `storage/new-password.txt`, then run this command with the user ID in place of `1`:

   ```sh
   docker compose run --rm --no-deps zluggish zluggish accounts recover --user 1 --password-file /usr/src/app/zluggish/storage/new-password.txt
   ```

   Delete `new-password.txt` after the command.

8. Start the server. It converts the rest of the storage when it starts.

   ```sh
   docker compose up -d
   ```

9. Follow [first-time setup](../install/server.md#first-time-setup). Select **Use an existing user** and select the user from step 7. That user becomes the administrator.
10. Set the passwords of the other users again.
11. Set up each Zwift device again from **Apps**. With the default TLS settings, Zluggish generates a [new server certificate](../install/certificate.md) the first time it starts.

## Migrate the settings

[`config migrate`](../reference/cli/configuration.md) reads the zwift-offline settings files and writes a new `zluggish.config.ts`:

```sh
docker compose run --rm --no-deps zluggish zluggish config migrate --output /usr/src/app/zluggish/storage/zluggish.config.ts
```

With Docker, set `network.host` to `'0.0.0.0'` in the new config. The migrated value is `'127.0.0.1'`, so clients cannot reach the server through the container's ports.

If a migration stops before it is complete, run the same command with the same destination again. Keep `.config-migration.json`, and do not edit the config before the migration is complete.

## Roll back

1. Stop Zluggish.
2. Restore the zwift-offline folder from your backup. To use the Zluggish pre-migration snapshot, extract the earliest `.tar.gz` archive into an empty zwift-offline storage directory.
3. Start zwift-offline.
