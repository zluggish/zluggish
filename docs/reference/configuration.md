---
sidebar_position: 1
description: The zluggish.config.ts configuration file.
---

# Configuration

The container makes `storage/zluggish.config.ts` on the first start, if the file does not exist. To change a setting, edit this file, then make the container again:

```sh
docker compose up -d --force-recreate
```

This example sets the advertised IP address and the API listener:

```ts
import { defineConfig } from 'zluggish/config';

export default defineConfig({
  storageDir: '../storage',
  server: { advertisedIp: '192.168.1.10' },
  network: { host: '0.0.0.0', api: { port: 443 } },
});
```

The [reference config](https://github.com/zluggish/zluggish/blob/main/examples/reference/zluggish.config.ts) shows every setting with its default and what it does. Copy only the settings you want to change; omitted settings keep their defaults.

## Rules

- `server.advertisedIp` must be an IP address that the game can reach. It cannot be a wildcard address.
- Each listener host must be an IP address or a host name. It cannot be empty. To listen on all IPv4 interfaces, use `0.0.0.0`.
- If a setting is not valid or not known, the server does not start.
- Config files are TypeScript code. Use only config files that you trust.
- The server reads the file only when it starts. After a change, start the server again.

To check a config before you start the server, use [`config validate`](cli/configuration.md).

## Web app listener

Set the web app listener under `network.web`:

```ts
network: {
  web: {
    enabled: true, // Set to false after setup to turn off the web app.
    host: null, // Defaults to network.host.
    port: 8080,
    publicUrl: 'https://zluggish.example.com', // For a reverse proxy.
  },
},
```

For the effect of `enabled` and `publicUrl`, see [Web app](../usage/web-app.md).

### Behind a reverse proxy

The web app allows 10 sign-in and setup attempts per minute from each client address. Behind a reverse proxy or Cloudflare Tunnel, every request comes from the proxy's address, so one person's attempts can make everyone else wait a minute. Set `trustedProxy` so Zluggish counts each client by the address that the proxy forwards:

```ts
network: {
  web: {
    publicUrl: 'https://zluggish.example.com',
    trustedProxy: { addresses: ['127.0.0.1'], header: 'X-Forwarded-For' },
  },
},
```

- `addresses` lists the IP addresses or CIDR ranges that the proxy connects from, such as `'172.16.0.0/12'` for a proxy in another Docker container. Only requests from these addresses can name a client address. Zluggish ignores the header on requests from any other address, including requests that reach the web listener directly.
- `header` is `'CF-Connecting-IP'` for Cloudflare Tunnel, or `'X-Forwarded-For'` for a proxy such as nginx or Caddy. Zluggish uses the last `X-Forwarded-For` entry, which is the address the proxy received the request from. In nginx, set `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. Caddy sets the header by default.

A request from the proxy without a valid client address counts under the proxy's address. If your proxy can limit requests itself, also limit `POST` requests to `/api/session` and `/api/setup` there. The game listeners do not use this setting.

## Logging

Set the log level under `logging`. See [Logging](../troubleshooting/logging.md).

## Environment variables

These settings come from the server's environment, not the config file. In Docker Compose, set them under `environment:` and recreate the container.

| Variable                                 | Effect                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ZLUGGISH_SKIP_DOWNLOAD_SIGNATURE_CHECK` | `true` or `1` builds apps that **Download and build** fetches from APKPure without checking that Zwift signed them. Riders could then install altered code as this server's app. Each such download logs a warning. See [Signature check for downloads](../install/clients/companion-android.md#signature-check-for-downloads). |

## Other settings

Most features have their settings on their own page:

| Setting                           | Page                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------ |
| `tls`                             | [Server certificate](../install/certificate.md)                                      |
| `dns.enabled`                     | [Ports](ports.md#optional-dns-with-docker)                                           |
| `network.host` and listener hosts | [IPv6](../install/ipv6.md)                                                           |
| `network.web.cloudflareAccess`    | [Remote access](../install/remote-access.md#show-each-household-only-its-own-riders) |
| `bots`                            | [Bots](../usage/features/bots.md)                                                    |
| `pelotons`                        | [Pelotons](../usage/features/pelotons.md)                                            |
| `leaderboards.allTime`            | [All-time leaderboards](../usage/features/leaderboards.md)                           |
| `equipment`                       | [Entitlements](../usage/features/entitlements.md)                                    |
| `proxy.mode`                      | [CDN proxy](../usage/features/cdn-proxy.md)                                          |
| `integrations.garmin.domain`      | [Garmin Connect](../usage/integrations/garmin.md)                                    |
| `integrations.discord`            | [Discord bridge](../usage/chat-bridges/discord.md)                                   |
| `integrations.matrix`             | [Matrix bridge](../usage/chat-bridges/matrix.md)                                     |
