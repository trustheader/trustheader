import * as lookalikes from "./modules/lookalikes";
import type { ChannelDeliveryLogStore } from "../alerting/channels/delivery-log";
import type { AuditEventStore } from "../audit/recorder";
import { createAuditRecorder } from "../audit/recorder";
import type { DependencyStateStore } from "../dns/dependencies";
import type { ManagedRecordService } from "../dns/managed-records";
import type { ComplianceEvidenceRepository } from "../features/compliance/repository";
import type { AbuseContactLookup, IncidentRepository } from "../features/incidents";
import type { PendingChangeService } from "../features/pending-changes";
import type { ReportsFeatureRepository } from "../features/reports/models";
import type { SubdomainObservationRepository } from "../features/subdomains/repository";
import type { TlsPolicyEffectivenessRepository } from "../features/tls/policy-effectiveness";
import type { UsageRepository } from "../features/usage/repository";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
  withVerifiedAccessIdentity,
} from "../security/access";
import type { Resolver } from "../shared/resolver";
import type { EnqueueResult } from "../shared/types";
import type { ArchiveBucket } from "../storage/archive";
import type { DkimKeyObservationStore } from "../storage/dkim-selectors";
import type { RawArchiveRetentionReader } from "../storage/raw-archive-retention";
import { RECEIPT_AUTHENTICITY_REFRESH_ROUTE_PATH } from "../storage/receipt-authenticity-refresh";
import type { SyntheticTriageControlStore } from "../storage/synthetic-triage-control";
import { type AlertApiStore, handleAlertsRequest, isAlertsPath } from "./alerts";
import { authorize } from "./authorization";
import {
  DIAGNOSTICS_COUNTER_REBUILD_PATH,
  DIAGNOSTICS_PATH,
  type DiagnosticsHandlerDependencies,
  handleDiagnosticsRequest,
} from "./diagnostics";
import { type DomainHandlerDependencies, handleDomainsRequest, isDomainsPath } from "./domains";
import { type ExportRepository, handleDataExport } from "./export";
import {
  type FailureReportHandlerDependencies,
  handleFailureReportsRequest,
  isFailureReportsPath,
} from "./failure-reports";
import { apiAccessErrorResponse, apiError, apiSuccess } from "./http";
import type { HostedBimiApiDependencies } from "./modules/hosted-bimi";
import type { HostedSpfApiDependencies } from "./modules/hosted-spf";
import type { LockdownStateStore, LockdownVerifier } from "./modules/lockdown";
import type { ProofDnsApi } from "./modules/proof-dns";
import type { RegistrationStore } from "./modules/registration";
import { handleMtastsPreviewRequest, MTASTS_PREVIEW_PATH } from "./mtasts";
import { handleOverviewRequest, OVERVIEW_PATH, type OverviewHandlerDependencies } from "./overview";
import {
  handleAssessmentSurface,
  handleReportSurface,
  handleSourceCollection,
  handleSourceDetail,
  handleSourceObservations,
  handleTlsSurface,
  type ProductSurfaceDependencies,
} from "./product-surfaces";
import {
  handleReceiptAuthenticityRefresh,
  RECEIPT_AUTHENTICITY_REFRESH_PATH_PATTERN,
  type ReceiptAuthenticityRefreshOperation,
} from "./receipt-authenticity-refresh";
import {
  createArchivedReplayEnqueuer,
  handleReportAuthenticityRequest,
  REPORT_AUTHENTICITY_OVERRIDE_PATH_PATTERN,
  type ReportAuthenticityOverrideStore,
} from "./report-authenticity";
import {
  handleReportArchiveRequest,
  handleReportImportRequest,
  REPORT_IMPORT_PATH,
  REPORT_REPROCESS_PATH,
  type ReportImportDependencies,
} from "./report-import";
import type {
  ApiAssessmentRepository,
  ApiReportRepository,
  AssessmentListQuery,
  ReportListQuery,
} from "./repository";
import { handleRolloutRequest, ROLLOUT_PATH, type RolloutHandlerDependencies } from "./rollout";
import {
  handleScheduledExportsRequest,
  isScheduledExportsPath,
  type ScheduledExportsApiStore,
} from "./scheduled-exports";
import { handleSourceDecisionRequest, isSourceDecisionPath } from "./source-decisions";
import {
  handleSyntheticTriageControlRequest,
  SYNTHETIC_TRIAGE_CONTROL_PATH,
} from "./synthetic-triage-control";
import {
  handleTemplateTriggerRequest,
  TEMPLATE_TRIGGER_PATH,
  type TemplateTriggerDependencies,
} from "./template-trigger";

