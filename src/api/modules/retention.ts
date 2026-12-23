import { authenticateAccessRequest } from "../../security/access";
import type { RawArchiveRetentionReader } from "../../storage/raw-archive-retention";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const RETENTION_PATH = "/api/v1/retention";

export const routes = [
  { method: "GET", path: "/api/v1/retention", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

interface RetentionHandlerDependencies extends ApiHandlerDependencies {
  readonly retention?: RawArchiveRetentionReader;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== RETENTION_PATH) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
  }
  if (hasRequestBody(request) || url.search !== "") {
    return apiError(400, "invalid-request", "Invalid request");
  }
  const retention = (context as RetentionHandlerDependencies).retention;
  if (retention === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    return apiSuccess(await retention.load(requiredTenantId(context.tenantId), new Date()));
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function requiredTenantId(value: string): string {
  const tenantId = value.trim();
  if (tenantId === "") throw new Error("API tenantId is not configured");
  return tenantId;
}
