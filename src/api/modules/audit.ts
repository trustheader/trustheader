import type { AuditEventFilters, AuditEventStore } from "../../audit/recorder";
import { authenticateAccessRequest } from "../../security/access";
import { permitsAccess } from "../authorization";
import { accessAuthorizationFromPayload } from "../../security/roles";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

const AUDIT_PATH = "/api/v1/audit";
const allowedKeys = new Set(["actor", "method", "routePath", "outcome", "cursor", "limit"]);
const methodPattern = /^[A-Z]{1,16}$/u;

export interface AuditHandlerDependencies extends ApiHandlerDependencies {
  readonly audit?: AuditEventStore;
}

export const routes = [
  { method: "GET", path: "/api/v1/audit", access: "operator", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  context: AuditHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== AUDIT_PATH) return null;
  let identity;
  try {
    identity = await authenticateAccessRequest(
      request,
      context.accessEnvironment,
      context.accessVerification,
      true,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  const authorization = accessAuthorizationFromPayload(identity);
  if (!permitsAccess(authorization, routes[0].access)) {
    return apiError(403, "access-denied", "Access denied");
  }
  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
  }
  if (
    hasRequestBody(request) ||
    [...url.searchParams.keys()].some((key) => !allowedKeys.has(key))
  ) {
    return apiInvalidRequest("Invalid request");
  }
  const filters = auditFilters(url.searchParams);
  if (filters === null) return apiInvalidRequest("Invalid request");
  if (context.audit === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    return apiSuccess(await context.audit.list(context.tenantId, filters));
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function auditFilters(query: URLSearchParams): AuditEventFilters | null {
  if ([...allowedKeys].some((key) => query.getAll(key).length > 1)) return null;
  const actor = optionalBounded(query.get("actor"), 512);
  const methodValue = optionalBounded(query.get("method"), 16);
  const routePath = optionalBounded(query.get("routePath"), 512);
  const outcome = optionalInteger(query.get("outcome"), 100, 599);
  const cursor = optionalInteger(query.get("cursor"), 1, Number.MAX_SAFE_INTEGER);
  const limitValue = optionalInteger(query.get("limit"), 1, 100);
  if (
    actor === false ||
    methodValue === false ||
    routePath === false ||
    outcome === false ||
    cursor === false ||
    limitValue === false
  ) {
    return null;
  }
  const method = methodValue?.toUpperCase() ?? null;
  if (method !== null && !methodPattern.test(method)) return null;
  const limit = limitValue ?? 50;
  return { actor, method, routePath, outcome, cursor, limit };
}

function optionalBounded(value: string | null, maximum: number): string | null | false {
  if (value === null) return null;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maximum ? normalized : false;
}

function optionalInteger(
  value: string | null,
  minimum: number,
  maximum: number,
): number | null | false {
  if (value === null) return null;
  if (!/^[0-9]+$/u.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : false;
}