export interface ApiRouteDescriptor {
  readonly method: string;
  readonly path: string;
}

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
  { method: "GET", path: "/api/v1/overview" },
  { method: "GET", path: "/api/v1/reports" },
  { method: "GET", path: "/api/v1/reports/:reportId" },
  { method: "GET", path: "/api/v1/reports/:reportId/raw" },
  { method: "GET", path: "/api/v1/reports/:reportId/evidence" },
  { method: "PUT", path: "/api/v1/reports/:reportId/authenticity-override" },
  { method: "DELETE", path: "/api/v1/reports/:reportId/authenticity-override" },
  { method: "DELETE", path: "/api/v1/failure-reports" },
  { method: "GET", path: "/api/v1/failure-reports/:reportId" },
  { method: "DELETE", path: "/api/v1/failure-reports/:reportId" },
  { method: "POST", path: "/api/v1/reports/import" },
  { method: "POST", path: "/api/v1/reports/reprocess" },
  { method: "POST", path: "/api/v1/receipts/:receiptId/authenticity-refresh" },
  { method: "POST", path: "/api/v1/reports/synthetic-control/resolve" },
  { method: "POST", path: "/api/v1/assessments" },
  { method: "GET", path: "/api/v1/assessments" },
  { method: "GET", path: "/api/v1/assessments/:runId" },
  { method: "GET", path: "/api/v1/export" },
  { method: "GET", path: "/api/v1/scheduled-exports" },
  { method: "POST", path: "/api/v1/scheduled-exports" },
  { method: "GET", path: "/api/v1/scheduled-exports/:scheduleId" },
  { method: "PATCH", path: "/api/v1/scheduled-exports/:scheduleId" },
  { method: "DELETE", path: "/api/v1/scheduled-exports/:scheduleId" },
  {
    method: "GET",
    path: "/api/v1/scheduled-exports/:scheduleId/artifacts/:artifactId",
  },
  { method: "GET", path: "/api/v1/report-surface" },
  { method: "GET", path: "/api/v1/assessment-surface" },
  { method: "GET", path: "/api/v1/sources" },
  { method: "GET", path: "/api/v1/sources/onboarding" },
  { method: "PATCH", path: "/api/v1/sources/:sourceIp/onboarding" },
  { method: "GET", path: "/api/v1/sources/:sourceIp" },
  { method: "PATCH", path: "/api/v1/sources/:sourceIp" },
  { method: "POST", path: "/api/v1/sources/decisions" },
  { method: "GET", path: "/api/v1/sources/:sourceIp/history" },
  { method: "GET", path: "/api/v1/sources/:sourceIp/observations" },
  { method: "GET", path: "/api/v1/tls" },
  { method: "GET", path: "/api/v1/mta-sts/preview" },
  { method: "GET", path: "/api/v1/domains" },
  { method: "POST", path: "/api/v1/domains" },
  { method: "GET", path: "/api/v1/domains/:domain" },
  { method: "PATCH", path: "/api/v1/domains/:domain" },
  { method: "DELETE", path: "/api/v1/domains/:domain" },
  { method: "POST", path: "/api/v1/domains/:domain/verify" },
  { method: "POST", path: "/api/v1/domains/:domain/provider-dns" },
  { method: "POST", path: "/api/v1/domains/:domain/hosted-mta-sts" },
  { method: "GET", path: "/api/v1/domains/:domain/exit" },
  { method: "GET", path: "/api/v1/alerts/rules" },
  { method: "PATCH", path: "/api/v1/alerts/rules/:ruleId" },
  { method: "GET", path: "/api/v1/alerts/channels" },
  { method: "POST", path: "/api/v1/alerts/channels" },
  { method: "DELETE", path: "/api/v1/alerts/channels/:channelId" },
  { method: "POST", path: "/api/v1/alerts/channels/:channelId/test" },
  { method: "GET", path: "/api/v1/alerts/history" },
  { method: "GET", path: "/api/v1/alerts/digests" },
  { method: "POST", path: "/api/v1/alerts/template-trigger" },
  { method: "GET", path: "/api/v1/rollout" },
  { method: "GET", path: "/api/v1/diagnostics" },
  { method: "POST", path: "/api/v1/diagnostics/counters/rebuild" },
] as const;

