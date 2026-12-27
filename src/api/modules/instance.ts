import { authenticateAccessRequest } from "../../security/access";
import type { InstanceCapabilities } from "../../shared/instance-capabilities";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const INSTANCE_PATH = "/api/v1/instance";
export const routes = [
  { method: "GET", path: "/api/v1/instance", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

interface InstanceModuleDependencies extends ApiHandlerDependencies {
  readonly demoMode?: string;
  readonly capabilities?: Readonly<Partial<InstanceCapabilities>>;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== INSTANCE_PATH) return null;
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
  const dependencies = context as InstanceModuleDependencies;
  return apiSuccess({
    demoMode: isDemoModeEnabled(dependencies.demoMode),
    ...(dependencies.capabilities === undefined ? {} : { capabilities: dependencies.capabilities }),
  });
}

export function isDemoModeEnabled(value: string | undefined): boolean {
  return value?.trim() === "true";
}
