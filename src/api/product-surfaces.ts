import { createCheckCatalogue } from '../assessment/catalogue';
import { assessmentRegistry } from '../assessment/index';
import type {
  ReportBrowserQuery,
  ReportsFeatureRepository,
} from '../features/reports/models';
import { buildAlignmentBreakdown } from '../features/reports/projections';
import type {
  AssessmentFeatureRepository,
  ComplianceTrendResponse,
  SelectorHealthResponse,
} from '../features/assessments/index';
import {
  projectAssessmentDetail,
  projectAssessmentHistory,
  projectComplianceTrend,
  projectSelectorHealth,
} from '../features/assessments/index';
import type {
  SourceDrilldownResult,
  SourceDatabase,
} from '../features/sources/repository';
import {
  loadSourceDrilldown,
  loadSourceInventory,
} from '../features/sources/repository';
import type { TlsRptAnalyticsRepository } from '../features/tls/analytics-model';
import {
  AccessConfigurationError,
  AccessTokenMissingError,
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';
import { apiError, apiSuccess } from './http';

export interface ProductSurfaceDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reportSurfaces?: ReportsFeatureRepository;
  readonly assessmentSurfaces?: AssessmentFeatureRepository;
  readonly sourceSurfaces?: SourceDatabase;
  readonly tlsSurfaces?: TlsRptAnalyticsRepository;
  readonly now?: () => Date;
}

const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const supportedRangeDays = new Set([7, 30, 90]);
const checkCatalogue = createCheckCatalogue(assessmentRegistry);

export async function handleReportSurface(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const rejected = await authenticate(request, dependencies);
  if (rejected !== null) return rejected;
  if (request.method !== 'GET') return methodNotAllowed();
  if (request.body !== null || dependencies.reportSurfaces === undefined) {
    return dependencies.reportSurfaces === undefined
      ? configurationError()
      : invalidRequest();
  }
  const query = reportSurfaceQuery(new URL(request.url));
  if (query === null) return invalidRequest();

  try {
    const sourceVolume = await dependencies.reportSurfaces.getSourceVolume(
      requiredTenantId(dependencies.tenantId),
      query.policyDomain,
      Math.min(query.limit, 25),
    );
    const alignmentRows =
      await dependencies.reportSurfaces.listAlignmentObservations(
        requiredTenantId(dependencies.tenantId),
        query.policyDomain,
        query.limit,
      );
    const reports = await dependencies.reportSurfaces.listReportBrowserItems(
      requiredTenantId(dependencies.tenantId),
      query,
    );
    const triageItems =
      await dependencies.reportSurfaces.listTriageBrowserItems(
        requiredTenantId(dependencies.tenantId),
        query.limit,
      );
    return apiSuccess({
      policyDomain: query.policyDomain,
      sourceVolume: {
        ...sourceVolume,
        rows: sourceVolume.rows.map((row) => ({
          ...row,
          sourceHref: `/sources/${encodeURIComponent(row.sourceIp)}`,
        })),
      },
      alignment: buildAlignmentBreakdown(alignmentRows),
      reports,
      triageItems,
    });
  } catch {
    return internalError();
  }
}

export async function handleSourceCollection(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const rejected = await authenticate(request, dependencies);
  if (rejected !== null) return rejected;
  if (request.method !== 'GET') return methodNotAllowed();
  if (request.body !== null || [...new URL(request.url).searchParams].length) {
    return invalidRequest();
  }
  if (dependencies.sourceSurfaces === undefined) return configurationError();
  try {
    const inventory = await loadSourceInventory(
      dependencies.sourceSurfaces,
      requiredTenantId(dependencies.tenantId),
    );
    return apiSuccess(inventory);
  } catch {
    return internalError();
  }
}

export async function handleSourceDetail(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const rejected = await authenticate(request, dependencies);
  if (rejected !== null) return rejected;
  if (request.method !== 'GET') return methodNotAllowed();
  const url = new URL(request.url);
  if (request.body !== null || [...url.searchParams].length) {
    return invalidRequest();
  }
  if (dependencies.sourceSurfaces === undefined) return configurationError();
  const sourceIp = sourceIpFromPath(url.pathname);
  if (sourceIp === null) return invalidRequest();
  try {
    const source: SourceDrilldownResult | null = await loadSourceDrilldown(
      dependencies.sourceSurfaces,
      requiredTenantId(dependencies.tenantId),
      sourceIp,
    );
    return source === null
      ? apiError(404, 'resource-not-found', 'Source not found')
      : apiSuccess({ source });
  } catch {
    return internalError();
  }
}

