import type { JWTPayload } from "jose";

import {
  applySourceDecision,
  loadSourceDecisionHistory,
  type SourceDatabase,
  type SourceDecisionPatch,
} from "../features/sources/repository";
import {
  applySenderOnboardingResolution,
  loadSenderOnboardingQueue,
} from "../features/sources/onboarding-repository";
import type { SenderOnboardingResolution } from "../features/sources/onboarding";
import { parseSourceDecision } from "../features/sources/effective-decision";
import type { ForwardingVerdict } from "../features/sources/model";
import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from "../security/access";
import { parseIpv4, parseIpv6 } from "../shared/ip";
import { apiInternalError, apiInvalidRequest, apiMethodNotAllowed } from "./contract";
import { apiAccessErrorResponse, apiError, apiSuccess } from "./http";
import { readJsonBody } from "./request-body";

export interface SourceDecisionDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly sourceSurfaces?: SourceDatabase;
  readonly now?: () => Date;
}

const collectionPath = "/api/v1/sources/decisions";
const onboardingPath = "/api/v1/sources/onboarding";
const onboardingSuffix = "/onboarding";
const sourcePrefix = "/api/v1/sources/";
const forwardingVerdicts = new Set(["confirmed", "rejected"]);
const patchKeys = new Set(["decision", "tags", "note", "mutedUntil", "forwardingVerdict"]);
const bulkKeys = new Set(["sourceIps", "decision", "tags", "mutedUntil"]);
/**
 * A 1,000 character note or 100 addresses take at most 30 KB as JSON escapes. Tags have a count
 * limit of 16 but no length limit, so the rest leaves about 2 KB for each.
 */
const DECISION_BODY_LIMIT_BYTES = 64 * 1024;
/** One domain name: under 1.7 KB with every character sent as a JSON escape. */
const ONBOARDING_BODY_LIMIT_BYTES = 2 * 1024;

export function isSourceDecisionPath(pathname: string, method: string): boolean {
  return (
    pathname === collectionPath ||
    pathname === onboardingPath ||
    (pathname.startsWith(sourcePrefix) && pathname.endsWith("/history")) ||
    (method === "PATCH" &&
      pathname.startsWith(sourcePrefix) &&
      !pathname.endsWith("/observations") &&
      pathname !== sourcePrefix)
  );
}

