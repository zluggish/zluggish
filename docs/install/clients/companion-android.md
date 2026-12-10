---
sidebar_position: 5
description: Publish and install Companion for Zluggish on Android and send Companion traffic to your server.
---

# Companion (Android)

**Companion for Zluggish** is a patched Zwift companion app for Zluggish. It installs next to the official Zwift companion app and does not need a rooted device.

On a new server, an administrator must first [publish Companion](#publish-companion).

## Install Companion

1. In the [web app](../../usage/web-app.md), open **Apps → Zwift Companion → Android** on the Android device.
2. Select **Download Companion**. The page shows the version and download size. If a download is unavailable, ask your administrator to [publish the app](#publish-companion).
3. Open the downloaded file and allow your browser to install it. If Play Protect prompts about the unknown app, select **Install anyway**.
4. [Change the DNS settings](#modify-android-dns-settings).
5. Open **Companion for Zluggish** and sign in with your Zluggish login name and password.

Download the app from the Zluggish server you want to connect to. Each server has its own certificate, so a build from another server will not trust it.

## Update Companion

When your administrator publishes an update or [rotates the server certificate](../certificate.md), download and install the new build from the same setup page.

## Modify Android DNS settings

The app reaches your server only if Android resolves the Zwift host names to it. The [DNS settings page](dns-settings.md) lists several ways to do this. [Virtual Hosts](dns-settings.md#virtual-hosts-android) is usually the easiest to start with.

Point `secure.zwift.com` and `us-or-rly101.zwift.com` at your Zluggish server. Copy the entries from the setup page into Virtual Hosts. Leave `cdn.zwift.com` on public DNS for Companion images.

If Android's **Private DNS** setting bypasses your chosen DNS server, turn it off while you use the redirect. The redirect applies to both installed copies of Companion. Disable it before using the official service.

## Publish Companion

An administrator does this once per app version.

1. On the Zluggish server riders will connect to, open **Manage → Android apps → Companion** as an administrator.
2. Select **Download and build** if offered. The server fetches the app from APKPure, [checks that Zwift signed it](#signature-check-for-downloads) and patches it.
3. To upload instead, use **Upload Companion**. The server accepts an APK or a split bundle (`.apks`, `.xapk` or `.apkm`). It can also rebuild a [zoffline-companion release](https://github.com/fatsbrown/zoffline-companion/releases/latest) or replace the certificate in an existing Zluggish Companion APK. Keep the page open until the upload finishes.
4. Wait for Zluggish to patch and sign the app. The server builds it in the background and shows its progress on the same page.
5. When the build finishes, open **Apps → Zwift Companion → Android** on the Android device, then [download and install the patched app](#install-companion) from this server.

The server keeps the last upload so **Build again** can rebuild it.

If you replace an older build that used the official app ID, upload it again. Riders install the new app separately and sign in again.

### Signature check for downloads

APKPure is a third-party mirror. Before **Download and build** patches and signs a download with the server's key, Zluggish checks the APK's v2 or v3 signature and compares the signing certificate with Zwift's. It refuses a download that is unsigned, changed after signing or signed by anyone else, and keeps nothing from it. The build status then says the download is not signed by Zwift. The download must also be Zwift's own app, not an already patched Zluggish build. Redirects to an address without HTTPS are refused.

The check applies only to downloads. Files you upload are not checked, so upload only files you trust.

If Zwift starts signing its apps with a new key, downloads fail until Zluggish is updated. Meanwhile, upload the app yourself, or an administrator can turn the check off by setting `ZLUGGISH_SKIP_DOWNLOAD_SIGNATURE_CHECK` to `true` in the server's environment:

```yaml
services:
  zluggish:
    environment:
      ZLUGGISH_SKIP_DOWNLOAD_SIGNATURE_CHECK: 'true'
```

:::danger

With the check off, the server signs whatever the mirror serves and offers it to riders as this server's app. If the mirror or a download host serves altered code, riders install it and give it their sign-in. Every download then logs a warning. Remove the variable as soon as you can.

:::

### Build tools and backups

The server downloads and verifies APKEditor and, if needed, Java for the first rebuild. It can reuse Java 11 or later from `PATH`. An existing Zluggish APK only needs its certificate replaced. Keep the `tools/` directory mounted across container updates to reuse the tools. The example Compose file does this.

Save `storage/companion/signer.pem` separately. [Server backups](../../maintenance/backup-and-restore.md) skip the Companion directory, including the signing key and APKs. If the server signs the app with a new key, riders must uninstall the previous copy before installing the new one.

### Memory for a rebuild

Rebuilding Companion needs a Java heap of at least 512 MB. Java and Zluggish use about 768 MB more on top of that. Unless something sets the heap, Java gives it a quarter of the container's memory limit, so a 1 GB container gets a 256 MB heap and the rebuild runs out of memory.

The Companion page warns before a rebuild if the heap looks too small. If a build runs out of memory, the page says so and shows what Java had. Either of these gives Java enough memory:

- Raise the container's memory limit to 2 GB or more.
- Set the heap with `JDK_JAVA_OPTIONS`, and give the container at least 768 MB more than the heap:

  ```yaml
  services:
    zluggish:
      environment:
        JDK_JAVA_OPTIONS: '-Xmx512m'
  ```

Restart Zluggish after the change, then select **Build again**.
