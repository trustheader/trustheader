import { Gunzip } from "fflate";

import { concatBytes, toUint8Array } from "./bytes";
import { asDecodeError, DecodeError } from "./errors";
import { type DecodeLimits, normalizeDecodeLimits } from "./limits";

const FFLATE_CHUNK_BYTES = 16 * 1024;
const GZIP_RESERVED_FLAGS = 0xe0;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export async function decompressGzip(
  source: Uint8Array,
  limits: DecodeLimits = {},
): Promise<Uint8Array> {
  const bytes = toUint8Array(source);
  return decompressGzipStream(streamFrom(bytes), limits);
}

/**
 * Inflate a GZIP body incrementally. The native DecompressionStream is the
 * primary path; a retry with trailing line breaks removed handles the known
 * sender quirk. fflate remains the bounded compatibility path for runtimes
 * that are unavailable or stricter about other trailing bytes, accepting a
 * verified first member when a sender appends an opaque trailer.
 */
export async function decompressGzipStream(
  stream: ReadableStream<Uint8Array>,
  limits: DecodeLimits = {},
): Promise<Uint8Array> {
  const resolved = normalizeDecodeLimits(limits);
  const compressed = await readCompressed(stream, resolved.maxCompressedBytes);
  assertValidGzipFlags(compressed);

  if (typeof DecompressionStream === "function") {
    try {
      return await decompressWithNative(compressed, resolved.maxDecompressedBytes);
    } catch (error: unknown) {
      if (error instanceof DecodeError && error.code === "decompressed-size-exceeded") {
        throw error;
      }
      const trimmed = trimTrailingLineBreaks(compressed);
      if (trimmed.byteLength !== compressed.byteLength) {
        try {
          return await decompressWithNative(trimmed, resolved.maxDecompressedBytes);
        } catch (trimmedError: unknown) {
          if (
            trimmedError instanceof DecodeError &&
            trimmedError.code === "decompressed-size-exceeded"
          ) {
            throw trimmedError;
          }
        }
      }
    }
  }

  return decompressWithFflate(compressed, resolved.maxDecompressedBytes);
}

function assertValidGzipFlags(bytes: Uint8Array): void {
  if (bytes.byteLength >= 4 && ((bytes[3] ?? 0) & GZIP_RESERVED_FLAGS) !== 0) {
    throw new DecodeError("gzip header has reserved flag bits set", "invalid-gzip");
  }
}

async function readCompressed(
  stream: ReadableStream<Uint8Array>,
  maxCompressedBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let compressedSize = 0;
  let finished = false;
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        finished = true;
        break;
      }
      const chunk = toUint8Array(next.value);
      compressedSize += chunk.byteLength;
      if (compressedSize > maxCompressedBytes) {
        throw new DecodeError(
          `compressed input exceeds ${String(maxCompressedBytes)} bytes`,
          "compressed-size-exceeded",
        );
      }
      chunks.push(new Uint8Array(chunk));
    }
  } catch (error: unknown) {
    throw asDecodeError(error, "invalid-gzip", "gzip stream is malformed");
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  return joinChunks(chunks);
}

async function decompressWithNative(
  compressed: Uint8Array,
  maxDecompressedBytes: number,
): Promise<Uint8Array> {
  const decompressed = streamFrom(compressed).pipeThrough(new DecompressionStream("gzip"));
  const reader = decompressed.getReader();
  const chunks: Uint8Array[] = [];
  let outputSize = 0;
  let finished = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        finished = true;
        break;
      }
      outputSize += next.value.byteLength;
      if (outputSize > maxDecompressedBytes) {
        throw new DecodeError(
          `decompressed output exceeds ${String(maxDecompressedBytes)} bytes`,
          "decompressed-size-exceeded",
        );
      }
      chunks.push(new Uint8Array(next.value));
    }
  } catch (error: unknown) {
    throw asDecodeError(error, "invalid-gzip", "gzip stream is malformed");
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  return joinChunks(chunks);
}

