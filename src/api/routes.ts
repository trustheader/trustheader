import { parseDomain } from "../shared/domain";
import * as lookalikes from "./modules/lookalikes";
import { createAuditRecorder } from "../audit/recorder";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
  withVerifiedAccessIdentity,
} from "../security/access";
import { RECEIPT_AUTHENTICITY_REFRESH_ROUTE_PATH } from "../storage/receipt-authenticity-refresh";
import { handleAlertsRequest, isAlertsPath } from "./alerts";
import { authorize } from "./authorization";
import { handleDiagnosticsRequest } from "./diagnostics";
import { domainPublicationAccess, handleDomainsRequest, isDomainsPath } from "./domains";
import { handleDataExport } from "./export";
import {
  failureReportAccess,
  handleFailureReportsRequest,
  isFailureReportsPath,
} from "./failure-reports";
import {
  type ApiHandlerDependencies,
  type ApiRouteDescriptor,
  apiInvalidRequest,
} from "./contract";
import { apiAccessErrorResponse, apiError, apiSuccess } from "./http";
import { handleMtastsPreviewRequest } from "./mtasts";
import { handleOverviewRequest } from "./overview";
import {
  handleAssessmentSurface,
  handleReportSurface,
  handleSourceCollection,
  handleSourceDetail,
  handleSourceObservations,
  handleTlsSurface,
} from "./product-surfaces";
import {
  handleReceiptAuthenticityRefresh,
  receiptRefreshAccess,
} from "./receipt-authenticity-refresh";
import {
  createArchivedReplayEnqueuer,
  handleReportAuthenticityRequest,
} from "./report-authenticity";
import {
  handleDeadLetters,
  handleReportArchiveRequest,
  handleReportImportRequest,
  handleReportImportStatusRequest,
} from "./report-import";
import type { AssessmentListQuery, ReportListQuery } from "./repository";
import { readJsonBody } from "./request-body";
import { enforceRequestOrigin } from "./request-origin";
import { handleRolloutRequest } from "./rollout";
import { handleScheduledExportsRequest, isScheduledExportsPath } from "./scheduled-exports";
import { handleSourceDecisionRequest, isSourceDecisionPath } from "./source-decisions";
import { handleSyntheticTriageControlRequest } from "./synthetic-triage-control";
import { handleTemplateTriggerRequest } from "./template-trigger";

