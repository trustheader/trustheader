import { pollGraphInbox } from "../ingest/graph";
import {
  createAlertChannelDelivery,
  createAlertChannelTargetStore,
  createD1AlertChannelDatabase,
} from "../alerting/channels";
import { resolveApprovedAlertChannelHosts } from "../alerting/channels/approval";
import { createDurableChatChannelCeiling } from "../alerting/channels/channel-ceiling";
import { shouldWakeRegistrationExpiry } from "../alerting/evaluators/registration-change";
import {
  createD1RegistrationPersistence,
  type RegistrationRefreshOutcome,
  registrationRefreshOutcomeFor,
} from "../api/modules/registration";
import { createArchivedReplayEnqueuer } from "../api/report-authenticity";
import assessmentRegistry from "../assessment";
import { createCachedResolver } from "../assessment/cache";
import {
  loadPublicSuffixIndex,
  refreshPublicSuffixIndex,
} from "../assessment/checks/dmarc/public-suffix";
import type { AssessmentExecutionContext } from "../assessment/context";
import { runScheduledLookalikeMonitoring } from "../coordination/lookalike";
import {
  assessmentScheduleDue,
  DAILY_ASSESSMENT_CRON,
  TenantCoordinator as TenantCoordinatorBase,
  TWICE_DAILY_ASSESSMENT_CRON,
} from "../coordination/tenant-coordinator";
import { createD1DomainSnapshotStore, type DomainDnsSnapshotStore } from "../data/domain-snapshots";
import { createD1MonitoredDomainStore } from "../data/domains";
import type { TenantDatabase } from "../data/tenant";
import {
  createD1DependencyStateStore,
  createDependencyMonitor,
  type DependencyState,
} from "../dns/dependencies";
import { createRdapClient, type RdapCache, type RdapClient } from "../domains/rdap";
import { lookupAsn, refreshAsnIndex } from "../enrichment/asn-index";
import { enrichObservedSource } from "../enrichment/observed-source";
import {
  loadPlatformSourceIntelligence,
  type PlatformSpfDataset,
  refreshPlatformSourceIntelligence,
} from "../enrichment/platform-refresh";
import { matchPlatformPrefix } from "../enrichment/sending-platforms";
import {
  createScheduledExportDelivery,
  type ScheduledExportAlertChannel,
} from "../features/exports/delivery";
import { sweepUnreachableExportPayloads } from "../features/exports/payload-sweep";
import {
  createD1ExportPersistenceDatabase,
  createD1ScheduledExportRepository,
} from "../features/exports/persistence";
import {
  runScheduledExports,
  type ScheduledExportProcessorResult,
} from "../features/exports/processor";
import { createD1ScheduledExportDataSource } from "../features/exports/source";
import { createD1InboundCaptureWindowStore } from "../features/inbound/capture-window";
import { createD1InboundChannelStore, type InboundChannelStore } from "../features/inbound/channel";
import { recordFirstContactSurge } from "../features/inbound/first-contact-surge";
import {
  createCorrespondentPostureScheduledHandler,
  createD1CorrespondentPostureRepository,
  createRegistryCorrespondentPostureCheckRunner,
} from "../features/inbound/posture";
import {
  createD1InboundSignalStore,
  detectInboundSignalSet,
  type InboundRdapRegistration,
} from "../features/inbound/signals";
import {
  createD1InboundAssessabilityStore,
  createTrustedInboundMxObservation,
  persistInboundNotAssessableMessage,
  persistInboundQuality,
  type TrustedInboundMxObservation,
} from "../features/inbound/verdict-quality";
import { createD1IncidentRepository } from "../features/incidents";
import { resolveSourceEntityIdentity } from "../features/sources/entities";
import { createD1IngestAddressDirectory } from "../ingest/addressing";
import { createD1DurableInboxAuthorityDirectory } from "../ingest/durable-inbox/authority-directory";
import {
  createD1InboundCaptureStore,
  expireInboundCaptureRecords,
} from "../ingest/inbound/capture";
import {
  isInboundCopyMessage,
  isInboundNotAssessableMessage,
  parseInboundAuthenticationEvidence,
  persistInboundCopyMessage,
} from "../ingest/inbound/queue";
import { hasInboundEvidence, writeInboundEvidenceQuality } from "../ingest/inbound/repository";
import type { InboundCopyMessage } from "../ingest/inbound/types";
import {
  isReservedProofMessage,
  processReleaseProof,
  sweepReleaseProofs,
} from "../ingest/release-proof/processor";
import { releaseProofNamespace } from "../ingest/release-proof/state";
import { createD1ChatSecurityEventStore } from "../integrations/chat";
import {
  auditRetentionDays,
  createD1AuditRetentionDatabase,
  maintainAuditRetention,
  maintainChatSecurityRetention,
} from "../maintenance/audit-retention";
import {
  RETAINED_RECONCILIATION_CRON,
  runRetainedReconciliation,
} from "../maintenance/reconcile/production";
import {
  createIngestTelemetry,
  emitTerminalDeadLetterFailure,
  INGEST_SPANS,
  type OtlpExportEnvironment,
  observeDirectOtlp,
  PRE_RESOLUTION_RETENTION_BACKLOG_EVENT,
  REPORT_DETAIL_RETENTION_BACKLOG_EVENT,
  type WorkerTracing,
} from "../observability";
import { logProcessorFailure, ProcessorJobTimeout } from "../observability/processor-failure";
import {
  createSendingPlatformCatalogueAccessor,
  promoteSendingPlatformCatalogue,
} from "../reference-data/sending-platform-catalogue";
import { resolveStoreFirstSecret, type SecretSource } from "../security/access";
import { ExternalDependencyFailure } from "../shared/errors";
import { defaultFetch } from "../shared/fetcher";
import { correlationFromR2Key, createOperationContext } from "../shared/logging";
import { mapBounded } from "../shared/map-bounded";
import { createResolver, type Resolver } from "../shared/resolver";
import {
  createD1DetailRetentionDatabase,
  type DetailRetentionCycleResult,
  detailRetentionDays,
  drainReportDetails,
  measureReportDetailRetentionBacklog,
} from "../storage/detail-retention";
import {
  createD1FailureRetentionDatabase,
  drainExpiredFailureReports,
  MAX_FAILURE_PURGE_TARGETS_PER_PAGE,
} from "../storage/failure-retention";
import {
  createD1InboundEvidenceRetentionDatabase,
  runInboundEvidenceRetention,
} from "../storage/inbound-retention";
import {
  createD1ObservedSourceDatabase,
  createObservedSourceEnrichmentSink,
} from "../storage/observed-source";
import { replayPreResolutionArchives } from "../storage/pre-resolution-replay";
import {
  claimPreResolutionProcessing,
  clearPreResolutionArchive,
  createD1PreResolutionArchiveDatabase,
  drainPreResolutionArchives,
  measurePreResolutionRetentionBacklog,
  recordPreResolutionArchive,
  releasePreResolutionProcessing,
} from "../storage/pre-resolution-retention";
import {
  closedFailureCode,
  type DeadLetterEnvelope,
  type DeadLetterSink,
  isFailureSensitiveIngestMessage,
  PermanentQueueFailure,
  processDeadLetterBatch,
  processQueueBatch,
  redactFailureSensitiveMessage,
} from "../storage/queue-consumer";
import {
  createD1RawArchiveRetentionDatabase,
  maintainRawArchives,
} from "../storage/raw-archive-retention";
import {
  createD1ReceiptEventDatabase,
  drainExpiredReceiptEvents,
  type ReceiptEventDrainResult,
  RECEIPT_EVENT_RETENTION_DAYS,
} from "../storage/receipt-events";
import { createRecipientResolvingProcessor } from "../storage/recipient-resolver";
import {
  drainPendingAuthenticityReplays,
  type PendingAuthenticityReplayReference,
} from "../storage/report-authenticity";
import { createArchivedReportProcessor } from "../storage/report-processor";
import { createRollupBudget } from "../storage/report-rollup";
import { createD1ReportDatabase } from "../storage/report-writer";
import {
  createD1ResolvedArchiveRetentionDatabase,
  maintainResolvedNonReportArchives,
} from "../storage/resolved-archive-retention";
import { createD1TriageDatabase, finishDeadLetterReplay, recordTriage } from "../storage/triage";

export type { IngestMessage, ReportType } from "../shared/types";
export class TenantCoordinator extends TenantCoordinatorBase {}
export {
  PermanentQueueFailure,
  processDeadLetterBatch,
  processQueueBatch,
} from "../storage/queue-consumer";

export interface ProcessorHandlerOptions {
  readonly deadLetterSink?: (env: Cloudflare.ProcessorEnv) => DeadLetterSink;
  readonly scheduledExportWork?: (
    env: Cloudflare.ProcessorEnv,
  ) => Promise<ScheduledExportProcessorResult>;
}

interface ProcessorSecretEnvironment {
  readonly TELEMETRY_SUBJECT_KEY_SECRET?: string;
  readonly TELEMETRY_SUBJECT_KEY_SECRET_STORE?: Pick<SecretsStoreSecret, "get">;
  readonly WEBHOOK_SIGNING_SECRET?: string;
  readonly WEBHOOK_SIGNING_SECRET_STORE?: Pick<SecretsStoreSecret, "get">;
  readonly ALERT_CHANNEL_APPROVED_HOSTS?: string;
  readonly ALERT_CHANNEL_APPROVED_HOSTS_STORE?: Pick<SecretsStoreSecret, "get">;
  readonly RAW_ARCHIVE_RETENTION_DAYS?: string;
  readonly AUDIT_RETENTION_DAYS?: string;
  readonly INBOUND_EVIDENCE_RETENTION_DAYS?: string;
  readonly ASSESSMENT_SCHEDULE?: string;
}

export const MAX_DUE_EXPORTS_PER_PROCESSOR_INVOCATION = 1;

async function telemetrySubjectKeySecret(
  env: ProcessorSecretEnvironment,
): Promise<string | undefined> {
  try {
    return await (env.TELEMETRY_SUBJECT_KEY_SECRET_STORE?.get() ??
      env.TELEMETRY_SUBJECT_KEY_SECRET);
  } catch {
    // Queue processing remains authoritative when telemetry enrichment is
    // unavailable. Omit keyed dimensions until the Store read recovers.
    return undefined;
  }
}

function nonBlankStoreValue(value: string, source: SecretSource): boolean {
  return source === "direct" || value.trim() !== "";
}

