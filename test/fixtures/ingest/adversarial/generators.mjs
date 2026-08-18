/* global TextEncoder */

import { deflateRawSync, gzipSync } from 'node:zlib';

const encoder = new TextEncoder();

export const ZIP_BOMB_UNCOMPRESSED_BYTES = 256 * 1024;
export const ZIP_BOMB_MIN_EXPANSION_RATIO = 128;
export const NESTED_CONTAINER_DEPTH = 8;
export const NESTED_CONTAINER_REFERENCE_CEILING = 4;
export const OVERSIZED_DECOMPRESSED_BYTES = 96 * 1024;
export const OVERSIZED_DECOMPRESSED_REFERENCE_CEILING = 64 * 1024;
export const TRUNCATED_TRAILER_BYTES = 4;

export function createZipBombFixture() {
  const uncompressed = new Uint8Array(ZIP_BOMB_UNCOMPRESSED_BYTES);
  uncompressed.fill(0x41);
  const compressed = new Uint8Array(deflateRawSync(uncompressed, { level: 9 }));
  const name = encoder.encode('payload.bin');
  const localHeader = new Uint8Array(
    30 + name.byteLength + compressed.byteLength,
  );
  const centralHeader = new Uint8Array(46 + name.byteLength);
  const endOfDirectory = new Uint8Array(22);
  const crc = crc32(uncompressed);

  setUint32(localHeader, 0, 0x04034b50);
  setUint16(localHeader, 4, 20);
  setUint16(localHeader, 8, 8);
  setUint32(localHeader, 14, crc);
  setUint32(localHeader, 18, compressed.byteLength);
  setUint32(localHeader, 22, uncompressed.byteLength);
  setUint16(localHeader, 26, name.byteLength);
  localHeader.set(name, 30);
  localHeader.set(compressed, 30 + name.byteLength);

  setUint32(centralHeader, 0, 0x02014b50);
  setUint16(centralHeader, 4, 20);
  setUint16(centralHeader, 6, 20);
  setUint16(centralHeader, 10, 8);
  setUint32(centralHeader, 16, crc);
  setUint32(centralHeader, 20, compressed.byteLength);
  setUint32(centralHeader, 24, uncompressed.byteLength);
  setUint16(centralHeader, 28, name.byteLength);
  setUint32(centralHeader, 42, 0);
  centralHeader.set(name, 46);

  setUint32(endOfDirectory, 0, 0x06054b50);
  setUint16(endOfDirectory, 8, 1);
  setUint16(endOfDirectory, 10, 1);
  setUint32(endOfDirectory, 12, centralHeader.byteLength);
  setUint32(endOfDirectory, 16, localHeader.byteLength);

  return concatenate(localHeader, centralHeader, endOfDirectory);
}

export function createDeeplyNestedContainerFixture() {
  let value = encoder.encode('<report/>');
  for (let layer = 0; layer < NESTED_CONTAINER_DEPTH; layer += 1) {
    value = gzip(value);
  }
  return value;
}

export function createOversizedDecompressedFixture() {
  const payload = new Uint8Array(OVERSIZED_DECOMPRESSED_BYTES);
  payload.fill(0x52);
  return gzip(payload);
}

export function createCompleteCompressedFixture() {
  return gzip(encoder.encode('<report/>'));
}

export function createTruncatedCompressedFixture() {
  const complete = createCompleteCompressedFixture();
  return complete.slice(0, complete.byteLength - TRUNCATED_TRAILER_BYTES);
}

function gzip(value) {
  return new Uint8Array(gzipSync(value));
}

function concatenate(...parts) {
  const output = new Uint8Array(
    parts.reduce((length, part) => length + part.byteLength, 0),
  );
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function setUint16(bytes, offset, value) {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint16(
    offset,
    value,
    true,
  );
}

function setUint32(bytes, offset, value) {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(
    offset,
    value,
    true,
  );
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
