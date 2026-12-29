import { normalizeDkimSelector } from "../../domains/snapshot";
import { authenticateAccessRequest } from "../../security/access";
import { parseDomain } from "../../shared/domain";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  apiMethodNotAllowed,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import { hasJsonContentType, readJsonBody } from "../request-body";

export const DKIM_KEYS_PATH = "/api/v1/dkim-keys";

export const routes = [
  { method: "GET", path: "/api/v1/dkim-keys", access: "authenticated", handler: handle },
  { method: "POST", path: "/api/v1/dkim-keys", access: "operator", handler: handle },
  { method: "DELETE", path: "/api/v1/dkim-keys", access: "operator", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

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

  const { method } = request;
  if (method !== "GET" && method !== "POST" && method !== "DELETE") {
    return apiMethodNotAllowed("GET, POST, DELETE");
  }
  if (
    (method !== "POST" && hasRequestBody(request)) ||
    [...url.searchParams.keys()].some(
      (key) => key !== "policyDomain" && !(method === "DELETE" && key === "selector"),
    )
  ) {
    return apiInvalidRequest();
  }
  const policyDomains = url.searchParams.getAll("policyDomain");
  if (policyDomains.length !== 1) return apiInvalidRequest();
  const policyDomain = parseDomain(policyDomains[0]);
  if (policyDomain === null) return apiInvalidRequest();

  try {
    const tenantId = requiredTenantId(context.tenantId);
    const { dkimKeys, monitoredDkimSelectors } = context;
    if (method === "GET") {
      if (dkimKeys === undefined) return configurationError();
      const [keys, monitoredSelectors] = await Promise.all([
        dkimKeys.list(tenantId, policyDomain),
        monitoredDkimSelectors?.list(tenantId, policyDomain) ?? [],
      ]);
      return apiSuccess({ keys, monitoredSelectors });
    }

    let value: unknown;
    if (method === "POST") {
      if (!hasJsonContentType(request)) return apiInvalidRequest();
      // A full DNS name, even when every character is JSON-escaped, fits here.
      const body = await readJsonBody(request, 2048);
      if (body instanceof Response) return body;
      if (body === null || Object.keys(body).some((key) => key !== "selector")) {
        return apiInvalidRequest();
      }
      value = body.selector;
    } else {
      const selectors = url.searchParams.getAll("selector");
      if (selectors.length !== 1) return apiInvalidRequest();
      value = selectors[0];
    }
    const selector = normalizeDkimSelector(value, policyDomain);
    if (selector === null) return apiInvalidRequest("Enter a valid DKIM selector");
    if (monitoredDkimSelectors === undefined || context.domains === undefined) {
      return configurationError();
    }
    const domain = await context.domains.find(tenantId, policyDomain);
    if (domain?.tenant_id !== tenantId) {
      return apiError(404, "resource-not-found", "Monitored domain not found");
    }
    if (method === "POST") {
      const result = await monitoredDkimSelectors.add(
        tenantId,
        policyDomain,
        selector,
        (context.now?.() ?? new Date()).toISOString(),
      );
      if (result === "report-observed") {
        return apiError(409, "invalid-request", "This selector is already recorded from a report");
      }
      if (result === "unavailable") {
        return apiError(
          409,
          "invalid-request",
          "Remove a monitored selector before adding another",
        );
      }
    } else {
      await monitoredDkimSelectors.remove(tenantId, policyDomain, selector);
    }
    return apiSuccess({ selector });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function configurationError(): Response {
  return apiError(500, "configuration-error", "Internal configuration error");
}

function requiredTenantId(tenantId: string): string {
  const normalized = tenantId.trim();
  if (normalized === "") throw new Error("API tenantId is not configured");
  return normalized;
}