export const API_V1_ROUTES = [
  ...wave51InboundCapture.routes,
  ...wave52InboundCaptureDisposition.routes,
  ...wave27InboundCorrespondents.routes,
  ...wave27InboundSignals.routes,
  ...wave27InboundPosture.routes,
  ...wave27InboundSetup.routes,
  ...wave27BimiReporting.routes,
  ...lookalikes.routes,
  ...wave27HostedSpf.routes,
  ...wave57InitialMtaSts.routes,
  ...wave27Relay.routes,
  ...wave27Probe.routes,
  ...wave24Roles.routes,
  ...wave24Audit.routes,
  ...wave24SourceEntities.routes,
  ...wave24Usage.routes,
  ...wave24Retention.routes,
  ...wave24Registration.routes,
  ...wave24Dependencies.routes,
  ...wave24DkimKeys.routes,
  ...wave24ReporterCoverage.routes,
  ...wave24Subdomains.routes,
  ...wave24SpfActivity.routes,
  ...wave24SetupJourney.routes,
  ...wave24Lockdown.routes,
  ...wave24TlsPolicyEffectiveness.routes,
  ...wave24HostedBimi.routes,
  ...wave24ManagedRecords.routes,
  ...wave24Incidents.routes,
  ...wave24ComplianceEvidence.routes,
  ...wave24ChannelDeliveries.routes,
  ...wave24Search.routes,
  ...wave24SpamCheck.routes,
  ...wave24PendingChanges.routes,
  ...wave28ProofDns.routes,
  ...wave24Instance.routes,
  ...viewerModule.routes,
  {
    method: "GET",
    path: "/api/v1/overview",
    access: "authenticated",
    handler: handleOverviewRequest,
  },
  { method: "GET", path: "/api/v1/reports", access: "authenticated", handler: handleListReports },
  {
    method: "GET",
    path: "/api/v1/reports/import-status",
    access: "operator",
    handler: reportImportStatus,
  },
  {
    method: "GET",
    path: "/api/v1/reports/:reportId",
    access: "authenticated",
    handler: handleGetReport,
  },
  {
    method: "GET",
    path: "/api/v1/reports/:reportId/records",
    access: "with-role",
    handler: handleGetReportRecords,
  },
  {
    method: "GET",
    path: "/api/v1/reports/:reportId/raw",
    access: "with-role",
    handler: reportArchive,
  },
  {
    method: "GET",
    path: "/api/v1/reports/:reportId/evidence",
    access: "with-role",
    handler: reportArchive,
  },
  {
    method: "PUT",
    path: "/api/v1/reports/:reportId/authenticity-override",
    access: "operator",
    handler: reportOverride,
  },
  {
    method: "DELETE",
    path: "/api/v1/reports/:reportId/authenticity-override",
    access: "operator",
    handler: reportOverride,
  },
  {
    method: "DELETE",
    path: "/api/v1/failure-reports",
    access: failureReportAccess,
    handler: handleFailureReportsRequest,
  },
  {
    method: "GET",
    path: "/api/v1/failure-reports/:reportId",
    access: failureReportAccess,
    handler: handleFailureReportsRequest,
  },
  {
    method: "DELETE",
    path: "/api/v1/failure-reports/:reportId",
    access: failureReportAccess,
    handler: handleFailureReportsRequest,
  },
  { method: "POST", path: "/api/v1/reports/import", access: "operator", handler: reportImport },
  { method: "POST", path: "/api/v1/reports/reprocess", access: "operator", handler: reportImport },
  {
    method: "POST",
    path: "/api/v1/receipts/:receiptId/authenticity-refresh",
    access: receiptRefreshAccess,
    handler: refreshReceipt,
  },
  {
    method: "POST",
    path: "/api/v1/reports/synthetic-control/resolve",
    access: "operator",
    handler: syntheticControl,
  },
  {
    method: "POST",
    path: "/api/v1/assessments",
    access: "operator",
    handler: handleAssessmentCollection,
  },
  {
    method: "GET",
    path: "/api/v1/assessments",
    access: "authenticated",
    handler: handleAssessmentCollection,
  },
  {
    method: "GET",
    path: "/api/v1/assessments/:runId",
    access: "authenticated",
    handler: handleGetAssessment,
  },
  { method: "GET", path: "/api/v1/export", access: "authenticated", handler: handleDataExport },
  {
    method: "GET",
    path: "/api/v1/scheduled-exports",
    access: "authenticated",
    handler: scheduledExports,
  },
  {
    method: "POST",
    path: "/api/v1/scheduled-exports",
    access: "operator",
    handler: scheduledExports,
  },
  {
    method: "GET",
    path: "/api/v1/scheduled-exports/:scheduleId",
    access: "authenticated",
    handler: scheduledExports,
  },
  {
    method: "PATCH",
    path: "/api/v1/scheduled-exports/:scheduleId",
    access: "operator",
    handler: scheduledExports,
  },
  {
    method: "DELETE",
    path: "/api/v1/scheduled-exports/:scheduleId",
    access: "operator",
    handler: scheduledExports,
  },
  {
    method: "GET",
    path: "/api/v1/scheduled-exports/:scheduleId/artifacts/:artifactId",
    access: "authenticated",
    handler: scheduledExports,
  },
  {
    method: "GET",
    path: "/api/v1/report-surface",
    access: "with-role",
    handler: handleReportSurface,
  },
  {
    method: "GET",
    path: "/api/v1/assessment-surface",
    access: "authenticated",
    handler: handleAssessmentSurface,
  },
  {
    method: "GET",
    path: "/api/v1/sources",
    access: "authenticated",
    handler: handleSourceCollection,
  },
  {
    method: "GET",
    path: "/api/v1/sources/onboarding",
    access: "authenticated",
    handler: handleSourceDecisionRequest,
  },
  {
    method: "PATCH",
    path: "/api/v1/sources/:sourceIp/onboarding",
    access: "operator",
    handler: handleSourceDecisionRequest,
  },
  {
    method: "GET",
    path: "/api/v1/sources/:sourceIp",
    access: "authenticated",
    handler: handleSourceDetail,
  },
  {
    method: "PATCH",
    path: "/api/v1/sources/:sourceIp",
    access: "operator",
    handler: handleSourceDecisionRequest,
  },
  {
    method: "POST",
    path: "/api/v1/sources/decisions",
    access: "operator",
    handler: handleSourceDecisionRequest,
  },
  {
    method: "GET",
    path: "/api/v1/sources/:sourceIp/history",
    access: "authenticated",
    handler: handleSourceDecisionRequest,
  },
  {
    method: "GET",
    path: "/api/v1/sources/:sourceIp/observations",
    access: "authenticated",
    handler: handleSourceObservations,
  },
  { method: "GET", path: "/api/v1/tls", access: "authenticated", handler: handleTlsSurface },
  {
    method: "GET",
    path: "/api/v1/mta-sts/preview",
    access: "authenticated",
    handler: handleMtastsPreviewRequest,
  },
  {
    method: "GET",
    path: "/api/v1/domains",
    access: "authenticated",
    handler: handleDomainsRequest,
  },
  { method: "POST", path: "/api/v1/domains", access: "operator", handler: handleDomainsRequest },
  {
    method: "GET",
    path: "/api/v1/domains/:domain",
    access: "authenticated",
    handler: handleDomainsRequest,
  },
  {
    method: "PATCH",
    path: "/api/v1/domains/:domain",
    access: "operator",
    handler: handleDomainsRequest,
  },
  {
    method: "DELETE",
    path: "/api/v1/domains/:domain",
    access: "operator",
    handler: handleDomainsRequest,
  },
  {
    method: "POST",
    path: "/api/v1/domains/:domain/verify",
    access: "operator",
    handler: handleDomainsRequest,
  },
  {
    method: "POST",
    path: "/api/v1/domains/:domain/provider-dns",
    access: domainPublicationAccess,
    handler: handleDomainsRequest,
  },
  {
    method: "POST",
    path: "/api/v1/domains/:domain/hosted-mta-sts",
    access: domainPublicationAccess,
    handler: handleDomainsRequest,
  },
  {
    method: "GET",
    path: "/api/v1/domains/:domain/exit",
    access: "authenticated",
    handler: handleDomainsRequest,
  },
  {
    method: "GET",
    path: "/api/v1/alerts/rules",
    access: "authenticated",
    handler: handleAlertsRequest,
  },
  {
    method: "PATCH",
    path: "/api/v1/alerts/rules/:ruleId",
    access: "operator",
    handler: handleAlertsRequest,
  },
  {
    method: "GET",
    path: "/api/v1/alerts/channels",
    access: "authenticated",
    handler: handleAlertsRequest,
  },
  {
    method: "POST",
    path: "/api/v1/alerts/channels",
    access: "operator",
    handler: handleAlertsRequest,
  },
  {
    method: "PATCH",
    path: "/api/v1/alerts/channels/:channelId",
    access: "operator",
    handler: handleAlertsRequest,
  },
  {
    method: "DELETE",
    path: "/api/v1/alerts/channels/:channelId",
    access: "operator",
    handler: handleAlertsRequest,
  },
  {
    method: "POST",
    path: "/api/v1/alerts/channels/:channelId/test",
    access: "operator",
    handler: handleAlertsRequest,
  },
  {
    method: "GET",
    path: "/api/v1/alerts/history",
    access: "authenticated",
    handler: handleAlertsRequest,
  },
  {
    method: "GET",
    path: "/api/v1/alerts/digests",
    access: "authenticated",
    handler: handleAlertsRequest,
  },
  {
    method: "POST",
    path: "/api/v1/alerts/template-trigger",
    access: "operator",
    handler: templateTrigger,
  },
  {
    method: "GET",
    path: "/api/v1/rollout",
    access: "authenticated",
    handler: handleRolloutRequest,
  },
  {
    method: "GET",
    path: "/api/v1/diagnostics",
    access: "authenticated",
    handler: handleDiagnosticsRequest,
  },
  {
    method: "GET",
    path: "/api/v1/diagnostics/dead-letters",
    access: "admin",
    handler: handleDeadLetters,
  },
  {
    method: "GET",
    path: "/api/v1/diagnostics/dead-letters/:id",
    access: "admin",
    handler: handleDeadLetters,
  },
  {
    method: "POST",
    path: "/api/v1/diagnostics/dead-letters/:id/replay",
    access: "admin",
    handler: handleDeadLetters,
  },
  {
    method: "POST",
    path: "/api/v1/diagnostics/counters/rebuild",
    access: "admin",
    handler: handleDiagnosticsRequest,
  },
] as const satisfies readonly ApiRouteDescriptor[];

