import { walkDmarcTree } from "../../assessment/checks/dmarc/discovery";
import { coverageFromTreeWalk, mergeSubdomainObservations } from "../../features/subdomains/model";
import { authenticateAccessRequest } from "../../security/access";
import { parseDomain } from "../../shared/domain";
import { mapBounded } from "../../shared/map-bounded";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

const SUBDOMAINS_PATH = "/api/v1/subdomains";
const allowedQueryKeys = new Set(["policyDomain"]);

export const routes = [
  { method: "GET", path: "/api/v1/subdomains", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SUBDOMAINS_PATH) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET",
    });
  }
  if (
    hasRequestBody(request) ||
    [...url.searchParams.keys()].some((key) => !allowedQueryKeys.has(key))
  ) {
    return apiInvalidRequest("Invalid request");
  }
  const values = url.searchParams.getAll("policyDomain");
  const policyDomain = values.length === 1 ? parseDomain(values[0], { minLabels: 2 }) : null;
  if (policyDomain === null) return apiInvalidRequest("Invalid request");
  if (
    context.subdomains === undefined ||
    context.subdomainResolver === undefined ||
    context.domains === undefined
  ) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  const { domains, subdomains: repository, subdomainResolver: resolver } = context;

  try {
    const observationPage = await repository.listObserved(context.tenantId, policyDomain);
    const entries = mergeSubdomainObservations(
      policyDomain,
      observationPage.observations,
      new Map(),
    );
    // Two workers keep the tenant lookups and DNS walks within the Worker connection limit.
    const inventory = await mapBounded(entries, 2, async (entry) => {
      // Deactivated domains are still enrolled and have a records page.
      const monitored = (await domains.find(context.tenantId, entry.subdomain)) !== null;
      const coverage = coverageFromTreeWalk(await walkDmarcTree(entry.subdomain, resolver));
      return { ...entry, monitored, coverage };
    });
    return apiSuccess({
      policyDomain,
      inventory,
      inventoryTruncated: observationPage.truncated,
      certificateTransparencyCoverage: "persisted-observations-only",
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}
