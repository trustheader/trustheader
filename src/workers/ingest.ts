import {
  archiveRaw,
  createArchiveKeyGenerator,
  type ArchiveBucket,
  type ArchiveKeyInput,
  type FixedLengthStreamFactory,
} from '../storage/archive';
import {
  isRecipientWithinReportingDomain,
  isValidEnvelopeAddress,
} from '../ingest/addressing';
import { createLogger, createOperationContext } from '../shared/logging';
import type { IngestMessage } from '../shared/types';

export type { IngestMessage, ReportType } from '../shared/types';

interface IngestEmail {
  from: string;
  to: string;
  headers: Headers;
  raw: ReadableStream<Uint8Array>;
  rawSize: number;
  setReject?: (reason: string) => void;
  forward?: (recipient: string) => Promise<unknown>;
}

interface IngestEnvironment {
  ARCHIVE: ArchiveBucket;
  INGEST_QUEUE: {
    send(message: IngestMessage): Promise<unknown>;
  };
  REPORTING_DOMAIN?: string;
  OUT_OF_SCOPE_MAIL_DISPOSITION?: string;
  OUT_OF_SCOPE_MAIL_FORWARD_TO?: string;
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
      const reportingDomain = env.REPORTING_DOMAIN;
      if (reportingDomain === undefined || reportingDomain.trim() === '') {
        const error = new Error(
          'REPORTING_DOMAIN is required for email ingest',
        );
        logger.error('operation-failed', context, error, {
          reportType: 'unknown',
          outcome: 'unavailable',
        });
        throw error;
      }

      if (!isRecipientWithinReportingDomain(message.to, reportingDomain)) {
        try {
          const disposition = resolveOutOfScopeDisposition(
            env.OUT_OF_SCOPE_MAIL_DISPOSITION,
          );
          logger.info('request-received', context, {
            reportType: 'unknown',
            outcome: 'rejected',
            itemCount: 1,
          });
          logger.warn('request-rejected', context, {
            reportType: 'unknown',
            outcome: 'rejected',
            itemCount: 1,
            mailDisposition: disposition,
          });
          if (disposition === 'drop') return;
          if (disposition === 'reject') {
            if (message.setReject === undefined) {
              throw new Error('Email runtime did not provide setReject()');
            }
            message.setReject('recipient is outside the reporting domain');
            return;
          }

          const fallback = env.OUT_OF_SCOPE_MAIL_FORWARD_TO?.trim();
          if (
            fallback === undefined ||
            fallback === '' ||
            !isValidEnvelopeAddress(fallback)
          ) {
            throw new Error(
              'OUT_OF_SCOPE_MAIL_FORWARD_TO must be a valid envelope recipient when forwarding out-of-scope mail',
            );
          }
          if (message.forward === undefined) {
            throw new Error('Email runtime did not provide forward()');
          }
          await message.forward(fallback);
          return;
        } catch (error) {
          logger.error('operation-failed', context, error, {
            reportType: 'unknown',
            outcome: 'unavailable',
          });
          throw error;
        }
      }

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

type OutOfScopeMailDisposition = 'reject' | 'drop' | 'forward';

function resolveOutOfScopeDisposition(
  value: string | undefined,
): OutOfScopeMailDisposition {
  const normalized = value?.trim().toLowerCase() ?? 'reject';
  if (
    normalized === 'reject' ||
    normalized === 'drop' ||
    normalized === 'forward'
  ) {
    return normalized;
  }
  throw new Error(
    'OUT_OF_SCOPE_MAIL_DISPOSITION must be reject, drop, or forward',
  );
}

export default createIngestHandler() satisfies ExportedHandler<Cloudflare.IngestEnv>;
