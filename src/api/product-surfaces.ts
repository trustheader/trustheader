import type { JWTPayload } from "jose";

import { createCheckCatalogue } from "../assessment/catalogue";
import { assessmentRegistry } from "../assessment/index";
import type { DomainDnsSnapshotStore } from "../data/domain-snapshots";
import type { MonitoredDomainStore } from "../data/domains";
import { reportAddressFor } from "../domains/records";
import { tlsReportingStatusFromSnapshot } from "../domains/verification";
import type { IngestMode } from "../ingest/addressing";
import type {
  AssessmentFeatureRepository,
  ComplianceTrendResponse,
  SelectorHealthResponse,
} from "../features/assessments/index";
import {
  projectAssessmentDetail,
  projectAssessmentHistory,
  projectComplianceTrend,
  projectSelectorHealth,
  projectSelectorSnapshotEvidence,
} from "../features/assessments/index";
import type {
  FailureReportsRepository,
  ReportBrowserQuery,
  ReportEvidenceFilters,
  ReportEvidenceRepository,
  ReportsFeatureRepository,
} from "../features/reports/models";
import { buildAlignmentBreakdown } from "../features/reports/projections";
import type { SourceDatabase, SourceDrilldownResult } from "../features/sources/repository";
import {
  loadSourceDecision,
  loadSourceDecisionHistory,
  loadSourceDrilldown,
  loadSourceInventory,
  loadSourceObservationPage,
} from "../features/sources/repository";
import type { TlsRptAnalyticsRepository } from "../features/tls/analytics-model";
import {
  AccessConfigurationError,
  type AccessEnvironment,
  AccessTokenMissingError,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import { accessAuthorizationFromPayload } from "../security/roles";
import { parseDomain } from "../shared/domain";
import { parseIpv6 } from "../shared/ip";
import { FAILURE_REPORT_PRIVACY_NOTICE } from "../storage/failure-retention";
import { apiInternalError, apiInvalidRequest, apiMethodNotAllowed } from "./contract";
import { apiError, apiSuccess } from "./http";

export interface ProductSurfaceDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reportSurfaces?: ReportsFeatureRepository;
  readonly failureReports?: FailureReportsRepository;
  readonly reportEvidence?: ReportEvidenceRepository;
  readonly assessmentSurfaces?: AssessmentFeatureRepository;
  readonly sourceSurfaces?: SourceDatabase;
  readonly tlsSurfaces?: TlsRptAnalyticsRepository;
  readonly domains?: MonitoredDomainStore;
  readonly snapshots?: DomainDnsSnapshotStore;
  readonly reportingDomain?: string;
  readonly hostedBimiPublicBaseUrl?: string;
  readonly now?: () => Date;
}

const supportedRangeDays = new Set([7, 30, 90]);
const checkCatalogue = createCheckCatalogue(assessmentRegistry);

