import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';
import { apiError, apiSuccess, apiAccessErrorResponse } from './http';
import { handleDataExport, type ExportRepository } from './export';
import {
  handleAssessmentSurface,
  handleReportSurface,
  handleSourceCollection,
  handleSourceDetail,
  handleSourceObservations,
  handleTlsSurface,
  type ProductSurfaceDependencies,
} from './product-surfaces';
import {
  handleDomainsRequest,
  isDomainsPath,
  type DomainHandlerDependencies,
} from './domains';
import type { EnqueueResult } from '../shared/types';
import type {
  ApiAssessmentRepository,
  ApiReportRepository,
  AssessmentListQuery,
  ReportListQuery,
} from './repository';
import {
  handleReportArchiveRequest,
  handleReportImportRequest,
  REPORT_IMPORT_PATH,
  REPORT_REPROCESS_PATH,
  type ReportImportDependencies,
} from './report-import';
import type { ArchiveBucket } from '../storage/archive';
import type { ReportsFeatureRepository } from '../features/reports/models';
import {
  handleAlertsRequest,
  isAlertsPath,
  type AlertApiStore,
} from './alerts';
import {
  handleSourceDecisionRequest,
  isSourceDecisionPath,
} from './source-decisions';
import {
  handleOverviewRequest,
  OVERVIEW_PATH,
  type OverviewHandlerDependencies,
} from './overview';
import { handleMtastsPreviewRequest, MTASTS_PREVIEW_PATH } from './mtasts';
import {
  handleFailureReportsRequest,
  isFailureReportsPath,
  type FailureReportHandlerDependencies,
} from './failure-reports';
import {
  DIAGNOSTICS_PATH,
  handleDiagnosticsRequest,
  type DiagnosticsHandlerDependencies,
} from './diagnostics';
import {
  handleRolloutRequest,
  ROLLOUT_PATH,
  type RolloutHandlerDependencies,
} from './rollout';
import {
  createArchivedReplayEnqueuer,
  handleReportAuthenticityRequest,
  REPORT_AUTHENTICITY_OVERRIDE_PATH_PATTERN,
  type ReportAuthenticityOverrideStore,
} from './report-authenticity';

export const API_V1_ROUTES = [
  { method: 'GET', path: '/api/v1/overview' },
  { method: 'GET', path: '/api/v1/reports' },
  { method: 'GET', path: '/api/v1/reports/:reportId' },
  { method: 'GET', path: '/api/v1/reports/:reportId/raw' },
  { method: 'GET', path: '/api/v1/reports/:reportId/evidence' },
  { method: 'PUT', path: '/api/v1/reports/:reportId/authenticity-override' },
  { method: 'DELETE', path: '/api/v1/reports/:reportId/authenticity-override' },
  { method: 'DELETE', path: '/api/v1/failure-reports' },
  { method: 'GET', path: '/api/v1/failure-reports/:reportId' },
  { method: 'DELETE', path: '/api/v1/failure-reports/:reportId' },
  { method: 'POST', path: '/api/v1/reports/import' },
  { method: 'POST', path: '/api/v1/reports/reprocess' },
  { method: 'POST', path: '/api/v1/assessments' },
  { method: 'GET', path: '/api/v1/assessments' },
  { method: 'GET', path: '/api/v1/assessments/:runId' },
  { method: 'GET', path: '/api/v1/export' },
  { method: 'GET', path: '/api/v1/report-surface' },
  { method: 'GET', path: '/api/v1/assessment-surface' },
  { method: 'GET', path: '/api/v1/sources' },
  { method: 'GET', path: '/api/v1/sources/onboarding' },
  { method: 'PATCH', path: '/api/v1/sources/:sourceIp/onboarding' },
  { method: 'GET', path: '/api/v1/sources/:sourceIp' },
  { method: 'PATCH', path: '/api/v1/sources/:sourceIp' },
  { method: 'POST', path: '/api/v1/sources/decisions' },
  { method: 'GET', path: '/api/v1/sources/:sourceIp/history' },
  { method: 'GET', path: '/api/v1/sources/:sourceIp/observations' },
  { method: 'GET', path: '/api/v1/tls' },
  { method: 'GET', path: '/api/v1/mta-sts/preview' },
  { method: 'GET', path: '/api/v1/domains' },
  { method: 'POST', path: '/api/v1/domains' },
  { method: 'GET', path: '/api/v1/domains/:domain' },
  { method: 'PATCH', path: '/api/v1/domains/:domain' },
  { method: 'DELETE', path: '/api/v1/domains/:domain' },
  { method: 'POST', path: '/api/v1/domains/:domain/verify' },
  { method: 'GET', path: '/api/v1/alerts/rules' },
  { method: 'PATCH', path: '/api/v1/alerts/rules/:ruleId' },
  { method: 'GET', path: '/api/v1/alerts/channels' },
  { method: 'POST', path: '/api/v1/alerts/channels' },
  { method: 'DELETE', path: '/api/v1/alerts/channels/:channelId' },
  { method: 'POST', path: '/api/v1/alerts/channels/:channelId/test' },
  { method: 'GET', path: '/api/v1/alerts/history' },
  { method: 'GET', path: '/api/v1/alerts/digests' },
  { method: 'GET', path: '/api/v1/rollout' },
  { method: 'GET', path: '/api/v1/diagnostics' },
] as const;

