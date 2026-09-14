import {
  MtaStsInitialConsistencyError,
  MtaStsInitialDomainNotFoundError,
  MtaStsInitialInactiveDomainError,
  MtaStsInitialMxUnavailableError,
  MtaStsInitialMxValidationError,
  type MtaStsInitialPreparationService,
} from "../../mta-sts/initial-preparation";
import { authenticateAccessRequest } from "../../security/access";
import { accessAuthorizationFromPayload } from "../../security/roles";
import { DnsResolutionError } from "../../shared/resolver";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const MTASTS_INITIAL_PATH = "/api/v1/domains/:domain/mta-sts";
const PATH_PATTERN = /^\/api\/v1\/domains\/([^/]+)\/mta-sts$/u;
const BODY_LIMIT_BYTES = 512;

export interface MtaStsInitialPreparationApiDependencies {
  readonly initialMtaSts?: MtaStsInitialPreparationService;
}

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/domains/:domain/mta-sts" },
  { method: "PUT", path: "/api/v1/domains/:domain/mta-sts" },
];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies & MtaStsInitialPreparationApiDependencies,
): Promise<Response | null> {
  const encodedDomain = matchPath(new URL(request.url).pathname);
  if (encodedDomain === null) return null;

  let identity;
  try {
    identity = await authenticateAccessRequest(
      request,
      context.accessEnvironment,
      context.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  const domain = decodePathSegment(encodedDomain);
  if (domain === null) return invalidRequest();
  if (request.method === "PUT") {
    const authorization = accessAuthorizationFromPayload(identity);
    if (
      authorization === null ||
      (authorization.role !== "admin" && authorization.role !== "operator")
    ) {
      return apiError(403, "access-denied", "Access denied");
    }
  }

  const url = new URL(request.url);
  if (url.search !== "") return invalidRequest();
  const service = context.initialMtaSts;
  if (service === undefined) {
    return apiError(503, "configuration-error", "Initial MTA-STS preparation is unavailable");
  }

  try {
    if (request.method === "GET") {
      if (hasRequestBody(request)) return invalidRequest();
      return apiSuccess(await service.load(context.tenantId, domain));
    }
    if (request.method !== "PUT") return methodNotAllowed();
    const body = await readJsonObject(request);
    if (!isPreparationConfirmation(body)) return invalidRequest();
    const result = await service.prepare(context.tenantId, domain);
    return apiSuccess({ ...result.view, created: result.created });
  } catch (error) {
    if (error instanceof MtaStsInitialDomainNotFoundError) {
      return apiError(404, "resource-not-found", "Monitored domain not found");
    }
    if (error instanceof MtaStsInitialInactiveDomainError) {
      return apiError(409, "invalid-request", "MTA-STS preparation requires an active domain");
    }
    if (error instanceof MtaStsInitialConsistencyError) {
      return apiError(409, "invalid-request", "MTA-STS policy state conflicts with its history");
    }
    if (error instanceof MtaStsInitialMxUnavailableError) {
      return apiError(503, "internal-error", "The published MX state is temporarily unavailable");
    }
    if (error instanceof MtaStsInitialMxValidationError) {
      return apiError(422, "invalid-request", "The published MX state is invalid");
    }
    if (error instanceof DnsResolutionError) {
      return apiError(503, "internal-error", "The published MX state is temporarily unavailable");
    }
    return apiError(500, "internal-error", "Internal server error");
  }
}

function matchPath(pathname: string): string | null {
  const match = PATH_PATTERN.exec(pathname);
  return match?.[1] ?? null;
}

function decodePathSegment(encodedDomain: string): string | null {
  try {
    return decodeURIComponent(encodedDomain);
  } catch {
    return null;
  }
}

function isPreparationConfirmation(
  value: Record<string, unknown> | null,
): value is { readonly confirmation: "prepare-testing-policy" } {
  return (
    value !== null &&
    Object.keys(value).length === 1 &&
    value.confirmation === "prepare-testing-policy"
  );
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    return null;
  }
  const declared = request.headers.get("content-length");
  const declaredBytes = declared === null ? undefined : Number(declared);
  if (
    declared !== null &&
    (!/^\d+$/u.test(declared) ||
      declaredBytes === undefined ||
      !Number.isSafeInteger(declaredBytes) ||
      declaredBytes > BODY_LIMIT_BYTES)
  ) {
    return null;
  }
  if (request.body === null) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > BODY_LIMIT_BYTES) return null;
      chunks.push(next.value);
    }
  } catch {
    return null;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The request is already being rejected; cancellation failure is not a server error.
    }
    reader.releaseLock();
  }
  if (size === 0) return null;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    if (declaredBytes !== undefined && declaredBytes !== size) return null;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    if (duplicateConfirmationKey(text)) return null;
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function duplicateConfirmationKey(value: string): boolean {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== '"') continue;
    const start = index;
    index += 1;
    let escaped = false;
    for (; index < value.length; index += 1) {
      const character = value[index];
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        break;
      }
    }
    if (index >= value.length) break;
    let next = index + 1;
    while (/\s/u.test(value[next] ?? "")) next += 1;
    if (value[next] !== ":") continue;
    try {
      if (JSON.parse(value.slice(start, index + 1)) === "confirmation") {
        count += 1;
        if (count > 1) return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET, PUT" });
}