export interface ApiAssessmentCoordinator {
  enqueueSubject(kind: "assessment", subject: string): Promise<EnqueueResult>;
}

export interface ApiHandlerDependencies
  extends Omit<ProductSurfaceDependencies, "reportSurfaces">,
    HostedBimiApiDependencies,
    lookalikes.LookalikeDependencies,
    HostedSpfApiDependencies,
    wave57InitialMtaSts.MtaStsInitialPreparationApiDependencies,
    wave27BimiReporting.BimiReportingApiDependencies,
    wave27Relay.RelayApiDependencies,
    wave27Probe.ProbeApiDependencies,
    Omit<OverviewHandlerDependencies, "accessEnvironment" | "accessVerification" | "tenantId">,
    Omit<DomainHandlerDependencies, "accessEnvironment" | "accessVerification" | "tenantId">,
    Omit<
      FailureReportHandlerDependencies,
      "accessEnvironment" | "accessVerification" | "tenantId" | "failureReports"
    >,
    Omit<DiagnosticsHandlerDependencies, "accessEnvironment" | "accessVerification">,
    Omit<RolloutHandlerDependencies, "accessEnvironment" | "accessVerification" | "tenantId"> {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reports: ApiReportRepository;
  readonly assessments?: ApiAssessmentRepository;
  readonly coordinator?: ApiAssessmentCoordinator;
  readonly exports?: ExportRepository;
  readonly scheduledExports?: ScheduledExportsApiStore;
  readonly syntheticTriageControls?: SyntheticTriageControlStore;
  readonly reportImport?: Omit<
    ReportImportDependencies,
    "accessEnvironment" | "accessVerification" | "tenantId" | "reports"
  >;
  readonly receiptAuthenticityRefresh?: ReceiptAuthenticityRefreshOperation;
  readonly alerts?: AlertApiStore;
  readonly audit?: AuditEventStore;
  readonly archive?: ArchiveBucket;
  readonly reportSurfaces?: ReportsFeatureRepository & ReportAuthenticityOverrideStore;
  readonly registration?: RegistrationStore;
  readonly dependencyStates?: DependencyStateStore;
  readonly dkimKeys?: DkimKeyObservationStore;
  readonly subdomains?: SubdomainObservationRepository;
  readonly subdomainResolver?: Resolver;
  readonly usage?: UsageRepository;
  readonly retention?: RawArchiveRetentionReader;
  readonly complianceEvidence?: ComplianceEvidenceRepository;
  readonly incidents?: IncidentRepository;
  readonly incidentAbuseContacts?: AbuseContactLookup;
  readonly demoMode?: string;
  readonly channelDeliveries?: ChannelDeliveryLogStore;
  readonly managedRecords?: ManagedRecordService;
  readonly pendingChanges?: PendingChangeService;
  readonly proofDns?: ProofDnsApi;
  readonly inboundSignals?: wave27InboundSignals.InboundSignalsRepository;
  readonly inboundPosture?: wave27InboundPosture.InboundPostureApiDependencies["inboundPosture"];
  readonly inboundChannel?: wave27InboundSetup.InboundSetupHandlerDependencies["inboundChannel"];
  readonly captureWindow?: import("../features/inbound/capture-window").InboundCaptureWindowStore;
  readonly captureDisposition?: import("../features/inbound/capture-disposition").InboundCaptureDispositionStore;
  readonly inboundExtractionLoss?: import("../features/inbound/extraction-loss").InboundExtractionLossReader;
  readonly now?: () => Date;
  readonly tlsPolicyEffectiveness?: TlsPolicyEffectivenessRepository;
  readonly lockdown?: LockdownStateStore;
  readonly lockdownVerifier?: LockdownVerifier;
  readonly templateTrigger?: Omit<
    TemplateTriggerDependencies,
    "accessEnvironment" | "accessVerification"
  >;
}

