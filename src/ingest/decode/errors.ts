export type DecodeErrorCode =
  | "invalid-limit"
  | "doctype-or-entity"
  | "decompressed-size-exceeded"
  | "container-depth-exceeded"
  | "structure-limit-exceeded"
  | "compressed-size-exceeded"
  | "invalid-gzip"
  | "invalid-zip"
  | "zip-entry-size-exceeded"
  | "unsupported-compression"
  | "mime-malformed"
  | "cardinality-budget-exceeded"
  | "xml-malformed";

/**
 * Errors caused by sender-controlled bytes. These are expected operational
 * outcomes and must never be reported as an internal Worker failure.
 */
export class DecodeError extends Error {
  readonly kind = "malformed-input" as const;
  readonly expected = true as const;

  constructor(
    message: string,
    readonly code: DecodeErrorCode,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "DecodeError";
  }
}

/** @public */
export function isDecodeError(error: unknown): error is DecodeError {
  return error instanceof DecodeError;
}

export function asDecodeError(
  error: unknown,
  code: DecodeErrorCode,
  fallback: string,
): DecodeError {
  if (error instanceof DecodeError) return error;
  const message = error instanceof Error ? error.message : fallback;
  return new DecodeError(message, code, {
    cause: error,
  });
}
