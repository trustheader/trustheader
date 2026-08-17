import {
  correlationFromR2Key,
  createLogger,
  createOperationContext,
} from '../shared/logging';
import type { IngestMessage } from '../shared/types';

export interface IngestStore {
  /** The backing implementation must use the D1 report UNIQUE constraint. */
  store(message: IngestMessage): Promise<'stored' | 'duplicate'>;
}

export interface IngestBatch {
  readonly messages: readonly { body: unknown }[];
  ackAll(): void;
  retryAll(): void;
}

const defaultLogger = createLogger('processor');

/**
 * Processes serially to stay inside the runtime I/O cap. A failure retries the
 * entire batch; successful prior writes are safe to replay through D1 dedupe.
 */
export async function processIngestBatch(
  batch: IngestBatch,
  store: IngestStore,
  logger: ReturnType<typeof createLogger> = defaultLogger,
): Promise<void> {
  let currentContext = createOperationContext();
  let currentReportType: IngestMessage['reportTypeHint'] | undefined;

  try {
    for (const message of batch.messages) {
      if (!isIngestMessage(message.body)) {
        throw new Error('queue message did not match IngestMessage');
      }
      currentContext = correlationFromR2Key(message.body.r2Key);
      currentReportType = message.body.reportTypeHint;
      logger.info('queue-message-received', currentContext, {
        reportType: currentReportType,
        outcome: 'accepted',
        itemCount: 1,
      });
      const outcome = await store.store(message.body);
      logger.info('storage-write-complete', currentContext, {
        reportType: currentReportType,
        outcome,
        itemCount: 1,
      });
    }
    batch.ackAll();
  } catch (error) {
    logger.error('operation-failed', currentContext, error, {
      outcome: 'unavailable',
      ...(currentReportType === undefined
        ? {}
        : { reportType: currentReportType }),
    });
    batch.retryAll();
    throw error;
  }
}

function isIngestMessage(value: unknown): value is IngestMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const message = value as Record<string, unknown>;
  return (
    typeof message.tenantId === 'string' &&
    typeof message.r2Key === 'string' &&
    isReportType(message.reportTypeHint) &&
    typeof message.envelopeFrom === 'string' &&
    typeof message.envelopeTo === 'string' &&
    (typeof message.messageId === 'string' || message.messageId === null) &&
    typeof message.receivedAt === 'string' &&
    typeof message.rawSize === 'number' &&
    typeof message.sha256 === 'string'
  );
}

function isReportType(
  value: unknown,
): value is IngestMessage['reportTypeHint'] {
  return (
    value === 'dmarc-aggregate' ||
    value === 'dmarc-failure' ||
    value === 'tlsrpt' ||
    value === 'unknown'
  );
}

export function createProcessorHandler<Env>(
  createStore: (env: Env) => IngestStore,
  logger: ReturnType<typeof createLogger> = defaultLogger,
) {
  return {
    async queue(batch: IngestBatch, env: Env): Promise<void> {
      await processIngestBatch(batch, createStore(env), logger);
    },
  };
}