const reportDetailPrefix = "/api/v1/reports/";
const assessmentDetailPrefix = "/api/v1/assessments/";
const sourceDetailPrefix = "/api/v1/sources/";
const allowedListQueryKeys = new Set(["policyDomain", "limit", "cursor"]);

// Audit and access have always ignored empty segments. Dispatch must still see the raw path.
function matchApiRoute(
  method: string | undefined,
  pathname: string,
): ApiRouteDescriptor | undefined {
  const actual = pathname.split("/").filter(Boolean);
  const matches = (route: ApiRouteDescriptor) => {
    if (method !== undefined && route.method !== method.toUpperCase()) return false;
    const expected = route.path.split("/").slice(1);
    return (
      expected.length === actual.length &&
      expected.every((part, index) => part.startsWith(":") || part === actual[index])
    );
  };
  return (
    API_V1_ROUTES.find((route) => !route.path.includes("/:") && matches(route)) ??
    API_V1_ROUTES.find(matches)
  );
}

/** Resolve role data before rate limiting, without making ordinary reads depend on role storage. */
export function authenticateApiRequest(
  request: Request,
  env: AccessEnvironment,
  verification: AccessVerificationOptions,
) {
  const pathname = new URL(request.url).pathname;
  const read =
    request.method === "GET" && !hasEmptySegment(pathname)
      ? matchApiRoute("GET", pathname)
      : undefined;
  const needsRole = read
    ? read.access !== "authenticated"
    : pathname.startsWith(wave24Roles.ROLES_PATH) || isFailureReportsPath(pathname);
  return authenticateAccessRequest(request, env, verification, needsRole);
}