export interface ApiAssessmentCoordinator {
  enqueueSubject(kind: 'assessment', subject: string): Promise<EnqueueResult>;
}

export interface ApiHandlerDependencies
  extends
    Omit<ProductSurfaceDependencies, 'reportSurfaces'>,
    Omit<
      OverviewHandlerDependencies,
      'accessEnvironment' | 'accessVerification' | 'tenantId'
    >,
    Omit<
      DomainHandlerDependencies,
      'accessEnvironment' | 'accessVerification' | 'tenantId'
    >,
    Omit<
      FailureReportHandlerDependencies,
      'accessEnvironment' | 'accessVerification' | 'tenantId' | 'failureReports'
    >,
    Omit<
      DiagnosticsHandlerDependencies,
      'accessEnvironment' | 'accessVerification'
    >,
    Omit<
      RolloutHandlerDependencies,
      'accessEnvironment' | 'accessVerification' | 'tenantId'
    > {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reports: ApiReportRepository;
  readonly assessments?: ApiAssessmentRepository;
  readonly coordinator?: ApiAssessmentCoordinator;
  readonly exports?: ExportRepository;
  readonly reportImport?: Omit<
    ReportImportDependencies,
    'accessEnvironment' | 'accessVerification' | 'tenantId'
  >;
  readonly alerts?: AlertApiStore;
  readonly archive?: ArchiveBucket;
  readonly reportSurfaces?: ReportsFeatureRepository &
    ReportAuthenticityOverrideStore;
}

const reportsPath = '/api/v1/reports';
const reportDetailPrefix = `${reportsPath}/`;
const assessmentsPath = '/api/v1/assessments';
const assessmentDetailPrefix = `${assessmentsPath}/`;
const exportPath = '/api/v1/export';
const reportSurfacePath = '/api/v1/report-surface';
const assessmentSurfacePath = '/api/v1/assessment-surface';
const sourcesPath = '/api/v1/sources';
const sourceDetailPrefix = `${sourcesPath}/`;
const tlsPath = '/api/v1/tls';
const allowedListQueryKeys = new Set(['policyDomain', 'limit']);
const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export async function routeApiV1Request(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (isDomainsPath(pathname)) {
    return handleDomainsRequest(request, dependencies);
  }
  if (isAlertsPath(pathname)) {
    return handleAlertsRequest(request, dependencies);
  }
  if (pathname === OVERVIEW_PATH) {
    return handleOverviewRequest(request, dependencies);
  }
  if (pathname === MTASTS_PREVIEW_PATH) {
    return handleMtastsPreviewRequest(request, dependencies);
  }
  if (isFailureReportsPath(pathname)) {
    return handleFailureReportsRequest(request, dependencies);
  }
  if (pathname === DIAGNOSTICS_PATH) {
    return handleDiagnosticsRequest(request, dependencies);
  }
  if (pathname === ROLLOUT_PATH) {
    return handleRolloutRequest(request, dependencies);
  }
  if (pathname === REPORT_IMPORT_PATH || pathname === REPORT_REPROCESS_PATH) {
    if (dependencies.reportImport === undefined) {
      return apiError(
        500,
        'configuration-error',
        'Internal configuration error',
      );
    }
    return handleReportImportRequest(request, {
      accessEnvironment: dependencies.accessEnvironment,
      accessVerification: dependencies.accessVerification,
      tenantId: dependencies.tenantId,
      ...dependencies.reportImport,
    });
  }
  if (REPORT_AUTHENTICITY_OVERRIDE_PATH_PATTERN.test(pathname)) {
    const queue = dependencies.reportImport?.queue;
    if (
      dependencies.reportSurfaces === undefined ||
      dependencies.reportEvidence === undefined ||
      dependencies.archive === undefined ||
      queue === undefined
    ) {
      return apiError(
        500,
        'configuration-error',
        'Internal configuration error',
      );
    }
    return handleReportAuthenticityRequest(request, {
      accessEnvironment: dependencies.accessEnvironment,
      accessVerification: dependencies.accessVerification,
      tenantId: dependencies.tenantId,
      overrides: dependencies.reportSurfaces,
      evidence: dependencies.reportEvidence,
      enqueueReplay: createArchivedReplayEnqueuer({
        archive: dependencies.archive,
        queue,
      }),
    });
  }
  if (/^\/api\/v1\/reports\/[^/]+\/(?:raw|evidence)$/u.test(pathname)) {
    if (
      dependencies.archive === undefined ||
      dependencies.reportSurfaces === undefined ||
      dependencies.reportEvidence === undefined
    ) {
      return apiError(
        500,
        'configuration-error',
        'Internal configuration error',
      );
    }
    return handleReportArchiveRequest(request, {
      accessEnvironment: dependencies.accessEnvironment,
      accessVerification: dependencies.accessVerification,
      tenantId: dependencies.tenantId,
      reports: {
        ...dependencies.reportSurfaces,
        ...dependencies.reportEvidence,
      },
      archive: dependencies.archive,
    });
  }
  if (pathname === reportsPath) {
    return handleListReports(request, dependencies);
  }
  if (pathname === exportPath) {
    return handleDataExport(request, dependencies);
  }
  if (pathname === reportSurfacePath) {
    return handleReportSurface(request, dependencies);
  }
  if (pathname === assessmentSurfacePath) {
    return handleAssessmentSurface(request, dependencies);
  }
  if (isSourceDecisionPath(pathname, request.method)) {
    return handleSourceDecisionRequest(request, dependencies);
  }
  if (pathname === sourcesPath) {
    return handleSourceCollection(request, dependencies);
  }
  if (
    pathname.startsWith(sourceDetailPrefix) &&
    pathname.endsWith('/observations')
  ) {
    return handleSourceObservations(request, dependencies);
  }
  if (pathname.startsWith(sourceDetailPrefix)) {
    return handleSourceDetail(request, dependencies);
  }
  if (pathname === tlsPath) {
    return handleTlsSurface(request, dependencies);
  }
  if (pathname.startsWith(reportDetailPrefix)) {
    return handleGetReport(request, dependencies);
  }
  if (pathname === assessmentsPath) {
    return handleAssessmentCollection(request, dependencies);
  }
  if (pathname.startsWith(assessmentDetailPrefix)) {
    return handleGetAssessment(request, dependencies);
  }
  return apiError(404, 'route-not-found', 'API route not found');
}

