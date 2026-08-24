import {
  createAlertChannelDelivery,
  createAlertChannelTargetStore,
  createD1AlertChannelDatabase,
} from "../alerting/channels";
import { resolveApprovedAlertChannelHosts } from "../alerting/channels/approval";
import { createArchivedReplayEnqueuer } from "../api/report-authenticity";
import { createCachedResolver } from "../assessment/cache";
import { refreshPublicSuffixIndex } from "../assessment/checks/dmarc/public-suffix";
import { runScheduledLookalikeMonitoring } from "../coordination/lookalike";
import { TenantCoordinator as TenantCoordinatorBase } from "../coordination/tenant-coordinator";
import { lookupAsn, refreshAsnIndex } from "../enrichment/asn-index";
import { enrichObservedSource } from "../enrichment/observed-source";
import { refreshPlatformSourceIntelligence } from "../enrichment/platform-refresh";
import { createScheduledExportDelivery } from "../features/exports/delivery";
import {
  createD1ExportPersistenceDatabase,
  createD1ScheduledExportRepository,
} from "../features/exports/persistence";
import {
  createD1ExportTenantLister,
  runScheduledExports,
  type ScheduledExportProcessorResult,
} from "../features/exports/processor";
import { createD1ScheduledExportDataSource } from "../features/exports/source";
import { createD1IngestAddressDirectory } from "../ingest/addressing";
import {
  RETAINED_RECONCILIATION_CRON,
  runRetainedReconciliation,
} from "../maintenance/reconcile/production";
import {
  createIngestTelemetry,
  emitTerminalDeadLetterFailure,
  INGEST_SPANS,
  type WorkerTracing,
} from "../observability";
import { resolveStoreFirstSecret } from "../security/access";
import { ExternalDependencyFailure } from "../shared/errors";
import { correlationFromR2Key } from "../shared/logging";
import { createResolver } from "../shared/resolver";
import {
  createD1DetailRetentionDatabase,
  type DetailRetentionResult,
  detailRetentionDays,
  expireReportDetails,
} from "../storage/detail-retention";
import {
  createD1FailureRetentionDatabase,
  drainExpiredFailureReports,
  MAX_FAILURE_PURGE_TARGETS_PER_PAGE,
} from "../storage/failure-retention";
import {
  createD1ObservedSourceDatabase,
  createObservedSourceEnrichmentSink,
} from "../storage/observed-source";
import {
  clearPreResolutionArchive,
  createD1PreResolutionArchiveDatabase,
  maintainPreResolutionArchives,
  recordPreResolutionArchive,
} from "../storage/pre-resolution-retention";
import {
  type DeadLetterEnvelope,
  type DeadLetterSink,
  processDeadLetterBatch,
  processQueueBatch,
} from "../storage/queue-consumer";
import {
  createD1ReceiptEventDatabase,
  RECEIPT_EVENT_RETENTION_DAYS,
} from "../storage/receipt-events";
import {
  createD1ResolvedArchiveRetentionDatabase,
  maintainResolvedNonReportArchives,
} from "../storage/resolved-archive-retention";
import { createRecipientResolvingProcessor } from "../storage/recipient-resolver";
import {
  drainPendingAuthenticityReplays,
  type PendingAuthenticityReplayReference,
} from "../storage/report-authenticity";
import { createArchivedReportProcessor } from "../storage/report-processor";
import { createRollupBudget } from "../storage/report-rollup";
import { createD1ReportDatabase } from "../storage/report-writer";
import { createD1TriageDatabase, recordTriage } from "../storage/triage";

export type { IngestMessage, ReportType } from "../shared/types";
export class TenantCoordinator extends TenantCoordinatorBase {}
export {
  PermanentQueueFailure,
  processDeadLetterBatch,
  processQueueBatch,
} from "../storage/queue-consumer";

export interface ProcessorHandlerOptions {
  readonly deadLetterSink?: (env: Cloudflare.ProcessorEnv) => DeadLetterSink;
}

interface ProcessorSecretEnvironment {
  readonly TELEMETRY_SUBJECT_KEY_SECRET?: string;
  readonly TELEMETRY_SUBJECT_KEY_SECRET_STORE?: Pick<SecretsStoreSecret, "get">;
  readonly WEBHOOK_SIGNING_SECRET?: string;
  readonly WEBHOOK_SIGNING_SECRET_STORE?: Pick<SecretsStoreSecret, "get">;
  readonly ALERT_CHANNEL_APPROVED_HOSTS?: string;
  readonly ALERT_CHANNEL_APPROVED_HOSTS_STORE?: Pick<SecretsStoreSecret, "get">;
}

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

