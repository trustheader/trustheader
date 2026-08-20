import { createCachedResolver } from '../assessment/cache';
import { lookupAsn, refreshAsnIndex } from '../enrichment/asn-index';
import { enrichObservedSource } from '../enrichment/observed-source';
import { refreshPlatformSourceIntelligence } from '../enrichment/platform-refresh';
import { refreshPublicSuffixIndex } from '../assessment/checks/dmarc/public-suffix';
import { createD1IngestAddressDirectory } from '../ingest/addressing';
import { createResolver } from '../shared/resolver';
import { createArchivedReportProcessor } from '../storage/report-processor';
import {
  drainPendingAuthenticityReplays,
  type PendingAuthenticityReplayReference,
} from '../storage/report-authenticity';
import { createArchivedReplayEnqueuer } from '../api/report-authenticity';
import {
  type DeadLetterEnvelope,
  type DeadLetterSink,
  processDeadLetterBatch,
  processQueueBatch,
} from '../storage/queue-consumer';
import { createD1ReportDatabase } from '../storage/report-writer';
import {
  createD1FailureRetentionDatabase,
  drainExpiredFailureReports,
  MAX_FAILURE_PURGE_TARGETS_PER_PAGE,
} from '../storage/failure-retention';
import { createRollupBudget } from '../storage/report-rollup';
import {
  createD1ObservedSourceDatabase,
  createObservedSourceEnrichmentSink,
} from '../storage/observed-source';
import { createD1TriageDatabase, recordTriage } from '../storage/triage';
import { createRecipientResolvingProcessor } from '../storage/recipient-resolver';
import { TenantCoordinator as TenantCoordinatorBase } from '../coordination/tenant-coordinator';
import {
  createIngestTelemetry,
  INGEST_SPANS,
  type WorkerTracing,
} from '../observability';
import { correlationFromR2Key } from '../shared/logging';
import { runScheduledLookalikeMonitoring } from '../coordination/lookalike';

export type { IngestMessage, ReportType } from '../shared/types';
export class TenantCoordinator extends TenantCoordinatorBase {}
export {
  PermanentQueueFailure,
  processDeadLetterBatch,
  processQueueBatch,
} from '../storage/queue-consumer';

export interface ProcessorHandlerOptions {
  readonly deadLetterSink?: (env: Cloudflare.ProcessorEnv) => DeadLetterSink;
}

export function createProcessorHandler(options: ProcessorHandlerOptions = {}) {
  return {
    async scheduled(
      controller: ScheduledController,
      env: Cloudflare.ProcessorEnv,
    ): Promise<void> {
      let firstFailure: unknown;
      try {
        await enqueueScheduledAssessments(env);
      } catch (error: unknown) {
        firstFailure = error;
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: 'error',
            event: 'assessment-scheduling-failed',
            worker: 'processor',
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
              level: 'info',
              event: 'lookalike-monitoring-scheduled',
              worker: 'processor',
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
            level: 'error',
            event: 'lookalike-monitoring-failed',
            worker: 'processor',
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
            level: 'error',
            event: 'authenticity-replay-drain-failed',
            worker: 'processor',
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
            level: 'error',
            event: 'failure-report-retention-failed',
            worker: 'processor',
            cron: controller.cron,
          }),
        );
      }
      try {
        const result = await refreshAsnIndex({ bucket: env.REFERENCE_DATA });
        logReferenceDataRefresh('info', 'iptoasn', controller.cron, result);
      } catch (error: unknown) {
        firstFailure ??= error;
        logReferenceDataRefresh('error', 'iptoasn', controller.cron, {
          status: 'unavailable',
        });
      }
      try {
        const result = await refreshPublicSuffixIndex({
          bucket: env.REFERENCE_DATA,
        });
        logReferenceDataRefresh(
          'info',
          'public-suffix-list',
          controller.cron,
          result,
        );
      } catch (error: unknown) {
        firstFailure ??= error;
        logReferenceDataRefresh(
          'error',
          'public-suffix-list',
          controller.cron,
          { status: 'unavailable' },
        );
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
        logReferenceDataRefresh(
          'info',
          'sending-platform-spf',
          controller.cron,
          result,
        );
      } catch (error: unknown) {
        firstFailure ??= error;
        logReferenceDataRefresh(
          'error',
          'sending-platform-spf',
          controller.cron,
          { status: 'unavailable' },
        );
      }
      if (firstFailure !== undefined) {
        throw firstFailure instanceof Error
          ? firstFailure
          : new Error('Scheduled processor work failed.');
      }
    },
    async queue(
      batch: MessageBatch,
      env: Cloudflare.ProcessorEnv,
      executionContext?: { readonly tracing?: WorkerTracing },
    ): Promise<void> {
      const telemetry = createIngestTelemetry({
        ...(executionContext?.tracing === undefined
          ? {}
          : { tracing: executionContext.tracing }),
      });
      const triage = createD1TriageDatabase(env.DB);
      if (batch.queue.endsWith('-dlq')) {
        await processDeadLetterBatch(
          batch,
          {
            record: async (message) => {
              await recordDeadLetter(triage, message);
              try {
                await telemetry.deadLetter({
                  correlationId: correlationFromR2Key(message.body.r2Key)
                    .correlationId,
                  reportType: message.body.reportTypeHint,
                  reporter: message.body.envelopeFrom,
                  domain: message.body.envelopeTo,
                  worker: 'processor',
                });
              } catch {
                // DLQ recording remains authoritative if telemetry is down.
              }
            },
          },
          { maxRetries: 5 },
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
      const correlationIdFor = (message: {
        readonly r2Key: string;
      }): string => {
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
        maxRawBytes: requiredPositiveInteger(
          env.MAX_RAW_REPORT_BYTES,
          'MAX_RAW_REPORT_BYTES',
        ),
        maxDecompressedBytes: requiredPositiveInteger(
          env.MAX_DECOMPRESSED_BYTES,
          'MAX_DECOMPRESSED_BYTES',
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
              worker: 'processor',
            });
          },
          deduped: async (message, reportType) => {
            await telemetry.deduped({
              correlationId: correlationIdFor(message),
              reportType,
              reporter: message.envelopeFrom,
              domain: message.envelopeTo,
              worker: 'processor',
            });
          },
          unknown: async (message) => {
            await telemetry.unknown({
              correlationId: correlationIdFor(message),
              reportType: message.reportTypeHint,
              reporter: message.envelopeFrom,
              domain: message.envelopeTo,
              stage: 'parse',
              worker: 'processor',
            });
          },
          failed: async (message, stage) => {
            await telemetry.failed({
              correlationId: correlationIdFor(message),
              reportType: message.reportTypeHint,
              reporter: message.envelopeFrom,
              domain: message.envelopeTo,
              stage,
              worker: 'processor',
            });
          },
        },
      });
      const tracedProcessor = {
        process(
          message: import('../shared/types').IngestMessage,
          attempts: number,
        ) {
          return telemetry.withSpan(
            INGEST_SPANS.queueProcess,
            {
              correlationId: correlationIdFor(message),
              reportType: message.reportTypeHint,
              reporter: message.envelopeFrom,
              domain: message.envelopeTo,
              stage: 'queue',
              worker: 'processor',
            },
            () =>
              archivedProcessor.process(message, attempts, {
                correlationId: correlationIdFor(message),
              }),
          );
        },
      };
      await processQueueBatch(
        batch,
        createRecipientResolvingProcessor({
          processor: tracedProcessor,
          directory: createD1IngestAddressDirectory(env.DB),
          reportingDomain: env.REPORTING_DOMAIN,
        }),
        deadLetter,
        { retryDelaySeconds: 30 },
      );
    },
  };
}

