import { authenticateAccessRequest } from "../../security/access";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { UsageRepository } from "../../features/usage";

const USAGE_PATH = "/api/v1/usage";

export interface UsageHandlerDependencies {
  readonly usage?: UsageRepository;
}

export const routes = [
  { method: "GET", path: "/api/v1/usage", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  _context: ApiHandlerDependencies,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== USAGE_PATH) return null;
  const context = _context as ApiHandlerDependencies & UsageHandlerDependencies;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
  }
  if (hasRequestBody(request) || new URL(request.url).search !== "") {
    return apiError(400, "invalid-request", "Invalid request");
  }
  if (context.usage === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    return apiSuccess(await context.usage.load(context.tenantId, new Date()));
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}
