import {
  MtaStsInitialConsistencyError,
  MtaStsInitialAlreadyPublishedError,
  MtaStsInitialConcurrentTransitionError,
  MtaStsInitialDiscoveryMismatchError,
  MtaStsInitialDiscoveryUnavailableError,
  MtaStsInitialDomainNotFoundError,
  MtaStsInitialInactiveDomainError,
  MtaStsInitialIncumbentMxMismatchError,
  MtaStsInitialIncumbentNotEnforceError,
  MtaStsInitialIncumbentUnreadableError,
  MtaStsInitialReadableIncumbentError,
  MtaStsInitialInvalidMaxAgeError,
  MtaStsInitialMxUnavailableError,
  MtaStsInitialMxValidationError,
  MtaStsInitialPublicationRequiredError,
  MtaStsInitialRefreshConflictError,
  MtaStsInitialStaleRevisionError,
  MtaStsInitialWrongModeError,
  type MtaStsInitialPreparationService,
} from "../../mta-sts/initial-preparation";
import type { MtaStsPublicationService } from "../../mta-sts/publication";
import { authenticateAccessRequest } from "../../security/access";
import { accessAuthorizationFromPayload } from "../../security/roles";
import { DnsResolutionError } from "../../shared/resolver";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

/** @public */
export const MTASTS_INITIAL_PATH = "/api/v1/domains/:domain/mta-sts";
const PATH_PATTERN = /^\/api\/v1\/domains\/([^/]+)\/mta-sts$/u;
const BODY_LIMIT_BYTES = 512;

