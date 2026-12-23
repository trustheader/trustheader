import {
  type AbuseContactLookup,
  buildEvidencePack,
  buildTakedownLetter,
  type IncidentRepository,
  type IncidentStatus,
  type IncidentUpdate,
} from "../../features/incidents";
import { authenticateAccessRequest } from "../../security/access";
import { accessAuthorizationFromPayload } from "../../security/roles";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  apiMethodNotAllowed,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import { readJsonBody } from "../request-body";

/** A note and a resolution of 4,000 characters each take 48 KB as JSON escapes. */
const BODY_LIMIT_BYTES = 64 * 1024;
const collectionPath = "/api/v1/incidents";
const detailPattern = /^\/api\/v1\/incidents\/([^/]+)$/u;
const evidencePattern = /^\/api\/v1\/incidents\/([^/]+)\/evidence$/u;
const takedownPattern = /^\/api\/v1\/incidents\/([^/]+)\/takedown$/u;
const actionPattern = /^\/api\/v1\/incidents\/([^/]+)\/(acknowledge|resolve)$/u;

export interface IncidentHandlerDependencies {
  readonly incidents?: IncidentRepository;
  readonly incidentAbuseContacts?: AbuseContactLookup;
  readonly incidentClock?: () => Date;
}

export const routes = [
  { method: "GET", path: "/api/v1/incidents", access: "authenticated", handler: handle },
  {
    method: "GET",
    path: "/api/v1/incidents/:incidentId",
    access: "authenticated",
    handler: handle,
  },
  { method: "PATCH", path: "/api/v1/incidents/:incidentId", access: "operator", handler: handle },
  {
    method: "POST",
    path: "/api/v1/incidents/:incidentId/acknowledge",
    access: "operator",
    handler: handle,
  },
  {
    method: "POST",
    path: "/api/v1/incidents/:incidentId/resolve",
    access: "operator",
    handler: handle,
  },
  {
    method: "GET",
    path: "/api/v1/incidents/:incidentId/evidence",
    access: "authenticated",
    handler: handle,
  },
  {
    method: "GET",
    path: "/api/v1/incidents/:incidentId/takedown",
    access: "authenticated",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  baseContext: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  const detailMatch = detailPattern.exec(url.pathname);
  const evidenceMatch = evidencePattern.exec(url.pathname);
  const takedownMatch = takedownPattern.exec(url.pathname);
  const actionMatch = actionPattern.exec(url.pathname);
  if (
    url.pathname !== collectionPath &&
    detailMatch === null &&
    evidenceMatch === null &&
    takedownMatch === null &&
    actionMatch === null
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
      : apiInvalidRequest("Invalid request");
  }
  if (url.pathname === collectionPath) {
    if (request.method !== "GET") return apiMethodNotAllowed("GET");
    if (hasRequestBody(request)) return apiInvalidRequest("Invalid request");
    try {
      return apiSuccess({ incidents: await context.incidents.list(context.tenantId) });
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  const encodedId =
    actionMatch?.[1] ?? evidenceMatch?.[1] ?? takedownMatch?.[1] ?? detailMatch?.[1];
  const incidentId = decodeId(encodedId);
  if (incidentId === null) return apiInvalidRequest("Invalid request");
  if (actionMatch !== null && request.method !== "POST") return apiMethodNotAllowed("POST");
  if ((detailMatch !== null && request.method === "PATCH") || actionMatch !== null) {
    const authorization = accessAuthorizationFromPayload(identity);
    if (authorization === null || !["admin", "operator"].includes(authorization.role))
      return apiError(403, "access-denied", "Access denied");
    if (!jsonContentType(request.headers.get("content-type")))
      return apiInvalidRequest("Invalid request");
    const actor = authorization.identityKey;
    const update = await updateBody(request, actionMatch?.[2]);
    if (update instanceof Response) return update;
    if (update === null) return apiInvalidRequest("Invalid request");
    try {
      // The named acknowledge action must not reopen a resolved incident.
      // Generic PATCH retains its existing operator-selected status behavior.
      const at = (context.incidentClock?.() ?? new Date()).toISOString();
      let incident;
      if (actionMatch?.[2] === "acknowledge") {
        const atomicRepository = context.incidents as IncidentRepository & {
          readonly acknowledge?: (
            tenantId: string,
            incidentId: string,
            update: IncidentUpdate,
            actor: string,
            at: string,
          ) => ReturnType<IncidentRepository["update"]>;
        };
        if (typeof atomicRepository.acknowledge === "function") {
          incident = await atomicRepository.acknowledge(
            context.tenantId,
            incidentId,
            update,
            actor,
            at,
          );
        } else {
          const current = await context.incidents.get(context.tenantId, incidentId);
          if (current === null) return apiError(404, "resource-not-found", "Incident not found");
          if (current.status === "resolved") return apiSuccess({ incident: current });
          incident = await context.incidents.update(
            context.tenantId,
            incidentId,
            update,
            actor,
            at,
          );
        }
      } else {
        incident = await context.incidents.update(context.tenantId, incidentId, update, actor, at);
      }
      return incident === null
        ? apiError(404, "resource-not-found", "Incident not found")
        : apiSuccess({ incident });
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  if (request.method !== "GET")
    return apiMethodNotAllowed(detailMatch === null ? "GET" : "GET, PATCH");
  if (hasRequestBody(request)) return apiInvalidRequest("Invalid request");
  try {
    const incident = await context.incidents.get(
      context.tenantId,
      incidentId,
      detailMatch === null ? "artifact" : undefined,
    );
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

async function updateBody(
  request: Request,
  action?: string,
): Promise<IncidentUpdate | Response | null> {
  const input = await readJsonBody(request, BODY_LIMIT_BYTES);
  if (input === null || input instanceof Response) return input;
  if (
    (action === undefined && Object.keys(input).length === 0) ||
    Object.keys(input).some(
      (key) =>
        !(
          action === undefined
            ? ["status", "note", "resolution"]
            : action === "resolve"
              ? ["note", "resolution"]
              : ["note"]
        ).includes(key),
    )
  )
    return null;
  const status =
    action === undefined ? input.status : action === "acknowledge" ? "investigating" : "resolved";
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
