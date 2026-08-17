import {
  archiveRaw,
  createArchiveKeyGenerator,
  type ArchiveBucket,
  type ArchiveKeyInput,
  type FixedLengthStreamFactory,
} from '../storage/archive';
import { createLogger, createOperationContext } from '../shared/logging';
import type { IngestMessage } from '../shared/types';

export type { IngestMessage, ReportType } from '../shared/types';

interface IngestEmail {
  from: string;
  to: string;
  headers: Headers;
  raw: ReadableStream<Uint8Array>;
  rawSize: number;
}

interface IngestEnvironment {
  ARCHIVE: ArchiveBucket;
  INGEST_QUEUE: {
    send(message: IngestMessage): Promise<unknown>;
  };
  DEFAULT_TENANT_ID: string;
}

export interface IngestHandlerOptions {
  now?: () => Date;
  keyGenerator?: (input: ArchiveKeyInput) => string;
  fixedLengthStreamFactory?: FixedLengthStreamFactory;
  logger?: ReturnType<typeof createLogger>;
}

const defaultLogger = createLogger('ingest');

export function createIngestHandler({
  now = () => new Date(),
  keyGenerator,
  fixedLengthStreamFactory,
  logger = defaultLogger,
}: IngestHandlerOptions = {}) {
  const resolvedKeyGenerator = keyGenerator ?? createArchiveKeyGenerator();

  return {
    async email(message: IngestEmail, env: IngestEnvironment): Promise<void> {
      const context = createOperationContext();
      const receivedAt = now().toISOString();
      logger.info('request-received', context, {
        reportType: 'unknown',
        outcome: 'accepted',
        itemCount: 1,
      });

      try {
        const archived = await archiveRaw({
          bucket: env.ARCHIVE,
          raw: message.raw,
          reportType: 'unknown',
          receivedAt,
          extension: 'eml',
          envelopeFrom: message.from,
          envelopeTo: message.to,
          messageId: message.headers.get('message-id'),
          rawSize: message.rawSize,
          keyGenerator: resolvedKeyGenerator,
          ...(fixedLengthStreamFactory === undefined
            ? {}
            : { fixedLengthStreamFactory }),
        });
        logger.info('archive-written', context, {
          reportType: 'unknown',
          outcome: 'accepted',
          itemCount: 1,
        });

        const ingestMessage: IngestMessage = {
          tenantId: env.DEFAULT_TENANT_ID,
          r2Key: archived.r2Key,
          reportTypeHint: 'unknown',
          envelopeFrom: message.from,
          envelopeTo: message.to,
          messageId: message.headers.get('message-id'),
          receivedAt,
          rawSize: message.rawSize,
          sha256: archived.sha256,
        };

        await env.INGEST_QUEUE.send(ingestMessage);
        logger.info('queue-enqueued', context, {
          reportType: 'unknown',
          outcome: 'accepted',
          itemCount: 1,
        });
      } catch (error) {
        logger.error('operation-failed', context, error, {
          reportType: 'unknown',
          outcome: 'unavailable',
        });
        throw error;
      }
    },
  };
}

export default createIngestHandler() satisfies ExportedHandler<Cloudflare.IngestEnv>;
