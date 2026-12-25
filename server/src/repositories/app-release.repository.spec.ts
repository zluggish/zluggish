import {
  AppReleaseRepository,
  releaseSources,
  skipSignatureCheckVariable,
} from '#src/repositories/app-release.repository';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

const { compareVersions, parseMirrorFeed, parsePureLink } = AppReleaseRepository;

const item = (title: string, link: string, date: string) =>
  `<item><title>${title}</title><link>${link}</link><pubDate>${date}</pubDate></item>`;

await test('reads the newest stable release from an APKMirror feed', () => {
  const feed = `<?xml version="1.0"?><rss><channel><title>Download Example APKs - APKMirror</title>
${item('Example 3.91.2 by Example, Inc.', 'https://example.test/3-91-2/', 'Mon, 09 Nov 2026 22:15:49 +0000')}
${item('Example 3.93.0 beta by Example, Inc.', 'https://example.test/3-93-0-beta/', 'Tue, 24 Nov 2026 10:00:00 +0000')}
${item('Example 3.92.0 by Example, Inc.', 'https://example.test/3-92-0/', 'Mon, 23 Nov 2026 20:42:17 +0000')}
</channel></rss>`;

  assert.deepEqual(parseMirrorFeed(feed), {
    versionName: '3.92.0',
    versionCode: null,
    url: 'https://example.test/3-92-0/',
    publishedAt: '2026-11-23T20:42:17.000Z',
  });
});

await test('keeps the version code an APKMirror title carries and decodes entities', () => {
  const feed = item(
    'Example: Indoor &amp; Outdoor 1.126.0 (169052) by Example, Inc.',
    'https://example.test/a?b=1&amp;c=2',
    'Wed, 18 Nov 2026 19:56:05 +0000',
  );

  assert.deepEqual(parseMirrorFeed(feed), {
    versionName: '1.126.0',
    versionCode: 169_052,
    url: 'https://example.test/a?b=1&c=2',
    publishedAt: '2026-11-18T19:56:05.000Z',
  });
  assert.equal(parseMirrorFeed('<rss><channel></channel></rss>'), null);
  assert.equal(
    parseMirrorFeed(item('Example &#9999999999; 1.2.3 by Example', 'https://example.test/', ''))?.versionName,
    '1.2.3',
  );
});

await test('reads the version and size from an APKPure download link', () => {
  const xapk = parsePureLink(
    'https://files.example.test/XAPK/abc?filename=Example%3A+Indoor+Cycling_1.126.0+%28169052%29_APKPure.xapk&full_size=1949632327&token=x',
  );
  assert.deepEqual(xapk && { ...xapk, url: '' }, {
    versionName: '1.126.0',
    versionCode: 169_052,
    bytes: 1_949_632_327,
    filename: 'Example: Indoor Cycling_1.126.0 (169052)_APKPure.xapk',
    url: '',
  });

  const apk = parsePureLink('https://files.example.test/APK/abc?filename=Example+Companion_3.91.2_APKPure.apk');
  assert.equal(apk?.versionName, '3.91.2');
  assert.equal(apk?.versionCode, null);
  assert.equal(apk?.bytes, null);
  assert.equal(parsePureLink('https://files.example.test/APK/abc?filename=readme.txt'), null);
  assert.equal(parsePureLink('not a link'), null);
});

await test('compares version names part by part', () => {
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersions('3.91.2', '3.92.0'), -1);
  assert.equal(compareVersions('3.92', '3.92.0'), 0);
});

await test('accepts only an https download link', () => {
  assert.equal(parsePureLink('http://files.example.test/APK/abc?filename=Example+Companion_3.91.2_APKPure.apk'), null);
});

await test('accepts a download only when Zwift signed it', async () => {
  const [zwift = ''] = releaseSources.companion.publishers;

  assert.deepEqual(await AppReleaseRepository.verifyPublisher('companion', () => Promise.resolve([zwift])), [zwift]);
  await assert.rejects(
    AppReleaseRepository.verifyPublisher('companion', () => Promise.resolve(['ab'.repeat(32)])),
    /not signed by Zwift/,
  );
  await assert.rejects(
    AppReleaseRepository.verifyPublisher('companion', () => Promise.resolve([zwift, 'ab'.repeat(32)])),
    /not signed by Zwift/,
  );
  await assert.rejects(
    AppReleaseRepository.verifyPublisher('companion', () => Promise.resolve(releaseSources.zwift.publishers)),
    /not signed by Zwift/,
  );
  await assert.rejects(
    AppReleaseRepository.verifyPublisher('zwift', () => Promise.reject(new Error('The APK has no signature'))),
    /not signed by Zwift/,
  );
});

await test('the signature check is skipped only when the administrator says so', () => {
  const skipped = (value?: string) =>
    AppReleaseRepository.signatureCheckSkipped({ [skipSignatureCheckVariable]: value });

  assert.equal(skipSignatureCheckVariable, 'ZLUGGISH_SKIP_DOWNLOAD_SIGNATURE_CHECK');
  assert.equal(skipped('true'), true);
  assert.equal(skipped('1'), true);
  assert.equal(skipped(' TRUE '), true);
  assert.equal(skipped(), false);
  assert.equal(skipped(''), false);
  assert.equal(skipped('0'), false);
  assert.equal(skipped('false'), false);
  assert.equal(skipped('yes please'), false);
});

await test('follows download redirects only to https addresses', async (t) => {
  const folder = mkdtempSync(resolve(tmpdir(), 'zluggish-release-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const hops: Array<string> = [];
  let insecure = true;
  t.mock.method(globalThis, 'fetch', (input: URL) => {
    hops.push(input.href);

    if (input.pathname === '/first') {
      return Promise.resolve(
        new Response(null, { status: 302, headers: { Location: insecure ? 'http://cdn.example.test/file' : '/file' } }),
      );
    }

    return Promise.resolve(new Response('apk bytes', { headers: { 'Content-Length': '9' } }));
  });
  const repository = new AppReleaseRepository();
  const signal = new AbortController().signal;

  await assert.rejects(
    repository.download('https://files.example.test/first', resolve(folder, 'a'), 100, signal),
    /does not use HTTPS/,
  );
  assert.deepEqual(hops, ['https://files.example.test/first']);
  await assert.rejects(
    repository.download('http://files.example.test/first', resolve(folder, 'b'), 100, signal),
    /does not use HTTPS/,
  );

  insecure = false;
  hops.length = 0;
  assert.equal(await repository.download('https://files.example.test/first', resolve(folder, 'c'), 100, signal), 9);
  assert.deepEqual(hops, ['https://files.example.test/first', 'https://files.example.test/file']);
  assert.equal(readFileSync(resolve(folder, 'c'), 'utf8'), 'apk bytes');
});
