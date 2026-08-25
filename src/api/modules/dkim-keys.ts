import { authenticateAccessRequest } from "../../security/access";
import type { DkimKeyObservationStore } from "../../storage/dkim-selectors";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const DKIM_KEYS_PATH = "/api/v1/dkim-keys";

export const routes: readonly ApiRouteDescriptor[] = [{ method: "GET", path: "/api/v1/dkim-keys" }];

interface DkimKeyHandlerDependencies extends ApiHandlerDependencies {
  readonly dkimKeys?: DkimKeyObservationStore;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== DKIM_KEYS_PATH) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== "GET") return methodNotAllowed();
  if (
    hasRequestBody(request) ||
    [...url.searchParams.keys()].some((key) => key !== "policyDomain")
  ) {
    return invalidRequest();
  }
  const policyDomains = url.searchParams.getAll("policyDomain");
  if (policyDomains.length !== 1) return invalidRequest();
  const policyDomain = normalizedDomain(policyDomains[0]);
  if (policyDomain === null) return invalidRequest();

  const dkimKeys = dkimKeyStore(context);
  if (dkimKeys === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    return apiSuccess({
      keys: await dkimKeys.list(requiredTenantId(context.tenantId), policyDomain),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function dkimKeyStore(context: ApiHandlerDependencies): DkimKeyObservationStore | undefined {
  const candidate = context as DkimKeyHandlerDependencies;
  return candidate.dkimKeys;
}

function normalizedDomain(value: string | undefined): string | null {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 253) return null;
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
  return normalized.split(".").every((part) => label.test(part)) ? normalized : null;
}

function requiredTenantId(tenantId: string): string {
  const normalized = tenantId.trim();
  if (normalized === "") throw new Error("API tenantId is not configured");
  return normalized;
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
}