export async function handleAssessmentSurface(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const rejected = await authenticate(request, dependencies);
  if (rejected !== null) return rejected;
  if (request.method !== 'GET') return methodNotAllowed();
  if (request.body !== null || dependencies.assessmentSurfaces === undefined) {
    return dependencies.assessmentSurfaces === undefined
      ? configurationError()
      : invalidRequest();
  }
  const query = assessmentSurfaceQuery(new URL(request.url));
  if (query === null) return invalidRequest();
  try {
    const tenantId = requiredTenantId(dependencies.tenantId);
    const runs = await dependencies.assessmentSurfaces.listAssessmentRuns(
      tenantId,
      {
        policyDomain: query.policyDomain,
        limit: 100,
      },
    );
    const selectedRunId = query.runId ?? runs[0]?.id;
    const candidateRun =
      selectedRunId === undefined
        ? null
        : await dependencies.assessmentSurfaces.findAssessmentRun(
            tenantId,
            selectedRunId,
          );
    const run =
      candidateRun?.policyDomain === query.policyDomain ? candidateRun : null;
    const range = assessmentRange(
      query.policyDomain,
      query.rangeDays,
      (dependencies.now ?? (() => new Date()))(),
    );
    const selectorRows =
      await dependencies.assessmentSurfaces.listSelectorPassRateBuckets(
        tenantId,
        range,
      );
    const trendRows =
      await dependencies.assessmentSurfaces.listComplianceTrendRows(
        tenantId,
        range,
      );
    const selectorHealth: SelectorHealthResponse = projectSelectorHealth(
      query.policyDomain,
      selectorRows,
    );
    const complianceTrend: ComplianceTrendResponse = projectComplianceTrend(
      query.policyDomain,
      trendRows,
      { rangeDays: query.rangeDays, endDate: range.endDate },
    );
    return apiSuccess({
      history: projectAssessmentHistory(runs),
      detail:
        run === null ? null : projectAssessmentDetail(run, checkCatalogue),
      selectorHealth,
      complianceTrend,
    });
  } catch {
    return internalError();
  }
}

export async function handleTlsSurface(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const rejected = await authenticate(request, dependencies);
  if (rejected !== null) return rejected;
  if (request.method !== 'GET') return methodNotAllowed();
  if (request.body !== null || dependencies.tlsSurfaces === undefined) {
    return dependencies.tlsSurfaces === undefined
      ? configurationError()
      : invalidRequest();
  }
  const query = rangeSurfaceQuery(new URL(request.url));
  if (query === null) return invalidRequest();
  const now = (dependencies.now ?? (() => new Date()))();
  const receivedSince = new Date(
    now.getTime() - query.rangeDays * 86_400_000,
  ).toISOString();
  try {
    const analytics = await dependencies.tlsSurfaces.getDomainAnalytics(
      requiredTenantId(dependencies.tenantId),
      { policyDomain: query.policyDomain, receivedSince },
    );
    return apiSuccess({ analytics, rangeDays: query.rangeDays });
  } catch {
    return internalError();
  }
}

