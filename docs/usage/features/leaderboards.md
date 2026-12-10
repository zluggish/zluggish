---
sidebar_position: 7
description: Keep all-time leaderboards on your server.
---

# All-time leaderboards

By default, live results use a 60-minute window and personal records use a 90-day window.

To use all-time leaderboards for both:

1. Set `leaderboards.allTime` to `true` in `zluggish.config.ts`.
2. Start the server again.

Jerseys are still valid for 60 minutes. Zluggish gives a jersey only for a new all-time record.

Live results show rider names and times to anyone who can reach the server. Weight, heart rate and the activity behind a result are only included for signed-in riders.
