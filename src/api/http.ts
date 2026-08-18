export const API_VERSION = 'v1' as const;

export type ApiErrorCode =
  | 'authentication-required'
  | 'access-denied'
  | 'configuration-error'
  | 'invalid-request'
  | 'method-not-allowed'
  | 'route-not-found'
  | 'resource-not-found'
  | 'internal-error';

export interface ApiSuccess<T> {
  readonly apiVersion: typeof API_VERSION;
  readonly status: 'ok';
  readonly data: T;
}

export interface ApiError {
  readonly apiVersion: typeof API_VERSION;
  readonly status: 'error';
  readonly error: {
    readonly code: ApiErrorCode;
    readonly message: string;
  };
}

const baseHeaders = {
  'cache-control': 'no-store',
  'content-type': 'application/json; charset=utf-8',
} as const;

export function apiSuccess(data: unknown, status = 200): Response {
  const body: ApiSuccess<unknown> = {
    apiVersion: API_VERSION,
    status: 'ok',
    data,
  };
  return new Response(JSON.stringify(body), {
    status,
    headers: baseHeaders,
  });
}

export function apiError(
  status: number,
  code: ApiErrorCode,
  message: string,
  additionalHeaders?: HeadersInit,
): Response {
  const headers = new Headers(baseHeaders);
  if (additionalHeaders !== undefined) {
    new Headers(additionalHeaders).forEach((value, name) => {
      headers.set(name, value);
    });
  }

  const body: ApiError = {
    apiVersion: API_VERSION,
    status: 'error',
    error: { code, message },
  };
  return new Response(JSON.stringify(body), { status, headers });
}