async function authenticate(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response | null> {
  try {
    await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
    return null;
  } catch (error) {
    if (error instanceof AccessConfigurationError) return configurationError();
    if (error instanceof AccessTokenMissingError) {
      return apiError(
        401,
        'authentication-required',
        'Authentication is required',
      );
    }
    return apiError(403, 'access-denied', 'Access denied');
  }
}

function reportSurfaceQuery(url: URL): ReportBrowserQuery | null {
  for (const key of url.searchParams.keys()) {
    if (
      key !== 'policyDomain' &&
      key !== 'limit' &&
      key !== 'reporter' &&
      key !== 'reportType' &&
      key !== 'periodStart' &&
      key !== 'periodEnd'
    ) {
      return null;
    }
  }
  const policyDomains = url.searchParams.getAll('policyDomain');
  const limits = url.searchParams.getAll('limit');
  const reporters = url.searchParams.getAll('reporter');
  const reportTypes = url.searchParams.getAll('reportType');
  const periodStarts = url.searchParams.getAll('periodStart');
  const periodEnds = url.searchParams.getAll('periodEnd');
  if (
    policyDomains.length !== 1 ||
    limits.length > 1 ||
    reporters.length > 1 ||
    reportTypes.length > 1 ||
    periodStarts.length > 1 ||
    periodEnds.length > 1
  ) {
    return null;
  }
  const policyDomain = normalizedDomain(policyDomains[0] ?? '');
  const limit = limits.length === 0 ? 100 : normalizedLimit(limits[0] ?? '');
  const reporter = optionalBoundedText(reporters[0], 200);
  const reportType = reportTypes[0];
  const periodStart = optionalEpoch(periodStarts[0]);
  const periodEnd = optionalEpoch(periodEnds[0]);
  if (
    policyDomain === null ||
    limit === null ||
    reporter === false ||
    (reportType !== undefined && !isReportType(reportType)) ||
    periodStart === false ||
    periodEnd === false ||
    (typeof periodStart === 'number' &&
      typeof periodEnd === 'number' &&
      periodStart > periodEnd)
  ) {
    return null;
  }
  return {
    policyDomain,
    limit,
    ...(typeof reporter === 'string' ? { reporter } : {}),
    ...(reportType === undefined ? {} : { reportType }),
    ...(typeof periodStart === 'number' ? { periodStart } : {}),
    ...(typeof periodEnd === 'number' ? { periodEnd } : {}),
  };
}

function optionalBoundedText(
  value: string | undefined,
  maxLength: number,
): string | undefined | false {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maxLength
    ? normalized
    : false;
}

function optionalEpoch(value: string | undefined): number | undefined | false {
  if (value === undefined) return undefined;
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : false;
}

function isReportType(
  value: string,
): value is NonNullable<ReportBrowserQuery['reportType']> {
  return (
    value === 'dmarc-aggregate' ||
    value === 'dmarc-failure' ||
    value === 'tlsrpt' ||
    value === 'unknown'
  );
}

function assessmentSurfaceQuery(url: URL): {
  readonly policyDomain: string;
  readonly rangeDays: 7 | 30 | 90;
  readonly runId?: number;
} | null {
  for (const key of url.searchParams.keys()) {
    if (key !== 'policyDomain' && key !== 'rangeDays' && key !== 'runId') {
      return null;
    }
  }
  const policyDomains = url.searchParams.getAll('policyDomain');
  const ranges = url.searchParams.getAll('rangeDays');
  const runIds = url.searchParams.getAll('runId');
  if (policyDomains.length !== 1 || ranges.length > 1 || runIds.length > 1) {
    return null;
  }
  const policyDomain = normalizedDomain(policyDomains[0] ?? '');
  const rangeValue = ranges[0] ?? '30';
  const rangeDays = Number(rangeValue);
  const runId = runIds.length === 0 ? null : normalizedId(runIds[0] ?? '');
  if (
    policyDomain === null ||
    !supportedRangeDays.has(rangeDays) ||
    (runIds.length === 1 && runId === null)
  ) {
    return null;
  }
  return {
    policyDomain,
    rangeDays: rangeDays as 7 | 30 | 90,
    ...(runId === null ? {} : { runId }),
  };
}

function rangeSurfaceQuery(url: URL): {
  readonly policyDomain: string;
  readonly rangeDays: 7 | 30 | 90;
} | null {
  for (const key of url.searchParams.keys()) {
    if (key !== 'policyDomain' && key !== 'rangeDays') return null;
  }
  const policyDomains = url.searchParams.getAll('policyDomain');
  const ranges = url.searchParams.getAll('rangeDays');
  if (policyDomains.length !== 1 || ranges.length > 1) return null;
  const policyDomain = normalizedDomain(policyDomains[0] ?? '');
  const rangeDays = Number(ranges[0] ?? '30');
  return policyDomain !== null && supportedRangeDays.has(rangeDays)
    ? { policyDomain, rangeDays: rangeDays as 7 | 30 | 90 }
    : null;
}

function assessmentRange(
  policyDomain: string,
  rangeDays: 7 | 30 | 90,
  now: Date,
) {
  const endDate = now.toISOString().slice(0, 10);
  const endEpoch = Math.floor(Date.parse(`${endDate}T23:59:59.999Z`) / 1_000);
  return {
    policyDomain,
    startEpoch: endEpoch - (rangeDays - 1) * 86_400,
    endEpoch,
    endDate,
  };
}

function sourceIpFromPath(pathname: string): string | null {
  const encoded = pathname.slice('/api/v1/sources/'.length);
  if (encoded === '' || encoded.includes('/')) return null;
  try {
    const decoded = decodeURIComponent(encoded).trim();
    return decoded === '' || decoded.length > 45 ? null : decoded;
  } catch {
    return null;
  }
}

function normalizedDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, '');
  return normalized.length > 0 &&
    normalized.length <= 253 &&
    normalized.split('.').every((label) => domainLabelPattern.test(label))
    ? normalized
    : null;
}

function normalizedLimit(value: string): number | null {
  if (!/^[1-9][0-9]{0,2}$/u.test(value)) return null;
  const parsed = Number(value);
  return parsed <= 100 ? parsed : null;
}

function normalizedId(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function requiredTenantId(value: string): string {
  const normalized = value.trim();
  if (normalized === '') throw new Error('tenantId is required');
  return normalized;
}

function methodNotAllowed(): Response {
  return apiError(405, 'method-not-allowed', 'Method not allowed', {
    allow: 'GET',
  });
}

function invalidRequest(): Response {
  return apiError(400, 'invalid-request', 'Request input is invalid');
}

function configurationError(): Response {
  return apiError(500, 'configuration-error', 'Internal configuration error');
}

function internalError(): Response {
  return apiError(500, 'internal-error', 'Internal server error');
}
