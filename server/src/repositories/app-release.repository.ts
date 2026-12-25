import { t } from '#src/i18n/index';
import type { BuildLog } from '#src/repositories/build-log.repository';
import { SessionRepository } from '#src/repositories/session.repository';
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const releaseSources = {
  zwift: {
    packageName: 'com.zwift.zwiftgame',
    feed: 'https://www.apkmirror.com/apk/zwift-inc/zwift/feed/',
    publishers: ['58956ae1b271546ab954ea7ce688ac9082f0406a97cd87b4f3da624018ae9450'] as ReadonlyArray<string>,
  },
  companion: {
    packageName: 'com.zwift.android.prod',
    feed: 'https://www.apkmirror.com/apk/zwift-inc/zwift-companion/feed/',
    publishers: ['9a5367a49fbd86391168d51fdb66f398f1222a53a13a70deaf61abbcef7db5bf'] as ReadonlyArray<string>,
  },
} as const;

export const skipSignatureCheckVariable = 'ZLUGGISH_SKIP_DOWNLOAD_SIGNATURE_CHECK';

const redirectLimit = 5;

export type ReleaseApp = keyof typeof releaseSources;

export interface MirrorRelease {
  readonly versionName: string;
  readonly versionCode: number | null;
  readonly url: string;
  readonly publishedAt: string | null;
}

export interface PureRelease {
  readonly versionName: string;
  readonly versionCode: number | null;
  readonly bytes: number | null;
  readonly filename: string;
  readonly url: string;
}

const browserHeaders = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};
const pureHeaders = { ...browserHeaders, Referer: 'https://apkpure.com/' };

const versionParts = (version: string) => version.split(/[.-]/).map((part) => Number(part) || 0);