export async function handleSourceDecisionRequest(
  request: Request,
  dependencies: SourceDecisionDependencies,
): Promise<Response> {
  let payload: JWTPayload;
  try {
    payload = await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (dependencies.sourceSurfaces === undefined) return configurationError();
  const readyDependencies = {
    ...dependencies,
    sourceSurfaces: dependencies.sourceSurfaces,
  };
  const url = new URL(request.url);
  if (url.pathname === onboardingPath) {
    return handleOnboardingQueue(request, readyDependencies, url);
  }
  if (url.pathname.endsWith(onboardingSuffix)) {
    return handleOnboardingResolution(request, readyDependencies, payload, url);
  }
  if (url.pathname === collectionPath) {
    return handleBulk(request, readyDependencies, payload, url);
  }
  if (url.pathname.endsWith("/history")) {
    return handleHistory(request, readyDependencies, url);
  }
  return handlePatch(request, readyDependencies, payload, url);
}

async function handleOnboardingResolution(
  request: Request,
  dependencies: SourceDecisionDependencies & {
    readonly sourceSurfaces: SourceDatabase;
  },
  identityPayload: JWTPayload,
  url: URL,
): Promise<Response> {
  if (request.method !== "PATCH") return apiMethodNotAllowed("PATCH");
  if ([...url.searchParams].length !== 0 || !isJson(request)) {
    return apiInvalidRequest("Request is invalid");
  }
  const sourceIp = sourceIpFromPath(url.pathname.slice(0, -onboardingSuffix.length));
  const body = await readJsonBody(request, ONBOARDING_BODY_LIMIT_BYTES);
  if (body instanceof Response) return body;
  const resolution = onboardingResolution(body);
  const identity = accessIdentity(identityPayload);
  if (sourceIp === null || resolution === null || identity === null) {
    return apiInvalidRequest("Request is invalid");
  }
  try {
    const source = await applySenderOnboardingResolution(dependencies.sourceSurfaces, {
      tenantId: requiredTenantId(dependencies.tenantId),
      sourceIp,
      resolution,
      decidedAt: (dependencies.now ?? (() => new Date()))().toISOString(),
      decidedBy: identity,
    });
    return source === null
      ? apiError(404, "resource-not-found", "Source not found")
      : apiSuccess({ source });
  } catch {
    return apiInternalError();
  }
}

async function handleOnboardingQueue(
  request: Request,
  dependencies: SourceDecisionDependencies & {
    readonly sourceSurfaces: SourceDatabase;
  },
  url: URL,
): Promise<Response> {
  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  if (request.body !== null || [...url.searchParams].length !== 0) {
    return apiInvalidRequest("Request is invalid");
  }
  try {
    const onboarding = await loadSenderOnboardingQueue(
      dependencies.sourceSurfaces,
      requiredTenantId(dependencies.tenantId),
      (dependencies.now ?? (() => new Date()))().toISOString(),
    );
    return apiSuccess({ onboarding });
  } catch {
    return apiInternalError();
  }
}

async function handlePatch(
  request: Request,
  dependencies: SourceDecisionDependencies & {
    readonly sourceSurfaces: SourceDatabase;
  },
  identityPayload: JWTPayload,
  url: URL,
): Promise<Response> {
  if (request.method !== "PATCH") return apiMethodNotAllowed("PATCH");
  if ([...url.searchParams].length !== 0 || !isJson(request)) {
    return apiInvalidRequest("Request is invalid");
  }
  const sourceIp = sourceIpFromPath(url.pathname);
  const body = await readJsonBody(request, DECISION_BODY_LIMIT_BYTES);
  if (body instanceof Response) return body;
  const patch = sourcePatch(body, patchKeys);
  const identity = accessIdentity(identityPayload);
  if (sourceIp === null || patch === null || identity === null) {
    return apiInvalidRequest("Request is invalid");
  }
  try {
    const source = await applySourceDecision(dependencies.sourceSurfaces, {
      tenantId: requiredTenantId(dependencies.tenantId),
      sourceIp,
      ...patch,
      decidedAt: (dependencies.now ?? (() => new Date()))().toISOString(),
      decidedBy: identity,
    });
    return source === null
      ? apiError(404, "resource-not-found", "Source not found")
      : apiSuccess({ source });
  } catch {
    return apiInternalError();
  }
}

async function handleBulk(
  request: Request,
  dependencies: SourceDecisionDependencies & {
    readonly sourceSurfaces: SourceDatabase;
  },
  identityPayload: JWTPayload,
  url: URL,
): Promise<Response> {
  if (request.method !== "POST") return apiMethodNotAllowed("POST");
  if ([...url.searchParams].length !== 0 || !isJson(request)) {
    return apiInvalidRequest("Request is invalid");
  }
  const body = await readJsonBody(request, DECISION_BODY_LIMIT_BYTES);
  if (body instanceof Response) return body;
  const identity = accessIdentity(identityPayload);
  if (
    body === null ||
    !exactKeys(body, bulkKeys) ||
    !Array.isArray(body.sourceIps) ||
    body.sourceIps.length < 1 ||
    body.sourceIps.length > 100 ||
    !body.sourceIps.every((sourceIp) => validSourceIp(sourceIp)) ||
    new Set(body.sourceIps).size !== body.sourceIps.length ||
    identity === null
  ) {
    return apiInvalidRequest("Request is invalid");
  }
  const { sourceIps, ...patchBody } = body;
  const patch = sourcePatch(patchBody, new Set([...bulkKeys].filter((key) => key !== "sourceIps")));
  if (patch === null) return apiInvalidRequest("Request is invalid");
  const applied = [];
  const rejected = [];
  const decidedAt = (dependencies.now ?? (() => new Date()))().toISOString();
  for (const sourceIp of sourceIps) {
    try {
      const result = await applySourceDecision(dependencies.sourceSurfaces, {
        tenantId: requiredTenantId(dependencies.tenantId),
        sourceIp,
        ...patch,
        decidedAt,
        decidedBy: identity,
      });
      if (result === null) {
        rejected.push({ sourceIp, reason: "Source not found." });
      } else {
        applied.push(result.decision);
      }
    } catch {
      rejected.push({ sourceIp, reason: "Decision could not be stored." });
    }
  }
  return apiSuccess({ applied, rejected });
}

async function handleHistory(
  request: Request,
  dependencies: SourceDecisionDependencies & {
    readonly sourceSurfaces: SourceDatabase;
  },
  url: URL,
): Promise<Response> {
  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  if (request.body !== null) return apiInvalidRequest("Request is invalid");
  const sourceIp = sourceIpFromPath(url.pathname.slice(0, -"/history".length));
  const limit = integerQuery(url, "limit", 100);
  if (sourceIp === null || limit === null) return apiInvalidRequest("Request is invalid");
  try {
    const history = await loadSourceDecisionHistory(
      dependencies.sourceSurfaces,
      requiredTenantId(dependencies.tenantId),
      sourceIp,
      limit,
    );
    return history === null
      ? apiError(404, "resource-not-found", "Source not found")
      : apiSuccess({ history });
  } catch {
    return apiInternalError();
  }
}

function sourcePatch(
  body: Record<string, unknown> | null,
  allowed: ReadonlySet<string>,
): SourceDecisionPatch | null {
  if (body === null || !exactKeys(body, allowed)) return null;
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.every((key) => key === "sourceIps")) return null;
  const decision = parseSourceDecision(body.decision);
  const tags = body.tags;
  const note = body.note;
  const mutedUntil = body.mutedUntil;
  const forwardingVerdict = body.forwardingVerdict;
  if (body.decision !== undefined && decision === null) {
    return null;
  }
  if (
    tags !== undefined &&
    (!Array.isArray(tags) ||
      tags.length > 16 ||
      !tags.every(
        (tag) =>
          typeof tag === "string" &&
          tag.trim() !== "" &&
          tag === tag.trim() &&
          tag === tag.toLowerCase(),
      ) ||
      new Set(tags).size !== tags.length)
  ) {
    return null;
  }
  if (note !== undefined && note !== null && (typeof note !== "string" || note.length > 1000)) {
    return null;
  }
  if (
    mutedUntil !== undefined &&
    mutedUntil !== null &&
    (typeof mutedUntil !== "string" || Number.isNaN(Date.parse(mutedUntil)))
  ) {
    return null;
  }
  if (
    forwardingVerdict !== undefined &&
    forwardingVerdict !== null &&
    !isForwardingVerdict(forwardingVerdict)
  ) {
    return null;
  }
  return {
    ...(decision === null ? {} : { decision }),
    ...(validTags(tags) ? { tags } : {}),
    ...(typeof note === "string" || note === null ? { note } : {}),
    ...(typeof mutedUntil === "string" || mutedUntil === null ? { mutedUntil } : {}),
    ...(isForwardingVerdict(forwardingVerdict) || forwardingVerdict === null
      ? { forwardingVerdict }
      : {}),
  };
}

