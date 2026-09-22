import type { SourceDatabase } from "../../features/sources/repository";
import { buildSpfActivity } from "../../features/spf-activity/model";
import { loadSpfSourceObservations } from "../../features/spf-activity/repository";
import { authenticateAccessRequest } from "../../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const SPF_ACTIVITY_PATH = "/api/v1/spf-activity";
export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/spf-activity" },
];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SPF_ACTIVITY_PATH) return null;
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
    [...url.searchParams.keys()].some((key) => key !== "policyDomain" && key !== "rangeDays")
  ) {
    return invalidRequest();
  }
  const policyDomains = url.searchParams.getAll("policyDomain");
  const ranges = url.searchParams.getAll("rangeDays");
  const policyDomain = policyDomains.length === 1 ? normalizedDomain(policyDomains[0] ?? "") : null;
  const rangeDays = ranges.length <= 1 ? normalizedRange(ranges[0]) : null;
  if (policyDomain === null || rangeDays === null) return invalidRequest();
  const database = context.sourceSurfaces as SourceDatabase | undefined;
  const resolver = context.subdomainResolver;
  if (database === undefined || resolver === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    const periodEnd = Math.floor(Date.now() / 1_000);
    const observations = await loadSpfSourceObservations(database, {
      tenantId: context.tenantId,
      policyDomain,
      periodStart: periodEnd - rangeDays * 86_400,
      periodEnd,
    });
    return apiSuccess(await buildSpfActivity({ policyDomain, rangeDays, observations, resolver }));
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function normalizedRange(value: string | undefined): 7 | 30 | 90 | null {
  if (value === undefined || value === "30") return 30;
  if (value === "7") return 7;
  return value === "90" ? 90 : null;
}

function normalizedDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  const labels = normalized.split(".");
  return normalized.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    ? normalized
    : null;
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}
