---
sidebar_position: 7
description: Keep all-time leaderboards on your server and choose whether riders get segment jerseys.
---

# All-time leaderboards

By default, live results use a 60-minute window and personal records use a 90-day window.

To use all-time leaderboards for both:

1. Set `leaderboards.allTime` to `true` in `zluggish.config.ts`.
2. Start the server again.

Jerseys are still valid for 60 minutes. Zluggish gives a jersey only for a new all-time record.

## Turn off segment jerseys

Riders get segment jerseys by default. An administrator can turn them off for everyone on the server:

1. In the web app, open **Manage → Server → Segment jerseys**.
2. Clear **Award segment jerseys**. The change is saved immediately and stays after a restart.

The game gives the jersey to the fastest rider on the leaderboard. While jerseys are off, Zluggish adds a placeholder named 👕 with a time of one second to each segment leaderboard, so no rider gets the jersey. Zluggish still saves segment times and personal records.

If you move from zwift-offline and its storage has a `disable_jerseys.txt` file, the storage migration turns jerseys off for you. Zluggish does not read the file after that.

## What live results show

Live results show rider names and times to anyone who can reach the server. Weight, heart rate and the activity behind a result are only included for signed-in riders.
