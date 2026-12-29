import type { ProviderDnsClient } from "../onboarding/provider-dns";
import type { HostedMtaStsProvisioning } from "../onboarding/hosted-mta-sts";
import {
  WorkerEntrypoint,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import {
  createAlertChannelDelivery,
  createAlertChannelRelayMailer,
  createAlertChannelTargetStore,
  createAlertChannelTestDelivery,
  createAlertDigestDelivery,
  createD1AlertChannelDatabase,
} from "../alerting/channels";
import { resolveApprovedAlertChannelHosts } from "../alerting/channels/approval";
import { createDurableChatChannelCeiling } from "../alerting/channels/channel-ceiling";
import {
  createChannelDeliveryLogStore,
  createD1ChannelDeliveryLogDatabase,
} from "../alerting/channels/delivery-log";
import { createD1AlertMaintenanceStore } from "../alerting/maintenance";
import { createAlertRepository, createD1AlertDatabase } from "../alerting/repository";
import { createPersistedTemplateTriggerResolver } from "../alerting/template-trigger-live";
import { type AlertChannelTestDelivery, createAlertApiStore } from "../api/alert-store";
import { isAlertsPath } from "../api/alerts";
import type { DelegationExitRecordInput } from "../api/domains";
import type { ApiHandlerDependencies } from "../api/contract";
import { apiAccessErrorResponse, apiError } from "../api/http";
import { createD1InboundSignalsRepository } from "../api/modules/inbound-signals";
import { isDemoModeEnabled } from "../api/modules/instance";
import type { InstanceCapabilities } from "../shared/instance-capabilities";
import {
  createD1LockdownStateStore,
  createLockdownVerifier,
  lockdownObservedMessageCount,
} from "../api/modules/lockdown";
import { createD1RegistrationStore } from "../api/modules/registration";
import {
  type AuthenticatedApiRateLimiterNamespace,
  enforceAuthenticatedApiRateLimit,
} from "../api/rate-limit";
import { createArchivedReplayEnqueuer } from "../api/report-authenticity";
import {
  createApiAssessmentRepository,
  createApiReportRepository,
  createD1TenantAssessmentStore,
  createD1TenantReportStore,
} from "../api/repository";
import { authenticateApiRequest, routeApiV1Request } from "../api/routes";
import { createAuditRecorder, createD1AuditStore } from "../audit/recorder";
import { AuthenticatedApiRateLimiter as AuthenticatedApiRateLimiterBase } from "../coordination/authenticated-api-rate-limiter";
import type { TenantCoordinator } from "../coordination/tenant-coordinator";
import { createD1DomainCleanupStore } from "../data/domain-cleanup";
import { createD1DomainSnapshotStore } from "../data/domain-snapshots";
import { createD1MonitoredDomainStore } from "../data/domains";
import { resolveDefaultTenantId, type TenantDatabase } from "../data/tenant";
import { createD1DependencyStateStore } from "../dns/dependencies";
import {
  createD1ManagedRecordRepository,
  createManagedRecordService,
  type ManagedRecordPublisher,
} from "../dns/managed-records";
import type { ReportAuthorizationDnsService } from "../dns/report-authorization-service";
import { createAssessmentFeatureRepository } from "../features/assessments";
import { createD1BimiReportingRepository } from "../features/bimi-reporting";
import { createD1ComplianceEvidenceRepository } from "../features/compliance/repository";
import { createD1DiagnosticsRepository } from "../features/diagnostics";
import { createD1ExportRepository } from "../features/export/d1-repository";
import {
  createD1ExportPersistenceDatabase,
  createD1ScheduledExportRepository,
} from "../features/exports/persistence";
import { hostedBimiDnsRecord, publicHostedBimiPath } from "../features/hosted-bimi";
import { createD1HostedBimiRepository } from "../features/hosted-bimi/repository";
import { refreshHostedSpf, createD1HostedSpfService } from "../features/hosted-spf/service";
import { createD1InboundCaptureDispositionStore } from "../features/inbound/capture-disposition";
import { createD1InboundCaptureWindowStore } from "../features/inbound/capture-window";
import { createD1InboundChannelStore } from "../features/inbound/channel";
import { createD1InboundExtractionLossReader } from "../features/inbound/extraction-loss";
import { createD1CorrespondentPostureRepository } from "../features/inbound/posture";
import { createD1IncidentRepository, createRdapAbuseContactLookup } from "../features/incidents";
import { createD1OverviewRepository } from "../features/overview";
import {
  createD1PendingChangeStore,
  createPendingChangeService,
  type PendingChangeWorkflowParams,
} from "../features/pending-changes";
import { runPendingChangeWorkflow } from "../features/pending-changes/workflow";
import { createD1ProbeAddressStore } from "../features/probe/repository";
import { createD1RelayCredentialStore } from "../features/relay/repository";
import { createD1ReportsFeatureRepository } from "../features/reports";
import { createD1RolloutRepository } from "../features/rollout";
import { createD1SourceDatabase } from "../features/sources/repository";
import { createD1SubdomainObservationRepository } from "../features/subdomains/repository";
import { createD1TlsRptAnalyticsRepository } from "../features/tls/analytics-repository";
import { createD1TlsPolicyEffectivenessRepository } from "../features/tls/policy-effectiveness-repository";
import {
  createUsageRepository,
  type UsageArchiveBucket,
  type UsageCache,
} from "../features/usage/repository";
import { isSourceAvailabilityPath, sourceAvailabilityResponse } from "../legal/source-availability";
import {
  createMtaStsInitialPreparationService,
  MtaStsInitialMxUnavailableError,
} from "../mta-sts/initial-preparation";
import {
  createHostedMtaStsDnsWriter,
  createMtaStsPublicationService,
  MtaStsPublicationCoordinator as MtaStsPublicationCoordinatorBase,
  type MtaStsDiscoveryPublisher,
} from "../mta-sts/publication";
import { createD1MtaStsPolicyRepository } from "../mta-sts/repository";
import { type OtlpExportEnvironment, observeDirectOtlp } from "../observability";
import {
  createDelegationExitBundle,
  type DelegationExitBundle,
} from "../onboarding/delegation-exit";
import type { VersionedR2Bucket } from "../reference-data/versioned-r2";
import {
  AccessConfigurationError,
  type AccessEnvironment,
  AccessTokenMissingError,
  type AccessVerificationOptions,
  authenticateAccessRequest,
  type ResolvedAccessEnvironment,
  resolveAccessEnvironment,
  resolveStoreFirstSecret,
  type SecretSource,
  type SecretStoreBinding,
  withVerifiedAccessIdentity,
} from "../security/access";
import { createLogger, createOperationContext, type OperationContext } from "../shared/logging";
import { createResolver } from "../shared/resolver";
import type { IngestMessage } from "../shared/types";
import type { ArchiveBucket } from "../storage/archive";
import {
  createD1DkimKeyObservationDatabase,
  createD1MonitoredDkimSelectorStore,
  createDkimKeyObservationStore,
  persistDkimKeyObservations,
} from "../storage/dkim-selectors";
import {
  createD1FailureRetentionDatabase,
  purgeFailureReport,
  purgeFailureReportsForDomain,
} from "../storage/failure-retention";
import {
  createD1RawArchiveRetentionDatabase,
  createRawArchiveRetentionReader,
} from "../storage/raw-archive-retention";
import { refreshReceiptAuthenticity } from "../storage/receipt-authenticity-refresh";
import { createD1SyntheticTriageControlStore } from "../storage/synthetic-triage-control";

export { default as ChatProductEntrypoint } from "../integrations/chat/product-entrypoint";
export type { Finding, ReportType } from "../shared/types";
export class AuthenticatedApiRateLimiter extends AuthenticatedApiRateLimiterBase {}
export class MtaStsPublicationCoordinator extends MtaStsPublicationCoordinatorBase {}

/** Internal processor binding. Only the app owns the approval workflow and DNS publishers. */
export class PendingChangeDetector extends WorkerEntrypoint<AppEnvironment> {
  async detect(tenantId: string, domain: string): Promise<number> {
    const { DB, PENDING_CHANGES_WORKFLOW } = this.env;
    if (
      !DB ||
      !PENDING_CHANGES_WORKFLOW ||
      tenantId !== resolveDefaultTenantId(this.env.DEFAULT_TENANT_ID)
    )
      throw new Error("Pending detection unavailable");
    const service = createPendingChangeService({
      store: createD1PendingChangeStore(DB),
      managedRecords: createManagedRecordService(
        createD1ManagedRecordRepository(DB as D1Database),
        managedRecordPublishers(this.env, tenantId),
      ),
      audit: createAuditRecorder({ tenantId, audit: createD1AuditStore(DB) }),
      workflow: PENDING_CHANGES_WORKFLOW,
    });
    return (await service.detect(tenantId, domain, "system")).length;
  }
}

export class PendingChangeWorkflow extends WorkflowEntrypoint<
  AppEnvironment,
  PendingChangeWorkflowParams
> {
  override run(
    event: WorkflowEvent<PendingChangeWorkflowParams>,
    step: WorkflowStep,
  ): Promise<"verified" | "declined" | "expired"> {
    const database = this.env.DB;
    if (database === undefined) {
      return Promise.reject(new Error("pending change workflow database is not configured"));
    }
    const tenantId = event.payload.tenantId;
    const managedRecords = createManagedRecordService(
      createD1ManagedRecordRepository(database as D1Database),
      managedRecordPublishers(this.env, tenantId),
    );
    const service = createPendingChangeService({
      store: createD1PendingChangeStore(database),
      managedRecords,
      audit: createAuditRecorder({ tenantId, audit: createD1AuditStore(database) }),
    });
    return runPendingChangeWorkflow(service, event, step);
  }
}

interface ExactValueDnsRpc {
  applyExactValue(input: {
    readonly operationId: string;
    readonly tenantId: string;
    readonly name: string;
    readonly type: string;
    readonly expectedCurrent: readonly string[];
    readonly proposed: readonly string[];
  }): Promise<{
    readonly status:
      | "verified"
      | "already-verified"
      | "denied"
      | "conflict"
      | "stale-current"
      | "unavailable";
  }>;
  readBack(input: {
    readonly name: string;
    readonly type: string;
  }): Promise<
    | { readonly status: "verified"; readonly values: readonly string[] }
    | { readonly status: "denied" | "unavailable" }
  >;
  proofScratchWrite(input: {
    readonly name: string;
    readonly type: "TXT";
    readonly value: string;
  }): Promise<{
    readonly status:
      | "verified"
      | "already-verified"
      | "denied"
      | "conflict"
      | "stale-current"
      | "unavailable";
  }>;
  proofTeardown(input: { readonly name: string; readonly type: "TXT" }): Promise<{
    readonly status:
      | "verified"
      | "already-verified"
      | "denied"
      | "conflict"
      | "stale-current"
      | "unavailable";
  }>;
  proofHostedSpfFixtureTeardown(input: { readonly policyDomain: string }): Promise<{
    readonly status:
      | "verified"
      | "already-verified"
      | "denied"
      | "conflict"
      | "stale-current"
      | "unavailable";
  }>;
}

function managedRecordPublishers(
  env: AppEnvironment,
  tenantId: string,
): readonly ManagedRecordPublisher[] {
  const candidate = env.REPORT_AUTH_DNS;
  const reportingDomain = env.REPORTING_DOMAIN?.trim().toLowerCase().replace(/\.$/u, "") ?? "";
  if (
    candidate === undefined ||
    typeof candidate.applyExactValue !== "function" ||
    typeof candidate.readBack !== "function" ||
    reportingDomain === ""
  )
    return [];
  const rpc = candidate as ReportAuthorizationDnsService & ExactValueDnsRpc;
  return [
    {
      tenantId,
      recordKind: "external-authorization",
      owns: (record) =>
        record.recordType === "TXT" &&
        (record.recordName === reportingDomain ||
          record.recordName.toLowerCase().endsWith(`.${reportingDomain}`)),
      async apply(input) {
        const result = await rpc.applyExactValue({
          operationId: input.operationId,
          tenantId,
          name: input.recordName,
          type: input.recordType,
          expectedCurrent: input.expectedCurrentValues,
          proposed: input.proposedValues,
        });
        if (result.status !== "verified" && result.status !== "already-verified") {
          throw new Error(`exact-value DNS publication ${result.status}`);
        }
        const read = await rpc.readBack({ name: input.recordName, type: input.recordType });
        if (read.status !== "verified" || !sameDnsValues(read.values, input.proposedValues)) {
          throw new Error("exact-value DNS publication read-back did not match");
        }
        return { status: result.status, observedValues: read.values };
      },
    },
  ];
}

function sameDnsValues(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    [...left].sort().every((value, index) => value === [...right].sort()[index])
  );
}

