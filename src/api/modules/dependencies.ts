import type { DependencyStateStore } from "../../dns/dependencies";
import { authenticateAccessRequest } from "../../security/access";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const DEPENDENCIES_PATH = "/api/v1/dependencies";

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/dependencies" },
];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== DEPENDENCIES_PATH) return null;
  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET")
    return apiError(405, "method-not-allowed", "Method not allowed", {
      Allow: "GET",
    });
  if (
    hasRequestBody(request) ||
    [...url.searchParams.keys()].some((key) => key !== "policyDomain")
  ) {
    return apiError(400, "invalid-request", "Request input is invalid");
  }
  const values = url.searchParams.getAll("policyDomain");
  const policyDomain = values.length === 1 ? normalizeDomain(values[0] ?? "") : null;
  if (policyDomain === null) return apiError(400, "invalid-request", "Request input is invalid");
  const states = dependencyStates(context);
  if (states === null) return apiError(500, "configuration-error", "Internal configuration error");
  try {
    return apiSuccess({
      policyDomain,
      dependencies: await states.list(context.tenantId, policyDomain),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function dependencyStates(context: ApiHandlerDependencies): DependencyStateStore | null {
  if (!("dependencyStates" in context)) return null;
  const candidate = context.dependencyStates;
  return typeof candidate === "object" &&
    candidate !== null &&
    "list" in candidate &&
    "replace" in candidate &&
    "listTransitionFailures" in candidate
    ? (candidate as DependencyStateStore)
    : null;
}

function normalizeDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (normalized.length === 0 || normalized.length > 253) return null;
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
  return normalized.split(".").every((part) => label.test(part)) ? normalized : null;
}