export interface FailureRetentionScheduleDependencies {
  readonly drain?: typeof drainExpiredFailureReports;
}

export interface AuthenticityReplayScheduleDependencies {
  readonly drain?: (
    database: ReturnType<typeof createD1ReportDatabase>,
    enqueue: (
      reference: PendingAuthenticityReplayReference,
    ) => Promise<unknown>,
    limit: number,
  ) => Promise<void>;
  readonly enqueue?: (
    reference: PendingAuthenticityReplayReference,
  ) => Promise<unknown>;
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
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 365
    ? parsed
    : 7;
}

export async function expireScheduledFailureReports(
  env: Cloudflare.ProcessorEnv,
  now: Date,
  dependencies: FailureRetentionScheduleDependencies = {},
): Promise<void> {
  const configuredRetentionDays = (env as Partial<Cloudflare.ProcessorEnv>)
    .FAILURE_REPORT_RETENTION_DAYS;
  const retentionDays = failureRetentionDays(configuredRetentionDays);
  if (
    configuredRetentionDays !== undefined &&
    String(retentionDays) !== configuredRetentionDays
  ) {
    console.error(
      JSON.stringify({
        timestamp: now.toISOString(),
        level: 'error',
        event: 'failure-report-retention-configuration-invalid',
        worker: 'processor',
        fallbackRetentionDays: retentionDays,
      }),
    );
  }
  const drain = dependencies.drain ?? drainExpiredFailureReports;
  const tenants = await env.DB.prepare(
    'SELECT tenant_id FROM tenant ORDER BY tenant_id',
  ).all<{ tenant_id: string }>();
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
        level: 'info',
        event: 'failure-report-retention-completed',
        worker: 'processor',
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

async function enqueueScheduledAssessments(
  env: Cloudflare.ProcessorEnv,
): Promise<void> {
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
    await coordinator.enqueueSubject('assessment', row.domain);
  }
  await coordinator.scheduleNextRun('alert-evaluation', Date.now());
}

function logReferenceDataRefresh(
  level: 'info' | 'error',
  dataset: 'iptoasn' | 'public-suffix-list' | 'sending-platform-spf',
  cron: string,
  result: object,
): void {
  const record = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event: 'reference-data-refreshed',
    worker: 'processor',
    dataset,
    cron,
    ...result,
  });
  if (level === 'error') console.error(record);
  else console.log(record);
}

async function recordDeadLetter(
  triage: ReturnType<typeof createD1TriageDatabase>,
  message: DeadLetterEnvelope,
): Promise<void> {
  await recordTriage(triage, {
    message: message.body,
    kind: 'dead-letter',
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

function requiredPositiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

export default createProcessorHandler() satisfies ExportedHandler<Cloudflare.ProcessorEnv>;