const logger = createLogger("app");

interface AppEnvironment extends AccessEnvironment, OtlpExportEnvironment {
  ASSETS?: Pick<Fetcher, "fetch">;
  DB?: TenantDatabase;
  DEFAULT_TENANT_ID?: string;
  DEMO_MODE?: string;
  REPORTING_DOMAIN?: string;
  PROVIDER_DNS?: ProviderDnsClient;
  HOSTED_MTA_STS_DELEGATION_DOMAIN?: string;
  HOSTED_MTA_STS_PROVISIONING?: { read(domain: string): Promise<HostedMtaStsProvisioning> };
  DNS_RESOLVER_PRIMARY?: string;
  DNS_RESOLVER_SECONDARY?: string;
  DNS_RESOLVER_FETCH?: typeof fetch;
  ALLOW_INSECURE_LOCAL_RESOLVER?: string;
  REPORT_AUTH_DNS?: ReportAuthorizationDnsService &
    Partial<ExactValueDnsRpc> &
    Partial<MtaStsDiscoveryPublisher>;
  TENANT_COORDINATOR?: DurableObjectNamespace<TenantCoordinator>;
  MTA_STS_PUBLICATION_COORDINATOR?: DurableObjectNamespace<MtaStsPublicationCoordinator>;
  ARCHIVE?: ArchiveBucket;
  HOSTED_ASSETS?: R2Bucket;
  CACHE?: UsageCache;
  REFERENCE_DATA?: VersionedR2Bucket;
  INGEST_QUEUE?: { send(message: IngestMessage): Promise<unknown> };
  MAX_RAW_REPORT_BYTES?: string;
  EMAIL?: SendEmail;
  NOTIFICATION_FROM_ADDRESS?: string;
  WEBHOOK_SIGNING_SECRET?: string;
  WEBHOOK_SIGNING_SECRET_STORE?: SecretStoreBinding;
  ALERT_CHANNEL_APPROVED_HOSTS?: string;
  ALERT_CHANNEL_APPROVED_HOSTS_STORE?: SecretStoreBinding;
  APPLICATION_BASE_URL?: string;
  RAW_ARCHIVE_RETENTION_DAYS?: string;
  AUTHENTICATED_API_RATE_LIMITER?: AuthenticatedApiRateLimiterNamespace;
  PENDING_CHANGES_WORKFLOW?: Workflow;
  PUBLIC_HOSTED_ASSET_ORIGIN?: string;
  RELAY_ENABLED?: string;
}