export async function handleAssessmentCollection(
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

  if (request.method === 'GET') {
    if (dependencies.assessments === undefined) {
      return apiError(
        500,
        'configuration-error',
        'Internal configuration error',
      );
    }
    if (request.body !== null) return invalidRequest();
    const query = assessmentListQueryFromUrl(new URL(request.url));
    if (query === null) return invalidRequest();
    try {
      const assessments = await dependencies.assessments.listAssessmentRuns(
        requiredTenantId(dependencies.tenantId),
        query,
      );
      return apiSuccess({ assessments });
    } catch {
      return apiError(500, 'internal-error', 'Internal server error');
    }
  }

  if (request.method === 'POST') {
    if (dependencies.coordinator === undefined) {
      return apiError(
        500,
        'configuration-error',
        'Internal configuration error',
      );
    }
    const url = new URL(request.url);
    if ([...url.searchParams].length !== 0) return invalidRequest();
    if (!isJsonContentType(request.headers.get('content-type'))) {
      return invalidRequest();
    }
    const policyDomain = await policyDomainFromAssessmentBody(request);
    if (policyDomain === null) return invalidRequest();
    try {
      const result = await dependencies.coordinator.enqueueSubject(
        'assessment',
        policyDomain,
      );
      return apiSuccess({ policyDomain, status: result.state }, 202);
    } catch {
      return apiError(500, 'internal-error', 'Internal server error');
    }
  }

  return apiError(405, 'method-not-allowed', 'Method not allowed', {
    allow: 'GET, POST',
  });
}

export async function handleGetAssessment(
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
  if (dependencies.assessments === undefined) {
    return apiError(500, 'configuration-error', 'Internal configuration error');
  }
  if (request.body !== null) return invalidRequest();

  const url = new URL(request.url);
  const runId = assessmentRunIdFromPath(url.pathname);
  if (runId === null || [...url.searchParams].length !== 0) {
    return invalidRequest();
  }
  try {
    const assessment = await dependencies.assessments.findAssessmentRun(
      requiredTenantId(dependencies.tenantId),
      runId,
    );
    return assessment === null
      ? apiError(404, 'resource-not-found', 'Assessment run not found')
      : apiSuccess({ assessment });
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }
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

function assessmentListQueryFromUrl(url: URL): AssessmentListQuery | null {
  return listQueryFromUrl(url);
}

async function policyDomainFromAssessmentBody(
  request: Request,
): Promise<string | null> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return null;
  }
  if (!isRecord(value) || Object.keys(value).length !== 1) return null;
  return normalizedDomain(
    typeof value.policyDomain === 'string' ? value.policyDomain : undefined,
  );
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

function assessmentRunIdFromPath(pathname: string): number | null {
  const value = pathname.slice(assessmentDetailPrefix.length);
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

export { apiAccessErrorResponse } from './http';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonContentType(value: string | null): boolean {
  return value?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
}
