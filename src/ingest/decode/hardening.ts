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