export interface AppScheduledDependencies {
  readonly authorizationDns?: Pick<ReportAuthorizationDnsService, "processDue">;
}

export async function loadDelegationExitBundle(
  database: D1Database,
  hostedOrigin: string | undefined,
  tenantId: string,
  domain: string,
  records: DelegationExitRecordInput,
): Promise<DelegationExitBundle | null> {
  const [current, hosted] = await Promise.all([
    createD1MtaStsPolicyRepository(database).findCurrent(tenantId, domain),
    createD1HostedBimiRepository(database).find(tenantId, domain),
  ]);
  const publishedAt = normalizePublishedAt(current?.publishedAt);
  if (current === null || publishedAt === null) {
    return null;
  }
  const normalizedHostedOrigin = hostedOrigin?.trim();
  const hostedBimi =
    hosted?.logoKey === null ||
    hosted?.logoKey === undefined ||
    hosted.certificateKey === null ||
    hosted.certificateKey === undefined ||
    normalizedHostedOrigin === undefined ||
    normalizedHostedOrigin === ""
      ? null
      : {
          record: hostedBimiDnsRecord(normalizedHostedOrigin, domain),
          logoUrl: new URL(publicHostedBimiPath(domain, "logo"), normalizedHostedOrigin).href,
          certificateUrl: new URL(
            publicHostedBimiPath(domain, "certificate"),
            normalizedHostedOrigin,
          ).href,
        };
  return createDelegationExitBundle({
    domain,
    ...records,
    ...(hostedBimi === null ? {} : { hostedBimi }),
    mtaStsPolicy: {
      id: current.document.policyId,
      mode: current.document.mode,
      maxAgeSeconds: current.document.maxAge,
      mxPatterns: current.document.mxPatterns,
      publishedAt,
    },
    changeHistory: [
      {
        at: publishedAt,
        kind: "mta-sts-policy",
        action: "published",
        summary: "Current published MTA-STS policy exported.",
      },
    ],
  });
}

function normalizePublishedAt(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(trimmed)) {
    return Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{3})?$/u.test(trimmed)) {
    const normalized = `${trimmed.replace(" ", "T")}Z`;
    return Number.isFinite(Date.parse(normalized)) ? normalized : null;
  }
  return null;
}