export async function runScheduledExportWork(
  env: Cloudflare.ProcessorEnv,
): Promise<ScheduledExportProcessorResult> {
  const database = createD1ExportPersistenceDatabase(env.DB);
  const repository = createD1ScheduledExportRepository(database, env.ARCHIVE);
  const secretEnvironment = env as ProcessorSecretEnvironment;
  const webhookSigningSecret = await resolveStoreFirstSecret(
    secretEnvironment.WEBHOOK_SIGNING_SECRET_STORE,
    secretEnvironment.WEBHOOK_SIGNING_SECRET,
    {
      secretName: "WEBHOOK_SIGNING_SECRET",
      validate: nonBlankStoreValue,
    },
  );
  const approvedExternalHosts = await resolveApprovedAlertChannelHosts(secretEnvironment);
  const targetStore = createAlertChannelTargetStore(createD1AlertChannelDatabase(env.DB));
  const emailFrom = notificationSender(env.NOTIFICATION_FROM_ADDRESS, env.REPORTING_DOMAIN);
  const alertHref = scheduledExportAlertHref(env.APPLICATION_BASE_URL);
  const coordinators = env.TENANT_COORDINATOR as
    | DurableObjectNamespace<TenantCoordinator>
    | undefined;
  const channel: ScheduledExportAlertChannel = {
    deliver(channelId, event, identity) {
      const tenantChannel = createAlertChannelDelivery({
        channels: targetStore,
        email: env.EMAIL,
        emailFrom,
        alertHref,
        ...(coordinators === undefined
          ? {}
          : {
              chatCeiling: createDurableChatChannelCeiling(coordinators.getByName(event.tenantId)),
            }),
        ...(webhookSigningSecret === undefined || webhookSigningSecret === ""
          ? {}
          : { webhookSigningSecret }),
        approvedExternalHosts,
      });
      return tenantChannel.deliver(channelId, event, identity);
    },
  };
  return runScheduledExports({
    schedules: repository,
    artifacts: repository,
    source: createD1ScheduledExportDataSource(env.DB),
    delivery: createScheduledExportDelivery({
      channel,
      downloadBasePath: scheduledExportDownloadBase(env.APPLICATION_BASE_URL),
    }),
    maxClaims: MAX_DUE_EXPORTS_PER_PROCESSOR_INVOCATION,
  });
}

async function runAndLogScheduledExportWork(
  env: Cloudflare.ProcessorEnv,
  cron: string,
  run: (env: Cloudflare.ProcessorEnv) => Promise<ScheduledExportProcessorResult>,
): Promise<{ readonly error?: unknown }> {
  const startedAt = Date.now();
  try {
    return { error: reportScheduledExports(await run(env), cron) };
  } catch (error: unknown) {
    return { error: scheduledExportFailure(error, startedAt, cron) };
  }
}

function reportScheduledExports(
  result: ScheduledExportProcessorResult,
  cron: string,
): Error | undefined {
  const failedRuns = Object.values(result.results).reduce(
    (count, tenant) => count + tenant.failures.length,
    result.failures.length,
  );
  logProcessorCompletion(
    "scheduled-exports-completed",
    {
      cron,
      tenants: result.tenants,
      skippedInvalid: result.skippedInvalid,
      skippedNotDue: result.skippedNotDue,
      failedRuns,
    },
    failedRuns === 0 ? "info" : "error",
  );
  if (failedRuns !== 0)
    return new Error(`Scheduled export work failed for ${String(failedRuns)} run(s).`);
}

function scheduledExportFailure(error: unknown, startedAt: number, cron: string): unknown {
  logProcessorFailure("scheduled-exports-failed", error, startedAt, { cron });
  return error ?? new Error("Scheduled export work failed.");
}

export const MAX_SCHEDULED_PORTFOLIO_DOMAINS_PER_TENANT = 32;

// Each check waits on one connection at a time, so together these fill the six that a
// Worker may have waiting. Any more would queue, and fetch timeouts run while queued.
const PORTFOLIO_REGISTRY_CONCURRENCY = 3;
const PORTFOLIO_DEPENDENCY_CONCURRENCY = 3;

export interface PortfolioMonitoringResult {
  readonly tenants: number;
  readonly domains: number;
  readonly registrationNoRdapService: number;
  readonly registrationUnavailable: number;
  readonly dependencyUnavailable: number;
  readonly truncatedTenants: number;
  /** The run reached its stop time with checks still to do. */
  readonly stoppedEarly: boolean;
}

export interface PortfolioMonitoringDependencies {
  readonly listTenantIds: () => Promise<readonly string[]>;
  readonly listActiveDomains: (tenantId: string) => Promise<readonly string[]>;
  readonly readRotationOffset: (tenantId: string) => Promise<number>;
  readonly writeRotationOffset: (tenantId: string, nextOffset: number) => Promise<void>;
  /** Domains in one group share a registry and are looked up one at a time. */
  readonly groupByRegistry: (domains: readonly string[]) => Promise<readonly (readonly string[])[]>;
  /** `isStopped` turns true once the run has stopped waiting for this check. */
  readonly refreshRegistration: (
    tenantId: string,
    domain: string,
    isStopped: () => boolean,
  ) => Promise<boolean | RegistrationRefreshOutcome | undefined>;
  readonly checkDependencies: (
    tenantId: string,
    domain: string,
    isStopped: () => boolean,
  ) => Promise<readonly DependencyState[] | undefined>;
  readonly scheduleAlertEvaluation: (tenantId: string) => Promise<void>;
}

/**
 * Runs registration lookups and dependency checks side by side. Registries are shared
 * and rate-limited, so each one sees a single lookup at a time, but a slow registry
 * holds up neither the others nor the DNS work. Dependency checks are few at a time.
 *
 * At `stopAfterMs` the run abandons the checks in progress and returns, which leaves
 * the caller time to record skipped domains and wake alert evaluation.
 */
export async function runPortfolioMonitoring(
  dependencies: PortfolioMonitoringDependencies,
  checkBudget?: () => void,
  stopAfterMs?: number,
): Promise<PortfolioMonitoringResult> {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new Promise<void>((resolve) => {
    if (stopAfterMs === undefined) return;
    timer = setTimeout(() => {
      stopped = true;
      resolve();
    }, stopAfterMs);
  });
  try {
    return await runPortfolioLanes(dependencies, checkBudget, stop, () => stopped);
  } finally {
    clearTimeout(timer);
  }
}

function dependencyTransitioned({ previousStatus, status }: DependencyState): boolean {
  return previousStatus !== null && previousStatus !== status;
}

async function runPortfolioLanes(
  dependencies: PortfolioMonitoringDependencies,
  checkBudget: (() => void) | undefined,
  stop: Promise<void>,
  isStopped: () => boolean,
): Promise<PortfolioMonitoringResult> {
  const tenantIds = await dependencies.listTenantIds();
  let domains = 0;
  let registrationNoRdapService = 0;
  let registrationUnavailable = 0;
  let dependencyUnavailable = 0;
  let truncatedTenants = 0;
  let stoppedEarly = false;
  for (const tenantId of tenantIds) {
    checkBudget?.();
    if (isStopped()) {
      // Listing the domains lets the caller record them as skipped.
      stoppedEarly = true;
      await dependencies.listActiveDomains(tenantId);
      continue;
    }
    let alertEvaluationRequired = false;
    const candidates = [...(await dependencies.listActiveDomains(tenantId))].sort();
    if (candidates.length > MAX_SCHEDULED_PORTFOLIO_DOMAINS_PER_TENANT) truncatedTenants += 1;
    const requestedOffset = await dependencies.readRotationOffset(tenantId);
    const startOffset =
      candidates.length === 0 ? 0 : Math.max(0, Math.trunc(requestedOffset)) % candidates.length;
    const selected = Array.from(
      {
        length: Math.min(candidates.length, MAX_SCHEDULED_PORTFOLIO_DOMAINS_PER_TENANT),
      },
      (_, index) => {
        const domain = candidates[(startOffset + index) % candidates.length];
        if (domain === undefined) throw new Error("portfolio rotation selected no domain");
        return domain;
      },
    );
    const registrationsAttempted = new Set<string>();
    const dependenciesAttempted = new Set<string>();
    let lanesHalted = false;
    // An abandoned check may settle later. It must not change the reported result.
    const halted = () => lanesHalted || isStopped();
    const registryLane = async (registryDomains: readonly string[]) => {
      for (const domain of registryDomains) {
        if (halted()) return;
        checkBudget?.();
        registrationsAttempted.add(domain);
        domains += 1;
        try {
          const outcome = await dependencies.refreshRegistration(tenantId, domain, isStopped);
          if (halted()) return;
          if (outcome === "no-rdap-service") registrationNoRdapService += 1;
          else if (
            outcome === "unavailable" ||
            outcome === "permanent-failure" ||
            outcome === "not-found"
          )
            registrationUnavailable += 1;
          else alertEvaluationRequired ||= outcome === true;
        } catch (error: unknown) {
          if (halted()) return;
          if (error instanceof ProcessorJobTimeout) throw error;
          registrationUnavailable += 1;
        }
      }
    };
    const checkRegistrations = async () => {
      const groups = await dependencies.groupByRegistry(selected);
      await mapBounded(groups, PORTFOLIO_REGISTRY_CONCURRENCY, registryLane);
    };
    const checkDependency = async (domain: string) => {
      if (halted()) return;
      dependenciesAttempted.add(domain);
      try {
        const states = await dependencies.checkDependencies(tenantId, domain, isStopped);
        if (halted()) return;
        if (states?.some(({ status }) => status === "transient-unreachable")) {
          dependencyUnavailable += 1;
        }
        alertEvaluationRequired ||= states?.some(dependencyTransitioned) ?? false;
      } catch (error: unknown) {
        if (halted()) return;
        if (error instanceof ProcessorJobTimeout) throw error;
        dependencyUnavailable += 1;
      }
    };
    try {
      const finished = await Promise.race([
        Promise.all([
          checkRegistrations(),
          mapBounded(selected, PORTFOLIO_DEPENDENCY_CONCURRENCY, checkDependency),
        ]).then(() => !isStopped()),
        stop.then(() => false),
      ]);
      if (!finished) stoppedEarly = true;
      if (alertEvaluationRequired) {
        await dependencies.scheduleAlertEvaluation(tenantId);
      }
    } finally {
      lanesHalted = true;
      // Resume at the first domain missing either check, so the next run repeats a domain
      // rather than miss one.
      const missed = selected.findIndex(
        (domain) => !registrationsAttempted.has(domain) || !dependenciesAttempted.has(domain),
      );
      const attempted = missed === -1 ? selected.length : missed;
      if (candidates.length > 0 && attempted > 0) {
        await dependencies.writeRotationOffset(
          tenantId,
          (startOffset + attempted) % candidates.length,
        );
      }
    }
  }
  return {
    tenants: tenantIds.length,
    domains,
    registrationNoRdapService,
    registrationUnavailable,
    dependencyUnavailable,
    truncatedTenants,
    stoppedEarly,
  };
}

