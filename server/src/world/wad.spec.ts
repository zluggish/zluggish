import { decompress, readWad, WadError, wadEntries } from '#src/world/wad';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const ascii = (value: string) => [...new TextEncoder().encode(value)];

const stream = Uint8Array.from([2, ...ascii('abcd'), 0x00, 4, 1, ...ascii('xyz'), 0xc0 | 1, 3, 7, 0x20 | 3, 1]);

await test('decompress expands literal runs, back references and overlapping copies', () => {
  assert.equal(text(decompress(stream)), 'abcdabcdxyzabcdxxxxxx');
});

await test('decompress rejects a back reference before the start', () => {
  assert.throws(() => decompress(Uint8Array.from([2, ...ascii('abcd'), 0x00, 9])), WadError);
});

await test('decompress rejects truncated input', () => {
  assert.throws(() => decompress(Uint8Array.from([5, ...ascii('ab')])), WadError);
});

function entry(name: string, content: string) {
  const header = new Uint8Array(4 + 0x60 + 8 + 0x54);
  header.set(ascii(name.replaceAll('/', '\\')), 4);
  new DataView(header.buffer).setUint32(4 + 0x60 + 4, content.length, true);
  const padding = (0x40 - (content.length % 0x40)) % 0x40;

  return [...header, ...ascii(content), ...Array.from({ length: padding }, () => 0)];
}

const contents = Uint8Array.from([
  ...Array.from({ length: 0x20_00 }, () => 0),
  ...entry('Worlds/world1/road.xml', '<roads/>'),
  ...entry('Worlds/world1/routes/routes1.xml', '<route name="A"/>'),
]);

function wad(checksum = crc32(contents, 0xff_ff_ff_ff)) {
  const data = contents;
  const compressed = [0, data.length & 0xff, data.length >> 8, ...data];
  const raw = new Uint8Array(0x1_00 + compressed.length);
  raw.set(ascii('ZWF!'));
  const view = new DataView(raw.buffer);
  view.setUint32(0xf0, checksum, true);
  view.setUint32(0xf8, data.length, true);
  view.setUint32(0xfc, compressed.length, true);
  raw.set(compressed, 0x1_00);

  return raw;
}

await test('readWad checks the header and checksum, and wadEntries lists the files', () => {
  const files = new Map([...wadEntries(readWad(wad()))].map(([name, data]) => [name, text(data)]));

  assert.deepEqual(
    files,
    new Map([
      ['Worlds/world1/road.xml', '<roads/>'],
      ['Worlds/world1/routes/routes1.xml', '<route name="A"/>'],
    ]),
  );
});

await test('readWad rejects files without the Zwift header or with a bad checksum', () => {
  const raw = wad();
  raw[0] = 0;

  assert.throws(() => readWad(raw), WadError);
  assert.throws(() => readWad(wad(1)), WadError);
});