export async function handleAppScheduled(
  env: AppEnvironment,
  dependencies: AppScheduledDependencies = {},
): Promise<void> {
  const authorizationDns = dependencies.authorizationDns ?? (await reportAuthorizationDnsFor(env));
  if (authorizationDns === undefined || authorizationDns === null) {
    throw new Error("Authorization cleanup schedule is not configured.");
  }
  const result = await authorizationDns.processDue();
  if (
    env.REPORT_AUTH_DNS?.applyExactValue &&
    env.REPORT_AUTH_DNS.readBack &&
    env.REPORTING_DOMAIN &&
    env.DNS_RESOLVER_PRIMARY &&
    env.DNS_RESOLVER_SECONDARY
  ) {
    const database = env.DB as D1Database;
    await refreshHostedSpf(
      database,
      resolveDefaultTenantId(env.DEFAULT_TENANT_ID),
      createD1HostedSpfService({
        database,
        reportingDomain: env.REPORTING_DOMAIN,
        publisher: env.REPORT_AUTH_DNS as ExactValueDnsRpc,
        resolver: createResolver({
          primaryEndpoint: env.DNS_RESOLVER_PRIMARY,
          secondaryEndpoint: env.DNS_RESOLVER_SECONDARY,
        }),
      }),
    );
  }
  if (result.unavailable > 0) {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "authorization-cleanup-unavailable",
        worker: "app",
        processed: result.processed,
        unavailable: result.unavailable,
      }),
    );
  }
}

export interface AppRequestOptions {
  readonly capabilities?: Readonly<Partial<InstanceCapabilities>>;
}