export async function runScheduledPortfolioMonitoring(
  env: Cloudflare.ProcessorEnv,
  checkBudget?: () => void,
): Promise<PortfolioMonitoringResult> {
  const monitoredDomains = createD1MonitoredDomainStore(env.DB);
  const registration = createD1RegistrationPersistence(env.DB);
  const activeDomainsByTenant = new Map<string, readonly string[]>();
  const attemptedRegistrationDomains = new Map<string, Set<string>>();
  const failedOutcomeTenants = new Set<string>();
  let outcomePersistenceFailure: unknown = null;
  const rdapOptions = {
    cache: createRdapKvCache(env.CACHE),
    loadPublicSuffixIndex: () => loadPublicSuffixIndex({ bucket: env.REFERENCE_DATA }),
  };
  const rdap = createRdapClient(rdapOptions);
  const dependencyMonitor = createDependencyMonitor({
    resolver: createCachedResolver({
      resolver: createResolver({
        primaryEndpoint: env.DNS_RESOLVER_PRIMARY,
        secondaryEndpoint: env.DNS_RESOLVER_SECONDARY,
      }),
      cache: env.CACHE,
      policy: {
        ttlFloorSeconds: 60 * 60,
        ttlCeilingSeconds: 24 * 60 * 60,
        negativeTtlSeconds: 5 * 60,
      },
    }),
    states: createD1DependencyStateStore(env.DB),
  });
  async function recordSkippedRegistrations(tenantId: string) {
    checkBudget?.();
    const attempted = attemptedRegistrationDomains.get(tenantId);
    for (const domain of activeDomainsByTenant.get(tenantId) ?? []) {
      if (attempted?.has(domain)) continue;
      checkBudget?.();
      await registration.recordOutcome(tenantId, domain, "skipped", new Date().toISOString());
    }
    activeDomainsByTenant.delete(tenantId);
  }
  async function wakeAlertEvaluation(tenantId: string) {
    await (env.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>)
      .getByName(tenantId)
      .scheduleNextRun("alert-evaluation", Date.now(), "portfolio");
  }
  // A check abandoned at the stop time can still save a change. Its wake waits for the
  // skipped outcomes, because evaluation would read a missing outcome as a fresh result.
  const closedOut = Promise.withResolvers<boolean>();
  async function wakeAfterCloseOut(tenantId: string) {
    if ((await closedOut.promise) && !failedOutcomeTenants.has(tenantId))
      await wakeAlertEvaluation(tenantId);
  }
  const refreshRegistration: PortfolioMonitoringDependencies["refreshRegistration"] = async (
    tenantId,
    domain,
    isStopped,
  ) => {
    // Mark the domain once it has an outcome, so a lookup abandoned at the stop time
    // is recorded as skipped.
    const markAttempted = () => {
      const attempted = attemptedRegistrationDomains.get(tenantId) ?? new Set<string>();
      attempted.add(domain);
      attemptedRegistrationDomains.set(tenantId, attempted);
    };
    const observedAt = new Date();
    const recordedAt = observedAt.toISOString();
    let expiresAt: string | null;
    try {
      const state = await rdap.lookup(domain);
      // The run records this domain as skipped, so a late answer must not replace that.
      if (isStopped()) return undefined;
      const changedFields = await registration.save(tenantId, domain, state, recordedAt);
      markAttempted();
      if (changedFields.length > 0)
        return changedFields.some((field) => field !== "initial-observation");
      expiresAt = state.expiryAt;
    } catch (error) {
      if (isStopped()) return undefined;
      const outcome = registrationRefreshOutcomeFor(error);
      try {
        await registration.recordOutcome(tenantId, domain, outcome, recordedAt);
        markAttempted();
      } catch (outcomeError) {
        markAttempted();
        outcomePersistenceFailure ??= outcomeError;
        failedOutcomeTenants.add(tenantId);
        throw outcomeError;
      }
      return outcome;
    }
    // A save that outlasts the stop still needs its expiry wake.
    if (!isStopped()) checkBudget?.();
    return (
      expiresAt !== null &&
      (await shouldWakeRegistrationExpiry(env.DB, tenantId, domain, expiresAt, observedAt))
    );
  };
  const dependencies: PortfolioMonitoringDependencies = {
    async listTenantIds() {
      const result = await env.DB.prepare("SELECT tenant_id FROM tenant ORDER BY tenant_id").all<{
        tenant_id: string;
      }>();
      return result.results.map(({ tenant_id }) => tenant_id);
    },
    async listActiveDomains(tenantId) {
      const domains = (await monitoredDomains.list(tenantId))
        .filter(({ is_active }) => is_active === 1)
        .map(({ domain }) => domain);
      activeDomainsByTenant.set(tenantId, domains);
      return domains;
    },
    async readRotationOffset(tenantId) {
      const stored = await env.CACHE.get(portfolioRotationKey(tenantId), "text");
      if (stored === null || !/^(?:0|[1-9][0-9]*)$/u.test(stored)) return 0;
      const parsed = Number(stored);
      return Number.isSafeInteger(parsed) ? parsed : 0;
    },
    async writeRotationOffset(tenantId, nextOffset) {
      await env.CACHE.put(portfolioRotationKey(tenantId), String(nextOffset));
    },
    groupByRegistry: (domains) => rdap.groupByRegistry(domains),
    async refreshRegistration(tenantId, domain, isStopped) {
      const outcome = await refreshRegistration(tenantId, domain, isStopped);
      // The refresh has saved its result, but a stopped run no longer reads it.
      if (outcome === true && isStopped()) await wakeAfterCloseOut(tenantId);
      return outcome;
    },
    async checkDependencies(tenantId, domain, isStopped) {
      const states = await dependencyMonitor.check(tenantId, domain);
      // The check has saved its result, but a stopped run no longer reads it.
      if (isStopped() && states.some(dependencyTransitioned)) await wakeAfterCloseOut(tenantId);
      return states;
    },
    async scheduleAlertEvaluation(tenantId) {
      // The alarm covers every active domain, not just the selected slice. Record
      // unavailable and skipped outcomes before it can claim an expiry event.
      if (failedOutcomeTenants.has(tenantId)) return;
      await recordSkippedRegistrations(tenantId);
      checkBudget?.();
      await wakeAlertEvaluation(tenantId);
    },
  };
  let complete = false;
  try {
    const result = await runPortfolioMonitoring(dependencies, checkBudget, PORTFOLIO_STOP_AFTER_MS);
    if (outcomePersistenceFailure !== null) throw outcomePersistenceFailure;
    for (const tenantId of activeDomainsByTenant.keys()) {
      await recordSkippedRegistrations(tenantId);
    }
    complete = true;
    return result;
  } finally {
    closedOut.resolve(complete);
  }
}

function portfolioRotationKey(tenantId: string): string {
  return `portfolio-monitor:rotation:${encodeURIComponent(tenantId)}`;
}

function promotedPlatformKey(address: string, dataset: PlatformSpfDataset | null): string | null {
  if (dataset === null) return null;
  return (
    dataset.entries
      .map((entry) => ({
        entry,
        match: matchPlatformPrefix(address, entry.expansion.prefixes),
      }))
      .filter(
        (
          candidate,
        ): candidate is {
          readonly entry: PlatformSpfDataset["entries"][number];
          readonly match: NonNullable<ReturnType<typeof matchPlatformPrefix>>;
        } => candidate.match !== null,
      )
      .sort(
        (left, right) =>
          right.match.prefixLength - left.match.prefixLength ||
          left.entry.key.localeCompare(right.entry.key),
      )[0]?.entry.key ?? null
  );
}

// Leave a minute of the 15-minute invocation for work outside the job waits.
const MAX_DAILY_JOB_WAIT_MS = 14 * 60_000;
const SHORT_DAILY_JOB_MS = 15_000;
const MEDIUM_DAILY_JOB_MS = 35_000;
const LONG_DAILY_JOB_MS = 75_000;
// Leave time inside the portfolio job's budget to record skipped domains and wake alerts.
const PORTFOLIO_STOP_AFTER_MS = LONG_DAILY_JOB_MS - 15_000;

async function withDailyJobBudget<T>(
  budgetMs: number,
  work: (checkBudget: () => void) => Promise<T>,
): Promise<T> {
  const end = Date.now() + budgetMs;
  const timeout = new ProcessorJobTimeout(budgetMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(timeout), budgetMs);
  });
  const checkBudget = () => {
    if (Date.now() >= end) throw timeout;
  };
  const pending = work(checkBudget);
  // Suppress unhandled rejections if work rejects after deadline wins the race.
  void pending.catch(() => undefined);
  try {
    const result = await Promise.race([deadline, pending]);
    checkBudget();
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type DailyFailureReason = "failed" | "unavailable" | "incomplete" | "invalid";
type DailyDegradationReason =
  "supplement-unavailable" | "registration-unavailable" | "reference-data-retained";
type DailyJobOutcome =
  { failure: DailyFailureReason; error?: unknown } | { degraded: DailyDegradationReason };

interface DailyJobContext {
  readonly env: Cloudflare.ProcessorEnv;
  readonly cron: string;
  readonly retentionCycle: { readonly scheduledTime?: number };
  readonly scheduledExportWork: NonNullable<ProcessorHandlerOptions["scheduledExportWork"]>;
}

interface DailyJob {
  readonly name: string;
  readonly budgetMs: number;
  execute(context: DailyJobContext): Promise<DailyJobOutcome | undefined>;
}

type DailyJobWork<T> = (context: DailyJobContext, checkBudget: () => void) => Promise<T>;
type DailyJobReport<T> = (
  result: T,
  context: DailyJobContext,
) => DailyJobOutcome | undefined | Promise<DailyJobOutcome | undefined>;

function dailyJob<T>(
  name: string,
  budgetMs: number,
  job: {
    readonly skip?: (context: DailyJobContext) => boolean;
    readonly run: DailyJobWork<T>;
    readonly report: DailyJobReport<T>;
    readonly onFailure?: (
      error: unknown,
      startedAt: number,
      context: DailyJobContext,
    ) => DailyJobOutcome | Promise<DailyJobOutcome>;
  },
): DailyJob {
  return {
    name,
    budgetMs,
    async execute(context) {
      if (job.skip?.(context)) return;
      const startedAt = Date.now();
      try {
        const result = await withDailyJobBudget(budgetMs, (checkBudget) =>
          job.run(context, checkBudget),
        );
        return await job.report(result, context);
      } catch (error: unknown) {
        if (job.onFailure !== undefined) return job.onFailure(error, startedAt, context);
        logProcessorFailure(`${name}-failed`, error, startedAt, { cron: context.cron });
        return { failure: "failed", error: error ?? new Error("Scheduled processor job failed.") };
      }
    },
  };
}

function logProcessorCompletion(
  event: string,
  fields: object,
  level: "info" | "warn" | "error" = "info",
): void {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      event,
      worker: "processor",
      ...fields,
    }),
  );
}

const ASSESSMENT_SCHEDULING_JOB = dailyJob("assessment-scheduling", SHORT_DAILY_JOB_MS, {
  skip({ env, cron }) {
    if (assessmentScheduleDue((env as ProcessorSecretEnvironment).ASSESSMENT_SCHEDULE, cron))
      return false;
    logScheduledOutcome("assessment-scheduling-skipped", cron, { reason: "not-due" });
    return true;
  },
  run: ({ env }, checkBudget) => enqueueScheduledAssessments(env, checkBudget),
  report(subjects, { cron }) {
    logScheduledOutcome("assessment-scheduling-completed", cron, { subjects });
  },
});

type ReferenceDataset = Parameters<typeof logReferenceDataRefresh>[0];

function referenceDataJob<T extends object>(
  dataset: ReferenceDataset,
  budgetMs: number,
  run: DailyJobWork<T>,
  report: DailyJobReport<T> = (result, { cron }) => {
    logReferenceDataRefresh(dataset, cron, result);
  },
): DailyJob {
  return dailyJob(dataset, budgetMs, {
    run,
    report,
    async onFailure(error, startedAt, { env, cron }) {
      if (
        dataset !== "sending-platform-catalogue" &&
        (await hasRetainedReferenceDataset(env.REFERENCE_DATA, dataset))
      ) {
        return reportRetainedReferenceData(dataset, cron);
      }
      logProcessorFailure("reference-data-refreshed", error, startedAt, { dataset, cron });
      return { failure: "unavailable", error: error ?? new Error("Reference refresh failed.") };
    },
  });
}

function reportRetainedReferenceData(dataset: ReferenceDataset, cron: string): DailyJobOutcome {
  const reason = "reference-data-retained";
  logScheduledOutcome("reference-data-degraded", cron, { dataset, reason });
  return { degraded: reason };
}

const QUEUE_METRICS_TIMEOUT_MS = 5_000;

