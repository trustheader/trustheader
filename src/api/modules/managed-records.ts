import {
  ManagedRecordNotFoundError,
  type ManagedRecordService,
  ManagedRecordValidationError,
} from "../../dns/managed-records";
import { authenticateAccessRequest } from "../../security/access";
import { identityKeyFromAccessPayload } from "../../security/roles";
import { parseDomain } from "../../shared/domain";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  apiMethodNotAllowed,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import { readJsonBody } from "../request-body";

const collectionPath = "/api/v1/managed-records";
const restorePattern = /^\/api\/v1\/managed-records\/([^/]+)\/restore$/u;
const allowedQueryKeys = new Set(["policyDomain"]);
/**
 * The expected values are one DNS answer, at most 64 KB. This holds it with every character escaped
 * by a backslash.
 */
const RESTORE_BODY_LIMIT_BYTES = 128 * 1024;

export const routes = [
  { method: "GET", path: "/api/v1/managed-records", access: "authenticated", handler: handle },
  {
    method: "POST",
    path: "/api/v1/managed-records/:recordKey/restore",
    access: "operator",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];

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
    return apiInvalidRequest("Invalid request");
  }
  const domain = parseDomain(url.searchParams.get("policyDomain"), { minLabels: 2 });
  if (domain === null) return apiInvalidRequest("Invalid request");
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
      if (request.method !== "GET") return apiMethodNotAllowed("GET");
      if (hasRequestBody(request)) return apiInvalidRequest("Invalid request");
      return apiSuccess({
        policyDomain: domain,
        records: await managedRecords.list(context.tenantId, domain),
      });
    }
    if (request.method !== "POST") return apiMethodNotAllowed("POST");
    if (!jsonContentType(request.headers.get("content-type")))
      return apiInvalidRequest("Invalid request");
    const input = await restoreInput(request);
    if (input instanceof Response) return input;
    const encodedKey = restoreMatch?.[1];
    if (input === null || encodedKey === undefined) return apiInvalidRequest("Invalid request");
    let recordKey: string;
    try {
      recordKey = decodeURIComponent(encodedKey);
    } catch {
      return apiInvalidRequest("Invalid request");
    }
    if (recordKey === "") return apiInvalidRequest("Invalid request");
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
    if (error instanceof ManagedRecordValidationError) return apiInvalidRequest("Invalid request");
    return apiError(500, "internal-error", "Internal server error");
  }
}

function jsonContentType(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

async function restoreInput(request: Request): Promise<
  | {
      readonly expectedCurrentValues: readonly string[];
      readonly operationId: string;
    }
  | Response
  | null
> {
  const object = await readJsonBody(request, RESTORE_BODY_LIMIT_BYTES);
  if (object === null || object instanceof Response) return object;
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
