import type { TlsPolicyEffectivenessRepository } from "../../features/tls/policy-effectiveness";
import { authenticateAccessRequest } from "../../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const TLS_POLICY_EFFECTIVENESS_PATH = "/api/v1/tls-policy-effectiveness";

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/tls-policy-effectiveness" },
];

interface TlsPolicyHandlerDependencies extends ApiHandlerDependencies {
  readonly tlsPolicyEffectiveness?: TlsPolicyEffectivenessRepository;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== TLS_POLICY_EFFECTIVENESS_PATH) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
  }
  if (
    hasRequestBody(request) ||
    [...url.searchParams.keys()].some((key) => key !== "policyDomain")
  ) {
    return invalidRequest();
  }
  const values = url.searchParams.getAll("policyDomain");
  if (values.length !== 1) return invalidRequest();
  const policyDomain = normalizedDomain(values[0]);
  if (policyDomain === null) return invalidRequest();
  const repository = (context as TlsPolicyHandlerDependencies).tlsPolicyEffectiveness;
  if (repository === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  const tenantId = context.tenantId.trim();
  if (tenantId === "") {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    return apiSuccess(await repository.get(tenantId, policyDomain));
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function normalizedDomain(value: string | undefined): string | null {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 253) return null;
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
  return normalized.split(".").every((part) => label.test(part)) ? normalized : null;
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}