function decompressWithFflate(compressed: Uint8Array, maxDecompressedBytes: number): Uint8Array {
  assertValidGzipFlags(compressed);
  if (
    compressed.byteLength < 18 ||
    compressed[0] !== 0x1f ||
    compressed[1] !== 0x8b ||
    compressed[2] !== 0x08
  ) {
    throw new DecodeError("gzip stream is malformed", "invalid-gzip");
  }
  const outputChunks: Uint8Array[] = [];
  let outputSize = 0;
  const decoder = new Gunzip((chunk) => {
    if (chunk.byteLength === 0) return;
    outputSize += chunk.byteLength;
    if (outputSize > maxDecompressedBytes) {
      throw new DecodeError(
        `decompressed output exceeds ${String(maxDecompressedBytes)} bytes`,
        "decompressed-size-exceeded",
      );
    }
    outputChunks.push(new Uint8Array(chunk));
  });

  try {
    for (let offset = 0; offset < compressed.byteLength; offset += FFLATE_CHUNK_BYTES) {
      const end = Math.min(offset + FFLATE_CHUNK_BYTES, compressed.byteLength);
      decoder.push(compressed.subarray(offset, end), end === compressed.byteLength);
    }
  } catch (error: unknown) {
    if (error instanceof DecodeError && error.code === "decompressed-size-exceeded") {
      throw error;
    }
    // Gunzip treats any bytes after the first member as the start of another
    // member and reports arbitrary reporter trailers as a second-member
    // error. Re-validate a complete first member prefix before tolerating
    // that specific trailing-byte case; this keeps checksum and truncation
    // failures rejected even though the first decode emitted some output.
    const output = joinChunks(outputChunks);
    const memberEnd = findVerifiedGzipMemberEnd(compressed, output, decoder);
    if (memberEnd === null) throw asDecodeError(error, "invalid-gzip", "gzip stream is malformed");

    return output;
  }

  const output = joinChunks(outputChunks);
  if (!hasValidGzipFooter(compressed, compressed.byteLength - 8, output)) {
    throw new DecodeError("gzip stream is malformed", "invalid-gzip");
  }
  return output;
}

function joinChunks(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0] ?? new Uint8Array(0);
  return concatBytes(chunks);
}

function hasValidGzipFooter(
  compressed: Uint8Array,
  footerOffset: number,
  output: Uint8Array,
): boolean {
  if (footerOffset < 10 || footerOffset + 8 > compressed.byteLength) return false;
  const expectedSize = output.byteLength >>> 0;
  if (readUint32Little(compressed, footerOffset + 4) !== expectedSize) return false;
  return readUint32Little(compressed, footerOffset) === crc32(output);
}

function findVerifiedGzipMemberEnd(
  compressed: Uint8Array,
  output: Uint8Array,
  decoder: Gunzip,
): number | null {
  const state = decoder as unknown as { p?: Uint8Array; r?: number };
  const bufferedStart = (state.r ?? compressed.byteLength) - (state.p?.byteLength ?? 0);
  const expectedSize = output.byteLength >>> 0;
  const expectedCrc = crc32(output);
  for (const footerOffset of [bufferedStart - 1, bufferedStart, bufferedStart + 1]) {
    if (footerOffset < 10 || footerOffset + 8 > compressed.byteLength) continue;
    if (readUint32Little(compressed, footerOffset + 4) !== expectedSize) continue;
    if (readUint32Little(compressed, footerOffset) === expectedCrc) return footerOffset + 8;
  }
  return null;
}

function readUint32Little(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (let index = 0; index < bytes.byteLength; index += 1) {
    const byte = bytes[index] ?? 0;
    value = (CRC32_TABLE[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function trimTrailingLineBreaks(bytes: Uint8Array): Uint8Array {
  let end = bytes.byteLength;
  while (end > 0 && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) {
    end -= 1;
  }
  return end === bytes.byteLength ? bytes : bytes.slice(0, end);
}

function streamFrom(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}
