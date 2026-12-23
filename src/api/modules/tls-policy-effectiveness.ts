import type { TlsPolicyEffectivenessRepository } from "../../features/tls/policy-effectiveness";
import { authenticateAccessRequest } from "../../security/access";
import { parseDomain } from "../../shared/domain";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const TLS_POLICY_EFFECTIVENESS_PATH = "/api/v1/tls-policy-effectiveness";

export const routes = [
  {
    method: "GET",
    path: "/api/v1/tls-policy-effectiveness",
    access: "authenticated",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];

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
    return apiInvalidRequest();
  }
  const values = url.searchParams.getAll("policyDomain");
  if (values.length !== 1) return apiInvalidRequest();
  const policyDomain = parseDomain(values[0]);
  if (policyDomain === null) return apiInvalidRequest();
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