export async function handleReportSurface(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const auth = await authenticateIdentity(request, dependencies, true);
  if ("error" in auth) return auth.error;
  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  if (
    request.body !== null ||
    dependencies.reportSurfaces === undefined ||
    dependencies.reportSurfaces.getEvidenceAvailability === undefined ||
    dependencies.failureReports === undefined
  ) {
    return dependencies.reportSurfaces === undefined ||
      dependencies.reportSurfaces.getEvidenceAvailability === undefined ||
      dependencies.failureReports === undefined
      ? configurationError()
      : apiInvalidRequest();
  }
  const query = reportSurfaceQuery(new URL(request.url));
  if (query === null) return apiInvalidRequest();

  try {
    const tenantId = requiredTenantId(dependencies.tenantId);
    const evidenceFilters: ReportEvidenceFilters | undefined =
      query.reporter === undefined &&
      query.periodStart === undefined &&
      query.periodEnd === undefined
        ? undefined
        : {
            ...(query.reporter === undefined ? {} : { reporter: query.reporter }),
            ...(query.periodStart === undefined ? {} : { periodStart: query.periodStart }),
            ...(query.periodEnd === undefined ? {} : { periodEnd: query.periodEnd }),
          };
    const evidenceFilterArgs: readonly [ReportEvidenceFilters] | readonly [] =
      evidenceFilters === undefined ? [] : [evidenceFilters];
    const evidenceAvailability = await dependencies.reportSurfaces.getEvidenceAvailability(
      tenantId,
      query.policyDomain,
      ...evidenceFilterArgs,
    );
    const sourceVolume = await dependencies.reportSurfaces.getSourceVolume(
      tenantId,
      query.policyDomain,
      Math.min(query.limit, 25),
      ...evidenceFilterArgs,
    );
    const alignmentRows = await dependencies.reportSurfaces.listAlignmentObservations(
      tenantId,
      query.policyDomain,
      query.limit,
      ...evidenceFilterArgs,
    );
    const reports = await dependencies.reportSurfaces.listReportBrowserItems(tenantId, query);
    const triageItems = await dependencies.reportSurfaces.listTriageBrowserItems(
      tenantId,
      query.policyDomain,
      query.limit,
    );
    const canReadFailureReports = accessAuthorizationFromPayload(auth.identity)?.role === "admin";
    const failureReports = canReadFailureReports
      ? await dependencies.failureReports.listFailureReports(
          tenantId,
          query.policyDomain,
          query.limit,
        )
      : [];
    const failureReportCount = await dependencies.failureReports.countFailureReports(
      tenantId,
      query.policyDomain,
    );
    return apiSuccess({
      policyDomain: query.policyDomain,
      sourceVolume: {
        ...sourceVolume,
        evidenceAvailability,
        rows: sourceVolume.rows.map((row) => ({
          ...row,
          sourceHref: `/sources/${encodeURIComponent(row.sourceIp)}`,
        })),
      },
      alignment: { ...buildAlignmentBreakdown(alignmentRows), evidenceAvailability },
      reports,
      triageItems,
      triageCoverage: {
        complete: false,
        detail:
          "Rows received before domain-scoped triage recording are excluded; this is not total triage history.",
      },
      failureReports,
      failureReportsRestricted: !canReadFailureReports,
      failureReportCount,
      failureReportPrivacy: FAILURE_REPORT_PRIVACY_NOTICE,
    });
  } catch {
    return apiInternalError();
  }
}

export async function handleSourceCollection(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const rejected = await authenticate(request, dependencies);
  if (rejected !== null) return rejected;
  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  if (request.body !== null || [...new URL(request.url).searchParams].length) {
    return apiInvalidRequest();
  }
  if (dependencies.sourceSurfaces === undefined) return configurationError();
  try {
    const inventory = await loadSourceInventory(
      dependencies.sourceSurfaces,
      requiredTenantId(dependencies.tenantId),
    );
    return apiSuccess(inventory);
  } catch {
    return apiInternalError();
  }
}

export async function handleSourceDetail(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const rejected = await authenticate(request, dependencies);
  if (rejected !== null) return rejected;
  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  const url = new URL(request.url);
  if (request.body !== null || [...url.searchParams].length) {
    return apiInvalidRequest();
  }
  if (dependencies.sourceSurfaces === undefined) return configurationError();
  const sourceIp = sourceIpFromPath(url.pathname);
  if (sourceIp === null) return apiInvalidRequest();
  try {
    const source: SourceDrilldownResult | null = await loadSourceDrilldown(
      dependencies.sourceSurfaces,
      requiredTenantId(dependencies.tenantId),
      sourceIp,
    );
    if (source === null) {
      return apiError(404, "resource-not-found", "Source not found");
    }
    const decision = await loadSourceDecision(
      dependencies.sourceSurfaces,
      requiredTenantId(dependencies.tenantId),
      sourceIp,
    );
    const decisionHistory = await loadSourceDecisionHistory(
      dependencies.sourceSurfaces,
      requiredTenantId(dependencies.tenantId),
      sourceIp,
      100,
    );
    return apiSuccess({ source: { ...source, decision, decisionHistory } });
  } catch {
    return apiInternalError();
  }
}

