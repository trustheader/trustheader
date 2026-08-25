import { authenticateAccessRequest } from "../../security/access";
import { defaultFetch } from "../../shared/fetcher";
import { apiAccessErrorResponse, apiError, apiSuccess } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const SPAM_CHECK_PATH = "/api/v1/spam-check";
export const POSTMARK_SPAMCHECK_URL = "https://spamcheck.postmarkapp.com/filter";
export const MAX_SPAM_CHECK_BYTES = 10 * 1024 * 1024;

export interface SpamCheckRule {
  readonly name: string;
  readonly score: number;
  readonly description: string;
}

export interface SpamCheckResult {
  readonly score: number;
  readonly rules: readonly SpamCheckRule[];
  readonly report: string;
}

export interface SpamCheckDependencies extends ApiHandlerDependencies {
  /** Test-only seam; production uses the fixed unauthenticated Postmark endpoint. */
  readonly spamCheck?: {
    readonly fetch?: typeof fetch;
    readonly endpoint?: string;
  };
}

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "POST", path: "/api/v1/spam-check" },
];

export async function handle(
  request: Request,
  context: SpamCheckDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SPAM_CHECK_PATH) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== "POST") return methodNotAllowed();
  if ([...url.searchParams].length !== 0 || request.body === null) return invalidRequest();

  const declaredLength = declaredBodyLength(request.headers.get("content-length"));
  if (
    declaredLength === false ||
    (typeof declaredLength === "number" && declaredLength > MAX_SPAM_CHECK_BYTES)
  ) {
    return invalidRequest();
  }

  let bytes: Uint8Array;
  try {
    bytes = await readBounded(request.body, MAX_SPAM_CHECK_BYTES);
  } catch {
    return invalidRequest();
  }
  if (
    bytes.byteLength === 0 ||
    (declaredLength !== undefined && bytes.byteLength !== declaredLength)
  ) {
    return invalidRequest();
  }

  const endpoint = context.spamCheck?.endpoint ?? POSTMARK_SPAMCHECK_URL;
  const requestFetch = context.spamCheck?.fetch ?? defaultFetch;
  let response: Response;
  try {
    response = await requestFetch(endpoint, {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      body: postmarkRequestBody(bytes),
    });
  } catch {
    return upstreamFailure();
  }

  if (response.status === 429) {
    await discardResponse(response);
    return rateLimitedResponse(response.headers.get("retry-after"));
  }
  if (!response.ok) {
    await discardResponse(response);
    return upstreamFailure();
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return upstreamFailure();
  }
  const result = parseSpamCheckResult(payload);
  if (result === null) return upstreamFailure();

  return apiSuccess(result);
}

export function parseSpamCheckResult(value: unknown): SpamCheckResult | null {
  if (!isRecord(value) || value.success !== true) return null;
  if (typeof value.score !== "number" || !Number.isFinite(value.score)) return null;
  if (typeof value.report !== "string") return null;
  if (!Array.isArray(value.rules)) return null;

  const rules: SpamCheckRule[] = [];
  for (const rule of value.rules) {
    if (
      !isRecord(rule) ||
      typeof rule.name !== "string" ||
      rule.name.trim() === "" ||
      typeof rule.score !== "number" ||
      !Number.isFinite(rule.score) ||
      typeof rule.description !== "string"
    ) {
      return null;
    }
    rules.push({
      name: rule.name,
      score: rule.score,
      description: rule.description,
    });
  }

  return {
    score: value.score,
    rules,
    report: value.report,
  };
}

function postmarkRequestBody(bytes: Uint8Array): FormData {
  const form = new FormData();
  form.append("email", new Blob([bytes], { type: "message/rfc822" }), "message.eml");
  return form;
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maximum: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximum) throw new Error("spam-check message exceeds the upload ceiling");
      chunks.push(new Uint8Array(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function discardResponse(response: Response): Promise<void> {
  if (response.body === null) return;
  try {
    await response.body.cancel();
  } catch {
    // The upstream status is already known; failure to drain its error body does not change it.
  }
}

function declaredBodyLength(value: string | null): number | undefined | false {
  if (value === null) return undefined;
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: "POST" });
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}

function upstreamFailure(): Response {
  return apiError(
    502,
    "internal-error",
    "The SpamCheck service could not process this message. No result was retained.",
  );
}

function rateLimitedResponse(retryAfter: string | null): Response {
  const headers =
    retryAfter !== null && /^(?:0|[1-9][0-9]{0,4})$/u.test(retryAfter)
      ? { "retry-after": retryAfter }
      : undefined;
  return apiError(
    429,
    "rate-limit-exceeded",
    "The SpamCheck service is rate limited right now. Try again later; no result was retained.",
    headers,
  );
}