export interface MtaStsInitialPreparationApiDependencies {
  readonly initialMtaSts?: MtaStsInitialPreparationService;
  readonly mtaStsPublication?: MtaStsPublicationService;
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
    if (isPreparationConfirmation(body)) {
      const result = await service.prepare(context.tenantId, domain);
      return apiSuccess({ ...result.view, created: result.created });
    }
    if (isEnforceWithoutReadableIncumbentRequest(body)) {
      const result = await service.enforceWithoutReadableIncumbent(
        context.tenantId,
        domain,
        body.maxAge,
      );
      return apiSuccess({ ...result.view, enforced: result.enforced });
    }
    if (isRefreshConfirmation(body)) {
      const result = await service.refresh(
        context.tenantId,
        domain,
        body.expectedPolicyId,
        body.expectedRevision,
        body.maxAge,
      );
      return apiSuccess({ ...result.view, refreshed: result.refreshed });
    }
    if (isEnforceBeforeFirstPublicationRequest(body)) {
      const result = await service.enforceBeforeFirstPublication(
        context.tenantId,
        domain,
        body.expectedPolicyId,
        body.expectedRevision,
        body.maxAge,
      );
      return apiSuccess({ ...result.view, enforced: result.enforced });
    }
    if (isSetEnforceMaxAgeRequest(body)) {
      const result = await service.setEnforceMaxAge(
        context.tenantId,
        domain,
        body.expectedPolicyId,
        body.expectedRevision,
        body.maxAge,
      );
      return apiSuccess({ ...result.view, changed: result.changed });
    }
    if (isPublicationRequest(body)) {
      const publication = context.mtaStsPublication;
      if (publication === undefined) {
        return apiError(503, "configuration-error", "MTA-STS publication is unavailable");
      }
      const before = await service.load(context.tenantId, domain);
      if (
        before.state !== "prepared" ||
        before.discovery !== "pending" ||
        before.policy?.id !== body.expectedPolicyId ||
        before.policy.revision !== body.expectedRevision
      ) {
        throw new MtaStsInitialRefreshConflictError();
      }
      const result = await publication.retry(
        context.tenantId,
        domain,
        body.expectedPolicyId,
        body.expectedRevision,
      );
      const after = await service.load(context.tenantId, domain);
      if (
        result.status === "published" &&
        (after.state !== "prepared" ||
          after.discovery !== "published" ||
          after.policy?.id !== body.expectedPolicyId ||
          after.policy.revision !== body.expectedRevision)
      ) {
        throw new MtaStsInitialConsistencyError();
      }
      return apiSuccess({
        ...after,
        publication: result.status,
        published: result.status === "published",
      });
    }
    if (isConfirmationRequest(body)) {
      const result = await service.confirmPublished(
        context.tenantId,
        domain,
        body.expectedPolicyId,
        body.expectedRevision,
      );
      return apiSuccess({ ...result.view, confirmed: result.confirmed });
    }
    if (isPromotionRequest(body)) {
      const result = await service.promote(
        context.tenantId,
        domain,
        body.expectedPolicyId,
        body.expectedRevision,
      );
      return apiSuccess({ ...result.view, promoted: result.promoted });
    }
    if (isRollbackRequest(body)) {
      const result = await service.revert(
        context.tenantId,
        domain,
        body.expectedPolicyId,
        body.expectedRevision,
      );
      return apiSuccess({ ...result.view, reverted: result.reverted });
    }
    return invalidRequest();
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
    if (error instanceof MtaStsInitialInvalidMaxAgeError) {
      return apiError(422, "invalid-request", "MTA-STS max_age is outside the permitted range");
    }
    if (error instanceof MtaStsInitialConcurrentTransitionError) {
      return apiError(
        409,
        "invalid-request",
        "MTA-STS policy transition conflicts with current state",
      );
    }
    if (error instanceof MtaStsInitialAlreadyPublishedError) {
      return apiError(409, "invalid-request", "MTA-STS policy has already been published");
    }
    if (error instanceof MtaStsInitialReadableIncumbentError) {
      return apiError(
        422,
        "invalid-request",
        "A readable incumbent MTA-STS policy exists; use the incumbent-parity path",
      );
    }
    if (error instanceof MtaStsInitialIncumbentUnreadableError) {
      return apiError(422, "invalid-request", "Incumbent MTA-STS policy is unreadable");
    }
    if (error instanceof MtaStsInitialIncumbentNotEnforceError) {
      return apiError(422, "invalid-request", "Incumbent MTA-STS policy is not enforce");
    }
    if (error instanceof MtaStsInitialIncumbentMxMismatchError) {
      return apiError(422, "invalid-request", "Incumbent MTA-STS MX set does not match current MX");
    }
    if (error instanceof MtaStsInitialRefreshConflictError) {
      return apiError(
        409,
        "invalid-request",
        "MTA-STS policy refresh conflicts with current state",
      );
    }
    if (error instanceof MtaStsInitialWrongModeError) {
      return apiError(409, "invalid-request", "MTA-STS policy mode does not allow this transition");
    }
    if (error instanceof MtaStsInitialStaleRevisionError) {
      return apiError(409, "invalid-request", "MTA-STS policy revision is stale");
    }
    if (error instanceof MtaStsInitialPublicationRequiredError) {
      return apiError(
        409,
        "invalid-request",
        "MTA-STS policy must be published and discovery-confirmed before transition",
      );
    }
    if (error instanceof MtaStsInitialDiscoveryMismatchError) {
      return apiError(
        409,
        "invalid-request",
        "MTA-STS discovery does not match the current policy",
      );
    }
    if (error instanceof MtaStsInitialDiscoveryUnavailableError) {
      return apiError(503, "internal-error", "MTA-STS discovery is temporarily unavailable");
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

function isRefreshConfirmation(value: Record<string, unknown> | null): value is {
  readonly confirmation: "refresh-testing-policy";
  readonly expectedPolicyId: string;
  readonly expectedRevision: number;
  readonly maxAge: number;
} {
  return (
    value !== null &&
    Object.keys(value).length === 4 &&
    value.confirmation === "refresh-testing-policy" &&
    typeof value.expectedPolicyId === "string" &&
    /^[a-f0-9]{16}$/u.test(value.expectedPolicyId) &&
    typeof value.expectedRevision === "number" &&
    Number.isSafeInteger(value.expectedRevision) &&
    value.expectedRevision > 0 &&
    typeof value.maxAge === "number" &&
    Number.isSafeInteger(value.maxAge) &&
    value.maxAge >= 300 &&
    value.maxAge <= 31_557_600
  );
}

function isEnforceBeforeFirstPublicationRequest(value: Record<string, unknown> | null): value is {
  readonly confirmation: "enforce-before-first-publication";
  readonly expectedPolicyId: string;
  readonly expectedRevision: number;
  readonly maxAge: number;
} {
  return isBoundedTransitionRequest(value, "enforce-before-first-publication");
}

function isEnforceWithoutReadableIncumbentRequest(value: Record<string, unknown> | null): value is {
  readonly confirmation: "enforce-without-readable-incumbent";
  readonly maxAge: number;
} {
  return (
    value !== null &&
    Object.keys(value).length === 2 &&
    value.confirmation === "enforce-without-readable-incumbent" &&
    typeof value.maxAge === "number" &&
    Number.isSafeInteger(value.maxAge) &&
    value.maxAge >= 300 &&
    value.maxAge <= 31_557_600
  );
}

function isSetEnforceMaxAgeRequest(value: Record<string, unknown> | null): value is {
  readonly confirmation: "set-enforce-max-age";
  readonly expectedPolicyId: string;
  readonly expectedRevision: number;
  readonly maxAge: number;
} {
  return isBoundedTransitionRequest(value, "set-enforce-max-age");
}

function isBoundedTransitionRequest(
  value: Record<string, unknown> | null,
  confirmation: "enforce-before-first-publication" | "set-enforce-max-age",
): value is {
  readonly confirmation: "enforce-before-first-publication" | "set-enforce-max-age";
  readonly expectedPolicyId: string;
  readonly expectedRevision: number;
  readonly maxAge: number;
} {
  return (
    value !== null &&
    Object.keys(value).length === 4 &&
    value.confirmation === confirmation &&
    typeof value.expectedPolicyId === "string" &&
    /^[a-f0-9]{16}$/u.test(value.expectedPolicyId) &&
    typeof value.expectedRevision === "number" &&
    Number.isSafeInteger(value.expectedRevision) &&
    value.expectedRevision > 0 &&
    typeof value.maxAge === "number" &&
    Number.isSafeInteger(value.maxAge) &&
    value.maxAge >= 300 &&
    value.maxAge <= 31_557_600
  );
}

function isConfirmationRequest(value: Record<string, unknown> | null): value is {
  readonly confirmation: "confirm-testing-policy";
  readonly expectedPolicyId: string;
  readonly expectedRevision: number;
} {
  return (
    value !== null &&
    Object.keys(value).length === 3 &&
    value.confirmation === "confirm-testing-policy" &&
    typeof value.expectedPolicyId === "string" &&
    /^[a-f0-9]{16}$/u.test(value.expectedPolicyId) &&
    typeof value.expectedRevision === "number" &&
    Number.isSafeInteger(value.expectedRevision) &&
    value.expectedRevision > 0
  );
}

function isPublicationRequest(value: Record<string, unknown> | null): value is {
  readonly confirmation: "publish-policy";
  readonly expectedPolicyId: string;
  readonly expectedRevision: number;
} {
  return isTransitionRequest(value, "publish-policy");
}

function isPromotionRequest(value: Record<string, unknown> | null): value is {
  readonly confirmation: "promote-to-enforce";
  readonly expectedPolicyId: string;
  readonly expectedRevision: number;
} {
  return isTransitionRequest(value, "promote-to-enforce");
}

function isRollbackRequest(value: Record<string, unknown> | null): value is {
  readonly confirmation: "revert-to-testing";
  readonly expectedPolicyId: string;
  readonly expectedRevision: number;
} {
  return isTransitionRequest(value, "revert-to-testing");
}

function isTransitionRequest(
  value: Record<string, unknown> | null,
  confirmation: "promote-to-enforce" | "revert-to-testing" | "publish-policy",
): value is {
  readonly confirmation: "promote-to-enforce" | "revert-to-testing" | "publish-policy";
  readonly expectedPolicyId: string;
  readonly expectedRevision: number;
} {
  return (
    value !== null &&
    Object.keys(value).length === 3 &&
    value.confirmation === confirmation &&
    typeof value.expectedPolicyId === "string" &&
    /^[a-f0-9]{16}$/u.test(value.expectedPolicyId) &&
    typeof value.expectedRevision === "number" &&
    Number.isSafeInteger(value.expectedRevision) &&
    value.expectedRevision > 0
  );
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
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(bytes);
    if (duplicateRequestKey(text)) return null;
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function duplicateRequestKey(value: string): boolean {
  const keys = new Set<string>();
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
      const key = JSON.parse(value.slice(start, index + 1));
      if (typeof key === "string" && keys.has(key)) return true;
      if (typeof key === "string") keys.add(key);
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
  return apiError(405, "method-not-allowed", "Method not allowed", {
    allow: "GET, PUT",
  });
}
