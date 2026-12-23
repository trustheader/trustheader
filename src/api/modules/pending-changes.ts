import type { PendingChangeService } from "../../features/pending-changes";
import { authenticateAccessRequest } from "../../security/access";
import { identityKeyFromAccessPayload } from "../../security/roles";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import { readJsonBody } from "../request-body";

const collectionPath = "/api/v1/pending-changes";
const actionPattern = /^\/api\/v1\/pending-changes\/([^/]+)\/(approve|decline)$/u;
const allowedQueryKeys = new Set(["policyDomain"]);
/** One domain name: under 1.7 KB with every character sent as a JSON escape. */
const BODY_LIMIT_BYTES = 2 * 1024;

export const routes = [
  { method: "GET", path: "/api/v1/pending-changes", access: "authenticated", handler: handle },
  { method: "POST", path: "/api/v1/pending-changes/detect", access: "operator", handler: handle },
  {
    method: "POST",
    path: "/api/v1/pending-changes/:changeId/approve",
    access: "operator",
    handler: handle,
  },
  {
    method: "POST",
    path: "/api/v1/pending-changes/:changeId/decline",
    access: "operator",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  const action = actionPattern.exec(url.pathname);
  const isDetect = url.pathname === `${collectionPath}/detect`;
  if (url.pathname !== collectionPath && action === null && !isDetect) return null;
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
  const actor = identityKeyFromAccessPayload(identity);
  if (actor === null) return apiError(403, "access-denied", "Access denied");
  const service = (
    context as ApiHandlerDependencies & { readonly pendingChanges?: PendingChangeService }
  ).pendingChanges;
  if (service === undefined)
    return apiError(500, "configuration-error", "Internal configuration error");
  try {
    if (url.pathname === collectionPath) {
      if (request.method !== "GET") {
        return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
      }
      if (hasRequestBody(request) || unknownQuery(url)) return apiInvalidRequest("Invalid request");
      const policyDomain = optionalDomain(url.searchParams.getAll("policyDomain"));
      if (policyDomain === undefined) return apiInvalidRequest("Invalid request");
      return apiSuccess({ changes: await service.list(context.tenantId, policyDomain) });
    }
    if (request.method !== "POST") {
      return apiError(405, "method-not-allowed", "Method not allowed", { allow: "POST" });
    }
    if (unknownQuery(url)) return apiInvalidRequest("Invalid request");
    if (isDetect) {
      if (!jsonContentType(request.headers.get("content-type")))
        return apiInvalidRequest("Invalid request");
      const input = await domainBody(request);
      if (input instanceof Response) return input;
      if (input === null) return apiInvalidRequest("Invalid request");
      return apiSuccess(
        { changes: await service.detect(context.tenantId, input.policyDomain, actor) },
        201,
      );
    }
    if (hasRequestBody(request)) return apiInvalidRequest("Invalid request");
    const changeId = decodeChangeId(action?.[1]);
    if (changeId === null) return apiInvalidRequest("Invalid request");
    const change =
      action?.[2] === "approve"
        ? await service.approve(context.tenantId, changeId, actor)
        : await service.decline(context.tenantId, changeId, actor);
    return change === null
      ? apiError(404, "resource-not-found", "Pending change not found")
      : apiSuccess({ change });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function unknownQuery(url: URL): boolean {
  return [...url.searchParams.keys()].some((key) => !allowedQueryKeys.has(key));
}
function jsonContentType(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}
function optionalDomain(values: readonly string[]): string | null | undefined {
  if (values.length === 0) return null;
  if (values.length !== 1) return undefined;
  return domain(values[0] ?? "") ?? undefined;
}
function domain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  const labels = normalized.split(".");
  return normalized.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    ? normalized
    : null;
}
async function domainBody(
  request: Request,
): Promise<{ readonly policyDomain: string } | Response | null> {
  const item = await readJsonBody(request, BODY_LIMIT_BYTES);
  if (item === null || item instanceof Response) return item;
  const policyDomain =
    Object.keys(item).length === 1 && typeof item.policyDomain === "string"
      ? domain(item.policyDomain)
      : null;
  return policyDomain === null ? null : { policyDomain };
}
function decodeChangeId(value: string | undefined): string | null {
  try {
    const decoded = decodeURIComponent(value ?? "");
    return /^[0-9A-HJKMNP-TV-Z]{26}$/u.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}
