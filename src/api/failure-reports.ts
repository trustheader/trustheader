import { normalizeMonitoredDomain } from "../domains/records";
import type { FailureReportsRepository } from "../features/reports/models";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import {
  accessAuthorizationFromPayload,
  resolveAccessAuthorization,
  roleResolutionEnvironment,
} from "../security/roles";
import { MAX_FAILURE_PURGE_TARGETS_PER_PAGE } from "../storage/failure-retention";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "./http";

export const FAILURE_REPORTS_PATH = "/api/v1/failure-reports";
const FAILURE_REPORT_DETAIL_PREFIX = `${FAILURE_REPORTS_PATH}/`;

type PurgeResult =
  | { readonly status: "purged"; readonly reportId: number }
  | { readonly status: "not-found"; readonly reportId: number };

export interface FailureReportHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly failureReports?: FailureReportsRepository;
  readonly purgeReport?: (tenantId: string, reportId: number) => Promise<PurgeResult>;
  readonly purgeDomain?: (
    tenantId: string,
    policyDomain: string,
    limit: number,
  ) => Promise<{
    readonly purgedReportIds: readonly number[];
    readonly hasMore: boolean;
  }>;
}

export function isFailureReportsPath(pathname: string): boolean {
  return pathname === FAILURE_REPORTS_PATH || pathname.startsWith(FAILURE_REPORT_DETAIL_PREFIX);
}

export async function handleFailureReportsRequest(
  request: Request,
  dependencies: FailureReportHandlerDependencies,
): Promise<Response> {
  let identity;
  try {
    identity = await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  const roleEnvironment = roleResolutionEnvironment(dependencies.accessEnvironment);
  if (roleEnvironment === null) return configurationError();
  try {
    const authorization =
      accessAuthorizationFromPayload(identity) ??
      (await resolveAccessAuthorization(identity, roleEnvironment));
    if (authorization.role !== "admin") {
      return apiError(403, "access-denied", "Access denied");
    }
  } catch {
    return internalError();
  }

  const url = new URL(request.url);
  const tenantId = dependencies.tenantId.trim();
  if (tenantId === "") return configurationError();

  if (url.pathname === FAILURE_REPORTS_PATH) {
    if (request.method !== "DELETE") return methodNotAllowed("DELETE");
    if (hasRequestBody(request)) return invalidRequest();
    if (dependencies.purgeDomain === undefined) return configurationError();
    const query = domainPurgeQuery(url);
    if (query === null) return invalidRequest();
    try {
      const purge = await dependencies.purgeDomain(tenantId, query.policyDomain, query.limit);
      return apiSuccess({ purge });
    } catch {
      return internalError();
    }
  }

  const reportId = reportIdFromPath(url.pathname);
  if (reportId === null || [...url.searchParams].length > 0) {
    return invalidRequest();
  }
  if (request.method !== "GET" && request.method !== "DELETE") {
    return methodNotAllowed("GET, DELETE");
  }
  if (hasRequestBody(request)) return invalidRequest();
  if (request.method === "GET") {
    if (dependencies.failureReports === undefined) return configurationError();
    try {
      const failureReport = await dependencies.failureReports.findFailureReport(tenantId, reportId);
      return failureReport === null
        ? apiError(404, "resource-not-found", "Failure report not found")
        : apiSuccess({ failureReport });
    } catch {
      return internalError();
    }
  }
  if (dependencies.purgeReport === undefined) return configurationError();
  try {
    const purge = await dependencies.purgeReport(tenantId, reportId);
    return purge.status === "not-found"
      ? apiError(404, "resource-not-found", "Failure report not found")
      : apiSuccess({ purge });
  } catch {
    return internalError();
  }
}

function domainPurgeQuery(
  url: URL,
): { readonly policyDomain: string; readonly limit: number } | null {
  if ([...url.searchParams.keys()].some((key) => key !== "policyDomain" && key !== "limit")) {
    return null;
  }
  const domains = url.searchParams.getAll("policyDomain");
  const limits = url.searchParams.getAll("limit");
  if (domains.length !== 1 || limits.length > 1) return null;
  const policyDomain = normalizeMonitoredDomain(domains[0] ?? "");
  const rawLimit = limits[0];
  if (rawLimit !== undefined && !/^[1-9][0-9]{0,2}$/u.test(rawLimit)) {
    return null;
  }
  const limit = rawLimit === undefined ? MAX_FAILURE_PURGE_TARGETS_PER_PAGE : Number(rawLimit);
  return policyDomain !== null &&
    Number.isSafeInteger(limit) &&
    limit >= 1 &&
    limit <= MAX_FAILURE_PURGE_TARGETS_PER_PAGE
    ? { policyDomain, limit }
    : null;
}

function reportIdFromPath(pathname: string): number | null {
  if (!pathname.startsWith(FAILURE_REPORT_DETAIL_PREFIX)) return null;
  const value = pathname.slice(FAILURE_REPORT_DETAIL_PREFIX.length);
  if (!/^\d+$/u.test(value)) return null;
  const reportId = Number(value);
  return Number.isSafeInteger(reportId) && reportId > 0 ? reportId : null;
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Invalid request");
}

function configurationError(): Response {
  return apiError(500, "configuration-error", "Internal configuration error");
}

function internalError(): Response {
  return apiError(500, "internal-error", "Internal server error");
}

function methodNotAllowed(allow: string): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow });
}