function logScheduledOutcome(
  event: string,
  cron: string,
  fields: Readonly<Record<string, unknown>> = {},
  level: "info" | "error" = "info",
): void {
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    event,
    worker: "processor",
    level,
    cron,
    ...fields,
  });
  if (level === "error") console.error(line);
  else console.log(line);
}

const MAX_FUTURE_QUEUE_CLOCK_SKEW_MS = 60_000;

async function observeIngestQueueBacklog(
  env: Cloudflare.ProcessorEnv,
  cron: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reason: "metrics-unavailable" | "invalid-count" | "invalid-oldest-timestamp" =
    "metrics-unavailable";
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("Queue metrics deadline exceeded.")),
        QUEUE_METRICS_TIMEOUT_MS,
      );
    });
    const metrics = await Promise.race([deadline, env.INGEST_QUEUE.metrics()]);
    const { backlogCount } = metrics;
    reason = "invalid-count";
    if (Number.isSafeInteger(backlogCount) && backlogCount >= 0) {
      reason = "invalid-oldest-timestamp";
      const now = Date.now();
      // Only a genuinely empty queue has a known age without an oldest timestamp.
      const timestamp = backlogCount === 0 ? undefined : metrics.oldestMessageTimestamp;
      const oldest =
        backlogCount === 0 ? now : timestamp instanceof Date ? timestamp.getTime() : NaN;
      if (
        Number.isSafeInteger(oldest) &&
        oldest >= 0 &&
        oldest <= now + MAX_FUTURE_QUEUE_CLOCK_SKEW_MS
      ) {
        logScheduledOutcome("ingest-queue-backlog-observed", cron, {
          backlogCount,
          oldestAgeSeconds: Math.max(0, Math.floor((now - oldest) / 1_000)),
        });
        return;
      }
    }
  } catch {
    // Do not copy binding errors or retry. The next tick reads a new snapshot.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  logScheduledOutcome("ingest-queue-backlog-failed", cron, { reason }, "error");
}

// Run in order, not as a concurrent burst against shared bindings.
const DAILY_JOBS: readonly DailyJob[] = [
  dailyJob("export-payload-sweep", SHORT_DAILY_JOB_MS, {
    run: ({ env }) =>
      sweepUnreachableExportPayloads({
        archive: env.ARCHIVE,
        database: env.DB,
        cache: env.CACHE,
        now: new Date(),
      }),
    report(result) {
      console.log(
        JSON.stringify({
          event: "export-payload-sweep-completed",
          worker: "processor",
          level: result.failed === 0 ? "info" : "error",
          ...result,
        }),
      );
      if (result.failed > 0) return { failure: "failed" };
    },
    onFailure(error, startedAt, { cron }) {
      // Report failure without rejecting the invocation on behalf of the sweep.
      logProcessorFailure("export-payload-sweep-failed", error, startedAt, { cron });
      return { failure: "failed" };
    },
  }),
  ASSESSMENT_SCHEDULING_JOB,
  dailyJob("portfolio-monitoring", LONG_DAILY_JOB_MS, {
    run: ({ env }, checkBudget) => runScheduledPortfolioMonitoring(env, checkBudget),
    report(result, { cron }) {
      const {
        registrationNoRdapService,
        registrationUnavailable,
        dependencyUnavailable,
        domains,
        truncatedTenants,
        stoppedEarly,
      } = result;
      logProcessorCompletion(
        "portfolio-monitoring-completed",
        { cron, ...result },
        registrationNoRdapService === 0 &&
          registrationUnavailable === 0 &&
          dependencyUnavailable === 0 &&
          !stoppedEarly
          ? "info"
          : "warn",
      );
      if (stoppedEarly) return { failure: "incomplete" };
      if (
        dependencyUnavailable > 0 ||
        truncatedTenants > 0 ||
        (domains > 0 && registrationUnavailable >= domains)
      ) {
        return { failure: "unavailable" };
      }
      if (registrationUnavailable > 0) {
        const reason = "registration-unavailable";
        logScheduledOutcome("portfolio-monitoring-degraded", cron, {
          reason,
          domains,
          registrationUnavailable,
        });
        return { degraded: reason };
      }
    },
  }),
  dailyJob("correspondent-posture", LONG_DAILY_JOB_MS, {
    run: ({ env }, checkBudget) => runScheduledCorrespondentPosture(env, checkBudget),
    report(result, { cron }) {
      logProcessorCompletion(
        "correspondent-posture-completed",
        { cron, ...result },
        result.unavailable > 0 || result.budgetExhaustedTenants > 0 ? "warn" : "info",
      );
      if (result.unavailable > 0) return { failure: "unavailable" };
      if (result.budgetExhaustedTenants > 0) return { failure: "incomplete" };
    },
  }),
  dailyJob("scheduled-exports", MEDIUM_DAILY_JOB_MS, {
    run: ({ env, scheduledExportWork }) => scheduledExportWork(env),
    report(result, { cron }) {
      const error = reportScheduledExports(result, cron);
      if (error !== undefined) return { failure: "failed", error };
      if (result.skippedInvalid > 0) return { failure: "invalid" };
    },
    onFailure: (error, startedAt, { cron }) => ({
      failure: "failed",
      error: scheduledExportFailure(error, startedAt, cron),
    }),
  }),
  dailyJob("lookalike-monitoring", LONG_DAILY_JOB_MS, {
    run: ({ env }) =>
      runScheduledLookalikeMonitoring(env, {
        async scheduleAlertEvaluation(tenantId) {
          await (env.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>)
            .getByName(tenantId)
            .scheduleNextRun("alert-evaluation", Date.now(), "lookalike");
        },
      }),
    report(result, { cron }) {
      if (!result.enabled) {
        logScheduledOutcome("lookalike-monitoring-skipped", cron, { reason: "disabled" });
        return;
      }
      const { failedDomains, unavailableQueries, unavailableSupplements, stoppedByBudget } = result;
      const failure =
        failedDomains > 0 || unavailableQueries > 0
          ? "unavailable"
          : stoppedByBudget
            ? "incomplete"
            : undefined;
      if (failure !== undefined) {
        logScheduledOutcome(
          "lookalike-monitoring-failed",
          cron,
          {
            reason: failure,
            failedDomains,
            unavailableQueries,
            unavailableSupplements,
          },
          "error",
        );
        return { failure };
      }
      if (unavailableSupplements > 0) {
        const reason = "supplement-unavailable";
        logScheduledOutcome("lookalike-monitoring-degraded", cron, {
          reason,
          unavailableSupplements,
        });
        return { degraded: reason };
      }
      logScheduledOutcome("lookalike-monitoring-scheduled", cron, { ...result });
    },
  }),
  dailyJob("authenticity-replay-drain", MEDIUM_DAILY_JOB_MS, {
    run: ({ env }) => drainScheduledAuthenticityReplays(env),
    report(_, { cron }) {
      logScheduledOutcome("authenticity-replay-drain-completed", cron);
    },
  }),
  dailyJob("failure-report-retention", MEDIUM_DAILY_JOB_MS, {
    run: ({ env }, checkBudget) => expireScheduledFailureReports(env, new Date(), { checkBudget }),
    report(_, { env }) {
      const setting = env.FAILURE_REPORT_RETENTION_DAYS;
      if (setting !== undefined && String(failureRetentionDays(setting)) !== setting) {
        return { failure: "invalid" };
      }
    },
  }),
  dailyJob("report-detail-retention", LONG_DAILY_JOB_MS, {
    async run({ env }, checkBudget) {
      const now = new Date();
      const d1 = createD1DetailRetentionDatabase(env.DB);
      const database: typeof d1 = {
        all<T>(command: Parameters<typeof d1.all>[0]) {
          checkBudget();
          return d1.all<T>(command);
        },
        batch(commands) {
          checkBudget();
          return d1.batch(commands);
        },
      };
      const retentionDays = detailRetentionDays(env.DETAIL_RETENTION_DAYS);
      const before = await measureReportDetailRetentionBacklog({ database, now, retentionDays });
      const result = await drainReportDetails({ database, now, retentionDays });
      const after = await measureReportDetailRetentionBacklog({ database, now, retentionDays });
      return { before, result, after };
    },
    report({ before, result, after }, { retentionCycle }) {
      const fields = {
        ...retentionCycle,
        eligibleBefore: before.eligible,
        eligibleAfter: after.eligible,
        oldestEligibleAt: after.oldestEligibleAt,
        deleted: result.dmarcRowsDeleted + result.tlsrptPoliciesDeleted,
      };
      logProcessorCompletion(
        "report-detail-retention-completed",
        { ...fields, ...result },
        result.hasMore ? "error" : "info",
      );
      if (result.hasMore || after.eligible > 0) {
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: REPORT_DETAIL_RETENTION_BACKLOG_EVENT,
            worker: "processor",
            ...fields,
            batches: result.batches,
            hasMore: result.hasMore,
          }),
        );
        throw new Error("report-detail retention remained backlogged after the bounded cycle");
      }
    },
  }),
  dailyJob("raw-archive-retention", MEDIUM_DAILY_JOB_MS, {
    run({ env }) {
      const retentionDays = (env as ProcessorSecretEnvironment).RAW_ARCHIVE_RETENTION_DAYS;
      return maintainRawArchives({
        database: createD1RawArchiveRetentionDatabase(env.DB),
        archive: env.ARCHIVE,
        now: new Date(),
        ...(retentionDays === undefined ? {} : { retentionDays }),
      });
    },
    report(result, { cron }) {
      if (result.mode === "keep-forever") {
        logScheduledOutcome("raw-archive-retention-skipped", cron, { reason: "keep-forever" });
        return;
      }
      logScheduledOutcome("raw-archive-retention-completed", cron, {
        mode: result.mode,
        retentionDays: result.retentionDays,
        rawDeleted: result.rawDeleted,
        disposition: result.decision.disposition,
      });
      if (result.decision.disposition === "defer") return { failure: "incomplete" };
    },
  }),
  dailyJob("resolved-non-report-retention", MEDIUM_DAILY_JOB_MS, {
    run: ({ env }) =>
      maintainResolvedNonReportArchives({
        database: createD1ResolvedArchiveRetentionDatabase(env.DB),
        archive: env.ARCHIVE,
        now: new Date(),
      }),
    report({ rawDeleted, lifecycleDeleted, decision }) {
      logProcessorCompletion("resolved-non-report-retention-completed", {
        rawDeleted,
        lifecycleDeleted,
        disposition: decision.disposition,
      });
      if (decision.disposition === "defer") return { failure: "incomplete" };
    },
  }),
  dailyJob("receipt-event-retention", SHORT_DAILY_JOB_MS, {
    run: ({ env }, checkBudget) =>
      expireScheduledReceiptEvents(env.DB, new Date(), { checkBudget }),
    report(result, { cron }) {
      logScheduledOutcome(
        "receipt-event-retention-completed",
        cron,
        {
          deleted: result.purged,
          purged: result.purged,
          batches: result.batches,
          hasMore: result.hasMore,
        },
        result.hasMore ? "error" : "info",
      );
      if (result.hasMore) return { failure: "incomplete" };
    },
  }),
  dailyJob("audit-retention", SHORT_DAILY_JOB_MS, {
    run({ env }) {
      const retentionDays = (env as ProcessorSecretEnvironment).AUDIT_RETENTION_DAYS;
      return maintainAuditRetention({
        database: createD1AuditRetentionDatabase(env.DB),
        now: new Date(),
        ...(retentionDays === undefined ? {} : { retentionDays }),
      });
    },
    report(result) {
      logProcessorCompletion("audit-retention-completed", result);
      if (result.deferred) return { failure: "incomplete" };
    },
  }),
  dailyJob("inbound-capture-window-retention", SHORT_DAILY_JOB_MS, {
    async run({ env }) {
      // The two ledgers share a setting, not a successful database write.
      const retentionDays = auditRetentionDays(
        (env as ProcessorSecretEnvironment).AUDIT_RETENTION_DAYS,
      );
      const cutoff = new Date();
      cutoff.setUTCDate(cutoff.getUTCDate() - retentionDays);
      const result = await createD1InboundCaptureWindowStore(env.DB).purgeRetainedBefore(cutoff);
      return { result, retentionDays };
    },
    report({ result, retentionDays }) {
      logProcessorCompletion("inbound-capture-window-retention-completed", {
        retentionDays,
        ...result,
      });
      if (result.deferred) return { failure: "incomplete" };
    },
  }),
  dailyJob("chat-security-retention", SHORT_DAILY_JOB_MS, {
    run: ({ env }) => runScheduledChatSecurityRetention(env.DB, new Date()),
    report(result) {
      logProcessorCompletion("chat-security-retention-completed", result);
      if (result.deferred) return { failure: "incomplete" };
    },
  }),
  dailyJob("pre-resolution-retention", MEDIUM_DAILY_JOB_MS, {
    async run({ env }, checkBudget) {
      const now = new Date();
      const database = createD1PreResolutionArchiveDatabase(env.DB);
      const before = await measurePreResolutionRetentionBacklog({ database, now });
      checkBudget();
      const result = await drainPreResolutionArchives({
        database,
        archive: env.ARCHIVE,
        now,
        checkBudget,
      });
      checkBudget();
      const after = await measurePreResolutionRetentionBacklog({ database, now });
      return { before, result, after };
    },
    report({ before, result, after }, { retentionCycle }) {
      const fields = {
        ...retentionCycle,
        eligibleBefore: before.eligible,
        eligibleAfter: after.eligible,
        oldestEligibleAt: after.oldestEligibleAt,
        rawDeleted: result.rawDeleted,
        lifecycleDeleted: result.lifecycleDeleted,
        batches: result.batches,
        hasMore: result.hasMore,
      };
      logProcessorCompletion(
        "pre-resolution-retention-completed",
        { ...fields, disposition: result.decision.disposition },
        result.hasMore ? "error" : "info",
      );
      if (result.hasMore || after.eligible > 0) {
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: PRE_RESOLUTION_RETENTION_BACKLOG_EVENT,
            worker: "processor",
            ...fields,
          }),
        );
        throw new Error("pre-resolution retention remained backlogged after the bounded cycle");
      }
    },
  }),
  referenceDataJob("iptoasn", LONG_DAILY_JOB_MS, ({ env }) =>
    refreshAsnIndex({ bucket: env.REFERENCE_DATA }),
  ),
  referenceDataJob("public-suffix-list", LONG_DAILY_JOB_MS, ({ env }) =>
    refreshPublicSuffixIndex({ bucket: env.REFERENCE_DATA }),
  ),
  referenceDataJob(
    "sending-platform-catalogue",
    SHORT_DAILY_JOB_MS,
    ({ env }) =>
      promoteSendingPlatformCatalogue({
        bucket: env.REFERENCE_DATA,
        refreshedAt: new Date().toISOString(),
      }),
    (result, { cron }) => {
      logReferenceDataRefresh("sending-platform-catalogue", cron, {
        status: result.status,
        platformCount: result.snapshot.records.length,
      });
    },
  ),
  referenceDataJob(
    "sending-platform-spf",
    LONG_DAILY_JOB_MS,
    ({ env }) =>
      refreshPlatformSourceIntelligence({
        bucket: env.REFERENCE_DATA,
        catalogue: createSendingPlatformCatalogueAccessor({ bucket: env.REFERENCE_DATA }),
        resolver: createResolver({
          primaryEndpoint: env.DNS_RESOLVER_PRIMARY,
          secondaryEndpoint: env.DNS_RESOLVER_SECONDARY,
          concurrency: 6,
        }),
      }),
    async (result, { env, cron }) => {
      logReferenceDataRefresh("sending-platform-spf", cron, result);
      if (result.status === "retained") {
        if (
          result.platformCount > 0 ||
          (await hasRetainedReferenceDataset(env.REFERENCE_DATA, "sending-platform-spf"))
        ) {
          return reportRetainedReferenceData("sending-platform-spf", cron);
        }
        return { failure: "unavailable" };
      }
    },
  ),
];

