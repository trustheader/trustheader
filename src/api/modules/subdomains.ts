import { walkDmarcTree } from "../../assessment/checks/dmarc/discovery";
import {
  coverageFromTreeWalk,
  mergeSubdomainObservations,
  type PolicyCoverage,
} from "../../features/subdomains/model";
import { authenticateAccessRequest } from "../../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

const SUBDOMAINS_PATH = "/api/v1/subdomains";
const allowedQueryKeys = new Set(["policyDomain"]);

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/subdomains" },
];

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
    return invalidRequest();
  }
  const values = url.searchParams.getAll("policyDomain");
  const policyDomain = values.length === 1 ? normalizeDomain(values[0] ?? "") : null;
  if (policyDomain === null) return invalidRequest();
  if (context.subdomains === undefined || context.subdomainResolver === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  const repository = context.subdomains;
  const resolver = context.subdomainResolver;

  try {
    const observationPage = await repository.listObserved(context.tenantId, policyDomain);
    const observedNames = mergeSubdomainObservations(
      policyDomain,
      observationPage.observations,
      new Map(),
    ).map(({ subdomain }) => subdomain);
    const coverage = new Map<string, PolicyCoverage>();
    // Two workers stay below the six-connection ceiling while bounding total names at the repository.
    let next = 0;
    async function verifyCoverage(): Promise<void> {
      for (;;) {
        const subdomain = observedNames[next];
        next += 1;
        if (subdomain === undefined) return;
        coverage.set(subdomain, coverageFromTreeWalk(await walkDmarcTree(subdomain, resolver)));
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, observedNames.length) }, verifyCoverage));
    return apiSuccess({
      policyDomain,
      inventory: mergeSubdomainObservations(policyDomain, observationPage.observations, coverage),
      inventoryTruncated: observationPage.truncated,
      certificateTransparencyCoverage: "persisted-observations-only",
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Invalid request");
}

function normalizeDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  const labels = normalized.split(".");
  return normalized.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    ? normalized
    : null;
}
