import {
  type AbuseContactLookup,
  buildEvidencePack,
  buildTakedownLetter,
  type IncidentRepository,
  type IncidentStatus,
  type IncidentUpdate,
} from "../../features/incidents";
import { authenticateAccessRequest } from "../../security/access";
import { identityKeyFromAccessPayload } from "../../security/roles";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

const collectionPath = "/api/v1/incidents";
const detailPattern = /^\/api\/v1\/incidents\/([^/]+)$/u;
const evidencePattern = /^\/api\/v1\/incidents\/([^/]+)\/evidence$/u;
const takedownPattern = /^\/api\/v1\/incidents\/([^/]+)\/takedown$/u;

export interface IncidentHandlerDependencies {
  readonly incidents?: IncidentRepository;
  readonly incidentAbuseContacts?: AbuseContactLookup;
  readonly incidentClock?: () => Date;
}

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/incidents" },
  { method: "GET", path: "/api/v1/incidents/:incidentId" },
  { method: "PATCH", path: "/api/v1/incidents/:incidentId" },
  { method: "GET", path: "/api/v1/incidents/:incidentId/evidence" },
  { method: "GET", path: "/api/v1/incidents/:incidentId/takedown" },
];

export async function handle(
  request: Request,
  baseContext: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  const detailMatch = detailPattern.exec(url.pathname);
  const evidenceMatch = evidencePattern.exec(url.pathname);
  const takedownMatch = takedownPattern.exec(url.pathname);
  if (
    url.pathname !== collectionPath &&
    detailMatch === null &&
    evidenceMatch === null &&
    takedownMatch === null
  )
    return null;
  const context = baseContext as ApiHandlerDependencies & IncidentHandlerDependencies;
  let identity: Record<string, unknown>;
  try {
    identity = await authenticateAccessRequest(
      request,
      context.accessEnvironment,
      context.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if ([...url.searchParams].length !== 0 || context.incidents === undefined) {
    return context.incidents === undefined
      ? apiError(500, "configuration-error", "Internal configuration error")
      : invalidRequest();
  }
  if (url.pathname === collectionPath) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    if (hasRequestBody(request)) return invalidRequest();
    try {
      return apiSuccess({ incidents: await context.incidents.list(context.tenantId) });
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  const encodedId = evidenceMatch?.[1] ?? takedownMatch?.[1] ?? detailMatch?.[1];
  const incidentId = decodeId(encodedId);
  if (incidentId === null) return invalidRequest();
  if (detailMatch !== null && request.method === "PATCH") {
    if (!jsonContentType(request.headers.get("content-type"))) return invalidRequest();
    const actor = identityKeyFromAccessPayload(identity);
    const update = await updateBody(request);
    if (actor === null) return apiError(403, "access-denied", "Access denied");
    if (update === null) return invalidRequest();
    try {
      const incident = await context.incidents.update(
        context.tenantId,
        incidentId,
        update,
        actor,
        (context.incidentClock?.() ?? new Date()).toISOString(),
      );
      return incident === null
        ? apiError(404, "resource-not-found", "Incident not found")
        : apiSuccess({ incident });
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  if (request.method !== "GET")
    return methodNotAllowed(detailMatch === null ? "GET" : "GET, PATCH");
  if (hasRequestBody(request)) return invalidRequest();
  try {
    const incident = await context.incidents.get(context.tenantId, incidentId);
    if (incident === null) return apiError(404, "resource-not-found", "Incident not found");
    const generatedAt = (context.incidentClock?.() ?? new Date()).toISOString();
    if (evidenceMatch !== null)
      return apiSuccess({ pack: buildEvidencePack(incident, generatedAt) });
    if (takedownMatch !== null) {
      let contact = null;
      try {
        contact = (await context.incidentAbuseContacts?.lookup(incident.sourceIp)) ?? null;
      } catch {
        contact = null;
      }
      return apiSuccess({ letter: buildTakedownLetter(incident, contact, generatedAt) });
    }
    return apiSuccess({ incident });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function decodeId(value: string | undefined): string | null {
  if (value === undefined) return null;
  try {
    const decoded = decodeURIComponent(value);
    return decoded !== "" && decoded.length <= 100 ? decoded : null;
  } catch {
    return null;
  }
}

async function updateBody(request: Request): Promise<IncidentUpdate | null> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).length === 0 ||
    Object.keys(input).some((key) => !["status", "note", "resolution"].includes(key))
  )
    return null;
  const status = input.status;
  const note = input.note;
  const resolution = input.resolution;
  if (status !== undefined && !isStatus(status)) return null;
  if (note !== undefined && !validText(note)) return null;
  if (resolution !== undefined && !validText(resolution)) return null;
  return {
    ...(status === undefined ? {} : { status }),
    ...(note === undefined ? {} : { note }),
    ...(resolution === undefined ? {} : { resolution }),
  };
}

function isStatus(value: unknown): value is IncidentStatus {
  return (
    typeof value === "string" && ["open", "investigating", "mitigated", "resolved"].includes(value)
  );
}
function validText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= 4000;
}
function jsonContentType(value: string | null) {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}
function invalidRequest() {
  return apiError(400, "invalid-request", "Invalid request");
}
function methodNotAllowed(allow: string) {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow });
}