async function runDailyJobs(context: DailyJobContext): Promise<void> {
  const budgetMs = DAILY_JOBS.reduce((total, job) => total + job.budgetMs, 0);
  if (budgetMs > MAX_DAILY_JOB_WAIT_MS) {
    throw new Error("Daily processor jobs exceed the combined time budget.");
  }
  const failures: { job: string; reason: DailyFailureReason }[] = [];
  const degradedJobs: { job: string; reason: DailyDegradationReason }[] = [];
  let firstFailure: unknown;
  for (const job of DAILY_JOBS) {
    const outcome = await job.execute(context);
    if (outcome === undefined) continue;
    if ("degraded" in outcome) {
      degradedJobs.push({ job: job.name, reason: outcome.degraded });
    } else {
      failures.push({ job: job.name, reason: outcome.failure });
      firstFailure ??= outcome.error;
    }
  }
  // Other crons can run the same maintenance, but only the noon trigger is daily evidence.
  const { cron, retentionCycle } = context;
  if (cron === DAILY_ASSESSMENT_CRON) {
    const outcome = {
      ...retentionCycle,
      ...(degradedJobs.length === 0 ? {} : { degradedJobs }),
    };
    if (failures.length === 0) {
      logScheduledOutcome("processor-daily-completed", cron, outcome);
    } else {
      logScheduledOutcome("processor-daily-failed", cron, { ...outcome, failures }, "error");
    }
  }
  // An incomplete job can fail the daily outcome without rejecting the invocation.
  if (firstFailure !== undefined) {
    throw firstFailure instanceof Error
      ? firstFailure
      : new Error("Scheduled processor work failed.");
  }
}

