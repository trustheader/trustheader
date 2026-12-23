import { authenticateAccessRequest } from "../../security/access";
import { parseDomain } from "../../shared/domain";
import type { DkimKeyObservationStore } from "../../storage/dkim-selectors";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  apiMethodNotAllowed,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const DKIM_KEYS_PATH = "/api/v1/dkim-keys";

export const routes = [
  { method: "GET", path: "/api/v1/dkim-keys", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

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

  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  if (
    hasRequestBody(request) ||
    [...url.searchParams.keys()].some((key) => key !== "policyDomain")
  ) {
    return apiInvalidRequest();
  }
  const policyDomains = url.searchParams.getAll("policyDomain");
  if (policyDomains.length !== 1) return apiInvalidRequest();
  const policyDomain = parseDomain(policyDomains[0]);
  if (policyDomain === null) return apiInvalidRequest();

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

function requiredTenantId(tenantId: string): string {
  const normalized = tenantId.trim();
  if (normalized === "") throw new Error("API tenantId is not configured");
  return normalized;
}
