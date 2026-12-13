import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";
import {
  blockerCountBySource,
  loadSourceEntitiesPage,
  saveSourceEntityDecision,
  type SourceEntityDecision,
} from "../../features/sources/entities";
import type { SourceDatabase } from "../../features/sources/repository";
import { authenticateAccessRequest } from "../../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const SOURCE_ENTITIES_PATH = "/api/v1/source-entities";
export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/source-entities" },
  { method: "PATCH", path: "/api/v1/source-entities/:entityKey" },
];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (
    url.pathname !== SOURCE_ENTITIES_PATH &&
    !url.pathname.startsWith(`${SOURCE_ENTITIES_PATH}/`)
  ) {
    return null;
  }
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
  const database = sourceDatabase(context);
  if (database === null)
    return apiError(500, "configuration-error", "Internal configuration error");
  if (url.pathname === SOURCE_ENTITIES_PATH) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    if (hasRequestBody(request) || [...url.searchParams].length !== 0) return invalidRequest();
    try {
      const { entities, truncated } = await loadSourceEntitiesPage(database, context.tenantId);
      return apiSuccess({
        entities,
        blockerCountBySource: blockerCountBySource(entities),
        truncated,
      });
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  if (request.method !== "PATCH") return methodNotAllowed("PATCH");
  if (
    [...url.searchParams].length !== 0 ||
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/json"
  ) {
    return invalidRequest();
  }
  const entityKey = entityKeyFromPath(url.pathname);
  const decision = await decisionBody(request);
  const decidedBy = identityValue(identity);
  if (entityKey === null || decision === null || decidedBy === null) return invalidRequest();
  try {
    const saved = await saveSourceEntityDecision(database, {
      tenantId: context.tenantId,
      entityKey,
      decision,
      decidedAt: new Date().toISOString(),
      decidedBy,
    });
    return saved
      ? apiSuccess({ entityKey, decision, operatorOverride: true })
      : apiError(404, "resource-not-found", "Source entity not found");
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function sourceDatabase(context: ApiHandlerDependencies): SourceDatabase | null {
  const candidate = context.sourceSurfaces;
  return candidate === undefined ? null : candidate;
}

function entityKeyFromPath(pathname: string): string | null {
  const encoded = pathname.slice(SOURCE_ENTITIES_PATH.length + 1);
  if (encoded === "" || encoded.includes("/")) return null;
  try {
    const value = decodeURIComponent(encoded).trim();
    return value === "" || value.length > 300 ? null : value;
  } catch {
    return null;
  }
}

async function decisionBody(request: Request): Promise<SourceEntityDecision | null> {
  try {
    const body: unknown = await request.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
    const keys = Object.keys(body);
    const decision = (body as { decision?: unknown }).decision;
    return keys.length === 1 &&
      ["uncategorized", "authorized", "unauthorized", "forwarder", "suspicious"].includes(
        String(decision),
      )
      ? (decision as SourceEntityDecision)
      : null;
  } catch {
    return null;
  }
}

function identityValue(payload: Record<string, unknown>): string | null {
  for (const key of ["email", "common_name", "sub"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

function invalidRequest() {
  return apiError(400, "invalid-request", "Request input is invalid");
}

function methodNotAllowed(method: string) {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: method });
}
