import { AccessConfigurationError, AccessTokenMissingError } from "../security/access";

export const API_VERSION = "v1" as const;

export type ApiErrorCode =
  | "authentication-required"
  | "access-denied"
  | "rate-limit-exceeded"
  | "configuration-error"
  | "invalid-request"
  | "method-not-allowed"
  | "route-not-found"
  | "resource-not-found"
  | "retention-expired"
  | "internal-error";

export interface ApiSuccess<T> {
  readonly apiVersion: typeof API_VERSION;
  readonly status: "ok";
  readonly data: T;
}

export interface ApiError {
  readonly apiVersion: typeof API_VERSION;
  readonly status: "error";
  readonly error: {
    readonly code: ApiErrorCode;
    readonly message: string;
    readonly detail?: Readonly<Record<string, string>>;
  };
}

const baseHeaders = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
} as const;

export function apiSuccess(data: unknown, status = 200): Response {
  const body: ApiSuccess<unknown> = {
    apiVersion: API_VERSION,
    status: "ok",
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
  return apiErrorResponse(status, { code, message }, additionalHeaders);
}

/** Add field-addressable, safe operator messages without changing the v1 error envelope. */
export function apiValidationError(
  detail: Readonly<Record<string, string>>,
  message = "Request input is invalid",
): Response {
  return apiErrorResponse(400, { code: "invalid-request", message, detail });
}

function apiErrorResponse(
  status: number,
  error: ApiError["error"],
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
    status: "error",
    error,
  };
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Lives here rather than in the router so any handler module can build the
 * access-failure envelope without importing the router and creating a cycle.
 */
export function apiAccessErrorResponse(error: unknown): Response {
  if (error instanceof AccessConfigurationError) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  if (error instanceof AccessTokenMissingError) {
    return apiError(401, "authentication-required", "Access denied");
  }
  return apiError(403, "access-denied", "Access denied");
}

/**
 * True only when the request actually carries a body.
 *
 * `request.body !== null` is not that test on this runtime. The Workers runtime
 * presents a non-null, immediately-closed body stream for a POST or DELETE sent
 * without a body, so that comparison rejects every bodyless real request while
 * Node's Request returns null and lets every unit test pass. Decide from what
 * the sender actually framed instead.
 */
export function hasRequestBody(request: Request): boolean {
  if (request.body === null) return false;
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) return Number(declaredLength) > 0;
  return request.headers.get("transfer-encoding") !== null;
}
