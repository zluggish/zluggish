---
sidebar_position: 5
description: Upload Zluggish activities to your own Kondis server.
---

# Kondis

[Kondis](https://github.com/konditori/kondis) is a training log that you host yourself. Zluggish can upload each finished ride to it.

## Create an API key in Kondis

1. Sign in to Kondis and go to **Settings → Connections**.
2. Create an API key with only the `activities:import` scope. Zluggish needs no other scope.
3. Copy the key. It starts with `kondis_`, and Kondis shows it only once.

## Connect Zluggish

1. In the Zluggish web app, go to **Integrations → Kondis**.
2. Enter the Kondis address, the URL you open Kondis at, for example `https://kondis.example.com`. If Kondis runs under a path, include the path.
3. Paste the API key and select **Save credentials**.
4. Select **Test connection**. Zluggish asks Kondis to look up an upload with the key. If Kondis refuses the key, the message gives the reason: the key is unknown, expired or revoked, it lacks the `activities:import` scope, or the Kondis server does not take uploads with an API key yet.

The Zluggish server must be able to reach the address. The server keeps the key encrypted. To replace the key, paste a new one. To keep the saved key while you change the address, leave the key field empty.

## Uploads

When **Upload completed activities** is selected, Zluggish uploads each finished ride to Kondis. To send an activity by hand, open it under **Activities** and select **Upload to integrations**. You can also set the `uploads.kondis.enabled` preference.

Zluggish sends the FIT file that the game recorded. Kondis files the ride as a virtual ride.

Zluggish sends each activity with a fixed ID that combines the ID of your Zluggish server and the activity. If Zluggish sends the same activity again, for example after a lost connection, Kondis recognizes it and does not create a second activity.

After the upload, Zluggish checks on it a few times over about a minute while Kondis reads the file. When Kondis has the activity, the activity page in Zluggish links to it with **View on Kondis**. If Kondis takes longer, the upload still counts as sent, but no link appears.

If Kondis cannot read the file, the upload shows as failed with the reason from Kondis. When you retry it, Zluggish sends it with a new ID, because Kondis keeps the failed upload under the old one. If Kondis refuses the API key, the activity page says why and links to **Integrations**.