export async function handleSourceObservations(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const rejected = await authenticate(request, dependencies);
  if (rejected !== null) return rejected;
  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  if (request.body !== null || dependencies.sourceSurfaces === undefined) {
    return dependencies.sourceSurfaces === undefined ? configurationError() : apiInvalidRequest();
  }
  const url = new URL(request.url);
  const sourceIp = sourceIpFromSuffixedPath(url.pathname, "/observations");
  const page = observationPageQuery(url);
  if (sourceIp === null || page === null) return apiInvalidRequest();
  try {
    const result = await loadSourceObservationPage(
      dependencies.sourceSurfaces,
      requiredTenantId(dependencies.tenantId),
      sourceIp,
      {
        limit: page.limit,
        ...(page.after === null ? {} : { after: page.after }),
      },
    );
    if (result === null) {
      return apiError(404, "resource-not-found", "Source not found");
    }
    if (page.after !== null && result.observations.length === 0) {
      return apiInvalidRequest();
    }
    return apiSuccess({
      observations: result.observations,
      nextCursor: result.next === null ? null : encodeObservationCursor(page.limit, result.next),
    });
  } catch {
    return apiInternalError();
  }
}

export async function handleAssessmentSurface(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const rejected = await authenticate(request, dependencies);
  if (rejected !== null) return rejected;
  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  if (request.body !== null || dependencies.assessmentSurfaces === undefined) {
    return dependencies.assessmentSurfaces === undefined
      ? configurationError()
      : apiInvalidRequest();
  }
  const query = assessmentSurfaceQuery(new URL(request.url));
  if (query === null) return apiInvalidRequest();
  try {
    const tenantId = requiredTenantId(dependencies.tenantId);
    const runs = await dependencies.assessmentSurfaces.listAssessmentRuns(tenantId, {
      policyDomain: query.policyDomain,
      limit: 100,
    });
    const selectedRunId = query.runId ?? runs[0]?.id;
    const candidateRun =
      selectedRunId === undefined
        ? null
        : await dependencies.assessmentSurfaces.findAssessmentRun(tenantId, selectedRunId);
    const run = candidateRun?.policyDomain === query.policyDomain ? candidateRun : null;
    const range = assessmentRange(
      query.policyDomain,
      query.rangeDays,
      (dependencies.now ?? (() => new Date()))(),
    );
    const selectorRows = await dependencies.assessmentSurfaces.listSelectorPassRateBuckets(
      tenantId,
      range,
    );
    const [selectorSnapshotHistory, selectorDiscoveryClaims] = await Promise.all([
      dependencies.assessmentSurfaces.listSelectorSnapshotHistory?.(tenantId, query.policyDomain) ??
        Promise.resolve([]),
      dependencies.assessmentSurfaces.listSelectorDiscoveryClaims?.(tenantId, query.policyDomain) ??
        Promise.resolve([]),
    ]);
    const selectorSnapshotEvidence = projectSelectorSnapshotEvidence(
      selectorSnapshotHistory,
      selectorDiscoveryClaims,
    );
    const trendRows = await dependencies.assessmentSurfaces.listComplianceTrendRows(
      tenantId,
      range,
    );
    const selectorHealth: SelectorHealthResponse = projectSelectorHealth(
      query.policyDomain,
      selectorRows,
      [],
      [],
      selectorSnapshotEvidence,
    );
    const complianceTrend: ComplianceTrendResponse = projectComplianceTrend(
      query.policyDomain,
      trendRows,
      { rangeDays: query.rangeDays, endDate: range.endDate },
    );
    return apiSuccess({
      history: projectAssessmentHistory(runs),
      detail: run === null ? null : projectAssessmentDetail(run, checkCatalogue),
      selectorHealth,
      complianceTrend,
    });
  } catch {
    return apiInternalError();
  }
}