function isForwardingVerdict(value: unknown): value is ForwardingVerdict {
  return typeof value === "string" && forwardingVerdicts.has(value);
}

function validTags(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 16 &&
    value.every(
      (tag) =>
        typeof tag === "string" &&
        tag.trim() !== "" &&
        tag === tag.trim() &&
        tag === tag.toLowerCase(),
    ) &&
    new Set(value).size === value.length
  );
}

function onboardingResolution(
  body: Record<string, unknown> | null,
): SenderOnboardingResolution | null {
  if (body === null) return null;
  const keys = Object.keys(body);
  const kind = onboardingKind(body.kind);
  if (kind === "authorized") {
    if (
      keys.some((key) => key !== "kind" && key !== "spfInclude") ||
      !Object.hasOwn(body, "spfInclude") ||
      !validSpfInclude(body.spfInclude)
    ) {
      return null;
    }
    return { kind, spfInclude: body.spfInclude };
  }
  return kind !== null && keys.length === 1 ? { kind } : null;
}

/** Callers may still send the older action words. */
function onboardingKind(value: unknown): SenderOnboardingResolution["kind"] | null {
  if (value === "authorized" || value === "authorise") return "authorized";
  if (value === "unauthorized" || value === "reject") return "unauthorized";
  if (value === "forwarder" || value === "mark-forwarder") return "forwarder";
  return value === "needs-investigation" ? value : null;
}

function validSpfInclude(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string" || value !== value.trim()) return false;
  return /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u.test(
    value.toLowerCase(),
  );
}

function sourceIpFromPath(pathname: string): string | null {
  const encoded = pathname.slice(sourcePrefix.length);
  if (encoded === "" || encoded.includes("/")) return null;
  try {
    const sourceIp = decodeURIComponent(encoded);
    return validSourceIp(sourceIp) ? sourceIp : null;
  } catch {
    return null;
  }
}

function validSourceIp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 45 &&
    (parseIpv4(value) !== null || parseIpv6(value) !== null)
  );
}

function accessIdentity(payload: JWTPayload): string | null {
  for (const key of ["email", "common_name", "sub"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

function integerQuery(url: URL, key: string, fallback: number): number | null {
  if ([...url.searchParams.keys()].some((candidate) => candidate !== key)) {
    return null;
  }
  const raw = url.searchParams.get(key);
  if (raw === null) return fallback;
  if (!/^[1-9]\d{0,2}$/u.test(raw)) return null;
  const value = Number(raw);
  return value <= 100 ? value : null;
}

function exactKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(body).every((key) => allowed.has(key));
}

function isJson(request: Request): boolean {
  return request.headers.get("content-type")?.toLowerCase().startsWith("application/json") === true;
}

function requiredTenantId(value: string): string {
  const tenantId = value.trim();
  if (tenantId === "") throw new Error("Tenant ID is required.");
  return tenantId;
}

function configurationError(): Response {
  return apiError(500, "configuration-error", "Internal configuration error");
}