export async function runScheduledExportWork(
  env: Cloudflare.ProcessorEnv,
): Promise<ScheduledExportProcessorResult> {
  const database = createD1ExportPersistenceDatabase(env.DB);
  const repository = createD1ScheduledExportRepository(database, env.ARCHIVE);
  const secretEnvironment = env as ProcessorSecretEnvironment;
  const webhookSigningSecret = await resolveStoreFirstSecret(
    secretEnvironment.WEBHOOK_SIGNING_SECRET_STORE,
    secretEnvironment.WEBHOOK_SIGNING_SECRET,
  );
  const approvedExternalHosts = await resolveApprovedAlertChannelHosts(secretEnvironment);
  const channel = createAlertChannelDelivery({
    channels: createAlertChannelTargetStore(createD1AlertChannelDatabase(env.DB)),
    email: env.EMAIL,
    emailFrom: notificationSender(env.NOTIFICATION_FROM_ADDRESS, env.REPORTING_DOMAIN),
    alertHref: scheduledExportAlertHref(env.APPLICATION_BASE_URL),
    ...(webhookSigningSecret === undefined || webhookSigningSecret === ""
      ? {}
      : { webhookSigningSecret }),
    approvedExternalHosts,
  });
  return runScheduledExports({
    listTenantIds: createD1ExportTenantLister(database),
    schedules: repository,
    artifacts: repository,
    source: createD1ScheduledExportDataSource(env.DB),
    delivery: createScheduledExportDelivery({
      channel,
      downloadBasePath: scheduledExportDownloadBase(env.APPLICATION_BASE_URL),
    }),
  });
}

