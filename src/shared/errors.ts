export type ErrorKind =
  'malformed-input' | 'internal-failure' | 'external-dependency-failure';

export type ExternalDependency =
  | 'd1'
  | 'r2'
  | 'queue'
  | 'kv'
  | 'analytics'
  | 'email'
  | 'dns'
  | 'jwks'
  | 'telemetry';

export type ErrorCode =
  | 'handler-unavailable'
  | 'invalid-payload'
  | 'broken-invariant'
  | 'unexpected-state'
  | 'unavailable';

export abstract class ApplicationError extends Error {
  abstract readonly kind: ErrorKind;
  abstract readonly expected: boolean;

  constructor(
    message: string,
    readonly code: ErrorCode,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class MalformedInput extends ApplicationError {
  readonly kind = 'malformed-input';
  readonly expected = true;
}

export class InternalFailure extends ApplicationError {
  readonly kind = 'internal-failure';
  readonly expected = false;
}

export class ExternalDependencyFailure extends ApplicationError {
  readonly kind = 'external-dependency-failure';
  readonly expected = true;

  constructor(
    message: string,
    readonly dependency: ExternalDependency,
    code: ErrorCode,
    options?: ErrorOptions,
  ) {
    super(message, code, options);
  }
}

export function isApplicationError(error: unknown): error is ApplicationError {
  return error instanceof ApplicationError;
}