export function createProcessorHandler(options: ProcessorHandlerOptions = {}) {
  return {
    async scheduled(controller: ScheduledController, env: Cloudflare.ProcessorEnv): Promise<void> {
      const cron = controller.cron;
      if (cron === RETAINED_RECONCILIATION_CRON) {
        const backlog = observeIngestQueueBacklog(env, cron);
        const graph = await pollGraphInbox(env);
        if (graph !== "disabled") logScheduledOutcome("graph-inbound", cron, { outcome: graph });
        let firstFailure: unknown;
        let startedAt = Date.now();
        try {
          const deleted = await expireInboundCaptureRecords(env.DB);
          logScheduledOutcome("inbound-capture-expiry-completed", cron, { deleted });
        } catch (error: unknown) {
          firstFailure = new Error("inbound capture expiry failed");
          logProcessorFailure("inbound-capture-expiry-failed", error, startedAt, { cron });
        }
        startedAt = Date.now();
        try {
          const retention = await runInboundEvidenceRetention({
            database: createD1InboundEvidenceRetentionDatabase(env.DB),
            now: new Date(),
            ...((env as ProcessorSecretEnvironment).INBOUND_EVIDENCE_RETENTION_DAYS === undefined
              ? {}
              : {
                  retentionDays: (env as ProcessorSecretEnvironment)
                    .INBOUND_EVIDENCE_RETENTION_DAYS,
                }),
          });
          console.log(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              event: "inbound-evidence-retention-completed",
              level: "info",
              worker: "processor",
              ...retention,
            }),
          );
        } catch (error: unknown) {
          firstFailure ??= new Error("inbound evidence retention failed");
          logProcessorFailure("inbound-evidence-retention-failed", error, startedAt, { cron });
        }
        startedAt = Date.now();
        try {
          const result = await runRetainedReconciliation(env);
          console.log(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: result.failed === 0 ? "info" : "error",
              event: "retained-reconciliation-completed",
              worker: "processor",
              ...result,
            }),
          );
          if (result.failed > 0) {
            firstFailure ??= new Error(
              `retained reconciliation failed for ${String(result.failed)} payloads`,
            );
          }
        } catch (error: unknown) {
          firstFailure ??= error;
          logProcessorFailure("retained-reconciliation-failed", error, startedAt, { cron });
        }
        startedAt = Date.now();
        try {
          const replay = await replayPreResolutionArchives({
            database: createD1PreResolutionArchiveDatabase(env.DB),
            archive: env.ARCHIVE,
            queue: env.INGEST_QUEUE,
            now: Date.now(),
          });
          logScheduledOutcome(
            "pre-resolution-replay-completed",
            cron,
            { ...replay },
            replay.failed > 0 ? "error" : "info",
          );
        } catch (error: unknown) {
          logProcessorFailure("pre-resolution-replay-failed", error, startedAt, { cron });
        }
        if (env.RELEASE_PROOF_STATE !== undefined) {
          try {
            await sweepReleaseProofs({
              database: env.DB,
              archive: env.ARCHIVE,
              coordination: releaseProofNamespace(env.RELEASE_PROOF_STATE),
            });
          } catch {
            // No identifiers or storage errors from this isolated path go to the log.
            logScheduledOutcome("release-ingest-proof-cleanup-failed", cron, {}, "error");
            firstFailure ??= new Error("Synthetic ingest proof cleanup failed");
          }
        }
        if (env.DB !== undefined && env.ARCHIVE !== undefined) {
          startedAt = Date.now();
          try {
            await expireScheduledFailureReports(env, new Date(), {
              maxBatches: FAILURE_EXPIRY_BATCHES_PER_FIVE_MINUTE_RUN,
              throwOnExhausted: false,
            });
          } catch (error: unknown) {
            logProcessorFailure("failure-report-retention-failed", error, startedAt, { cron });
          }
        }
        const exportFailure = await runAndLogScheduledExportWork(
          env,
          cron,
          options.scheduledExportWork ?? runScheduledExportWork,
        );
        firstFailure ??= exportFailure.error;
        await backlog;
        if (firstFailure !== undefined) {
          throw firstFailure instanceof Error
            ? firstFailure
            : new Error("Five-minute processor work failed.");
        }
        return;
      }
      const context: DailyJobContext = {
        env,
        cron,
        retentionCycle:
          cron === DAILY_ASSESSMENT_CRON ? { scheduledTime: controller.scheduledTime } : {},
        scheduledExportWork: options.scheduledExportWork ?? runScheduledExportWork,
      };
      // The second trigger runs only the assessment row, if due.
      if (cron === TWICE_DAILY_ASSESSMENT_CRON) {
        const outcome = await ASSESSMENT_SCHEDULING_JOB.execute(context);
        if (outcome !== undefined && "failure" in outcome && outcome.error !== undefined)
          throw outcome.error;
        return;
      }
      await runDailyJobs(context);
    },
    async queue(
      batch: MessageBatch,
      env: Cloudflare.ProcessorEnv,
      executionContext?: { readonly tracing?: WorkerTracing },
    ): Promise<void> {
      const messages: Message[] = [];
      const isDeadLetter = batch.queue.endsWith("-dlq");
      for (const message of batch.messages) {
        if (!isReservedProofMessage(message.body)) {
          messages.push(message);
          continue;
        }
        try {
          if (!isDeadLetter && env.RELEASE_PROOF_STATE !== undefined) {
            await processReleaseProof({
              value: message.body,
              stores: {
                database: env.DB,
                archive: env.ARCHIVE,
                coordination: releaseProofNamespace(env.RELEASE_PROOF_STATE),
              },
              deploymentRunId: (env as OtlpExportEnvironment).OTLP_DEPLOYMENT_RUN_ID,
              maximumRawBytes: requiredPositiveInteger(
                env.MAX_RAW_REPORT_BYTES,
                "MAX_RAW_REPORT_BYTES",
              ),
              maximumDecompressedBytes: requiredPositiveInteger(
                env.MAX_DECOMPRESSED_BYTES,
                "MAX_DECOMPRESSED_BYTES",
              ),
            });
          }
          message.ack();
        } catch {
          message.retry({ delaySeconds: 30 });
        }
      }
      if (messages.length === 0) return;

      const secretEnvironment = env as ProcessorSecretEnvironment;
      const telemetry = createIngestTelemetry({
        serviceName: env.TELEMETRY_SERVICE_NAME,
        ...(executionContext?.tracing === undefined ? {} : { tracing: executionContext.tracing }),
        subjectKeySecret: () => telemetrySubjectKeySecret(secretEnvironment),
      });
      const triage = createD1TriageDatabase(env.DB);
      const receiptEvents = createD1ReceiptEventDatabase(env.DB);
      const inboundRdapOptions = {
        cache: createRdapKvCache(env.CACHE),
        loadPublicSuffixIndex: () => loadPublicSuffixIndex({ bucket: env.REFERENCE_DATA }),
      };
      const inboundRdap = createRdapClient(inboundRdapOptions);
      const wakes = new Map<string, Set<"ingest" | "inbound">>();
      function wake(tenant: string, source: "ingest" | "inbound") {
        const sources = wakes.get(tenant) ?? new Set<"ingest" | "inbound">();
        sources.add(source);
        wakes.set(tenant, sources);
      }
      async function flushAlerts() {
        for (const [tenant, sources] of wakes)
          for (const source of sources) {
            await (env.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>)
              .getByName(tenant)
              .scheduleNextRun("alert-evaluation", Date.now(), source);
          }
      }
      if (isDeadLetter) {
        const reportDeadLetters: Message[] = [];
        for (const message of messages) {
          if (isInboundNotAssessableMessage(message.body)) {
            try {
              await persistInboundNotAssessableMessage(
                message.body,
                createD1InboundAssessabilityStore(env.DB),
              );
              message.ack();
            } catch {
              message.retry({ delaySeconds: 30 });
            }
            continue;
          }
          if (!isInboundCopyMessage(message.body)) {
            reportDeadLetters.push(message);
            continue;
          }
          const startedAt = Date.now();
          try {
            await persistInboundMessageAnalysis(env.DB, message.body, inboundRdap, wake);
            message.ack();
          } catch (error: unknown) {
            if (message.attempts === 6) {
              logProcessorFailure(
                "inbound-evidence-dead-letter-terminal-failure",
                error,
                startedAt,
                {
                  attempts: message.attempts,
                },
              );
            }
            message.retry({ delaySeconds: 30 });
          }
        }
        await processDeadLetterBatch(
          { messages: reportDeadLetters },
          {
            record: async (message) => {
              const preResolutionOutcome = preResolutionOutcomeFromDeadLetter(message);
              if (preResolutionOutcome === null) {
                await recordDeadLetter(triage, message);
                await receiptEvents.recordDeadLetter(message.body, new Date().toISOString());
                wake(message.body.tenantId, "ingest");
              } else {
                await recordPreResolutionArchive(createD1PreResolutionArchiveDatabase(env.DB), {
                  r2Key: message.body.r2Key,
                  receivedAt: message.body.receivedAt,
                  outcome: preResolutionOutcome,
                  observedAt: new Date().toISOString(),
                });
              }
              try {
                await telemetry.deadLetter({
                  correlationId: correlationFromR2Key(message.body.r2Key).correlationId,
                  reportType: message.body.reportTypeHint,
                  reporter: message.body.envelopeFrom,
                  domain: message.body.envelopeTo,
                  worker: "processor",
                });
              } catch {
                // DLQ recording remains authoritative if telemetry is down.
              }
            },
          },
          {
            maxRetries: 5,
            onTerminalFailure(message, _error, deliveryAttempts) {
              emitTerminalDeadLetterFailure({
                r2Key: message.body.r2Key,
                deliveryAttempts,
              });
            },
          },
        );
        await flushAlerts();
        return;
      }

      const deadLetter = options.deadLetterSink?.(env) ?? {
        async send(message: DeadLetterEnvelope): Promise<void> {
          await env.INGEST_DLQ.send(message);
        },
      };
      const resolver = createCachedResolver({
        resolver: createResolver({
          primaryEndpoint: env.DNS_RESOLVER_PRIMARY,
          secondaryEndpoint: env.DNS_RESOLVER_SECONDARY,
        }),
        cache: env.CACHE,
        policy: {
          ttlFloorSeconds: 60 * 60,
          ttlCeilingSeconds: 24 * 60 * 60,
          negativeTtlSeconds: 5 * 60,
        },
      });
      const reports = createD1ReportDatabase(env.DB);
      const enrichmentSink = createObservedSourceEnrichmentSink(
        createD1ObservedSourceDatabase(env.DB),
      );
      const incidents = createD1IncidentRepository(env.DB);
      const correlationIds = new WeakMap<object, string>();
      const correlationIdFor = (message: { readonly r2Key: string }): string => {
        const cached = correlationIds.get(message);
        if (cached !== undefined) return cached;
        const created = correlationFromR2Key(message.r2Key).correlationId;
        correlationIds.set(message, created);
        return created;
      };
      const archivedProcessor = createArchivedReportProcessor({
        archive: env.ARCHIVE,
        reports,
        triage,
        analytics: env.ANALYTICS,
        rollupBudgetFactory: createRollupBudget,
        maxRawBytes: requiredPositiveInteger(env.MAX_RAW_REPORT_BYTES, "MAX_RAW_REPORT_BYTES"),
        maxDecompressedBytes: requiredPositiveInteger(
          env.MAX_DECOMPRESSED_BYTES,
          "MAX_DECOMPRESSED_BYTES",
        ),
        arcAuthenticationResolver: resolver,
        arcOptions: {
          loadPublicSuffixIndex: () => loadPublicSuffixIndex({ bucket: env.REFERENCE_DATA }),
        },
        async enrichSource(source): Promise<void> {
          const [platforms, publicSuffixIndex] = await Promise.all([
            loadPlatformSourceIntelligence({ bucket: env.REFERENCE_DATA }),
            loadPublicSuffixIndex({ bucket: env.REFERENCE_DATA }).catch(() => undefined),
          ]);
          await enrichObservedSource(source, {
            resolver,
            lookupAsn: (address) =>
              lookupAsn(address, {
                bucket: env.REFERENCE_DATA,
              }),
            cache: env.CACHE,
            sink: enrichmentSink,
            resolveEntity: ({ ip, ptr, ptrConfirmed, asn, networkOperator }) =>
              resolveSourceEntityIdentity({
                ip,
                providerKey: promotedPlatformKey(ip, platforms),
                ptr,
                ptrConfirmed,
                asn,
                networkOperator,
                ...(publicSuffixIndex === undefined ? {} : { publicSuffixIndex }),
              }),
          });
        },
        async observeSpoof(observations): Promise<void> {
          await incidents.recordReport(
            observations.map((observation) => ({
              ...observation,
              sourceNetwork: sourceNetwork(observation.sourceIp),
              verdictQuality: "observed",
            })),
          );
        },
        telemetry: {
          parsed: async (message, reportType) => {
            await telemetry.parsed({
              correlationId: correlationIdFor(message),
              reportType,
              reporter: message.envelopeFrom,
              domain: message.envelopeTo,
              worker: "processor",
            });
          },
          deduped: async (message, reportType) => {
            await telemetry.deduped({
              correlationId: correlationIdFor(message),
              reportType,
              reporter: message.envelopeFrom,
              domain: message.envelopeTo,
              worker: "processor",
            });
          },
          unknown: async (message) => {
            await telemetry.unknown({
              correlationId: correlationIdFor(message),
              reportType: message.reportTypeHint,
              reporter: message.envelopeFrom,
              domain: message.envelopeTo,
              stage: "parse",
              worker: "processor",
            });
          },
          failed: async (message, stage) => {
            await telemetry.failed({
              correlationId: correlationIdFor(message),
              reportType: message.reportTypeHint,
              reporter: message.envelopeFrom,
              domain: message.envelopeTo,
              stage,
              worker: "processor",
            });
          },
        },
      });
      const tracedProcessor = {
        async process(message: import("../shared/types").IngestMessage, attempts: number) {
          wake(message.tenantId, "ingest");
          await receiptEvents.recordReceived(message);
          try {
            await telemetry.withSpan(
              INGEST_SPANS.queueProcess,
              {
                correlationId: correlationIdFor(message),
                reportType: message.reportTypeHint,
                reporter: message.envelopeFrom,
                domain: message.envelopeTo,
                stage: "queue",
                worker: "processor",
              },
              () =>
                archivedProcessor.process(message, attempts, {
                  correlationId: correlationIdFor(message),
                }),
            );
            const processedAt = new Date().toISOString();
            await receiptEvents.recordParsedIfStored(message, processedAt);
            await receiptEvents.recordCompleted(message, processedAt);
            await finishDeadLetterReplay(triage, message, processedAt);
          } catch (error: unknown) {
            if (error instanceof ExternalDependencyFailure) {
              await receiptEvents.recordExternalDependencyFailure(
                message,
                error.dependency,
                new Date().toISOString(),
              );
            }
            throw error;
          }
        },
      };
      const reportMessages: Message[] = [];
      for (const message of messages) {
        if (isInboundNotAssessableMessage(message.body)) {
          try {
            await persistInboundNotAssessableMessage(
              message.body,
              createD1InboundAssessabilityStore(env.DB),
            );
            message.ack();
          } catch {
            message.retry({ delaySeconds: 30 });
          }
          continue;
        }
        if (!isInboundCopyMessage(message.body)) {
          reportMessages.push(message);
          continue;
        }
        try {
          await persistInboundMessageAnalysis(env.DB, message.body, inboundRdap, wake);
          message.ack();
        } catch {
          // The queue contains metadata only. Exhausted retries move the same
          // body-free payload to the configured DLQ for another D1 attempt.
          message.retry({ delaySeconds: 30 });
        }
      }
      const recipientResolvingProcessor = createRecipientResolvingProcessor({
        processor: tracedProcessor,
        directory: createD1IngestAddressDirectory(env.DB),
        authorityDirectory: createD1DurableInboxAuthorityDirectory(env.DB),
        reportingDomain: env.REPORTING_DOMAIN,
        recordPreResolution: async (message, outcome) => {
          await recordPreResolutionArchive(createD1PreResolutionArchiveDatabase(env.DB), {
            r2Key: message.r2Key,
            receivedAt: message.receivedAt,
            outcome,
            observedAt: new Date().toISOString(),
          });
        },
        clearPreResolution: async (message) => {
          await clearPreResolutionArchive(
            createD1PreResolutionArchiveDatabase(env.DB),
            message.r2Key,
          );
        },
        claimPreResolution: async (message) =>
          claimPreResolutionProcessing(createD1PreResolutionArchiveDatabase(env.DB), {
            r2Key: message.r2Key,
            now: Date.now(),
            claimToken: crypto.randomUUID(),
          }),
        releasePreResolution: async (message, claimToken) => {
          await releasePreResolutionProcessing(createD1PreResolutionArchiveDatabase(env.DB), {
            r2Key: message.r2Key,
            claimToken,
          });
        },
      });
      await processQueueBatch(
        { messages: reportMessages },
        {
          async process(message, attempts) {
            if (message.ingestOrigin === "http-tlsrpt") {
              if (message.tenantId.trim() === "") {
                throw new PermanentQueueFailure(
                  "http-tlsrpt-missing-tenant",
                  "HTTP TLS-RPT ingest message is missing a tenant identifier.",
                );
              }
              await tracedProcessor.process(message, attempts);
              return;
            }
            await recipientResolvingProcessor.process(message, attempts);
          },
        },
        deadLetter,
        { retryDelaySeconds: 30 },
      );
      await flushAlerts();
    },
  };
}

