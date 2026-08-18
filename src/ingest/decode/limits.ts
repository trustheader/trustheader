import { DecodeError } from './errors';

/**
 * The defaults remain well below the Worker memory ceiling. They are limits
 * on untrusted output, not estimates of a report's normal size.
 */
export const DEFAULT_MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_CONTAINER_DEPTH = 4;
export const DEFAULT_MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;

export interface DecodeLimits {
  maxDecompressedBytes?: number;
  maxContainerDepth?: number;
  maxCompressedBytes?: number;
}

export interface NormalizedDecodeLimits {
  readonly maxDecompressedBytes: number;
  readonly maxContainerDepth: number;
  readonly maxCompressedBytes: number;
}

export function normalizeDecodeLimits(
  limits: DecodeLimits = {},
): NormalizedDecodeLimits {
  return {
    maxDecompressedBytes: positiveInteger(
      limits.maxDecompressedBytes,
      DEFAULT_MAX_DECOMPRESSED_BYTES,
      'maxDecompressedBytes',
    ),
    maxContainerDepth: nonNegativeInteger(
      limits.maxContainerDepth,
      DEFAULT_MAX_CONTAINER_DEPTH,
      'maxContainerDepth',
    ),
    maxCompressedBytes: positiveInteger(
      limits.maxCompressedBytes,
      DEFAULT_MAX_COMPRESSED_BYTES,
      'maxCompressedBytes',
    ),
  };
}

function positiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new DecodeError(
      `${name} must be a positive safe integer`,
      'invalid-limit',
    );
  }
  return value;
}

function nonNegativeInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DecodeError(
      `${name} must be a non-negative safe integer`,
      'invalid-limit',
    );
  }
  return value;
}
