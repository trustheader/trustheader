import {
  ManagedRecordNotFoundError,
  type ManagedRecordService,
  ManagedRecordValidationError,
} from "../../dns/managed-records";
import { authenticateAccessRequest } from "../../security/access";
import { identityKeyFromAccessPayload } from "../../security/roles";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

const collectionPath = "/api/v1/managed-records";
const restorePattern = /^\/api\/v1\/managed-records\/([^/]+)\/restore$/u;
const allowedQueryKeys = new Set(["policyDomain"]);

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/managed-records" },
  { method: "POST", path: "/api/v1/managed-records/:recordKey/restore" },
];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  const restoreMatch = restorePattern.exec(url.pathname);
  if (url.pathname !== collectionPath && restoreMatch === null) return null;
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
  if (
    [...url.searchParams.keys()].some((key) => !allowedQueryKeys.has(key)) ||
    url.searchParams.getAll("policyDomain").length !== 1
  ) {
    return invalidRequest();
  }
  const domain = normalizeDomain(url.searchParams.get("policyDomain") ?? "");
  if (domain === null) return invalidRequest();
  const managedRecords = (
    context as ApiHandlerDependencies & {
      readonly managedRecords?: ManagedRecordService;
    }
  ).managedRecords;
  if (managedRecords === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    if (url.pathname === collectionPath) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      if (hasRequestBody(request)) return invalidRequest();
      return apiSuccess({
        policyDomain: domain,
        records: await managedRecords.list(context.tenantId, domain),
      });
    }
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (!jsonContentType(request.headers.get("content-type"))) return invalidRequest();
    const input = await restoreInput(request);
    const encodedKey = restoreMatch?.[1];
    if (input === null || encodedKey === undefined) return invalidRequest();
    let recordKey: string;
    try {
      recordKey = decodeURIComponent(encodedKey);
    } catch {
      return invalidRequest();
    }
    if (recordKey === "") return invalidRequest();
    return apiSuccess(
      await managedRecords.restore({
        tenantId: context.tenantId,
        domain,
        recordKey,
        expectedCurrentValues: input.expectedCurrentValues,
        actor,
        at: new Date().toISOString(),
        operationId: input.operationId,
      }),
    );
  } catch (error) {
    if (error instanceof ManagedRecordNotFoundError) {
      return apiError(404, "resource-not-found", "Managed record not found");
    }
    if (error instanceof ManagedRecordValidationError) return invalidRequest();
    return apiError(500, "internal-error", "Internal server error");
  }
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Invalid request");
}

function methodNotAllowed(allow: string): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow });
}

function normalizeDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  const labels = normalized.split(".");
  return normalized.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    ? normalized
    : null;
}

function jsonContentType(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

async function restoreInput(request: Request): Promise<{
  readonly expectedCurrentValues: readonly string[];
  readonly operationId: string;
} | null> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  if (
    Object.keys(object).some(
      (key) => !["confirm", "expectedCurrentValues", "operationId"].includes(key),
    ) ||
    object.confirm !== true ||
    !Array.isArray(object.expectedCurrentValues) ||
    !object.expectedCurrentValues.every((item) => typeof item === "string") ||
    typeof object.operationId !== "string" ||
    !validOperationId(object.operationId)
  ) {
    return null;
  }
  return { expectedCurrentValues: object.expectedCurrentValues, operationId: object.operationId };
}

function validOperationId(value: string): boolean {
  return (
    /^[0-9A-HJKMNP-TV-Z]{26}$/u.test(value) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  );
}