export async function runScheduledCorrespondentPosture(
  env: Cloudflare.ProcessorEnv,
  checkBudget?: () => void,
): Promise<{
  readonly tenants: number;
  readonly considered: number;
  readonly assessed: number;
  readonly unavailable: number;
  readonly regressions: number;
  readonly budgetExhaustedTenants: number;
}> {
  const budget = positiveIntegerAtMost(env.CORRESPONDENT_ASSESSMENT_BUDGET, 25);
  const resolver = createCachedResolver({
    resolver: createResolver({
      primaryEndpoint: env.DNS_RESOLVER_PRIMARY,
      secondaryEndpoint: env.DNS_RESOLVER_SECONDARY,
    }),
    cache: env.CACHE,
    policy: {
      ttlFloorSeconds: 60 * 60,
      ttlCeilingSeconds: 24 * 60 * 60,
      negativeTtlSeconds: 5 * 60,
    },
  });
  const handler = createCorrespondentPostureScheduledHandler({
    repository: createD1CorrespondentPostureRepository(env.DB),
    checks: createRegistryCorrespondentPostureCheckRunner(assessmentRegistry, (domain) =>
      createScheduledCorrespondentAssessmentContext({
        domain,
        resolver,
        reportingDomain: env.REPORTING_DOMAIN,
      }),
    ),
    assessmentBudget: budget,
  });
  const tenants = await env.DB.prepare("SELECT tenant_id FROM tenant ORDER BY tenant_id").all<{
    tenant_id: string;
  }>();
  let considered = 0;
  let assessed = 0;
  let unavailable = 0;
  let regressions = 0;
  let budgetExhaustedTenants = 0;
  for (const tenant of tenants.results) {
    checkBudget?.();
    const result = await handler(tenant.tenant_id);
    considered += result.considered;
    assessed += result.assessed;
    unavailable += result.postures.filter(({ score }) => score === null).length;
    regressions += result.regressionEvents.length;
    if (result.budgetExhausted) budgetExhaustedTenants += 1;
    if (result.regressionEvents.length > 0) {
      await (env.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>)
        .getByName(tenant.tenant_id)
        .scheduleNextRun("alert-evaluation", Date.now(), "correspondent");
    }
  }
  return {
    tenants: tenants.results.length,
    considered,
    assessed,
    unavailable,
    regressions,
    budgetExhaustedTenants,
  };
}

export function createScheduledCorrespondentAssessmentContext(input: {
  readonly domain: string;
  readonly resolver: Resolver;
  readonly reportingDomain: string;
}): AssessmentExecutionContext {
  return {
    domain: input.domain,
    resolver: input.resolver,
    fetcher: defaultFetch,
    reportingDomain: input.reportingDomain,
  };
}

function positiveIntegerAtMost(value: string, maximum: number): number {
  if (!/^[1-9][0-9]*$/u.test(value)) {
    throw new Error("CORRESPONDENT_ASSESSMENT_BUDGET is invalid");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new Error("CORRESPONDENT_ASSESSMENT_BUDGET is invalid");
  }
  return parsed;
}

function createRdapKvCache(cache: KVNamespace): RdapCache {
  return {
    async match(request) {
      const stored = await cache.get<RdapKvEntry>(rdapKvKey(request), "json");
      if (stored === null || !isRdapKvEntry(stored)) return undefined;
      return new Response(stored.body, {
        status: stored.status,
        headers: stored.headers,
      });
    },
    async put(request, response) {
      const copy = response.clone();
      const headers = Object.fromEntries(copy.headers.entries());
      const ttl = rdapCacheTtl(headers["cache-control"]);
      await cache.put(
        rdapKvKey(request),
        JSON.stringify({
          status: copy.status,
          headers,
          body: await copy.text(),
        }),
        { expirationTtl: ttl },
      );
    },
  };
}

interface RdapKvEntry {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

function rdapKvKey(request: RequestInfo | URL): string {
  const url = request instanceof Request ? request.url : new URL(request.toString()).toString();
  return `rdap/v1/${encodeURIComponent(url)}`;
}

function rdapCacheTtl(cacheControl: string | undefined): number {
  const parsed = /(?:^|,)\s*s-maxage=(\d+)/iu.exec(cacheControl ?? "")?.[1];
  const value = parsed === undefined ? 3_600 : Number(parsed);
  return Number.isSafeInteger(value) ? Math.min(86_400, Math.max(60, value)) : 3_600;
}

function isRdapKvEntry(value: unknown): value is RdapKvEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Partial<RdapKvEntry>).status === "number" &&
    typeof (value as Partial<RdapKvEntry>).body === "string" &&
    typeof (value as Partial<RdapKvEntry>).headers === "object" &&
    (value as Partial<RdapKvEntry>).headers !== null
  );
}

function notificationSender(sender: string, reportingDomain: string): string {
  const candidate = sender.trim();
  const domain = reportingDomain.trim().toLowerCase();
  const at = candidate.lastIndexOf("@");
  const localPart = candidate.slice(0, at);
  const safeLocalPart = Array.from(localPart).every((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint > 0x20 && codePoint !== 0x7f && character !== "@";
  });
  if (at <= 0 || !safeLocalPart || candidate.slice(at + 1).toLowerCase() !== domain) {
    throw new Error("scheduled export sender is invalid");
  }
  return candidate;
}

function scheduledExportAlertHref(applicationBaseUrl: string): string {
  const base = scheduledExportApplicationBase(applicationBaseUrl);
  return new URL("/scheduled-exports", base).toString();
}

function scheduledExportDownloadBase(applicationBaseUrl: string): string {
  return new URL(
    "/api/v1/scheduled-exports",
    scheduledExportApplicationBase(applicationBaseUrl),
  ).toString();
}

function scheduledExportApplicationBase(applicationBaseUrl: string): URL {
  const base = new URL(applicationBaseUrl);
  if (
    base.protocol !== "https:" ||
    base.username !== "" ||
    base.password !== "" ||
    base.pathname !== "/" ||
    base.search !== "" ||
    base.hash !== ""
  ) {
    throw new Error("scheduled export application base URL is invalid");
  }
  return base;
}

export const FAILURE_EXPIRY_BATCHES_PER_DAILY_RUN = 16;
export const FAILURE_EXPIRY_BATCHES_PER_FIVE_MINUTE_RUN = 4;

export interface FailureRetentionScheduleDependencies {
  readonly drain?: typeof drainExpiredFailureReports;
  readonly maxBatches?: number;
  readonly checkBudget?: () => void;
  readonly throwOnExhausted?: boolean;
}

export interface AuthenticityReplayScheduleDependencies {
  readonly drain?: (
    database: ReturnType<typeof createD1ReportDatabase>,
    enqueue: (reference: PendingAuthenticityReplayReference) => Promise<unknown>,
    limit: number,
  ) => Promise<void>;
  readonly enqueue?: (reference: PendingAuthenticityReplayReference) => Promise<unknown>;
}

export async function drainScheduledAuthenticityReplays(
  env: Cloudflare.ProcessorEnv,
  dependencies: AuthenticityReplayScheduleDependencies = {},
): Promise<void> {
  const reports = createD1ReportDatabase(env.DB);
  const drain = dependencies.drain ?? drainPendingAuthenticityReplays;
  const enqueue =
    dependencies.enqueue ??
    createArchivedReplayEnqueuer({
      archive: env.ARCHIVE,
      queue: env.INGEST_QUEUE,
    });
  await drain(reports, enqueue, 32);
}

export function failureRetentionDays(value: string | undefined): number {
  if (value === undefined || !/^[0-9]+$/u.test(value)) return 7;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 365 ? parsed : 7;
}

export async function expireScheduledFailureReports(
  env: Cloudflare.ProcessorEnv,
  now: Date,
  dependencies: FailureRetentionScheduleDependencies = {},
): Promise<void> {
  const configuredRetentionDays = (env as Partial<Cloudflare.ProcessorEnv>)
    .FAILURE_REPORT_RETENTION_DAYS;
  const retentionDays = failureRetentionDays(configuredRetentionDays);
  if (configuredRetentionDays !== undefined && String(retentionDays) !== configuredRetentionDays) {
    console.error(
      JSON.stringify({
        timestamp: now.toISOString(),
        level: "error",
        event: "failure-report-retention-configuration-invalid",
        worker: "processor",
        fallbackRetentionDays: retentionDays,
      }),
    );
  }
  const maxBatches = dependencies.maxBatches ?? FAILURE_EXPIRY_BATCHES_PER_DAILY_RUN;
  const throwOnExhausted = dependencies.throwOnExhausted ?? true;
  const drain = dependencies.drain ?? drainExpiredFailureReports;
  const tenants = await env.DB.prepare("SELECT tenant_id FROM tenant ORDER BY tenant_id").all<{
    tenant_id: string;
  }>();
  const database = createD1FailureRetentionDatabase(env.DB);
  const exhausted: string[] = [];
  for (const row of tenants.results) {
    dependencies.checkBudget?.();
    const result = await drain({
      database,
      archive: env.ARCHIVE,
      tenantId: row.tenant_id,
      now,
      retentionDays,
      limit: MAX_FAILURE_PURGE_TARGETS_PER_PAGE,
      maxBatches,
      ...(dependencies.checkBudget === undefined ? {} : { checkBudget: dependencies.checkBudget }),
    });
    console.log(
      JSON.stringify({
        timestamp: now.toISOString(),
        level: "info",
        event: "failure-report-retention-completed",
        worker: "processor",
        tenantId: row.tenant_id,
        purgedReports: result.purgedReportCount,
        purgedTriageArchives: result.purgedTriageArchiveCount,
        batches: result.batches,
        hasMore: result.hasMore,
      }),
    );
    if (result.hasMore) {
      exhausted.push(row.tenant_id);
    }
  }
  if (throwOnExhausted && exhausted.length > 0) {
    throw new Error(
      `Failure-report retention work budget was exhausted for ${String(exhausted.length)} tenant(s).`,
    );
  }
}

export const RECEIPT_EVENT_RETENTION_BATCHES_PER_DAILY_RUN = 16;

export interface ReceiptEventScheduleDependencies {
  readonly limit?: number;
  readonly maxBatches?: number;
  readonly checkBudget?: () => void;
}