export async function handleTlsSurface(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response> {
  const rejected = await authenticate(request, dependencies);
  if (rejected !== null) return rejected;
  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  if (request.body !== null || dependencies.tlsSurfaces === undefined) {
    return dependencies.tlsSurfaces === undefined ? configurationError() : apiInvalidRequest();
  }
  const query = rangeSurfaceQuery(new URL(request.url));
  if (query === null) return apiInvalidRequest();
  const now = (dependencies.now ?? (() => new Date()))();
  const receivedSince = new Date(now.getTime() - query.rangeDays * 86_400_000).toISOString();
  try {
    const tenantId = requiredTenantId(dependencies.tenantId);
    const analytics = await dependencies.tlsSurfaces.getDomainAnalytics(tenantId, {
      policyDomain: query.policyDomain,
      receivedSince,
    });
    const reportingDomain = dependencies.reportingDomain?.trim().toLowerCase();
    let tlsReporting;
    if (
      dependencies.domains !== undefined &&
      dependencies.snapshots !== undefined &&
      reportingDomain !== undefined &&
      reportingDomain !== ""
    ) {
      const domainRow = await dependencies.domains.find(tenantId, query.policyDomain);
      if (domainRow !== null && domainRow.tenant_id === tenantId) {
        const snapshot = await dependencies.snapshots.latest(tenantId, query.policyDomain);
        const reportAddress = reportAddressFor(
          domainRow.domain,
          domainRow.ingest_mode as IngestMode,
          domainRow.report_token,
          reportingDomain,
        );
        tlsReporting = tlsReportingStatusFromSnapshot(query.policyDomain, snapshot, {
          reportAddress,
          publicOrigin: dependencies.hostedBimiPublicBaseUrl ?? null,
        });
      }
    }
    return apiSuccess({
      analytics,
      rangeDays: query.rangeDays,
      ...(tlsReporting === undefined ? {} : { tlsReporting }),
    });
  } catch {
    return apiInternalError();
  }
}

async function authenticateIdentity(
  request: Request,
  dependencies: ProductSurfaceDependencies,
  resolveReadRole = false,
): Promise<{ readonly identity: JWTPayload } | { readonly error: Response }> {
  try {
    const identity = await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
      resolveReadRole,
    );
    return { identity };
  } catch (error) {
    if (error instanceof AccessConfigurationError) return { error: configurationError() };
    if (error instanceof AccessTokenMissingError) {
      return { error: apiError(401, "authentication-required", "Authentication is required") };
    }
    return { error: apiError(403, "access-denied", "Access denied") };
  }
}

async function authenticate(
  request: Request,
  dependencies: ProductSurfaceDependencies,
): Promise<Response | null> {
  const auth = await authenticateIdentity(request, dependencies);
  return "error" in auth ? auth.error : null;
}

function reportSurfaceQuery(url: URL): ReportBrowserQuery | null {
  for (const key of url.searchParams.keys()) {
    if (
      key !== "policyDomain" &&
      key !== "limit" &&
      key !== "reporter" &&
      key !== "reportType" &&
      key !== "periodStart" &&
      key !== "periodEnd"
    ) {
      return null;
    }
  }
  const policyDomains = url.searchParams.getAll("policyDomain");
  const limits = url.searchParams.getAll("limit");
  const reporters = url.searchParams.getAll("reporter");
  const reportTypes = url.searchParams.getAll("reportType");
  const periodStarts = url.searchParams.getAll("periodStart");
  const periodEnds = url.searchParams.getAll("periodEnd");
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
  const policyDomain = parseDomain(policyDomains[0]);
  const limit = limits.length === 0 ? 100 : normalizedLimit(limits[0] ?? "");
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
    (typeof periodStart === "number" && typeof periodEnd === "number" && periodStart > periodEnd)
  ) {
    return null;
  }
  return {
    policyDomain,
    limit,
    ...(typeof reporter === "string" ? { reporter } : {}),
    ...(reportType === undefined ? {} : { reportType }),
    ...(typeof periodStart === "number" ? { periodStart } : {}),
    ...(typeof periodEnd === "number" ? { periodEnd } : {}),
  };
}

function optionalBoundedText(
  value: string | undefined,
  maxLength: number,
): string | undefined | false {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maxLength ? normalized : false;
}

function optionalEpoch(value: string | undefined): number | undefined | false {
  if (value === undefined) return undefined;
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : false;
}

function isReportType(value: string): value is NonNullable<ReportBrowserQuery["reportType"]> {
  return (
    value === "dmarc-aggregate" ||
    value === "dmarc-failure" ||
    value === "tlsrpt" ||
    value === "unknown"
  );
}