const reportsPath = "/api/v1/reports";
const reportDetailPrefix = `${reportsPath}/`;
const assessmentsPath = "/api/v1/assessments";
const assessmentDetailPrefix = `${assessmentsPath}/`;
const exportPath = "/api/v1/export";
const reportSurfacePath = "/api/v1/report-surface";
const assessmentSurfacePath = "/api/v1/assessment-surface";
const sourcesPath = "/api/v1/sources";
const sourceDetailPrefix = `${sourcesPath}/`;
const tlsPath = "/api/v1/tls";
const allowedListQueryKeys = new Set(["policyDomain", "limit", "cursor"]);
const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export async function routeApiV1Request(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  const url = new URL(request.url);
  const matchedRoute = matchApiRoute(request.method, url.pathname);
  const route = matchedRoute ?? {
    method: request.method.toUpperCase(),
    path: url.pathname,
  };
  const auditRoute = matchedRoute ?? {
    method: request.method.toUpperCase(),
    path: "/api/v1/unknown",
  };
  if (request.method !== "GET" || route.path === "/api/v1/relay") {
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
    const decision = await authorize(identity, route, request);
    if (!decision.allowed) {
      const response = apiError(403, "access-denied", "Access denied");
      await recordAuditOutcome(dependencies, identity, auditRoute, url.pathname, response.status);
      return response;
    }
    const response = await dispatchApiV1Request(request, {
      ...dependencies,
      accessVerification: withVerifiedAccessIdentity(
        dependencies.accessVerification,
        request,
        identity,
      ),
    });
    if (
      request.method !== "GET" &&
      !(route.path === RECEIPT_AUTHENTICITY_REFRESH_ROUTE_PATH && response.status === 200)
    ) {
      await recordAuditOutcome(dependencies, identity, auditRoute, url.pathname, response.status);
    }
    return response;
  }
  return dispatchApiV1Request(request, dependencies);
}

