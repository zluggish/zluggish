import { t } from '#src/i18n/index';
import { crc32 } from 'node:zlib';

const HEADER_SIZE = 0x1_00;

const TABLE_SIZE = 0x20_00;

const ENTRY_NAME_SIZE = 0x60;

const ENTRY_ALIGN = 0x40;

const ENTRY_HEADER_SIZE = 4 + ENTRY_NAME_SIZE + 8 + 0x54;

export class WadError extends Error {}

class Output {
  bytes: Uint8Array;

  length = 0;

  constructor(capacity: number) {
    this.bytes = new Uint8Array(Math.max(capacity, 64));
  }

  reserve(extra: number) {
    if (this.length + extra <= this.bytes.length) {
      return;
    }
    const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.length + extra));
    grown.set(this.bytes.subarray(0, this.length));
    this.bytes = grown;
  }

  append(source: Uint8Array, start: number, count: number) {
    if (start + count > source.length) {
      throw new WadError(t('wad_truncated'));
    }
    this.reserve(count);
    this.bytes.set(source.subarray(start, start + count), this.length);
    this.length += count;
  }

  repeat(offset: number, count: number) {
    const start = this.length - offset;

    if (start < 0) {
      throw new WadError(t('wad_back_reference'));
    }
    this.reserve(count);

    if (offset >= count) {
      this.bytes.copyWithin(this.length, start, start + count);
    } else {
      for (let index = 0; index < count; index++) {
        this.bytes[this.length + index] = this.bytes[start + index] ?? 0;
      }
    }
    this.length += count;
  }
}

function byteAt(source: Uint8Array, position: number) {
  const value = source[position];

  if (value === undefined) {
    throw new WadError(t('wad_truncated'));
  }

  return value;
}

function literalRun(source: Uint8Array, position: number, out: Output) {
  let length = byteAt(source, position);
  let next = position + 1;

  if (length) {
    length += 2;
  } else {
    length = byteAt(source, next) | (byteAt(source, next + 1) << 8);
    next += 2;
  }
  out.append(source, next, length);

  return next + length;
}

function backReference(source: Uint8Array, position: number, out: Output): [number, number] {
  const b0 = byteAt(source, position);
  const kind = b0 & 0xe0;
  let trailing: number;
  let length: number;
  let offset: number;
  let next: number;

  if (kind < 0xc0) {
    trailing = b0 & 3;
    length = (b0 >> 5) + 4;
    offset = byteAt(source, position + 1) | ((b0 & 0xc) << 6);
    next = position + 2;
  } else if (kind === 0xc0) {
    const b1 = byteAt(source, position + 1);
    trailing = b1 & 3;
    length = (b0 & 0x1f) + 4;
    offset = byteAt(source, position + 2) | ((b1 & 0xfc) << 6);
    next = position + 3;
  } else {
    length = (b0 & 0xf) + 3;
    const high = (b0 & 0x10) << 4;

    if (b0 & 0xf) {
      const b1 = byteAt(source, position + 1);
      trailing = b1 & 3;
      offset = byteAt(source, position + 2) | (((b1 & 0xfc) | high) << 6);
      next = position + 3;
    } else {
      length = byteAt(source, position + 1) + 18;

      if (length <= 0x12) {
        length = byteAt(source, position + 3) | (byteAt(source, position + 2) << 8);
        const b4 = byteAt(source, position + 4);
        trailing = b4 & 3;
        offset = byteAt(source, position + 5) | (((b4 & 0xfc) | high) << 6);
        next = position + 6;
      } else {
        const b2 = byteAt(source, position + 2);
        trailing = b2 & 3;
        offset = byteAt(source, position + 3) | (((b2 & 0xfc) | high) << 6);
        next = position + 4;
      }
    }
  }
  out.repeat(offset, length);

  return [next, trailing];
}

export function decompress(source: Uint8Array, expectedSize = source.length * 4) {
  const out = new Output(expectedSize);
  let position = literalRun(source, 0, out);

  while (position < source.length) {
    const [next, trailing] = backReference(source, position, out);
    position = next;

    if (trailing !== 3 && position < source.length) {
      if (trailing) {
        out.append(source, position, trailing);
        position += trailing;
      } else {
        position = literalRun(source, position, out);
      }
    }
  }

  return out.bytes.subarray(0, out.length);
}

export function readWad(raw: Uint8Array) {
  if (raw.length < HEADER_SIZE || new TextDecoder('latin1').decode(raw.subarray(0, 4)) !== 'ZWF!') {
    throw new WadError(t('wad_not_zwift'));
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const checksum = view.getUint32(0xf0, true);
  const size = view.getUint32(0xf8, true);
  const compressedSize = view.getUint32(0xfc, true);
  const data = decompress(raw.subarray(HEADER_SIZE, HEADER_SIZE + compressedSize), size);
  const actual = crc32(data, 0xff_ff_ff_ff);

  if (data.length !== size || actual !== checksum) {
    throw new WadError(
      t('wad_checksum_mismatch', {
        size: data.length,
        expectedSize: size,
        checksum: actual.toString(16).padStart(8, '0'),
        expectedChecksum: checksum.toString(16).padStart(8, '0'),
      }),
    );
  }

  return data;
}

export function* wadEntries(data: Uint8Array): Generator<[string, Uint8Array]> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const decoder = new TextDecoder('latin1');
  let position = TABLE_SIZE;

  while (position + ENTRY_HEADER_SIZE <= data.length) {
    const nameBytes = data.subarray(position + 4, position + 4 + ENTRY_NAME_SIZE);
    const end = nameBytes.indexOf(0);
    const name = decoder.decode(end === -1 ? nameBytes : nameBytes.subarray(0, end));
    const size = view.getUint32(position + 4 + ENTRY_NAME_SIZE + 4, true);
    const start = position + ENTRY_HEADER_SIZE;
    yield [name.replaceAll('\\', '/'), data.subarray(start, start + size)];
    position = start + size + ((ENTRY_ALIGN - (size % ENTRY_ALIGN)) % ENTRY_ALIGN);
  }
}
