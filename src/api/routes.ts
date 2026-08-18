import {
  AccessConfigurationError,
  AccessTokenMissingError,
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';
import { apiError, apiSuccess } from './http';
import type { ApiReportRepository, ReportListQuery } from './repository';

export const API_V1_ROUTES = [
  { method: 'GET', path: '/api/v1/reports' },
  { method: 'GET', path: '/api/v1/reports/:reportId' },
] as const;

export interface ApiHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reports: ApiReportRepository;
}

const reportsPath = '/api/v1/reports';
const reportDetailPrefix = `${reportsPath}/`;
const allowedListQueryKeys = new Set(['policyDomain', 'limit']);
const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export async function routeApiV1Request(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (pathname === reportsPath) {
    return handleListReports(request, dependencies);
  }
  if (pathname.startsWith(reportDetailPrefix)) {
    return handleGetReport(request, dependencies);
  }
  return apiError(404, 'route-not-found', 'API route not found');
}

export async function handleListReports(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  try {
    await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== 'GET') {
    return apiError(405, 'method-not-allowed', 'Method not allowed', {
      allow: 'GET',
    });
  }
  if (request.body !== null) {
    return invalidRequest();
  }

  const query = listQueryFromUrl(new URL(request.url));
  if (query === null) {
    return invalidRequest();
  }

  try {
    const reports = await dependencies.reports.listReports(
      requiredTenantId(dependencies.tenantId),
      query,
    );
    return apiSuccess({ reports });
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }
}

export async function handleGetReport(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  try {
    await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== 'GET') {
    return apiError(405, 'method-not-allowed', 'Method not allowed', {
      allow: 'GET',
    });
  }
  if (request.body !== null) {
    return invalidRequest();
  }

  const url = new URL(request.url);
  const reportId = reportIdFromPath(url.pathname);
  if (reportId === null || [...url.searchParams].length !== 0) {
    return invalidRequest();
  }

  try {
    const report = await dependencies.reports.findReport(
      requiredTenantId(dependencies.tenantId),
      reportId,
    );
    return report === null
      ? apiError(404, 'resource-not-found', 'Report not found')
      : apiSuccess({ report });
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }
}

function listQueryFromUrl(url: URL): ReportListQuery | null {
  for (const key of url.searchParams.keys()) {
    if (!allowedListQueryKeys.has(key)) return null;
  }

  const policyDomains = url.searchParams.getAll('policyDomain');
  const limits = url.searchParams.getAll('limit');
  if (policyDomains.length !== 1 || limits.length > 1) return null;

  const policyDomain = normalizedDomain(policyDomains[0]);
  const limit = limits.length === 0 ? 50 : pageLimit(limits[0]);
  return policyDomain === null || limit === null
    ? null
    : { policyDomain, limit };
}

function normalizedDomain(value: string | undefined): string | null {
  if (value === undefined) return null;
  const normalized = value.toLowerCase();
  if (normalized.length === 0 || normalized.length > 253) return null;
  const labels = normalized.split('.');
  return labels.every((label) => domainLabelPattern.test(label))
    ? normalized
    : null;
}

function pageLimit(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9][0-9]{0,2}$/u.test(value)) return null;
  const parsed = Number(value);
  return parsed <= 100 ? parsed : null;
}

function reportIdFromPath(pathname: string): number | null {
  const value = pathname.slice(reportDetailPrefix.length);
  if (!/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function requiredTenantId(value: string): string {
  const tenantId = value.trim();
  if (tenantId.length === 0) {
    throw new Error('API tenantId is not configured');
  }
  return tenantId;
}

function invalidRequest(): Response {
  return apiError(400, 'invalid-request', 'Request input is invalid');
}

export function apiAccessErrorResponse(error: unknown): Response {
  if (error instanceof AccessConfigurationError) {
    return apiError(500, 'configuration-error', 'Internal configuration error');
  }
  if (error instanceof AccessTokenMissingError) {
    return apiError(401, 'authentication-required', 'Access denied');
  }
  return apiError(403, 'access-denied', 'Access denied');
}
