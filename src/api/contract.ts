// The contract API handler modules share: how a route is described, what the router hands a
// handler, and the three errors every module answers with. Modules import this, never the router.

import type { ChannelDeliveryLogStore } from "../alerting/channels/delivery-log";
import type { AuditEventStore } from "../audit/recorder";
import type { DependencyStateStore } from "../dns/dependencies";
import type { ManagedRecordService } from "../dns/managed-records";
import type { ComplianceEvidenceRepository } from "../features/compliance/repository";
import type { AbuseContactLookup, IncidentRepository } from "../features/incidents";
import type { PendingChangeService } from "../features/pending-changes";
import type { ReportsFeatureRepository } from "../features/reports/models";
import type { SubdomainObservationRepository } from "../features/subdomains/repository";
import type { TlsPolicyEffectivenessRepository } from "../features/tls/policy-effectiveness";
import type { UsageRepository } from "../features/usage/repository";
import type { AccessEnvironment, AccessVerificationOptions } from "../security/access";
import type { InstanceCapabilities } from "../shared/instance-capabilities";
import type { Resolver } from "../shared/resolver";
import type { EnqueueResult } from "../shared/types";
import type { ArchiveBucket } from "../storage/archive";
import type { DkimKeyObservationStore } from "../storage/dkim-selectors";
import type { RawArchiveRetentionReader } from "../storage/raw-archive-retention";
import type { SyntheticTriageControlStore } from "../storage/synthetic-triage-control";
import type { AlertApiStore } from "./alerts";
import type { DiagnosticsHandlerDependencies } from "./diagnostics";
import type { DomainHandlerDependencies } from "./domains";
import type { ExportRepository } from "./export";
import type { FailureReportHandlerDependencies } from "./failure-reports";
import { apiError } from "./http";
import type * as wave27BimiReporting from "./modules/bimi-reporting";
import type { HostedBimiApiDependencies } from "./modules/hosted-bimi";
import type { HostedSpfApiDependencies } from "./modules/hosted-spf";
import type * as wave27InboundPosture from "./modules/inbound-posture";
import type * as wave27InboundSetup from "./modules/inbound-setup";
import type * as wave27InboundSignals from "./modules/inbound-signals";
import type { LockdownStateStore, LockdownVerifier } from "./modules/lockdown";
import type * as lookalikes from "./modules/lookalikes";
import type * as wave57InitialMtaSts from "./modules/mta-sts-initial";
import type * as wave27Probe from "./modules/probe";
import type { ProofDnsApi } from "./modules/proof-dns";
import type { RegistrationStore } from "./modules/registration";
import type * as wave27Relay from "./modules/relay";
import type { OverviewHandlerDependencies } from "./overview";
import type { ProductSurfaceDependencies } from "./product-surfaces";
import type { ReceiptAuthenticityRefreshOperation } from "./receipt-authenticity-refresh";
import type { ReportAuthenticityOverrideStore } from "./report-authenticity";
import type { ReportImportDependencies } from "./report-import";
import type { ApiAssessmentRepository, ApiReportRepository } from "./repository";
import type { RolloutHandlerDependencies } from "./rollout";
import type { ScheduledExportsApiStore } from "./scheduled-exports";
import type { TemplateTriggerDependencies } from "./template-trigger";

/** Every route binds its access rule and its handler. Only reads can skip role resolution. */
export type ApiRouteDescriptor = {
  readonly path: `/api/v1/${string}`;
  readonly handler: (
    request: Request,
    dependencies: ApiHandlerDependencies,
  ) => Promise<Response | null>;
} & (
  | {
      readonly method: "GET";
      readonly access:
        | "authenticated"
        | "with-role"
        | "operator"
        | "admin"
        | "audited-admin"
        | "admin-after-configuration";
    }
  | {
      readonly method: "POST" | "PATCH" | "PUT" | "DELETE";
      readonly access:
        | "operator"
        | "admin"
        | "non-bootstrap-operator"
        | "admin-after-configuration";
    }
);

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
  readonly capabilities?: Readonly<Partial<InstanceCapabilities>>;
  readonly channelDeliveries?: ChannelDeliveryLogStore;
  readonly managedRecords?: ManagedRecordService;
  readonly pendingChanges?: PendingChangeService;
  readonly proofDns?: ProofDnsApi;
  readonly inboundSignals?: wave27InboundSignals.InboundSignalsRepository;
  readonly inboundPosture?: NonNullable<
    wave27InboundPosture.InboundPostureApiDependencies["inboundPosture"]
  >;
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

/** The message is published text: a handler with its own wording passes it in. */
export function apiInvalidRequest(message = "Request input is invalid"): Response {
  return apiError(400, "invalid-request", message);
}

export function apiMethodNotAllowed(allow: string): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow });
}

export function apiInternalError(): Response {
  return apiError(500, "internal-error", "Internal server error");
}
