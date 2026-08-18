import { toUint8Array, type ByteSource } from './bytes';

export type PayloadFormat = 'gzip' | 'zip' | 'xml' | 'json' | 'unknown';

export interface DetectionMetadata {
  filename?: string | null;
  declaredContentType?: string | null;
}

export interface FormatDetection {
  format: PayloadFormat;
  diagnostics: {
    filename: string | null;
    declaredContentType: string | null;
  };
}

/** Detect format from bytes only. Metadata is retained for diagnostics. */
export function detectFormat(source: ByteSource): PayloadFormat {
  const bytes = toUint8Array(source);
  const offset = contentOffset(bytes);
  if (has(bytes, 0, [0x1f, 0x8b])) return 'gzip';
  if (has(bytes, 0, [0x50, 0x4b, 0x03, 0x04])) return 'zip';
  if (has(bytes, offset, [0x3c, 0x3f, 0x78, 0x6d])) return 'xml';
  if (has(bytes, offset, [0x3c, 0x66, 0x65])) return 'xml';
  if (bytes[offset] === 0x7b) return 'json';
  return 'unknown';
}

export function detectPayloadFormat(
  source: ByteSource,
  metadata: DetectionMetadata = {},
): FormatDetection {
  return {
    format: detectFormat(source),
    diagnostics: {
      filename: metadata.filename ?? null,
      declaredContentType: metadata.declaredContentType ?? null,
    },
  };
}

function contentOffset(bytes: Uint8Array): number {
  let offset = 0;
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    offset = 3;
  }
  while (
    offset < bytes.length &&
    (bytes[offset] === 0x09 ||
      bytes[offset] === 0x0a ||
      bytes[offset] === 0x0d ||
      bytes[offset] === 0x20)
  ) {
    offset += 1;
  }
  return offset;
}

function has(bytes: Uint8Array, offset: number, expected: readonly number[]) {
  if (offset + expected.length > bytes.length) return false;
  return expected.every((value, index) => bytes[offset + index] === value);
}
