import { Unzip, UnzipInflate } from 'fflate';

import { concatBytes, decodeUtf8, toUint8Array } from './bytes';
import { asDecodeError, DecodeError } from './errors';
import { normalizeDecodeLimits, type DecodeLimits } from './limits';

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const ZIP64_SENTINEL = 0xffffffff;
const MAX_END_RECORD_SEARCH = 65_557;

export interface ZipCentralEntry {
  readonly name: string;
  readonly compression: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export interface ZipEntry extends ZipCentralEntry {
  readonly bytes: Uint8Array;
}

/** Read and validate the central directory before any entry is inflated. */
export function inspectZipCentralDirectory(
  source: Uint8Array,
): readonly ZipCentralEntry[] {
  const bytes = toUint8Array(source);
  try {
    const endOffset = findEndRecord(bytes);
    const disk = readUint16(bytes, endOffset + 4);
    const centralDisk = readUint16(bytes, endOffset + 6);
    const entriesOnDisk = readUint16(bytes, endOffset + 8);
    const entries = readUint16(bytes, endOffset + 10);
    const centralSize = readUint32(bytes, endOffset + 12);
    const centralOffset = readUint32(bytes, endOffset + 16);
    const commentLength = readUint16(bytes, endOffset + 20);

    if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== entries) {
      throw new DecodeError(
        'multi-disk ZIP archives are not supported',
        'invalid-zip',
      );
    }
    if (endOffset + 22 + commentLength > bytes.byteLength) {
      throw new DecodeError('ZIP end record is truncated', 'invalid-zip');
    }
    if (
      centralOffset > bytes.byteLength ||
      centralSize > bytes.byteLength - centralOffset
    ) {
      throw new DecodeError(
        'ZIP central directory is outside the archive',
        'invalid-zip',
      );
    }

    const result: ZipCentralEntry[] = [];
    let offset = centralOffset;
    for (let index = 0; index < entries; index += 1) {
      if (readUint32(bytes, offset) !== CENTRAL_DIRECTORY_HEADER) {
        throw new DecodeError(
          'ZIP central directory entry is malformed',
          'invalid-zip',
        );
      }
      const flags = readUint16(bytes, offset + 8);
      const compression = readUint16(bytes, offset + 10);
      const compressedSize = readUint32(bytes, offset + 20);
      const uncompressedSize = readUint32(bytes, offset + 24);
      const nameLength = readUint16(bytes, offset + 28);
      const extraLength = readUint16(bytes, offset + 30);
      const entryCommentLength = readUint16(bytes, offset + 32);
      const localHeaderOffset = readUint32(bytes, offset + 42);
      if (
        compressedSize === ZIP64_SENTINEL ||
        uncompressedSize === ZIP64_SENTINEL ||
        localHeaderOffset === ZIP64_SENTINEL
      ) {
        throw new DecodeError(
          'ZIP64 entries are not supported by the bounded decoder',
          'invalid-zip',
        );
      }
      const nameStart = offset + 46;
      const recordLength = 46 + nameLength + extraLength + entryCommentLength;
      if (recordLength > bytes.byteLength - offset) {
        throw new DecodeError(
          'ZIP central directory entry is truncated',
          'invalid-zip',
        );
      }
      const name = decodeUtf8(
        bytes.subarray(nameStart, nameStart + nameLength),
      );
      validateEntryName(name);
      if ((flags & 0x1) !== 0) {
        throw new DecodeError(
          `encrypted ZIP entry is not supported: ${name}`,
          'unsupported-compression',
        );
      }
      result.push({
        name,
        compression,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      offset += recordLength;
    }
    if (offset > centralOffset + centralSize) {
      throw new DecodeError(
        'ZIP central directory length is inconsistent',
        'invalid-zip',
      );
    }
    return result;
  } catch (error: unknown) {
    throw asDecodeError(error, 'invalid-zip', 'ZIP archive is malformed');
  }
}

export async function extractZip(
  source: Uint8Array,
  limits: DecodeLimits = {},
): Promise<readonly ZipEntry[]> {
  const bytes = toUint8Array(source);
  const resolved = normalizeDecodeLimits(limits);
  if (bytes.byteLength > resolved.maxCompressedBytes) {
    throw new DecodeError(
      `compressed input exceeds ${String(resolved.maxCompressedBytes)} bytes`,
      'compressed-size-exceeded',
    );
  }
  const central = inspectZipCentralDirectory(bytes);
  const declaredTotal = central.reduce(
    (total, entry) => total + entry.uncompressedSize,
    0,
  );
  if (declaredTotal > resolved.maxDecompressedBytes) {
    throw new DecodeError(
      `ZIP output exceeds ${String(resolved.maxDecompressedBytes)} bytes`,
      'zip-entry-size-exceeded',
    );
  }

  return new Promise<readonly ZipEntry[]>((resolve, reject) => {
    const extracted: ZipEntry[] = [];
    let centralIndex = 0;
    let actualTotal = 0;
    let pushReturned = false;
    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(asDecodeError(error, 'invalid-zip', 'ZIP archive is malformed'));
    };
    const completeIfReady = (): void => {
      if (
        !settled &&
        pushReturned &&
        centralIndex === central.length &&
        extracted.length === central.length
      ) {
        settled = true;
        resolve(extracted);
      }
    };
    const unzip = new Unzip((file) => {
      if (settled) return;
      const expected = central[centralIndex];
      centralIndex += 1;
      if (expected?.name !== file.name) {
        fail(
          new DecodeError(
            'ZIP local entries do not match the central directory',
            'invalid-zip',
          ),
        );
        return;
      }
      if (
        file.size !== undefined &&
        file.size >= 0 &&
        file.size !== expected.compressedSize
      ) {
        fail(
          new DecodeError(
            `ZIP compressed size mismatch for ${expected.name}`,
            'invalid-zip',
          ),
        );
        return;
      }
      if (
        file.originalSize !== undefined &&
        file.originalSize !== expected.uncompressedSize
      ) {
        fail(
          new DecodeError(
            `ZIP uncompressed size mismatch for ${expected.name}`,
            'invalid-zip',
          ),
        );
        return;
      }

      const chunks: Uint8Array[] = [];
      let entrySize = 0;
      file.ondata = (error, chunk, final) => {
        if (settled) return;
        if (error !== null) {
          fail(asDecodeError(error, 'invalid-zip', 'ZIP entry is malformed'));
          return;
        }
        entrySize += chunk.byteLength;
        actualTotal += chunk.byteLength;
        if (
          entrySize > expected.uncompressedSize ||
          actualTotal > resolved.maxDecompressedBytes
        ) {
          fail(
            new DecodeError(
              `ZIP output exceeds ${String(resolved.maxDecompressedBytes)} bytes`,
              'zip-entry-size-exceeded',
            ),
          );
          return;
        }
        chunks.push(new Uint8Array(chunk));
        if (final) {
          if (entrySize !== expected.uncompressedSize) {
            fail(
              new DecodeError(
                `ZIP uncompressed size mismatch for ${expected.name}`,
                'invalid-zip',
              ),
            );
            return;
          }
          extracted.push({ ...expected, bytes: concatBytes(chunks) });
          completeIfReady();
        }
      };
      try {
        file.start();
      } catch (error: unknown) {
        fail(error);
      }
    });
    unzip.register(UnzipInflate);

    try {
      unzip.push(bytes, true);
      pushReturned = true;
      if (
        centralIndex !== central.length ||
        extracted.length !== central.length
      ) {
        fail(
          new DecodeError(
            'ZIP local entries do not match the central directory',
            'invalid-zip',
          ),
        );
        return;
      }
      completeIfReady();
    } catch (error: unknown) {
      fail(error);
    }
  });
}

function findEndRecord(bytes: Uint8Array): number {
  const start = Math.max(0, bytes.byteLength - MAX_END_RECORD_SEARCH);
  for (let offset = bytes.byteLength - 22; offset >= start; offset -= 1) {
    if (readUint32(bytes, offset) === END_OF_CENTRAL_DIRECTORY) return offset;
  }
  throw new DecodeError(
    'ZIP end-of-directory record is missing',
    'invalid-zip',
  );
}

function validateEntryName(name: string): void {
  if (
    name.length === 0 ||
    name.includes('\u0000') ||
    name.startsWith('/') ||
    name.startsWith('\\') ||
    name.split(/[\\/]/u).includes('..')
  ) {
    throw new DecodeError('ZIP entry name is unsafe', 'invalid-zip');
  }
}

function readUint16(bytes: Uint8Array, offset: number): number {
  return new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint16(offset, true);
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(offset, true);
}
