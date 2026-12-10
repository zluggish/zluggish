---
sidebar_position: 1
description: Use the Zluggish web app to manage rides, accounts and the server.
---

# Web app

In the Zluggish web app, riders see their activities and install the patched Zwift and Companion apps. Administrators also manage users and the server there.

On a local network, open the web app at `http://<server-address>:8080` using the default web app port. Setup commands, one-time passwords and server logs can be copied over HTTP. If the browser blocks automatic copying, select and copy the text from the field that appears.

![The Zluggish web app showing activities, a route map, elevation profile and ride statistics](../../media/screenshots/webapp-activities.png)

## Rider pages

| Page         | What you can do                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Activities   | Browse rides by month. View the route, elevation and ride statistics. Download FIT files and images.                           |
| Profile      | Edit your profile and avatar, change your password, and use **Import / Export** to transfer data.                              |
| Climbs       | See the climb portals you have ridden, with categories, elevation profiles and best times.                                     |
| Integrations | Set up [activity uploads and workout imports](integrations/index.md).                                                          |
| Settings     | Toggle ghosts and regenerate power curves.                                                                                     |
| Apps         | Set up Zwift for Windows, macOS, Linux or Android, or [install Companion on Android](../install/clients/companion-android.md). |

A web app sign-in lasts 24 hours. Each account keeps at most 20 web app sign-ins at once. A 21st sign-in ends the oldest one.

Zluggish builds a ride's charts and power curve from its FIT file. It skips both for a FIT file larger than 8 MiB or with more than 250,000 messages, far beyond a day-long ride. Zluggish still saves that ride and its FIT file, offers the file for download and uploads it to your integrations.

## Administrator pages

Open **Manage** in the sidebar.

- **Users** lets you create, disable or delete accounts, set passwords, change roles and end sessions.
- The **Users** list shows when each user last rode and last signed in to the game or the web app. Hover over a time to see the exact date. A user who is riding shows **Riding now** in place of the last ride.
- **Users → Create user** gives a new user a one-time password by default. Give the user this password. The password shows only once, on the new user's page. At first sign-in to the web app, the user chooses their own password. Until then, the user cannot ride Zwift. To choose the password yourself, select **Set a password**.
- On a user's page, **Reset to one-time password** replaces the user's password with a new one-time password from the server and signs the user out everywhere. The password shows only once. If it is lost, reset it again.
- **Users → a user → Delete user** removes the account and everything in it: activities, FIT files, photos, segment and route results, segment and route replays, goals, bookmarks, settings and service connections. The confirmation shows how many activities the user has. Type the user's login name to delete. You cannot delete your own account or a user who is riding. Deleting cannot be undone, so disable the account instead to keep its history. A deleted user's player ID is not given to a new user.
- **Android apps** lets you publish [Zwift](../install/clients/android.md#publish-zwift-for-android) and [Companion](../install/clients/companion-android.md#publish-companion) builds for your server.
- **Server** lets you rotate the [certificate](../install/certificate.md), [start a backup](../maintenance/backup-and-restore.md), read logs and manage bots, events and world settings.

## Turn off the web app

To turn off the web app, set `network.web.enabled` to `false` in `zluggish.config.ts` and restart the server. You can still sign in through the game launcher and ride.