export async function handleAppRequest(
  request: Request,
  env: AppEnvironment,
  verification: AccessVerificationOptions = {},
  options: AppRequestOptions = {},
): Promise<Response> {
  const context = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
  const url = new URL(request.url);

  if (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/")) {
    const demoMode = isDemoModeEnabled(env.DEMO_MODE);
    const tenantId = demoMode ? "demo" : resolveDefaultTenantId(env.DEFAULT_TENANT_ID);
    let identity;
    let accessEnvironment: ResolvedAccessEnvironment;
    try {
      accessEnvironment = {
        ...(await resolveAccessEnvironment({ ...env, DEFAULT_TENANT_ID: tenantId })),
        DEFAULT_TENANT_ID: tenantId,
      };
      identity = await authenticateApiRequest(request, accessEnvironment, verification);
    } catch (error) {
      if (error instanceof AccessConfigurationError) {
        logAccessConfigurationError(error, context);
      }
      return apiAccessErrorResponse(error);
    }
    const rateLimitRejection = await enforceAuthenticatedApiRateLimit(
      identity,
      env.AUTHENTICATED_API_RATE_LIMITER,
    );
    if (rateLimitRejection !== null) return rateLimitRejection;
    if (env.DB === undefined) {
      return apiError(500, "configuration-error", "Internal configuration error");
    }
    const database = env.DB;
    const verifiedAccessVerification = withVerifiedAccessIdentity(verification, request, identity);
    const coordinator = env.TENANT_COORDINATOR?.getByName(tenantId) ?? undefined;
    const assessmentRepository = createApiAssessmentRepository(
      createD1TenantAssessmentStore(env.DB),
    );
    const alertRepository = createAlertRepository(createD1AlertDatabase(env.DB as D1Database));
    const domains = createD1MonitoredDomainStore(env.DB);
    const mtaStsRepository = createD1MtaStsPolicyRepository(env.DB as D1Database);
    const snapshots = createD1DomainSnapshotStore(env.DB as D1Database);
    const primaryEndpoint = env.DNS_RESOLVER_PRIMARY;
    const secondaryEndpoint = env.DNS_RESOLVER_SECONDARY;
    let alerts: ReturnType<typeof createAlertApiStore> | undefined;
    if (isAlertsPath(url.pathname)) {
      try {
        alerts = await alertApiStore(env, alertRepository, coordinator);
      } catch (error) {
        if (error instanceof AccessConfigurationError) {
          logAccessConfigurationError(error, context);
        }
        return apiError(500, "configuration-error", "Internal configuration error");
      }
    }
    const authorizationDns = lazyReportAuthorizationDnsFor(env);
    const reportImport = reportImportFor(env);
    const reportSurfaces = createD1ReportsFeatureRepository(env.DB);
    const archive = env.ARCHIVE;
    const templateTrigger = templateTriggerFor(env, env.DB, tenantId, alertRepository, context);
    const scheduledExports =
      archive === undefined
        ? undefined
        : createD1ScheduledExportRepository(
            createD1ExportPersistenceDatabase(env.DB as D1Database),
            archive as R2Bucket,
          );
    const reportingDomain = env.REPORTING_DOMAIN?.trim();
    const resolverEndpoints =
      primaryEndpoint === undefined || secondaryEndpoint === undefined
        ? null
        : {
            primaryEndpoint,
            secondaryEndpoint,
            allowInsecureLoopback: env.ALLOW_INSECURE_LOCAL_RESOLVER === "true",
            ...(env.DNS_RESOLVER_FETCH === undefined ? {} : { fetch: env.DNS_RESOLVER_FETCH }),
          };
    const hostedSpf =
      reportingDomain === undefined ||
      reportingDomain === "" ||
      env.REPORT_AUTH_DNS === undefined ||
      typeof env.REPORT_AUTH_DNS.applyExactValue !== "function" ||
      typeof env.REPORT_AUTH_DNS.readBack !== "function"
        ? undefined
        : createD1HostedSpfService({
            database: env.DB as D1Database,
            reportingDomain,
            ...(resolverEndpoints ? { resolver: createResolver(resolverEndpoints) } : {}),
            publisher: env.REPORT_AUTH_DNS as ExactValueDnsRpc,
          });
    const relayEmailFrom = notificationSender(env.NOTIFICATION_FROM_ADDRESS, env.REPORTING_DOMAIN);
    const audit = createD1AuditStore(env.DB);
    const auditRecorder = createAuditRecorder({ tenantId, audit });
    const managedRecords = createManagedRecordService(
      createD1ManagedRecordRepository(env.DB as D1Database),
      managedRecordPublishers(env, tenantId),
    );
    const pendingChanges = createPendingChangeService({
      store: createD1PendingChangeStore(env.DB),
      managedRecords,
      audit: auditRecorder,
      ...(env.PENDING_CHANGES_WORKFLOW === undefined
        ? {}
        : { workflow: env.PENDING_CHANGES_WORKFLOW }),
    });
    const initialMtaSts = createMtaStsInitialPreparationService({
      repository: mtaStsRepository,
      domains,
      createResolver: () => {
        if (resolverEndpoints === null) throw new MtaStsInitialMxUnavailableError();
        return createResolver(resolverEndpoints);
      },
    });
    const mtaStsPublication =
      env.MTA_STS_PUBLICATION_COORDINATOR === undefined ||
      env.REPORT_AUTH_DNS === undefined ||
      typeof env.REPORT_AUTH_DNS.writeMtaStsDiscovery !== "function"
        ? undefined
        : createMtaStsPublicationService(
            mtaStsRepository,
            createHostedMtaStsDnsWriter(env.REPORT_AUTH_DNS as MtaStsDiscoveryPublisher),
            { coordinator: env.MTA_STS_PUBLICATION_COORDINATOR },
          );
    const response = await routeApiV1Request(request, {
      accessEnvironment,
      accessVerification: verifiedAccessVerification,
      tenantId,
      reports: createApiReportRepository(createD1TenantReportStore(env.DB)),
      syntheticTriageControls: createD1SyntheticTriageControlStore(env.DB as D1Database),
      audit,
      registration: createD1RegistrationStore(env.DB),
      dependencyStates: createD1DependencyStateStore(env.DB),
      dkimKeys: createDkimKeyObservationStore(
        createD1DkimKeyObservationDatabase(env.DB as D1Database),
      ),
      monitoredDkimSelectors: createD1MonitoredDkimSelectorStore(env.DB),
      persistDkimKeyObservations: (snapshot) =>
        persistDkimKeyObservations(env.DB as D1Database, snapshot),
      subdomains: createD1SubdomainObservationRepository(env.DB as D1Database),
      ...(archive === undefined || env.CACHE === undefined
        ? {}
        : {
            usage: createUsageRepository({
              sharedBindings: true,
              database: env.DB as D1Database,
              archive: archive as ArchiveBucket & UsageArchiveBucket,
              cache: env.CACHE,
            }),
          }),
      retention: createRawArchiveRetentionReader(
        createD1RawArchiveRetentionDatabase(env.DB as D1Database),
        env.RAW_ARCHIVE_RETENTION_DAYS,
      ),
      complianceEvidence: createD1ComplianceEvidenceRepository(env.DB),
      incidents: createD1IncidentRepository(env.DB),
      incidentAbuseContacts: createRdapAbuseContactLookup(),
      ...(env.DEMO_MODE === undefined ? {} : { demoMode: env.DEMO_MODE }),
      ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
      channelDeliveries: createChannelDeliveryLogStore(
        createD1ChannelDeliveryLogDatabase(env.DB as D1Database),
      ),
      managedRecords,
      pendingChanges,
      ...(env.PROVIDER_DNS ? { providerDns: env.PROVIDER_DNS } : {}),
      ...(env.HOSTED_MTA_STS_DELEGATION_DOMAIN
        ? { hostedDelegationDomain: env.HOSTED_MTA_STS_DELEGATION_DOMAIN }
        : {}),
      ...(env.HOSTED_MTA_STS_PROVISIONING
        ? {
            hostedProvisioning: env.HOSTED_MTA_STS_PROVISIONING.read.bind(
              env.HOSTED_MTA_STS_PROVISIONING,
            ),
          }
        : {}),
      ...(env.REPORT_AUTH_DNS !== undefined &&
      typeof env.REPORT_AUTH_DNS.proofScratchWrite === "function" &&
      typeof env.REPORT_AUTH_DNS.proofTeardown === "function"
        ? { proofDns: env.REPORT_AUTH_DNS as ExactValueDnsRpc }
        : {}),
      bimiReporting: createD1BimiReportingRepository(env.DB),
      ...(hostedSpf === undefined ? {} : { hostedSpf }),
      relayCredentials: createD1RelayCredentialStore(env.DB as D1Database),
      ...(env.RELAY_ENABLED === undefined ? {} : { relayEnabled: env.RELAY_ENABLED }),
      ...(env.EMAIL === undefined || relayEmailFrom === ""
        ? {}
        : {
            relayMailer: createAlertChannelRelayMailer({
              email: env.EMAIL,
              emailFrom: relayEmailFrom,
            }),
          }),
      probes: createD1ProbeAddressStore(env.DB as D1Database),
      ...(reportingDomain === undefined || reportingDomain === "" ? {} : { reportingDomain }),
      inboundSignals: createD1InboundSignalsRepository(env.DB),
      inboundPosture: createD1CorrespondentPostureRepository(env.DB as D1Database),
      inboundChannel: createD1InboundChannelStore(env.DB),
      captureWindow: createD1InboundCaptureWindowStore(env.DB as D1Database),
      captureDisposition: createD1InboundCaptureDispositionStore(env.DB as D1Database),
      inboundExtractionLoss: createD1InboundExtractionLossReader(env.DB as D1Database),
      lookalikeDatabase: env.DB as D1Database,
      hostedBimiRepository: createD1HostedBimiRepository(env.DB as D1Database),
      ...(env.HOSTED_ASSETS === undefined ? {} : { hostedBimiAssets: env.HOSTED_ASSETS }),
      ...(env.PUBLIC_HOSTED_ASSET_ORIGIN === undefined
        ? {}
        : { hostedBimiPublicBaseUrl: env.PUBLIC_HOSTED_ASSET_ORIGIN }),
      ...(reportingDomain === undefined || reportingDomain === ""
        ? {}
        : {
            lockdown: createD1LockdownStateStore(env.DB as D1Database, reportingDomain),
          }),
      ...(reportingDomain === undefined || reportingDomain === "" || resolverEndpoints === null
        ? {}
        : {
            lockdownVerifier: createLockdownVerifier({
              resolver: createResolver(resolverEndpoints),
              observedMessageCount: (scopeTenantId, policyDomain) =>
                lockdownObservedMessageCount(database, scopeTenantId, policyDomain, new Date()),
            }),
          }),
      assessments: assessmentRepository,
      reportSurfaces,
      failureReports: reportSurfaces,
      ...(archive === undefined
        ? {}
        : {
            purgeReport: (scopeTenantId: string, reportId: number) =>
              purgeFailureReport({
                database: createD1FailureRetentionDatabase(env.DB as D1Database),
                archive,
                tenantId: scopeTenantId,
                reportId,
              }),
            purgeDomain: (scopeTenantId: string, policyDomain: string, limit: number) =>
              purgeFailureReportsForDomain({
                database: createD1FailureRetentionDatabase(env.DB as D1Database),
                archive,
                tenantId: scopeTenantId,
                policyDomain,
                limit,
              }),
          }),
      reportEvidence: reportSurfaces,
      ...(archive === undefined ? {} : { archive }),
      sourceSurfaces: createD1SourceDatabase(env.DB as D1Database),
      assessmentSurfaces: createAssessmentFeatureRepository(assessmentRepository, env.DB),
      tlsSurfaces: createD1TlsRptAnalyticsRepository(env.DB),
      tlsPolicyEffectiveness: createD1TlsPolicyEffectivenessRepository(env.DB),
      diagnostics: createD1DiagnosticsRepository(env.DB),
      rollout: createD1RolloutRepository(
        env.DB as D1Database,
        env.REFERENCE_DATA,
        undefined,
        reportingDomain,
      ),
      ...(alerts === undefined ? {} : { alerts }),
      ...(reportingDomain === undefined || reportingDomain === ""
        ? {}
        : {
            overview: createD1OverviewRepository({
              database: env.DB,
              domains,
              snapshots,
              alerts: alertRepository,
              reportingDomain,
            }),
          }),
      exports: createD1ExportRepository(env.DB),
      ...(scheduledExports === undefined ? {} : { scheduledExports }),
      ...(reportImport === undefined ? {} : { reportImport }),
      ...(reportImport === undefined || resolverEndpoints === null
        ? {}
        : {
            receiptAuthenticityRefresh: async (input) => {
              const result = await refreshReceiptAuthenticity({
                ...input,
                database,
                archive: reportImport.archive,
                resolver: createResolver(resolverEndpoints),
                maxRawBytes: reportImport.maxRawBytes,
              });
              if (result.status === "applied" && result.replayReference !== null) {
                try {
                  await createArchivedReplayEnqueuer({
                    archive: reportImport.archive,
                    queue: reportImport.queue,
                  })(result.replayReference);
                } catch {
                  /* The pending replay outbox remains durable for scheduled retry. */
                }
              }
              return result;
            },
          }),
      ...(templateTrigger === undefined ? {} : { templateTrigger }),
      domains,
      snapshots,
      cleanup: createD1DomainCleanupStore(env.DB as D1Database),
      ...(authorizationDns === null ? {} : { authorizationDns }),
      loadDelegationExitBundle: (scopeTenantId, policyDomain, records) =>
        loadDelegationExitBundle(
          env.DB as D1Database,
          env.PUBLIC_HOSTED_ASSET_ORIGIN,
          scopeTenantId,
          policyDomain,
          records,
        ),
      ...(reportingDomain === undefined || reportingDomain === "" ? {} : { reportingDomain }),
      ...(resolverEndpoints === null
        ? {}
        : {
            subdomainResolver: createResolver(resolverEndpoints),
            createVerificationResolver: (): ReturnType<typeof createResolver> =>
              createResolver(resolverEndpoints),
          }),
      initialMtaSts,
      ...(mtaStsPublication === undefined ? {} : { mtaStsPublication }),
      ...(coordinator === undefined ? {} : { coordinator }),
    });
    response.headers.set("x-correlation-id", context.correlationId);
    return response;
  }

  try {
    await authenticateAccessRequest(request, env, verification);
  } catch (error) {
    if (error instanceof AccessConfigurationError) {
      logAccessConfigurationError(error, context);
      return new Response("Internal configuration error", {
        status: 500,
        headers: { "x-correlation-id": context.correlationId },
      });
    }

    const status = error instanceof AccessTokenMissingError ? 401 : 403;
    logger.warn("request-rejected", context, {
      outcome: "rejected",
      httpStatus: status,
    });
    return new Response("Access denied", {
      status,
      headers: { "x-correlation-id": context.correlationId },
    });
  }

  if (url.pathname === "/__proof/environment-isolation") {
    logger.info("request-rejected", context, {
      outcome: "rejected",
      httpStatus: 404,
    });
    return new Response("Not found", {
      status: 404,
      headers: { "x-correlation-id": context.correlationId },
    });
  }

  if (isSourceAvailabilityPath(url.pathname)) {
    logger.info("request-received", context, {
      outcome: "accepted",
      httpStatus: 200,
    });
    return sourceAvailabilityResponse();
  }

  if (url.pathname === "/api/health") {
    logger.info("request-received", context, {
      outcome: "accepted",
      httpStatus: 200,
    });
    return Response.json(
      { status: "ok" },
      { headers: { "x-correlation-id": context.correlationId } },
    );
  }

  if (env.ASSETS !== undefined) {
    const response = await env.ASSETS.fetch(request);
    if (isHashedAssetPath(url.pathname) && isHtmlResponse(response)) {
      logger.warn("request-rejected", context, {
        outcome: "rejected",
        httpStatus: 404,
      });
      return new Response("Asset not found", {
        status: 404,
        headers: {
          "cache-control": "no-store",
          "x-correlation-id": context.correlationId,
        },
      });
    }
    logger.info("request-received", context, {
      outcome: "accepted",
      httpStatus: response.status,
    });
    const markers: string[] = [];
    if (isDemoModeEnabled(env.DEMO_MODE)) {
      markers.push('<meta name="trustheader-demo-mode" content="true">');
    }
    if (options.capabilities !== undefined) {
      markers.push('<meta name="trustheader-capabilities" content="restricted">');
    }
    const prepared = markers.length > 0 ? await injectHtmlHints(response, markers) : response;
    return withVersionSkewVaryHeaders(prepared);
  }

  logger.info("request-rejected", context, {
    outcome: "rejected",
    httpStatus: 404,
  });
  return new Response("Not found", {
    status: 404,
    headers: { "x-correlation-id": context.correlationId },
  });
}