function assessmentSurfaceQuery(url: URL): {
  readonly policyDomain: string;
  readonly rangeDays: 7 | 30 | 90;
  readonly runId?: number;
} | null {
  for (const key of url.searchParams.keys()) {
    if (key !== "policyDomain" && key !== "rangeDays" && key !== "runId") {
      return null;
    }
  }
  const policyDomains = url.searchParams.getAll("policyDomain");
  const ranges = url.searchParams.getAll("rangeDays");
  const runIds = url.searchParams.getAll("runId");
  if (policyDomains.length !== 1 || ranges.length > 1 || runIds.length > 1) {
    return null;
  }
  const policyDomain = parseDomain(policyDomains[0]);
  const rangeValue = ranges[0] ?? "30";
  const rangeDays = Number(rangeValue);
  const runId = runIds.length === 0 ? null : normalizedId(runIds[0] ?? "");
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
    if (key !== "policyDomain" && key !== "rangeDays") return null;
  }
  const policyDomains = url.searchParams.getAll("policyDomain");
  const ranges = url.searchParams.getAll("rangeDays");
  if (policyDomains.length !== 1 || ranges.length > 1) return null;
  const policyDomain = parseDomain(policyDomains[0]);
  const rangeDays = Number(ranges[0] ?? "30");
  return policyDomain !== null && supportedRangeDays.has(rangeDays)
    ? { policyDomain, rangeDays: rangeDays as 7 | 30 | 90 }
    : null;
}

function assessmentRange(policyDomain: string, rangeDays: 7 | 30 | 90, now: Date) {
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
  const encoded = pathname.slice("/api/v1/sources/".length);
  if (encoded === "" || encoded.includes("/")) return null;
  try {
    const decoded = decodeURIComponent(encoded).trim();
    return decoded === "" || decoded.length > 45 || !isSourceIp(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

function isSourceIp(value: string): boolean {
  if (parseIpv6(value) !== null) return true;
  const parts = value.split(".");
  return (
    parts.length === 4 &&
    parts.every((part) => /^(?:0|[1-9]\d{0,2})$/u.test(part) && Number(part) <= 255)
  );
}

function sourceIpFromSuffixedPath(pathname: string, suffix: string): string | null {
  if (!pathname.endsWith(suffix)) return null;
  return sourceIpFromPath(pathname.slice(0, -suffix.length));
}

interface ObservationCursor {
  readonly version: 1;
  readonly limit: number;
  readonly periodEnd: number;
  readonly rowId: number;
}

function observationPageQuery(url: URL): {
  readonly limit: number;
  readonly after: { readonly periodEnd: number; readonly rowId: number } | null;
} | null {
  for (const key of url.searchParams.keys()) {
    if (key !== "limit" && key !== "cursor") return null;
  }
  const limits = url.searchParams.getAll("limit");
  const cursors = url.searchParams.getAll("cursor");
  if (limits.length > 1 || cursors.length > 1) return null;
  const cursor = cursors.length === 0 ? null : decodeObservationCursor(cursors[0] ?? "");
  if (cursors.length === 1 && cursor === null) return null;
  const explicitLimit = limits.length === 0 ? null : normalizedLimit(limits[0] ?? "");
  if (limits.length === 1 && explicitLimit === null) return null;
  const limit = explicitLimit ?? cursor?.limit ?? 50;
  if (cursor !== null && explicitLimit !== null && explicitLimit !== cursor.limit) {
    return null;
  }
  return {
    limit,
    after: cursor === null ? null : { periodEnd: cursor.periodEnd, rowId: cursor.rowId },
  };
}

function encodeObservationCursor(
  limit: number,
  next: { readonly periodEnd: number; readonly rowId: number },
): string {
  const value: ObservationCursor = { version: 1, limit, ...next };
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeObservationCursor(value: string): ObservationCursor | null {
  if (value === "" || !/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  try {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const parsed = JSON.parse(atob(padded)) as Partial<ObservationCursor>;
    return parsed.version === 1 &&
      Number.isSafeInteger(parsed.limit) &&
      Number(parsed.limit) >= 1 &&
      Number(parsed.limit) <= 100 &&
      Number.isSafeInteger(parsed.periodEnd) &&
      Number(parsed.periodEnd) >= 0 &&
      Number.isSafeInteger(parsed.rowId) &&
      Number(parsed.rowId) >= 1
      ? (parsed as ObservationCursor)
      : null;
  } catch {
    return null;
  }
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
  if (normalized === "") throw new Error("tenantId is required");
  return normalized;
}

function configurationError(): Response {
  return apiError(500, "configuration-error", "Internal configuration error");
}