export function createProcessorHandler(options: ProcessorHandlerOptions = {}) {
  return {
    async scheduled(controller: ScheduledController, env: Cloudflare.ProcessorEnv): Promise<void> {
      if (controller.cron === RETAINED_RECONCILIATION_CRON) {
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
          throw new Error(`retained reconciliation failed for ${String(result.failed)} payloads`);
        }
        return;
      }
      let firstFailure: unknown;
      try {
        await enqueueScheduledAssessments(env);
      } catch (error: unknown) {
        firstFailure = error;
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "assessment-scheduling-failed",
            worker: "processor",
            cron: controller.cron,
          }),
        );
      }
      try {
        const result = await runScheduledExportWork(env);
        const failedRuns = Object.values(result.results).reduce(
          (count, tenant) => count + tenant.failures.length,
          result.failures.length,
        );
        console.log(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: failedRuns === 0 ? "info" : "error",
            event: "scheduled-exports-completed",
            worker: "processor",
            cron: controller.cron,
            tenants: result.tenants,
            failedRuns,
          }),
        );
        if (failedRuns > 0) {
          firstFailure ??= new Error(
            `Scheduled export work failed for ${String(failedRuns)} run(s).`,
          );
        }
      } catch (error: unknown) {
        firstFailure ??= error;
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "scheduled-exports-failed",
            worker: "processor",
            cron: controller.cron,
          }),
        );
      }
      try {
        const result = await runScheduledLookalikeMonitoring(env);
        if (result.enabled) {
          console.log(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: "info",
              event: "lookalike-monitoring-scheduled",
              worker: "processor",
              cron: controller.cron,
              ...result,
            }),
          );
        }
      } catch (error: unknown) {
        firstFailure ??= error;
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "lookalike-monitoring-failed",
            worker: "processor",
            cron: controller.cron,
          }),
        );
      }
      try {
        await drainScheduledAuthenticityReplays(env);
      } catch (error: unknown) {
        firstFailure ??= error;
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "authenticity-replay-drain-failed",
            worker: "processor",
            cron: controller.cron,
          }),
        );
      }
      try {
        await expireScheduledFailureReports(env, new Date());
      } catch (error: unknown) {
        firstFailure ??= error;
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "failure-report-retention-failed",
            worker: "processor",
            cron: controller.cron,
          }),
        );
      }
      try {
        const result = await expireScheduledReportDetails(env, new Date());
        console.log(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "info",
            event: "report-detail-retention-completed",
            worker: "processor",
            ...result,
          }),
        );
      } catch (error: unknown) {
        firstFailure ??= error;
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "report-detail-retention-failed",
            worker: "processor",
          }),
        );
      }
      try {
        const result = await maintainResolvedNonReportArchives({
          database: createD1ResolvedArchiveRetentionDatabase(env.DB),
          archive: env.ARCHIVE,
          now: new Date(),
        });
        console.log(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "info",
            event: "resolved-non-report-retention-completed",
            worker: "processor",
            rawDeleted: result.rawDeleted,
            lifecycleDeleted: result.lifecycleDeleted,
            disposition: result.decision.disposition,
          }),
        );
      } catch (error: unknown) {
        firstFailure ??= error;
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "resolved-non-report-retention-failed",
            worker: "processor",
          }),
        );
      }
      try {
        await expireReceiptEvents(env.DB, new Date());
      } catch (error: unknown) {
        firstFailure ??= error;
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "receipt-event-retention-failed",
            worker: "processor",
          }),
        );
      }
      try {
        const result = await maintainPreResolutionArchives({
          database: createD1PreResolutionArchiveDatabase(env.DB),
          archive: env.ARCHIVE,
          now: new Date(),
        });
        console.log(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "info",
            event: "pre-resolution-retention-completed",
            worker: "processor",
            rawDeleted: result.rawDeleted,
            lifecycleDeleted: result.lifecycleDeleted,
            disposition: result.decision.disposition,
          }),
        );
      } catch (error: unknown) {
        firstFailure ??= error;
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "pre-resolution-retention-failed",
            worker: "processor",
          }),
        );
      }
      try {
        const result = await refreshAsnIndex({ bucket: env.REFERENCE_DATA });
        logReferenceDataRefresh("info", "iptoasn", controller.cron, result);
      } catch (error: unknown) {
        firstFailure ??= error;
        logReferenceDataRefresh("error", "iptoasn", controller.cron, {
          status: "unavailable",
        });
      }
      try {
        const result = await refreshPublicSuffixIndex({
          bucket: env.REFERENCE_DATA,
        });
        logReferenceDataRefresh("info", "public-suffix-list", controller.cron, result);
      } catch (error: unknown) {
        firstFailure ??= error;
        logReferenceDataRefresh("error", "public-suffix-list", controller.cron, {
          status: "unavailable",
        });
      }
      try {
        const result = await refreshPlatformSourceIntelligence({
          bucket: env.REFERENCE_DATA,
          resolver: createResolver({
            primaryEndpoint: env.DNS_RESOLVER_PRIMARY,
            secondaryEndpoint: env.DNS_RESOLVER_SECONDARY,
            concurrency: 6,
          }),
        });
        logReferenceDataRefresh("info", "sending-platform-spf", controller.cron, result);
      } catch (error: unknown) {
        firstFailure ??= error;
        logReferenceDataRefresh("error", "sending-platform-spf", controller.cron, {
          status: "unavailable",
        });
      }
      if (firstFailure !== undefined) {
        throw firstFailure instanceof Error
          ? firstFailure
          : new Error("Scheduled processor work failed.");
      }
    },
    async queue(
      batch: MessageBatch,
      env: Cloudflare.ProcessorEnv,
      executionContext?: { readonly tracing?: WorkerTracing },
    ): Promise<void> {
      const secretEnvironment = env as ProcessorSecretEnvironment;
      const telemetry = createIngestTelemetry({
        ...(executionContext?.tracing === undefined ? {} : { tracing: executionContext.tracing }),
        subjectKeySecret: () => telemetrySubjectKeySecret(secretEnvironment),
      });
      const triage = createD1TriageDatabase(env.DB);
      const receiptEvents = createD1ReceiptEventDatabase(env.DB);
      if (batch.queue.endsWith("-dlq")) {
        await processDeadLetterBatch(
          batch,
          {
            record: async (message) => {
              const preResolutionOutcome = preResolutionOutcomeFromDeadLetter(message);
              if (preResolutionOutcome === null) {
                await recordDeadLetter(triage, message);
                await receiptEvents.recordDeadLetter(message.body, new Date().toISOString());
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
        async enrichSource(source): Promise<void> {
          await enrichObservedSource(source, {
            resolver,
            lookupAsn: (address) =>
              lookupAsn(address, {
                bucket: env.REFERENCE_DATA,
              }),
            cache: env.CACHE,
            sink: enrichmentSink,
          });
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
            await receiptEvents.recordParsedIfStored(message, new Date().toISOString());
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
      await processQueueBatch(
        batch,
        createRecipientResolvingProcessor({
          processor: tracedProcessor,
          directory: createD1IngestAddressDirectory(env.DB),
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
        }),
        deadLetter,
        { retryDelaySeconds: 30 },
      );
    },
  };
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

export interface FailureRetentionScheduleDependencies {
  readonly drain?: typeof drainExpiredFailureReports;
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
  const drain = dependencies.drain ?? drainExpiredFailureReports;
  const tenants = await env.DB.prepare("SELECT tenant_id FROM tenant ORDER BY tenant_id").all<{
    tenant_id: string;
  }>();
  const database = createD1FailureRetentionDatabase(env.DB);
  const exhausted: string[] = [];
  for (const row of tenants.results) {
    const result = await drain({
      database,
      archive: env.ARCHIVE,
      tenantId: row.tenant_id,
      now,
      retentionDays,
      limit: MAX_FAILURE_PURGE_TARGETS_PER_PAGE,
      maxBatches: 1,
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
  if (exhausted.length > 0) {
    throw new Error(
      `Failure-report retention work budget was exhausted for ${String(exhausted.length)} tenant(s).`,
    );
  }
}

export async function expireReceiptEvents(database: D1Database, now: Date): Promise<number> {
  const cutoff = new Date(
    now.getTime() - RECEIPT_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  return createD1ReceiptEventDatabase(database).deleteBefore(cutoff);
}

export async function expireScheduledReportDetails(
  env: Cloudflare.ProcessorEnv,
  now: Date,
): Promise<DetailRetentionResult> {
  return expireReportDetails({
    database: createD1DetailRetentionDatabase(env.DB),
    now,
    retentionDays: detailRetentionDays(env.DETAIL_RETENTION_DAYS),
  });
}

async function enqueueScheduledAssessments(env: Cloudflare.ProcessorEnv): Promise<void> {
  const result = await env.DB.prepare(
    `SELECT domain FROM monitored_domain
     WHERE tenant_id = ? AND is_active = 1
     ORDER BY domain`,
  )
    .bind(env.DEFAULT_TENANT_ID)
    .all<{ domain: string }>();
  const coordinator = (
    env.TENANT_COORDINATOR as DurableObjectNamespace<TenantCoordinator>
  ).getByName(env.DEFAULT_TENANT_ID);
  for (const row of result.results) {
    await coordinator.enqueueSubject("assessment", row.domain);
  }
  await coordinator.scheduleNextRun("alert-evaluation", Date.now());
}

function logReferenceDataRefresh(
  level: "info" | "error",
  dataset: "iptoasn" | "public-suffix-list" | "sending-platform-spf",
  cron: string,
  result: object,
): void {
  const record = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event: "reference-data-refreshed",
    worker: "processor",
    dataset,
    cron,
    ...result,
  });
  if (level === "error") console.error(record);
  else console.log(record);
}

async function recordDeadLetter(
  triage: ReturnType<typeof createD1TriageDatabase>,
  message: DeadLetterEnvelope,
): Promise<void> {
  await recordTriage(triage, {
    message: message.body,
    policyDomain: null,
    kind: "dead-letter",
    detectedReportType: message.body.reportTypeHint,
    attachmentIndex: -1,
    attachmentFilename: null,
    attachmentContentType: null,
    errorCode: message.failure.code,
    errorDetail: message.failure.detail,
    attempts: message.attempts,
    observedAt: new Date().toISOString(),
  });
}

function preResolutionOutcomeFromDeadLetter(
  message: DeadLetterEnvelope,
): import("../storage/pre-resolution-retention").PreResolutionOutcome | null {
  const prefix = "ingest-recipient-";
  if (!message.failure.code.startsWith(prefix)) return null;
  const outcome = message.failure.code.slice(prefix.length);
  if (
    outcome !== "unknown" &&
    outcome !== "inactive" &&
    outcome !== "removed" &&
    outcome !== "ambiguous"
  ) {
    return null;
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

export default createProcessorHandler() satisfies ExportedHandler<Cloudflare.ProcessorEnv>;
