import {
  blockerCountBySource,
  loadSourceEntitiesPage,
  saveSourceEntityDecision,
  type SourceEntityDecision,
} from "../../features/sources/entities";
import type { SourceDatabase } from "../../features/sources/repository";
import { authenticateAccessRequest } from "../../security/access";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  apiMethodNotAllowed,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import { readJsonBody } from "../request-body";

export const SOURCE_ENTITIES_PATH = "/api/v1/source-entities";
export const routes = [
  { method: "GET", path: "/api/v1/source-entities", access: "authenticated", handler: handle },
  {
    method: "PATCH",
    path: "/api/v1/source-entities/:entityKey",
    access: "operator",
    handler: handle,
  },
  {
    method: "POST",
    path: "/api/v1/source-entities/decisions",
    access: "operator",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];

const BULK_PATH = `${SOURCE_ENTITIES_PATH}/decisions`;
const MAX_BULK_ENTITIES = 100;
const MAX_ENTITY_KEY_LENGTH = 300;
/** 100 keys of 300 characters take 180 KB when each character is sent as a JSON escape. */
const BULK_BODY_LIMIT_BYTES = 192 * 1024;
/** One decision word. */
const DECISION_BODY_LIMIT_BYTES = 1024;
const ENTITY_DECISIONS: readonly SourceEntityDecision[] = [
  "uncategorized",
  "authorized",
  "unauthorized",
  "forwarder",
  "suspicious",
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
    if (request.method !== "GET") return apiMethodNotAllowed("GET");
    if (hasRequestBody(request) || [...url.searchParams].length !== 0) return apiInvalidRequest();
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
  const bulk = url.pathname === BULK_PATH;
  const allowedMethod = bulk ? "POST" : "PATCH";
  if (request.method !== allowedMethod) return apiMethodNotAllowed(allowedMethod);
  if (
    [...url.searchParams].length !== 0 ||
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/json"
  ) {
    return apiInvalidRequest();
  }
  const decidedBy = identityValue(identity);
  if (bulk) return handleBulk(request, database, context.tenantId, decidedBy);
  const entityKey = entityKeyFromPath(url.pathname);
  const body = await readJsonBody(request, DECISION_BODY_LIMIT_BYTES);
  if (body instanceof Response) return body;
  const decision = decisionFromBody(body, ["decision"]);
  if (entityKey === null || decision === null || decidedBy === null) return apiInvalidRequest();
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

/** Each source is stored on its own, so one failure does not undo or hide the others. */
async function handleBulk(
  request: Request,
  database: SourceDatabase,
  tenantId: string,
  decidedBy: string | null,
): Promise<Response> {
  const body = await readJsonBody(request, BULK_BODY_LIMIT_BYTES);
  if (body instanceof Response) return body;
  const decision = decisionFromBody(body, ["decision", "entityKeys"]);
  const entityKeys = entityKeysFromBody(body);
  if (decision === null || entityKeys === null || decidedBy === null) return apiInvalidRequest();
  const decidedAt = new Date().toISOString();
  const applied = [];
  const rejected = [];
  for (const entityKey of entityKeys) {
    try {
      const saved = await saveSourceEntityDecision(database, {
        tenantId,
        entityKey,
        decision,
        decidedAt,
        decidedBy,
      });
      if (saved) applied.push({ entityKey, decision, operatorOverride: true });
      else rejected.push({ entityKey, reason: "Source not found." });
    } catch {
      rejected.push({ entityKey, reason: "Decision could not be stored." });
    }
  }
  return apiSuccess({ applied, rejected });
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
    return value === "" || value.length > MAX_ENTITY_KEY_LENGTH ? null : value;
  } catch {
    return null;
  }
}

function decisionFromBody(
  body: Record<string, unknown> | null,
  expectedKeys: readonly string[],
): SourceEntityDecision | null {
  if (
    body === null ||
    Object.keys(body).length !== expectedKeys.length ||
    !expectedKeys.every((key) => Object.hasOwn(body, key))
  ) {
    return null;
  }
  return ENTITY_DECISIONS.find((decision) => decision === body.decision) ?? null;
}

function entityKeysFromBody(body: Record<string, unknown> | null): readonly string[] | null {
  const keys = body?.entityKeys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_BULK_ENTITIES) return null;
  const valid = keys.filter(
    (key): key is string =>
      typeof key === "string" &&
      key !== "" &&
      key === key.trim() &&
      key.length <= MAX_ENTITY_KEY_LENGTH,
  );
  return valid.length === keys.length && new Set(valid).size === valid.length ? valid : null;
}

function identityValue(payload: Record<string, unknown>): string | null {
  for (const key of ["email", "common_name", "sub"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}