function hasEmptySegment(pathname: string): boolean {
  return pathname.includes("//") || pathname.endsWith("/");
}

// Unsupported methods still pass through the original write gate before the handler returns 405.
function unmatchedWriteAccess(pathname: string): "admin" | "operator" {
  // Even unknown descendants of these namespaces require admin access.
  if (pathname.startsWith(wave24Roles.ROLES_PATH) || pathname.startsWith("/api/v1/proof-dns/")) {
    return "admin";
  }
  const write = API_V1_ROUTES.find((route) => route.method !== "GET" && route.path === pathname);
  return write?.access === "admin" ? "admin" : "operator";
}

export async function routeApiV1Request(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  const matched = matchApiRoute(request.method, pathname);
  const changing = request.method !== "GET";
  const access = matched?.access ?? (changing ? unmatchedWriteAccess(pathname) : "authenticated");
  if (
    !changing &&
    (access === "authenticated" ||
      access === "with-role" ||
      access === failureReportAccess ||
      (hasEmptySegment(pathname) && access !== "audited-admin"))
  ) {
    return dispatch(request, dependencies, pathname, matched);
  }
  let identity;
  try {
    identity = await authenticateApiRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  const auditRoute = matched ?? { method: request.method.toUpperCase(), path: "/api/v1/unknown" };
  const genericOidc = dependencies.accessEnvironment.OIDC_ISSUER !== undefined;
  const originRejection = enforceRequestOrigin(request, identity, genericOidc);
  if (originRejection !== null) {
    await recordAuditOutcome(dependencies, identity, auditRoute, pathname, originRejection.status);
    return originRejection;
  }
  // Configuration and query errors precede these handlers' stricter checks.
  const gate =
    access === failureReportAccess || access === domainPublicationAccess ? "operator" : access;
  const decision = await authorize(identity, { access: gate }, request);
  if (!decision.allowed) {
    const response = apiError(403, "access-denied", "Access denied");
    if (changing || access === "audited-admin")
      await recordAuditOutcome(dependencies, identity, auditRoute, pathname, response.status);
    return response;
  }
  const response = await dispatch(
    request,
    {
      ...dependencies,
      accessVerification: withVerifiedAccessIdentity(
        dependencies.accessVerification,
        request,
        identity,
      ),
    },
    pathname,
    matched,
  );
  if (
    changing &&
    !(matched?.path === RECEIPT_AUTHENTICITY_REFRESH_ROUTE_PATH && response.status === 200)
  ) {
    await recordAuditOutcome(dependencies, identity, auditRoute, pathname, response.status);
  }
  return response;
}

async function dispatch(
  request: Request,
  dependencies: ApiHandlerDependencies,
  pathname: string,
  matched: ApiRouteDescriptor | undefined,
): Promise<Response> {
  if (!hasEmptySegment(pathname)) {
    // A literal still owns its 405 even when another method's parameter can match it.
    const route =
      matched?.path === pathname
        ? matched
        : (API_V1_ROUTES.find((entry) => entry.path === pathname) ??
          matched ??
          matchApiRoute(undefined, pathname));
    // A missing source IP leaves a reserved suffix in the parameter position.
    if (pathname === `${sourceDetailPrefix}history`)
      return handleSourceDecisionRequest(request, dependencies);
    if (pathname === `${sourceDetailPrefix}observations`)
      return handleSourceObservations(request, dependencies);
    if (
      route &&
      (route.handler !== handleSourceDecisionRequest ||
        isSourceDecisionPath(pathname, request.method))
    ) {
      const response = await route.handler(request, dependencies);
      if (response !== null) return response;
    }
  }
  // These families validate malformed descendants themselves (including empty segments).
  for (const handle of [
    wave27InboundCorrespondents.handle,
    wave24Roles.handle,
    wave24SourceEntities.handle,
    wave24ChannelDeliveries.handle,
  ]) {
    const response = await handle(request, dependencies);
    if (response !== null) return response;
  }
  if (isDomainsPath(pathname)) return handleDomainsRequest(request, dependencies);
  if (isScheduledExportsPath(pathname)) return scheduledExports(request, dependencies);
  if (isAlertsPath(pathname)) return handleAlertsRequest(request, dependencies);
  if (isFailureReportsPath(pathname)) return handleFailureReportsRequest(request, dependencies);
  if (isSourceDecisionPath(pathname, request.method))
    return handleSourceDecisionRequest(request, dependencies);
  if (pathname.startsWith(sourceDetailPrefix))
    return pathname.endsWith("/observations")
      ? handleSourceObservations(request, dependencies)
      : handleSourceDetail(request, dependencies);
  if (pathname.startsWith(reportDetailPrefix)) return handleGetReport(request, dependencies);
  if (pathname.startsWith(assessmentDetailPrefix))
    return handleGetAssessment(request, dependencies);
  return apiError(404, "route-not-found", "API route not found");
}

async function recordAuditOutcome(
  dependencies: ApiHandlerDependencies,
  identity: Parameters<typeof accessIdentityKey>[0],
  route: { readonly method: string; readonly path: string },
  pathname: string,
  outcome: number,
): Promise<void> {
  try {
    await createAuditRecorder(dependencies).record({
      actor: accessIdentityKey(identity),
      method: route.method.toUpperCase(),
      routePath: route.path,
      pathParams: routePathParams(route.path, pathname),
      outcome,
      at: new Date().toISOString(),
    });
  } catch {
    console.error(
      JSON.stringify({
        event: "audit-record-failed",
        method: route.method.toUpperCase(),
        routePath: route.path,
        outcome,
      }),
    );
  }
}

async function refreshReceipt(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  return handleReceiptAuthenticityRefresh(request, {
    accessEnvironment: dependencies.accessEnvironment,
    accessVerification: dependencies.accessVerification,
    tenantId: dependencies.tenantId,
    ...(dependencies.receiptAuthenticityRefresh === undefined
      ? {}
      : { refresh: dependencies.receiptAuthenticityRefresh }),
  });
}

async function scheduledExports(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  return handleScheduledExportsRequest(request, {
    accessEnvironment: dependencies.accessEnvironment,
    accessVerification: dependencies.accessVerification,
    tenantId: dependencies.tenantId,
    ...(dependencies.scheduledExports === undefined
      ? {}
      : { exports: dependencies.scheduledExports }),
  });
}

async function templateTrigger(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  if (dependencies.templateTrigger === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  return handleTemplateTriggerRequest(request, {
    accessEnvironment: dependencies.accessEnvironment,
    accessVerification: dependencies.accessVerification,
    ...dependencies.templateTrigger,
  });
}

async function reportImport(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  if (dependencies.reportImport === undefined || dependencies.reportSurfaces === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  return handleReportImportRequest(request, {
    accessEnvironment: dependencies.accessEnvironment,
    accessVerification: dependencies.accessVerification,
    tenantId: dependencies.tenantId,
    reports: dependencies.reportSurfaces,
    ...dependencies.reportImport,
  });
}

async function reportImportStatus(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  if (dependencies.reportSurfaces === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  return handleReportImportStatusRequest(request, {
    accessEnvironment: dependencies.accessEnvironment,
    accessVerification: dependencies.accessVerification,
    tenantId: dependencies.tenantId,
    reports: dependencies.reportSurfaces,
  });
}

async function syntheticControl(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  return handleSyntheticTriageControlRequest(request, {
    accessEnvironment: dependencies.accessEnvironment,
    accessVerification: dependencies.accessVerification,
    tenantId: dependencies.tenantId,
    ...(dependencies.syntheticTriageControls === undefined
      ? {}
      : { triageControls: dependencies.syntheticTriageControls }),
  });
}

async function reportOverride(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  const queue = dependencies.reportImport?.queue;
  if (
    dependencies.reportSurfaces === undefined ||
    dependencies.reportEvidence === undefined ||
    dependencies.archive === undefined ||
    queue === undefined
  ) {
    return apiError(500, "configuration-error", "Internal configuration error");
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

async function reportArchive(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  if (
    dependencies.archive === undefined ||
    dependencies.reportSurfaces === undefined ||
    dependencies.reportEvidence === undefined
  ) {
    return apiError(500, "configuration-error", "Internal configuration error");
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

function accessIdentityKey(identity: Record<string, unknown>): string {
  for (const claim of ["email", "common_name", "sub"]) {
    const value = identity[claim];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return "unknown";
}

function routePathParams(template: string, pathname: string): Readonly<Record<string, string>> {
  const expected = template.split("/").filter(Boolean);
  const actual = pathname.split("/").filter(Boolean);
  return Object.fromEntries(
    expected.flatMap((part, index) =>
      part.startsWith(":") && actual[index] !== undefined
        ? [[part.slice(1), decodedPathSegment(actual[index])]]
        : [],
    ),
  );
}

function decodedPathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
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

  if (request.method === "GET") {
    if (dependencies.assessments === undefined) {
      return apiError(500, "configuration-error", "Internal configuration error");
    }
    if (request.body !== null) return apiInvalidRequest();
    const query = assessmentListQueryFromUrl(new URL(request.url));
    if (query === null) return apiInvalidRequest();
    try {
      const rows = await dependencies.assessments.listAssessmentRuns(
        requiredTenantId(dependencies.tenantId),
        { ...query, limit: query.limit + 1 },
      );
      const assessments = rows.slice(0, query.limit);
      const last = assessments.at(-1);
      return apiSuccess({
        assessments,
        nextCursor:
          rows.length > query.limit && last !== undefined
            ? encodeListCursor({
                version: 1,
                resource: "assessments",
                policyDomain: query.policyDomain,
                limit: query.limit,
                timestamp: last.startedAt,
                id: last.id,
              })
            : null,
      });
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }

  if (request.method === "POST") {
    if (dependencies.coordinator === undefined) {
      return apiError(500, "configuration-error", "Internal configuration error");
    }
    const url = new URL(request.url);
    if ([...url.searchParams].length !== 0) return apiInvalidRequest();
    if (!isJsonContentType(request.headers.get("content-type"))) {
      return apiInvalidRequest();
    }
    const policyDomain = await policyDomainFromAssessmentBody(request);
    if (policyDomain instanceof Response) return policyDomain;
    if (policyDomain === null) return apiInvalidRequest();
    try {
      const result = await dependencies.coordinator.enqueueSubject("assessment", policyDomain);
      return apiSuccess({ policyDomain, status: result.state }, 202);
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }

  return apiError(405, "method-not-allowed", "Method not allowed", {
    allow: "GET, POST",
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

  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET",
    });
  }
  if (dependencies.assessments === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  if (request.body !== null) return apiInvalidRequest();

  const url = new URL(request.url);
  const runId = assessmentRunIdFromPath(url.pathname);
  if (runId === null || [...url.searchParams].length !== 0) {
    return apiInvalidRequest();
  }
  try {
    const assessment = await dependencies.assessments.findAssessmentRun(
      requiredTenantId(dependencies.tenantId),
      runId,
    );
    return assessment === null
      ? apiError(404, "resource-not-found", "Assessment run not found")
      : apiSuccess({ assessment });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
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

  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET",
    });
  }
  if (request.body !== null) {
    return apiInvalidRequest();
  }

  const query = reportListQueryFromUrl(new URL(request.url));
  if (query === null) {
    return apiInvalidRequest();
  }

  try {
    const rows = await dependencies.reports.listReports(requiredTenantId(dependencies.tenantId), {
      ...query,
      limit: query.limit + 1,
    });
    const reports = rows.slice(0, query.limit);
    const last = reports.at(-1);
    return apiSuccess({
      reports,
      nextCursor:
        rows.length > query.limit && last !== undefined
          ? encodeListCursor({
              version: 1,
              resource: "reports",
              policyDomain: query.policyDomain,
              limit: query.limit,
              timestamp: last.receivedAt,
              id: last.id,
            })
          : null,
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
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

  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET",
    });
  }
  if (request.body !== null) {
    return apiInvalidRequest();
  }

  const url = new URL(request.url);
  const reportId = reportIdFromPath(url.pathname);
  if (reportId === null || [...url.searchParams].length !== 0) {
    return apiInvalidRequest();
  }

  try {
    const report = await dependencies.reports.findReport(
      requiredTenantId(dependencies.tenantId),
      reportId,
    );
    return report === null
      ? apiError(404, "resource-not-found", "Report not found")
      : apiSuccess({ report });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

async function handleGetReportRecords(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
  }
  const url = new URL(request.url);
  const suffix = "/records";
  const reportId = reportIdFromPath(url.pathname.slice(0, -suffix.length));
  const params = url.searchParams;
  const limit = pageLimit(params.get("limit") ?? "25");
  const offsetValue = params.get("offset") ?? "0";
  const offset = /^(?:0|[1-9][0-9]{0,15})$/u.test(offsetValue) ? Number(offsetValue) : NaN;
  if (
    request.body !== null ||
    reportId === null ||
    limit === null ||
    !Number.isSafeInteger(offset + limit) ||
    [...params].some(([key]) => key !== "limit" && key !== "offset") ||
    params.getAll("limit").length > 1 ||
    params.getAll("offset").length > 1
  ) {
    return apiInvalidRequest();
  }

  const { listDmarcRows, hasDmarcRows } = dependencies.reports;
  if (listDmarcRows === undefined || hasDmarcRows === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    const tenantId = requiredTenantId(dependencies.tenantId);
    const report = await dependencies.reports.findReport(tenantId, reportId);
    if (report?.reportType !== "dmarc-aggregate") {
      return apiError(404, "resource-not-found", "Aggregate report not found");
    }
    const rows = await listDmarcRows(tenantId, reportId, limit + 1, offset);
    // Retention keeps the summary and removes its detail. An empty later page alone proves nothing.
    const expired =
      rows.length === 0 &&
      report.recordCount > 0 &&
      (offset === 0 || !(await hasDmarcRows(tenantId, reportId)));
    return apiSuccess({
      availability: expired ? "retention-expired" : "available",
      rows: rows.slice(0, limit),
      nextOffset: rows.length > limit ? offset + limit : null,
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

interface ListCursor {
  readonly version: 1;
  readonly resource: "reports" | "assessments";
  readonly policyDomain: string;
  readonly limit: number;
  readonly timestamp: string;
  readonly id: number;
}

function reportListQueryFromUrl(url: URL): ReportListQuery | null {
  const query = listQueryFromUrl(url, "reports");
  return query === null
    ? null
    : {
        policyDomain: query.policyDomain,
        limit: query.limit,
        ...(query.cursor === null
          ? {}
          : {
              cursor: {
                receivedAt: query.cursor.timestamp,
                id: query.cursor.id,
              },
            }),
      };
}

function listQueryFromUrl(
  url: URL,
  resource: ListCursor["resource"],
): {
  readonly policyDomain: string;
  readonly limit: number;
  readonly cursor: ListCursor | null;
} | null {
  for (const key of url.searchParams.keys()) {
    if (!allowedListQueryKeys.has(key)) return null;
  }

  const policyDomains = url.searchParams.getAll("policyDomain");
  const limits = url.searchParams.getAll("limit");
  const cursors = url.searchParams.getAll("cursor");
  if (policyDomains.length !== 1 || limits.length > 1 || cursors.length > 1) {
    return null;
  }

  const policyDomain = parseDomain(policyDomains[0]);
  const cursor = cursors.length === 0 ? null : decodeListCursor(cursors[0] ?? "");
  if (cursors.length === 1 && cursor === null) return null;
  const explicitLimit = limits.length === 0 ? null : pageLimit(limits[0] ?? "");
  if (limits.length === 1 && explicitLimit === null) return null;
  const limit = explicitLimit ?? cursor?.limit ?? 50;
  return policyDomain === null ||
    (cursor?.resource !== undefined && cursor.resource !== resource) ||
    (cursor?.policyDomain !== undefined && cursor.policyDomain !== policyDomain) ||
    (explicitLimit !== null && cursor !== null && explicitLimit !== cursor.limit)
    ? null
    : { policyDomain, limit, cursor };
}

function assessmentListQueryFromUrl(url: URL): AssessmentListQuery | null {
  const query = listQueryFromUrl(url, "assessments");
  return query === null
    ? null
    : {
        policyDomain: query.policyDomain,
        limit: query.limit,
        ...(query.cursor === null
          ? {}
          : {
              cursor: {
                startedAt: query.cursor.timestamp,
                id: query.cursor.id,
              },
            }),
      };
}

function encodeListCursor(cursor: ListCursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeListCursor(value: string): ListCursor | null {
  if (value === "" || value.length > 1024 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    return null;
  }
  try {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const parsed = JSON.parse(atob(padded)) as Partial<ListCursor>;
    return parsed.version === 1 &&
      (parsed.resource === "reports" || parsed.resource === "assessments") &&
      typeof parsed.policyDomain === "string" &&
      parseDomain(parsed.policyDomain) === parsed.policyDomain &&
      Number.isSafeInteger(parsed.limit) &&
      Number(parsed.limit) >= 1 &&
      Number(parsed.limit) <= 100 &&
      typeof parsed.timestamp === "string" &&
      parsed.timestamp.length <= 64 &&
      canonicalInstant(parsed.timestamp) &&
      Number.isSafeInteger(parsed.id) &&
      Number(parsed.id) >= 1
      ? (parsed as ListCursor)
      : null;
  } catch {
    return null;
  }
}

function canonicalInstant(value: string): boolean {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

/** One domain name: under 1.7 KB with every character sent as a JSON escape. */
const ASSESSMENT_BODY_LIMIT_BYTES = 2 * 1024;

async function policyDomainFromAssessmentBody(request: Request): Promise<string | Response | null> {
  const value = await readJsonBody(request, ASSESSMENT_BODY_LIMIT_BYTES);
  if (value === null || value instanceof Response) return value;
  if (Object.keys(value).length !== 1) return null;
  return parseDomain(value.policyDomain);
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
    throw new Error("API tenantId is not configured");
  }
  return tenantId;
}

function isJsonContentType(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

import * as wave24Audit from "./modules/audit";
import * as wave27BimiReporting from "./modules/bimi-reporting";
import * as wave24ChannelDeliveries from "./modules/channel-deliveries";
import * as wave24ComplianceEvidence from "./modules/compliance-evidence";
import * as wave24Dependencies from "./modules/dependencies";
import * as wave24DkimKeys from "./modules/dkim-keys";
import * as wave24HostedBimi from "./modules/hosted-bimi";
import * as wave27HostedSpf from "./modules/hosted-spf";
import * as wave51InboundCapture from "./modules/inbound-capture";
import * as wave52InboundCaptureDisposition from "./modules/inbound-capture-disposition";
import * as wave27InboundCorrespondents from "./modules/inbound-correspondents";
import * as wave27InboundPosture from "./modules/inbound-posture";
import * as wave27InboundSetup from "./modules/inbound-setup";
import * as wave27InboundSignals from "./modules/inbound-signals";
import * as wave24Incidents from "./modules/incidents";
import * as wave24Instance from "./modules/instance";
import * as wave24Lockdown from "./modules/lockdown";
import * as wave24ManagedRecords from "./modules/managed-records";
import * as wave57InitialMtaSts from "./modules/mta-sts-initial";
import * as wave24PendingChanges from "./modules/pending-changes";
import * as wave27Probe from "./modules/probe";
import * as wave28ProofDns from "./modules/proof-dns";
import * as wave24Registration from "./modules/registration";
import * as wave27Relay from "./modules/relay";
import * as wave24ReporterCoverage from "./modules/reporter-coverage";
import * as wave24Retention from "./modules/retention";
import * as wave24Roles from "./modules/roles";
import * as wave24Search from "./modules/search";
import * as wave24SetupJourney from "./modules/setup-journey";
import * as wave24SourceEntities from "./modules/source-entities";
import * as wave24SpamCheck from "./modules/spam-check";
import * as wave24SpfActivity from "./modules/spf-activity";
import * as wave24Subdomains from "./modules/subdomains";
import * as wave24TlsPolicyEffectiveness from "./modules/tls-policy-effectiveness";
import * as wave24Usage from "./modules/usage";
import * as viewerModule from "./modules/viewer";