const VERSION_ROUTING_VARY_HEADERS = [
  "Cloudflare-Workers-Version-Key",
  "Cloudflare-Workers-Version-Overrides",
];

function isHashedAssetPath(pathname: string): boolean {
  return pathname.startsWith("/assets/");
}

function isHtmlResponse(response: Response): boolean {
  return response.headers.get("content-type")?.toLowerCase().includes("text/html") ?? false;
}

function withVersionSkewVaryHeaders(response: Response): Response {
  if (!isHtmlResponse(response)) return response;
  const headers = new Headers(response.headers);
  const existing = (headers.get("vary") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const lower = new Set(existing.map((entry) => entry.toLowerCase()));
  for (const headerName of VERSION_ROUTING_VARY_HEADERS) {
    if (!lower.has(headerName.toLowerCase())) {
      existing.push(headerName);
      lower.add(headerName.toLowerCase());
    }
  }
  headers.set("vary", existing.join(", "));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function injectHtmlHints(response: Response, markers: readonly string[]): Promise<Response> {
  if (!response.headers.get("content-type")?.toLowerCase().includes("text/html")) return response;
  const html = await response.text();
  const missing = markers.filter((marker) => !html.includes(marker));
  if (missing.length === 0) return new Response(html, response);
  const headEnd = html.toLowerCase().indexOf("</head>");
  if (headEnd < 0) return new Response(html, response);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(`${html.slice(0, headEnd)}${missing.join("")}${html.slice(headEnd)}`, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function alertApiStore(
  env: AppEnvironment,
  repository: ReturnType<typeof createAlertRepository>,
  coordinator: DurableObjectStub<TenantCoordinator> | undefined,
): Promise<ReturnType<typeof createAlertApiStore>> {
  const database = createD1AlertDatabase(env.DB as D1Database);
  const alertHref = canonicalAlertHref(env.APPLICATION_BASE_URL);
  if (alertHref === null) {
    const unavailable: AlertChannelTestDelivery = {
      test: () => Promise.reject(new Error("Application base URL is not configured safely.")),
    };
    return createAlertApiStore(database, repository, unavailable);
  }
  // Keep signing errors first if both settings are invalid, as in the serial setup.
  const [webhookSigningSecret, approvedExternalHosts] = await Promise.allSettled([
    resolveStoreFirstSecret(env.WEBHOOK_SIGNING_SECRET_STORE, env.WEBHOOK_SIGNING_SECRET, {
      secretName: "WEBHOOK_SIGNING_SECRET",
      validate: nonBlankStoreValue,
    }),
    resolveApprovedAlertChannelHosts(env),
  ]);
  if (webhookSigningSecret.status === "rejected") throw webhookSigningSecret.reason;
  if (approvedExternalHosts.status === "rejected") throw approvedExternalHosts.reason;
  const delivery = createAlertChannelDelivery({
    channels: createAlertChannelTargetStore(createD1AlertChannelDatabase(env.DB as D1Database)),
    email:
      env.EMAIL ??
      ({
        send: () => Promise.reject(new Error("Email delivery is unavailable.")),
      } satisfies Pick<SendEmail, "send">),
    emailFrom: notificationSender(env.NOTIFICATION_FROM_ADDRESS, env.REPORTING_DOMAIN),
    alertHref,
    ...(coordinator === undefined
      ? {}
      : { chatCeiling: createDurableChatChannelCeiling(coordinator) }),
    ...(webhookSigningSecret.value === undefined || webhookSigningSecret.value === ""
      ? {}
      : { webhookSigningSecret: webhookSigningSecret.value }),
    approvedExternalHosts: approvedExternalHosts.value,
  });
  return createAlertApiStore(
    database,
    repository,
    createAlertChannelTestDelivery({
      delivery,
      attempts: repository,
    }),
    { approvedExternalHosts: approvedExternalHosts.value },
  );
}

function notificationSender(
  value: string | undefined,
  reportingDomain: string | undefined,
): string {
  const sender = value?.trim() ?? "";
  const domain = reportingDomain?.trim().toLowerCase() ?? "";
  const at = sender.lastIndexOf("@");
  const localPart = sender.slice(0, at);
  const safeLocalPart = Array.from(localPart).every((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint > 0x20 && codePoint !== 0x7f && character !== "@";
  });
  return at > 0 && safeLocalPart && sender.slice(at + 1).toLowerCase() === domain ? sender : "";
}

function canonicalAlertHref(value: string | undefined): string | null {
  if (value === undefined) return null;
  try {
    const base = new URL(value);
    if (
      base.protocol !== "https:" ||
      base.username !== "" ||
      base.password !== "" ||
      base.pathname !== "/" ||
      base.search !== "" ||
      base.hash !== ""
    ) {
      return null;
    }
    return new URL("/alerts", base).toString();
  } catch {
    return null;
  }
}

async function reportAuthorizationDnsFor(
  env: AppEnvironment,
): Promise<ReportAuthorizationDnsService | null> {
  return env.REPORT_AUTH_DNS ?? null;
}

function lazyReportAuthorizationDnsFor(
  env: AppEnvironment,
): Pick<ReportAuthorizationDnsService, "reconcile"> | null {
  if (env.REPORT_AUTH_DNS === undefined) return null;

  let service: Promise<ReportAuthorizationDnsService | null> | undefined;
  return {
    async reconcile(policyDomain) {
      service ??= reportAuthorizationDnsFor(env);
      const resolved = await service;
      return resolved === null ? { status: "unavailable" } : resolved.reconcile(policyDomain);
    },
  };
}

function logAccessConfigurationError(
  error: AccessConfigurationError,
  context: ReturnType<typeof createOperationContext>,
): void {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      event: "access-configuration-error",
      worker: "app",
      correlationId: context.correlationId,
      secretName: error.secretName,
      secretSource: error.secretSource,
      failure: error.failure,
    }),
  );
}

function nonBlankStoreValue(value: string, source: SecretSource): boolean {
  return source === "direct" || value.trim() !== "";
}

function reportImportFor(env: AppEnvironment): ApiHandlerDependencies["reportImport"] {
  const reportingDomain = env.REPORTING_DOMAIN?.trim();
  if (
    env.DB === undefined ||
    env.ARCHIVE === undefined ||
    env.INGEST_QUEUE === undefined ||
    reportingDomain === undefined ||
    reportingDomain === "" ||
    env.MAX_RAW_REPORT_BYTES === undefined
  ) {
    return undefined;
  }
  const maxRawBytes = optionalPositiveInteger(env.MAX_RAW_REPORT_BYTES);
  if (maxRawBytes === null) return undefined;
  return {
    reportingDomain,
    domains: createD1MonitoredDomainStore(env.DB),
    archive: env.ARCHIVE,
    queue: env.INGEST_QUEUE,
    maxRawBytes,
  };
}

function templateTriggerFor(
  env: AppEnvironment,
  tenantDatabase: TenantDatabase,
  tenantId: string,
  alerts: ReturnType<typeof createAlertRepository>,
  context: OperationContext,
): ApiHandlerDependencies["templateTrigger"] {
  const emailFrom = notificationSender(env.NOTIFICATION_FROM_ADDRESS, env.REPORTING_DOMAIN);
  const alertHref = canonicalAlertHref(env.APPLICATION_BASE_URL);
  if (env.EMAIL === undefined || emailFrom === "" || alertHref === null) return undefined;

  const database = tenantDatabase as D1Database;
  const channels = createAlertChannelTargetStore(createD1AlertChannelDatabase(database));
  const eventDelivery = createAlertChannelDelivery({
    channels,
    email: env.EMAIL,
    emailFrom,
    alertHref,
    approvedExternalHosts: new Set(),
  });
  const digestDelivery = createAlertDigestDelivery({
    channels,
    email: env.EMAIL,
    emailFrom,
    tenantId,
    alertHref,
    approvedExternalHosts: new Set(),
  });
  return {
    resolveTrigger: createPersistedTemplateTriggerResolver({
      tenantId,
      alerts,
      digests: createD1AlertMaintenanceStore(createD1AlertDatabase(database)),
    }),
    async resolveVerifiedEmailDelivery() {
      const channelId = await singleEnabledEmailChannelId(database, tenantId);
      return {
        async dispatch(event) {
          const result = await eventDelivery.deliver(
            channelId,
            { ...event, channelIds: [channelId] },
            {
              eventId: null,
              notificationId: `template-trigger:${crypto.randomUUID()}`,
            },
          );
          if (result.outcome !== "delivered") throw new Error("template email was not delivered");
        },
        async deliverDigest(digest) {
          const result = await digestDelivery.deliver({ ...digest, channelId });
          if (result.outcome !== "delivered") throw new Error("digest email was not delivered");
        },
      };
    },
    log(event) {
      console.log(
        JSON.stringify({
          event: "template-trigger-send",
          worker: "app",
          correlationId: context.correlationId,
          template: event.template,
          timestamp: event.timestamp,
        }),
      );
    },
  };
}

async function singleEnabledEmailChannelId(
  database: D1Database,
  tenantId: string,
): Promise<string> {
  const result = await database
    .prepare(
      `SELECT tenant_id, channel_id
       FROM alert_channel
       WHERE tenant_id = ? AND kind = 'email' AND enabled = 1
       ORDER BY channel_id
       LIMIT 2`,
    )
    .bind(tenantId)
    .all<{ tenant_id: string; channel_id: string }>();
  if (result.results.length !== 1) {
    throw new Error("a single enabled email channel is required");
  }
  const channel = result.results[0];
  if (
    channel?.tenant_id !== tenantId ||
    typeof channel.channel_id !== "string" ||
    channel.channel_id.trim() === ""
  ) {
    throw new Error("enabled email channel lookup returned an invalid row");
  }
  return channel.channel_id;
}

function optionalPositiveInteger(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function createAppHandler(
  options: AppRequestOptions = {},
): ExportedHandler<Cloudflare.AppEnv> {
  return {
    fetch(request, env, context): Promise<Response> {
      const operation = createOperationContext(
        request.headers.get("x-correlation-id") ?? undefined,
      );
      return observeDirectOtlp(
        {
          worker: "app",
          operation: "fetch",
          correlationId: operation.correlationId,
          httpMethod: request.method,
          environment: env,
          context,
        },
        (tracedEnv) =>
          handleAppRequest(
            request,
            {
              ...tracedEnv,
              TENANT_COORDINATOR:
                tracedEnv.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>,
              MTA_STS_PUBLICATION_COORDINATOR:
                tracedEnv.MTA_STS_PUBLICATION_COORDINATOR as unknown as DurableObjectNamespace<MtaStsPublicationCoordinator>,
              AUTHENTICATED_API_RATE_LIMITER:
                tracedEnv.AUTHENTICATED_API_RATE_LIMITER as unknown as AuthenticatedApiRateLimiterNamespace,
              REPORT_AUTH_DNS: tracedEnv.REPORT_AUTH_DNS as unknown as NonNullable<
                AppEnvironment["REPORT_AUTH_DNS"]
              >,
            },
            {},
            options,
          ),
      );
    },
    scheduled(_controller, env, context): Promise<void> {
      const operation = createOperationContext();
      return observeDirectOtlp(
        {
          worker: "app",
          operation: "scheduled",
          correlationId: operation.correlationId,
          environment: env,
          context,
        },
        (tracedEnv) =>
          handleAppScheduled({
            ...tracedEnv,
            TENANT_COORDINATOR:
              tracedEnv.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>,
            MTA_STS_PUBLICATION_COORDINATOR:
              tracedEnv.MTA_STS_PUBLICATION_COORDINATOR as unknown as DurableObjectNamespace<MtaStsPublicationCoordinator>,
            AUTHENTICATED_API_RATE_LIMITER:
              tracedEnv.AUTHENTICATED_API_RATE_LIMITER as unknown as AuthenticatedApiRateLimiterNamespace,
            REPORT_AUTH_DNS: tracedEnv.REPORT_AUTH_DNS as unknown as NonNullable<
              AppEnvironment["REPORT_AUTH_DNS"]
            >,
          }),
      );
    },
  };
}

export default createAppHandler();
