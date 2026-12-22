import { decodeUtf8 } from "./bytes";
import { DecodeError } from "./errors";

/**
 * Reject DTD declarations before handing bytes to any XML parser. This is a
 * deliberately generic byte/text guard: no parser gets an opportunity to
 * interpret an entity declaration first.
 */
export function assertNoDoctypeOrEntity(source: Uint8Array): void {
  const text = decodeUtf8(source);
  if (/<!(?:DOCTYPE|ENTITY)\b/iu.test(text)) {
    throw new DecodeError(
      "XML DOCTYPE and ENTITY declarations are not accepted",
      "doctype-or-entity",
    );
  }
}

/** @public */
export function assertDecompressedSize(actualBytes: number, maxDecompressedBytes: number): void {
  if (actualBytes > maxDecompressedBytes) {
    throw new DecodeError(
      `decompressed output exceeds ${String(maxDecompressedBytes)} bytes`,
      "decompressed-size-exceeded",
    );
  }
}

export function assertContainerDepth(currentDepth: number, maxContainerDepth: number): void {
  if (currentDepth >= maxContainerDepth) {
    throw new DecodeError(
      `container nesting exceeds ${String(maxContainerDepth)} levels`,
      "container-depth-exceeded",
    );
  }
}

/**
 * Structure ceilings for one decoded document. A report at the receipt storage limits needs
 * about half of the element and token ceilings and fewer than ten levels.
 */
export const MAX_XML_DEPTH = 64;
export const MAX_XML_ELEMENTS = 250_000;
export const MAX_XML_ATTRIBUTES_PER_ELEMENT = 256;
export const MAX_JSON_DEPTH = 64;
export const MAX_JSON_STRUCTURAL_TOKENS = 250_000;

export function structureLimitExceeded(what: string, maximum: number): DecodeError {
  return new DecodeError(
    `${what} exceeds the maximum of ${String(maximum)}`,
    "structure-limit-exceeded",
  );
}

/**
 * Bound JSON nesting and size of structure from the bytes, before JSON.parse allocates a value
 * for each token. It does not validate the document: JSON.parse still does that.
 */
export function assertJsonStructure(source: Uint8Array): void {
  let depth = 0;
  let tokens = 0;
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const byte = source[index];
    if (quoted) {
      if (byte === 0x5c) index += 1;
      else if (byte === 0x22) quoted = false;
      continue;
    }
    if (byte === 0x22) {
      quoted = true;
    } else if (byte === 0x7b || byte === 0x5b) {
      depth += 1;
      tokens += 1;
      if (depth > MAX_JSON_DEPTH) throw structureLimitExceeded("JSON nesting", MAX_JSON_DEPTH);
    } else if (byte === 0x7d || byte === 0x5d) {
      depth -= 1;
    } else if (byte === 0x2c) {
      tokens += 1;
    }
    if (tokens > MAX_JSON_STRUCTURAL_TOKENS) {
      throw structureLimitExceeded("JSON structure", MAX_JSON_STRUCTURAL_TOKENS);
    }
  }
}