const decode = (text: string) =>
  new SessionRepository().unescapeHtml(text.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')).trim();

export class AppReleaseRepository {
  static signatureCheckSkipped(env: Readonly<Record<string, string | undefined>> = process.env) {
    return /^(?:1|true)$/i.test(env[skipSignatureCheckVariable]?.trim() ?? '');
  }

  static async verifyPublisher(app: ReleaseApp, signers: () => Promise<ReadonlyArray<string>>) {
    const expected = releaseSources[app].publishers;
    let found: ReadonlyArray<string>;

    try {
      found = await signers();
    } catch (error) {
      throw new Error(t('app_release_publisher_mismatch', { value1: 'APKPure' }), { cause: error });
    }

    if (found.length === 0 || found.some((fingerprint) => !expected.includes(fingerprint))) {
      throw new Error(t('app_release_publisher_mismatch', { value1: 'APKPure' }), {
        cause: new Error(t('app_release_signed_by', { value1: found.join(', ') })),
      });
    }

    return found;
  }

  static async checkDownload(
    app: ReleaseApp,
    file: string,
    job: BuildLog,
    signers: () => Promise<ReadonlyArray<string>>,
  ) {
    if (AppReleaseRepository.signatureCheckSkipped()) {
      job.warn(
        'download_unverified',
        `${skipSignatureCheckVariable} is set, so the download is used without checking that Zwift signed it`,
        { variable: skipSignatureCheckVariable, file },
      );

      return;
    }
    const certificates = await AppReleaseRepository.verifyPublisher(app, signers);
    job.info('publisher_verified', 'Zwift signed every APK in the download', { certificates: certificates.join(', ') });
  }

  static compareVersions(a: string, b: string) {
    const left = versionParts(a);
    const right = versionParts(b);

    for (let index = 0; index < Math.max(left.length, right.length); index++) {
      const difference = (left[index] ?? 0) - (right[index] ?? 0);

      if (difference !== 0) {
        return Math.sign(difference);
      }
    }

    return 0;
  }

  static parseMirrorFeed(xml: string): MirrorRelease | null {
    const releases = xml
      .matchAll(/<item>([\s\S]*?)<\/item>/g)
      .map(([, item = '']) => {
        const field = (name: string) => {
          const value = new RegExp(String.raw`<${name}>([\s\S]*?)</${name}>`).exec(item)?.[1];

          return value === undefined ? null : decode(value);
        };
        const title = field('title') ?? '';
        const version = /\s(\d+(?:\.\d+)+)(?:\s+\((\d+)\))?\s+by\s/.exec(title);
        const url = field('link');

        if (!version?.[1] || !url || /\b(?:alpha|beta)\b/i.test(title)) {
          return null;
        }
        const published = field('pubDate');

        return {
          versionName: version[1],
          versionCode: version[2] ? Number(version[2]) : null,
          url,
          publishedAt: published && !Number.isNaN(Date.parse(published)) ? new Date(published).toISOString() : null,
        };
      })
      .filter((release) => release !== null)
      .toArray();

    return releases.toSorted((a, b) => AppReleaseRepository.compareVersions(b.versionName, a.versionName))[0] ?? null;
  }

  static parsePureLink(link: string): PureRelease | null {
    let url: URL;

    try {
      url = new URL(link);
    } catch {
      return null;
    }

    if (url.protocol !== 'https:') {
      return null;
    }
    const filename = url.searchParams.get('filename') ?? '';
    const version = /_(\d+(?:\.\d+)+)(?:\s*\((\d+)\))?_APKPure\.(?:xapk|apk)$/i.exec(filename);

    if (!version?.[1]) {
      return null;
    }
    const bytes = Number(url.searchParams.get('full_size'));

    return {
      versionName: version[1],
      versionCode: version[2] ? Number(version[2]) : null,
      bytes: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null,
      filename,
      url: link,
    };
  }

  async apkmirror(feed: string, signal?: AbortSignal): Promise<MirrorRelease | null> {
    const response = await fetch(feed, { headers: browserHeaders, signal: signal ?? null });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(t('app_release_source_error', { value1: 'APKMirror', value2: response.status }));
    }

    return AppReleaseRepository.parseMirrorFeed(await response.text());
  }

  async apkpure(packageName: string, signal?: AbortSignal): Promise<PureRelease | null> {
    const response = await fetch(`https://d.apkpure.com/b/XAPK/${encodeURIComponent(packageName)}?version=latest`, {
      headers: pureHeaders,
      redirect: 'manual',
      signal: signal ?? null,
    });
    await response.body?.cancel();
    const location = response.headers.get('location');

    if (response.status < 300 || response.status >= 400 || !location) {
      throw new Error(t('app_release_source_error', { value1: 'APKPure', value2: response.status }));
    }

    return AppReleaseRepository.parsePureLink(location);
  }

  async download(
    url: string,
    output: string,
    limit: number,
    signal: AbortSignal,
    progress?: (fraction: number) => void,
  ) {
    let address = new URL(url);
    let response: Response;

    for (let redirects = 0; ; redirects++) {
      if (address.protocol !== 'https:') {
        throw new Error(t('app_release_redirect_insecure', { value1: 'APKPure' }));
      }
      response = await fetch(address, { headers: pureHeaders, redirect: 'manual', signal });
      const location = response.headers.get('location');

      if (response.status < 300 || response.status >= 400 || location === null) {
        break;
      }
      await response.body?.cancel();

      if (redirects >= redirectLimit) {
        throw new Error(t('app_release_redirect_limit', { value1: 'APKPure' }));
      }
      address = new URL(location, address);
    }

    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(t('app_release_download_error', { value1: response.status }));
    }
    const length = Number(response.headers.get('content-length')) || null;

    if (length !== null && length > limit) {
      await response.body.cancel();
      throw new Error(t('app_release_download_too_large', { value1: Math.round(limit / 1e9) }));
    }

    let received = 0;
    let shown = 0;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, next) {
        received += chunk.length;

        if (length && received / length - shown >= 0.01) {
          shown = received / length;
          progress?.(Math.min(1, shown));
        }
        next(
          received > limit ? new Error(t('app_release_download_too_large', { value1: Math.round(limit / 1e9) })) : null,
          chunk,
        );
      },
    });

    await pipeline(Readable.from(response.body), count, createWriteStream(output, { flags: 'wx', mode: 0o600 }), {
      signal,
    });

    if (length !== null && received !== length) {
      throw new Error(t('app_release_download_incomplete'));
    }
    progress?.(1);

    return received;
  }
}
