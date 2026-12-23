import { authenticateAccessRequest } from "../../security/access";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

const REPORTER_COVERAGE_PATH = "/api/v1/reporter-coverage";
const allowedQueryKeys = new Set(["policyDomain"]);

export const routes = [
  { method: "GET", path: "/api/v1/reporter-coverage", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== REPORTER_COVERAGE_PATH) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
  }
  if (hasRequestBody(request)) return apiInvalidRequest("Invalid request");
  if ([...url.searchParams.keys()].some((key) => !allowedQueryKeys.has(key))) {
    return apiInvalidRequest("Invalid request");
  }
  const policyDomains = url.searchParams.getAll("policyDomain");
  const policyDomain = policyDomains.length === 1 ? policyDomains[0]?.trim().toLowerCase() : null;
  if (policyDomain === undefined || policyDomain === null || policyDomain === "") {
    return apiInvalidRequest("Invalid request");
  }
  const listReporterCoverage = context.reports.listReporterCoverage;
  if (listReporterCoverage === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }

  try {
    const reporters = await listReporterCoverage(context.tenantId, policyDomain, new Date());
    return apiSuccess({
      policyDomain,
      reporters,
      receiptEvidence: reporters.length === 0 ? "no-receipts" : "available",
      expectedReporterCoverage: {
        state: "not-configured",
        detail:
          "No expected-reporter catalogue is configured, so this view cannot identify a specific reporter as never reported.",
      },
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}