export async function expireReceiptEvents(
  database: D1Database,
  now: Date,
  limit?: number,
): Promise<number> {
  const cutoff = new Date(
    now.getTime() - RECEIPT_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  return createD1ReceiptEventDatabase(database).deleteBefore(cutoff, limit);
}

export async function expireScheduledReceiptEvents(
  database: D1Database,
  now: Date,
  dependencies: ReceiptEventScheduleDependencies = {},
): Promise<ReceiptEventDrainResult> {
  return drainExpiredReceiptEvents({
    database: createD1ReceiptEventDatabase(database),
    now,
    ...(dependencies.limit === undefined ? {} : { limit: dependencies.limit }),
    maxBatches: dependencies.maxBatches ?? RECEIPT_EVENT_RETENTION_BATCHES_PER_DAILY_RUN,
    ...(dependencies.checkBudget === undefined ? {} : { checkBudget: dependencies.checkBudget }),
  });
}

export async function expireScheduledReportDetails(
  env: Cloudflare.ProcessorEnv,
  now: Date,
): Promise<DetailRetentionCycleResult> {
  return drainReportDetails({
    database: createD1DetailRetentionDatabase(env.DB),
    now,
    retentionDays: detailRetentionDays(env.DETAIL_RETENTION_DAYS),
  });
}

async function hasRetainedReferenceDataset(
  bucket: R2Bucket | undefined,
  prefix: string,
): Promise<boolean> {
  if (bucket === undefined || typeof bucket.head !== "function") return false;
  try {
    return (await bucket.head(`${prefix}/current.v1.bin`)) !== null;
  } catch {
    return false;
  }
}

async function enqueueScheduledAssessments(
  env: Cloudflare.ProcessorEnv,
  checkBudget: () => void,
): Promise<number> {
  const tenants = await env.DB.prepare("SELECT tenant_id FROM tenant ORDER BY tenant_id").all<{
    tenant_id: string;
  }>();
  const tenantIds =
    tenants.results.length > 0
      ? tenants.results.map((row) => row.tenant_id)
      : [env.DEFAULT_TENANT_ID];
  const coordinators = env.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>;
  let totalSubjects = 0;
  for (const tenantId of tenantIds) {
    checkBudget();
    const result = await env.DB.prepare(
      `SELECT domain FROM monitored_domain
       WHERE tenant_id = ? AND is_active = 1
       ORDER BY domain`,
    )
      .bind(tenantId)
      .all<{ domain: string }>();
    const coordinator = coordinators.getByName(tenantId);
    for (const row of result.results) {
      checkBudget();
      await coordinator.enqueueSubject("assessment", row.domain, "scheduled");
      totalSubjects += 1;
    }
    checkBudget();
    await coordinator.scheduleNextRun("alert-evaluation", Date.now(), "assessment");
  }
  return totalSubjects;
}

function logReferenceDataRefresh(
  dataset: "iptoasn" | "public-suffix-list" | "sending-platform-catalogue" | "sending-platform-spf",
  cron: string,
  result: object,
): void {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "info",
      event: "reference-data-refreshed",
      worker: "processor",
      dataset,
      cron,
      ...result,
    }),
  );
}

async function recordDeadLetter(
  triage: ReturnType<typeof createD1TriageDatabase>,
  message: DeadLetterEnvelope,
): Promise<void> {
  const failureSensitive = isFailureSensitiveIngestMessage(message.body);
  const safeCode = failureSensitive
    ? closedFailureCode(message.failure.code)
    : message.failure.code;
  await recordTriage(triage, {
    message: failureSensitive ? redactFailureSensitiveMessage(message.body) : message.body,
    policyDomain: null,
    kind: "dead-letter",
    detectedReportType: message.body.reportTypeHint,
    attachmentIndex: -1,
    attachmentFilename: null,
    attachmentContentType: null,
    errorCode: safeCode,
    errorDetail: failureSensitive ? safeCode : message.failure.detail,
    attempts: message.attempts,
    observedAt: new Date().toISOString(),
  });
}

function preResolutionOutcomeFromDeadLetter(
  message: DeadLetterEnvelope,
): import("../storage/pre-resolution-retention").PreResolutionOutcome | null {
  if (message.body.ingestOrigin === "http-tlsrpt") return null;
  const prefix = "ingest-recipient-";
  const unresolvedTenant = message.body.tenantId === "";
  if (!message.failure.code.startsWith(prefix)) return unresolvedTenant ? "unknown" : null;
  const outcome = message.failure.code.slice(prefix.length);
  if (
    outcome !== "unknown" &&
    outcome !== "inactive" &&
    outcome !== "removed" &&
    outcome !== "ambiguous"
  ) {
    return unresolvedTenant ? "unknown" : null;
  }
  return outcome;
}

function requiredPositiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function sourceNetwork(address: string): string {
  const ipv4 = address.split(".").map(Number);
  if (
    ipv4.length === 4 &&
    ipv4.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
  ) {
    return `${ipv4[0]}.${ipv4[1]}.${ipv4[2]}.0/24`;
  }
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) return `${address}/128`;
  const left = halves[0] === "" ? [] : (halves[0]?.split(":") ?? []);
  const right = halves.length === 1 || halves[1] === "" ? [] : (halves[1]?.split(":") ?? []);
  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array.from({ length: Math.max(0, missing) }, () => "0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/u.test(group))) {
    return `${address}/128`;
  }
  return `${groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}

async function persistInboundMessageAnalysis(
  database: D1Database,
  message: InboundCopyMessage,
  rdap: Pick<RdapClient, "lookup">,
  wake: (tenant: string, source: "inbound") => void,
): Promise<void> {
  await persistInboundCopyMessage(
    database,
    message,
    createD1InboundChannelStore(database),
    createD1InboundCaptureStore(database),
  );
  // Receipt verification and optional capture describe delivery. Quality and
  // signals describe retained evidence and must not count a suppressed copy.
  if (!(await hasInboundEvidence(database, message))) return;

  const parsedAuthentication = parseInboundAuthenticationEvidence(message);
  const trustedMxObservation = await resolveTrustedInboundMxObservation(
    message.tenantId,
    message.receivingChannelId,
    createD1InboundChannelStore(database),
    createD1DomainSnapshotStore(database),
  );
  const quality = await persistInboundQuality({
    tenantId: message.tenantId,
    receivingChannelId: message.receivingChannelId,
    store: createD1InboundAssessabilityStore(database),
    assessedAt: message.receivedAt,
    trustedMxObservation,
    headers: message.headers,
    authentication: parsedAuthentication.evidence,
    classification: message.classification,
    forwardedReevaluation:
      message.classification === "dual-delivery" &&
      (message.headers.arcAuthenticationResults.length > 0 || message.headers.arcSeals.length > 0),
    wrapperOnly:
      message.classification === "journal-wrapper" &&
      message.headers.authenticationResults.length === 0 &&
      message.headers.receivedSpf.length === 0 &&
      message.headers.arcAuthenticationResults.length === 0 &&
      message.headers.arcSeals.length === 0,
  });
  await writeInboundEvidenceQuality(
    database,
    message.tenantId,
    message.receiptId,
    message.receivingChannelId,
    quality,
  );
  const store = createD1InboundSignalStore(database);
  const registration = await resolveInboundRdapRegistration(
    rdap,
    message.correspondent.senderDomain,
  );
  const detection = detectInboundSignalSet({
    subjectCorrespondentDomain: message.correspondent.senderDomain,
    receiptId: message.receiptId,
    observedAt: message.receivedAt,
    monitoredDomains: await resolveInboundSignalMonitoredDomains(database, message.tenantId),
    headers: message.headers,
    authentication: parsedAuthentication.evidence,
    quality,
    registration,
  });
  for (const signal of detection.signals) {
    await store.save(
      message.tenantId,
      signal,
      signal.id,
      message.receivingChannelId,
      message.receivingChannelId === null ? "unavailable" : quality.status,
    );
    if (
      signal.kind === "self-spoof" ||
      signal.kind === "lookalike" ||
      signal.kind === "reply-to-mismatch"
    )
      wake(message.tenantId, "inbound");
  }
  // Counts senders, not authentication results, so it does not depend on the quality verdict.
  if (await recordFirstContactSurge(database, message, quality.status))
    wake(message.tenantId, "inbound");
}

export async function resolveInboundSignalMonitoredDomains(
  database: D1Database,
  tenantId: string,
): Promise<string[]> {
  return (await createD1MonitoredDomainStore(database).list(tenantId))
    .filter((domain) => domain.is_active === 1)
    .map((domain) => domain.domain);
}

/**
 * Resolves verdict-quality input solely from durable tenant setup and its
 * tenant-bound DNS snapshot. Queue metadata is intentionally not an input.
 */
export async function resolveTrustedInboundMxObservation(
  tenantId: string,
  receivingChannelId: string | null,
  routes: Pick<InboundChannelStore, "loadReceivingRoute">,
  snapshots: Pick<DomainDnsSnapshotStore, "latest">,
  now?: Date | string,
): Promise<TrustedInboundMxObservation> {
  if (receivingChannelId === null) {
    return createTrustedInboundMxObservation({
      tenantId,
      receivingDomain: "",
      snapshot: null,
      expectedMailboxDomains: [],
      skipListedGatewayDomains: [],
      ...(now === undefined ? {} : { now }),
    });
  }
  const route = await routes.loadReceivingRoute(tenantId, receivingChannelId);
  if (route === null) {
    return createTrustedInboundMxObservation({
      tenantId,
      receivingDomain: "",
      snapshot: null,
      expectedMailboxDomains: [],
      skipListedGatewayDomains: [],
      ...(now === undefined ? {} : { now }),
    });
  }
  const snapshot = await snapshots.latest(tenantId, route.receivingDomain);
  return createTrustedInboundMxObservation({
    tenantId,
    receivingDomain: route.receivingDomain,
    snapshot,
    expectedMailboxDomains: route.expectedMailboxDomains,
    skipListedGatewayDomains: route.approvedGatewayDomains,
    ...(now === undefined ? {} : { now }),
  });
}

export async function resolveInboundRdapRegistration(
  rdap: Pick<RdapClient, "lookup">,
  domain: string,
): Promise<InboundRdapRegistration | null> {
  try {
    const state = await rdap.lookup(domain);
    return { source: "rdap", registeredAt: state.registeredAt ?? null };
  } catch {
    // Registration is enrichment. A registry or cache outage must not consume
    // the inbound Queue message's processing retry budget.
    return null;
  }
}

export function runScheduledChatSecurityRetention(database: TenantDatabase, now: Date) {
  return maintainChatSecurityRetention({
    store: createD1ChatSecurityEventStore(database),
    now,
  });
}

const processorHandler = createProcessorHandler();

export default {
  scheduled(controller, env, context): Promise<void> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "processor",
        operation: "scheduled",
        correlationId: operation.correlationId,
        environment: env,
        context,
      },
      async (tracedEnv) => {
        try {
          await processorHandler.scheduled(controller, tracedEnv);
        } catch {
          // The catch-site events carry the safe diagnostics. Do not let the
          // platform log the original exception, which can contain report data.
          throw new Error("Scheduled processor work failed.");
        }
      },
    );
  },
  queue(batch, env, context): Promise<void> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "processor",
        operation: "queue",
        correlationId: operation.correlationId,
        environment: env,
        context,
      },
      (tracedEnv) => processorHandler.queue(batch, tracedEnv),
    );
  },
} satisfies ExportedHandler<Cloudflare.ProcessorEnv>;
