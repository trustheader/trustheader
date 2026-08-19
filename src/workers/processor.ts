import { createCachedResolver } from '../assessment/cache';
import { lookupAsn, refreshAsnIndex } from '../enrichment/asn-index';
import { enrichObservedSource } from '../enrichment/observed-source';
import { refreshPublicSuffixIndex } from '../assessment/checks/dmarc/public-suffix';
import { createResolver } from '../shared/resolver';
import { createArchivedReportProcessor } from '../storage/report-processor';
import {
  type DeadLetterEnvelope,
  type DeadLetterSink,
  processDeadLetterBatch,
  processQueueBatch,
} from '../storage/queue-consumer';
import { createD1ReportDatabase } from '../storage/report-writer';
import { createRollupBudget } from '../storage/report-rollup';
import {
  createD1ObservedSourceDatabase,
  createObservedSourceEnrichmentSink,
} from '../storage/observed-source';
import { createD1TriageDatabase, recordTriage } from '../storage/triage';
import { TenantCoordinator as TenantCoordinatorBase } from '../coordination/tenant-coordinator';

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
      if (firstFailure !== undefined) {
        throw firstFailure instanceof Error
          ? firstFailure
          : new Error('Scheduled processor work failed.');
      }
    },
    async queue(
      batch: MessageBatch,
      env: Cloudflare.ProcessorEnv,
    ): Promise<void> {
      const triage = createD1TriageDatabase(env.DB);
      if (batch.queue.endsWith('-dlq')) {
        await processDeadLetterBatch(
          batch,
          {
            record: (message) => recordDeadLetter(triage, message),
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
      await processQueueBatch(
        batch,
        createArchivedReportProcessor({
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
                  resolver,
                }),
              cache: env.CACHE,
              sink: enrichmentSink,
            });
          },
        }),
        deadLetter,
        { retryDelaySeconds: 30 },
      );
    },
  };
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
  dataset: 'iptoasn' | 'public-suffix-list',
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