async function recordAuditOutcome(
  dependencies: ApiHandlerDependencies,
  identity: Parameters<typeof accessIdentityKey>[0],
  route: ApiRouteDescriptor,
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

async function dispatchApiV1Request(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (RECEIPT_AUTHENTICITY_REFRESH_PATH_PATTERN.test(pathname)) {
    return handleReceiptAuthenticityRefresh(request, {
      accessEnvironment: dependencies.accessEnvironment,
      accessVerification: dependencies.accessVerification,
      tenantId: dependencies.tenantId,
      ...(dependencies.receiptAuthenticityRefresh === undefined
        ? {}
        : { refresh: dependencies.receiptAuthenticityRefresh }),
    });
  }
  const inboundCorrespondentsResponse = await wave27InboundCorrespondents.handle(
    request,
    dependencies,
  );
  if (inboundCorrespondentsResponse !== null) return inboundCorrespondentsResponse;
  const inboundSignalsResponse = await wave27InboundSignals.handle(request, dependencies);
  if (inboundSignalsResponse !== null) return inboundSignalsResponse;
  const inboundPostureResponse = await wave27InboundPosture.handle(request, {
    accessEnvironment: dependencies.accessEnvironment,
    accessVerification: dependencies.accessVerification,
    tenantId: dependencies.tenantId,
    ...(dependencies.inboundExtractionLoss === undefined
      ? {}
      : { inboundExtractionLoss: dependencies.inboundExtractionLoss }),
    ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
    ...(dependencies.inboundPosture === undefined
      ? {}
      : { inboundPosture: dependencies.inboundPosture }),
  });
  if (inboundPostureResponse !== null) return inboundPostureResponse;
  const captureWindowResponse = await wave51InboundCapture.handle(request, dependencies);
  if (captureWindowResponse !== null) return captureWindowResponse;
  const captureDispositionResponse = await wave52InboundCaptureDisposition.handle(
    request,
    dependencies,
  );
  if (captureDispositionResponse !== null) return captureDispositionResponse;
  const inboundSetupResponse = await wave27InboundSetup.handle(request, dependencies);
  if (inboundSetupResponse !== null) return inboundSetupResponse;
  const bimiReportingResponse = await wave27BimiReporting.handle(request, dependencies);
  if (bimiReportingResponse !== null) return bimiReportingResponse;
  const findings = await lookalikes.handle(request, dependencies);
  if (findings) return findings;
  const hostedSpfResponse = await wave27HostedSpf.handle(request, dependencies);
  if (hostedSpfResponse !== null) return hostedSpfResponse;
  const initialMtaStsResponse = await wave57InitialMtaSts.handle(request, dependencies);
  if (initialMtaStsResponse !== null) return initialMtaStsResponse;
  const relayResponse = await wave27Relay.handle(request, dependencies);
  if (relayResponse !== null) return relayResponse;
  const probeResponse = await wave27Probe.handle(request, dependencies);
  if (probeResponse !== null) return probeResponse;
  const rolesResponse = await wave24Roles.handle(request, dependencies);
  if (rolesResponse !== null) return rolesResponse;
  const auditResponse = await wave24Audit.handle(request, dependencies);
  if (auditResponse !== null) return auditResponse;
  const sourceEntitiesResponse = await wave24SourceEntities.handle(request, dependencies);
  if (sourceEntitiesResponse !== null) return sourceEntitiesResponse;
  const usageResponse = await wave24Usage.handle(request, dependencies);
  if (usageResponse !== null) return usageResponse;
  const retentionResponse = await wave24Retention.handle(request, dependencies);
  if (retentionResponse !== null) return retentionResponse;
  const registrationResponse = await wave24Registration.handle(request, dependencies);
  if (registrationResponse !== null) return registrationResponse;
  const dependenciesResponse = await wave24Dependencies.handle(request, dependencies);
  if (dependenciesResponse !== null) return dependenciesResponse;
  const dkimKeysResponse = await wave24DkimKeys.handle(request, dependencies);
  if (dkimKeysResponse !== null) return dkimKeysResponse;
  const reporterCoverageResponse = await wave24ReporterCoverage.handle(request, dependencies);
  if (reporterCoverageResponse !== null) return reporterCoverageResponse;
  const subdomainsResponse = await wave24Subdomains.handle(request, dependencies);
  if (subdomainsResponse !== null) return subdomainsResponse;
  const spfActivityResponse = await wave24SpfActivity.handle(request, dependencies);
  if (spfActivityResponse !== null) return spfActivityResponse;
  const setupJourneyResponse = await wave24SetupJourney.handle(request, dependencies);
  if (setupJourneyResponse !== null) return setupJourneyResponse;
  const lockdownResponse = await wave24Lockdown.handle(request, dependencies);
  if (lockdownResponse !== null) return lockdownResponse;
  const tlsPolicyEffectivenessResponse = await wave24TlsPolicyEffectiveness.handle(
    request,
    dependencies,
  );
  if (tlsPolicyEffectivenessResponse !== null) return tlsPolicyEffectivenessResponse;
  const hostedBimiResponse = await wave24HostedBimi.handle(request, dependencies);
  if (hostedBimiResponse !== null) return hostedBimiResponse;
  const managedRecordsResponse = await wave24ManagedRecords.handle(request, dependencies);
  if (managedRecordsResponse !== null) return managedRecordsResponse;
  const incidentsResponse = await wave24Incidents.handle(request, dependencies);
  if (incidentsResponse !== null) return incidentsResponse;
  const complianceEvidenceResponse = await wave24ComplianceEvidence.handle(request, dependencies);
  if (complianceEvidenceResponse !== null) return complianceEvidenceResponse;
  const channelDeliveriesResponse = await wave24ChannelDeliveries.handle(request, dependencies);
  if (channelDeliveriesResponse !== null) return channelDeliveriesResponse;
  const searchResponse = await wave24Search.handle(request, dependencies);
  if (searchResponse !== null) return searchResponse;
  const spamCheckResponse = await wave24SpamCheck.handle(request, dependencies);
  if (spamCheckResponse !== null) return spamCheckResponse;
  const pendingChangesResponse = await wave24PendingChanges.handle(request, dependencies);
  if (pendingChangesResponse !== null) return pendingChangesResponse;
  const proofDnsResponse = await wave28ProofDns.handle(request, dependencies);
  if (proofDnsResponse !== null) return proofDnsResponse;
  const instanceResponse = await wave24Instance.handle(request, dependencies);
  if (instanceResponse !== null) return instanceResponse;
  if (isDomainsPath(pathname)) {
    return handleDomainsRequest(request, dependencies);
  }
  if (isScheduledExportsPath(pathname)) {
    return handleScheduledExportsRequest(request, {
      accessEnvironment: dependencies.accessEnvironment,
      accessVerification: dependencies.accessVerification,
      tenantId: dependencies.tenantId,
      ...(dependencies.scheduledExports === undefined
        ? {}
        : { exports: dependencies.scheduledExports }),
    });
  }
  if (pathname === TEMPLATE_TRIGGER_PATH) {
    if (dependencies.templateTrigger === undefined) {
      return apiError(500, "configuration-error", "Internal configuration error");
    }
    return handleTemplateTriggerRequest(request, {
      accessEnvironment: dependencies.accessEnvironment,
      accessVerification: dependencies.accessVerification,
      ...dependencies.templateTrigger,
    });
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
  if (pathname === DIAGNOSTICS_PATH || pathname === DIAGNOSTICS_COUNTER_REBUILD_PATH) {
    return handleDiagnosticsRequest(request, dependencies);
  }
  if (pathname === ROLLOUT_PATH) {
    return handleRolloutRequest(request, dependencies);
  }
  if (pathname === REPORT_IMPORT_PATH || pathname === REPORT_REPROCESS_PATH) {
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
  if (pathname === SYNTHETIC_TRIAGE_CONTROL_PATH) {
    return handleSyntheticTriageControlRequest(request, {
      accessEnvironment: dependencies.accessEnvironment,
      accessVerification: dependencies.accessVerification,
      tenantId: dependencies.tenantId,
      ...(dependencies.syntheticTriageControls === undefined
        ? {}
        : { triageControls: dependencies.syntheticTriageControls }),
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
  if (/^\/api\/v1\/reports\/[^/]+\/(?:raw|evidence)$/u.test(pathname)) {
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
  if (pathname.startsWith(sourceDetailPrefix) && pathname.endsWith("/observations")) {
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
  return apiError(404, "route-not-found", "API route not found");
}

function matchApiRoute(method: string, pathname: string): ApiRouteDescriptor | null {
  return API_V1_ROUTES.find((route) => matchesApiRoute(route, method, pathname)) ?? null;
}

function matchesApiRoute(route: ApiRouteDescriptor, method: string, pathname: string): boolean {
  if (route.method !== method.toUpperCase()) return false;
  const expected = route.path.split("/").filter(Boolean);
  const actual = pathname.split("/").filter(Boolean);
  return (
    expected.length === actual.length &&
    expected.every((part, index) => part.startsWith(":") || part === actual[index])
  );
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
    if (request.body !== null) return invalidRequest();
    const query = assessmentListQueryFromUrl(new URL(request.url));
    if (query === null) return invalidRequest();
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
    if ([...url.searchParams].length !== 0) return invalidRequest();
    if (!isJsonContentType(request.headers.get("content-type"))) {
      return invalidRequest();
    }
    const policyDomain = await policyDomainFromAssessmentBody(request);
    if (policyDomain === null) return invalidRequest();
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
    return invalidRequest();
  }

  const query = reportListQueryFromUrl(new URL(request.url));
  if (query === null) {
    return invalidRequest();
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
      ? apiError(404, "resource-not-found", "Report not found")
      : apiSuccess({ report });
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

  const policyDomain = normalizedDomain(policyDomains[0]);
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
      normalizedDomain(parsed.policyDomain) === parsed.policyDomain &&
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

async function policyDomainFromAssessmentBody(request: Request): Promise<string | null> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return null;
  }
  if (!isRecord(value) || Object.keys(value).length !== 1) return null;
  return normalizedDomain(typeof value.policyDomain === "string" ? value.policyDomain : undefined);
}

function normalizedDomain(value: string | undefined): string | null {
  if (value === undefined) return null;
  const normalized = value.toLowerCase();
  if (normalized.length === 0 || normalized.length > 253) return null;
  const labels = normalized.split(".");
  return labels.every((label) => domainLabelPattern.test(label)) ? normalized : null;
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

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}

export { apiAccessErrorResponse } from "./http";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
