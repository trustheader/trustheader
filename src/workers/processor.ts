import { refreshAsnIndex } from '../enrichment/asn-index';
import { createArchivedReportProcessor } from '../storage/report-processor';
import {
  type DeadLetterEnvelope,
  type DeadLetterSink,
  processDeadLetterBatch,
  processQueueBatch,
} from '../storage/queue-consumer';
import { createD1ReportDatabase } from '../storage/report-writer';
import { createRollupBudget } from '../storage/report-rollup';
import { createD1TriageDatabase, recordTriage } from '../storage/triage';

export type { IngestMessage, ReportType } from '../shared/types';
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
      const result = await refreshAsnIndex({ bucket: env.REFERENCE_DATA });
      console.log(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: 'info',
          event: 'reference-data-refreshed',
          worker: 'processor',
          dataset: 'iptoasn',
          cron: controller.cron,
          ...result,
        }),
      );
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
      await processQueueBatch(
        batch,
        createArchivedReportProcessor({
          archive: env.ARCHIVE,
          reports: createD1ReportDatabase(env.DB),
          triage,
          analytics: env.ANALYTICS,
          rollupBudgetFactory: createRollupBudget,
          maxDecompressedBytes: requiredPositiveInteger(
            env.MAX_DECOMPRESSED_BYTES,
          ),
        }),
        deadLetter,
        { retryDelaySeconds: 30 },
      );
    },
  };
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

function requiredPositiveInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('MAX_DECOMPRESSED_BYTES must be a positive integer');
  }
  return parsed;
}

export default createProcessorHandler() satisfies ExportedHandler<Cloudflare.ProcessorEnv>;
