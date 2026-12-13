import { toUint8Array, type ByteSource } from "./bytes";

export type PayloadFormat = "gzip" | "zip" | "xml" | "json" | "unknown";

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
  if (has(bytes, 0, [0x1f, 0x8b])) return "gzip";
  if (has(bytes, 0, [0x50, 0x4b, 0x03, 0x04])) return "zip";
  const offset = contentOffset(bytes);
  if (bytes[offset] === 0x7b) return "json";
  const xmlOffset = skipXmlCommentsAndWhitespace(bytes, offset);
  if (
    xmlOffset !== -1 &&
    (hasAsciiIgnoreCase(bytes, xmlOffset, "<?xml") || matchesFeedbackStart(bytes, xmlOffset))
  ) {
    return "xml";
  }
  return "unknown";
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
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    offset = 3;
  }
  return skipAsciiWhitespace(bytes, offset);
}

function skipAsciiWhitespace(bytes: Uint8Array, start: number): number {
  let offset = start;
  while (offset < bytes.length && isAsciiWhitespace(bytes[offset] ?? 0)) {
    offset += 1;
  }
  return offset;
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x20;
}

function skipXmlCommentsAndWhitespace(bytes: Uint8Array, start: number): number {
  let offset = start;
  while (has(bytes, offset, [0x3c, 0x21, 0x2d, 0x2d])) {
    const commentEnd = findCommentEnd(bytes, offset + 4);
    if (commentEnd === -1) return -1;
    offset = skipAsciiWhitespace(bytes, commentEnd);
  }
  return offset;
}

function findCommentEnd(bytes: Uint8Array, start: number): number {
  let pos = start;
  while (pos + 2 < bytes.length) {
    const dash = bytes.indexOf(0x2d, pos);
    if (dash === -1 || dash + 2 >= bytes.length) return -1;
    if (bytes[dash + 1] === 0x2d && bytes[dash + 2] === 0x3e) return dash + 3;
    pos = dash + 1;
  }
  return -1;
}

function matchesFeedbackStart(bytes: Uint8Array, start: number): boolean {
  if (bytes[start] !== 0x3c) return false;
  let cursor = start + 1;
  if (cursor < bytes.length && isXmlNameStart(bytes[cursor] ?? 0)) {
    let probe = cursor + 1;
    while (probe < bytes.length && isXmlNameChar(bytes[probe] ?? 0)) {
      probe += 1;
    }
    if (bytes[probe] === 0x3a) {
      cursor = probe + 1;
    }
  }
  if (!hasAsciiIgnoreCase(bytes, cursor, "feedback")) return false;
  const next = bytes[cursor + 8];
  return next === undefined || next === 0x3e || next === 0x2f || isAsciiWhitespace(next);
}

function isXmlNameStart(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    byte === 0x5f ||
    byte >= 0x80
  );
}

function isXmlNameChar(byte: number): boolean {
  return isXmlNameStart(byte) || (byte >= 0x30 && byte <= 0x39) || byte === 0x2d || byte === 0x2e;
}

function hasAsciiIgnoreCase(bytes: Uint8Array, offset: number, expectedLower: string): boolean {
  if (offset + expectedLower.length > bytes.length) return false;
  for (let index = 0; index < expectedLower.length; index += 1) {
    const byte = bytes[offset + index] ?? 0;
    const lowered = byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte;
    if (lowered !== expectedLower.charCodeAt(index)) return false;
  }
  return true;
}

function has(bytes: Uint8Array, offset: number, expected: readonly number[]) {
  if (offset + expected.length > bytes.length) return false;
  return expected.every((value, index) => bytes[offset + index] === value);
}
