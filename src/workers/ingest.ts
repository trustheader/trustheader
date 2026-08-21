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
  parseIngestRecipientIdentity,
} from '../ingest/addressing';
import {
  correlationFromR2Key,
  createLogger,
  createOperationContext,
} from '../shared/logging';
import type { IngestMessage } from '../shared/types';
import {
  createIngestTelemetry,
  INGEST_SPANS,
  type WorkerTracing,
} from '../observability';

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
  TELEMETRY_SUBJECT_KEY_SECRET?: string;
  TELEMETRY_SUBJECT_KEY_SECRET_STORE?: Pick<SecretsStoreSecret, 'get'>;
}

export interface IngestHandlerOptions {
  now?: () => Date;
  keyGenerator?: (input: ArchiveKeyInput) => string;
  fixedLengthStreamFactory?: FixedLengthStreamFactory;
  logger?: ReturnType<typeof createLogger>;
}

const defaultLogger = createLogger('ingest');

async function telemetrySubjectKeySecret(
  env: IngestEnvironment,
): Promise<string | undefined> {
  try {
    return await (env.TELEMETRY_SUBJECT_KEY_SECRET_STORE?.get() ??
      env.TELEMETRY_SUBJECT_KEY_SECRET);
  } catch {
    // Telemetry is enrichment: a Store outage must not lose an email from the
    // non-replayable handler. Omit the keyed dimensions until it recovers.
    return undefined;
  }
}

export function createIngestHandler({
  now = () => new Date(),
  keyGenerator,
  fixedLengthStreamFactory,
  logger = defaultLogger,
}: IngestHandlerOptions = {}) {
  const resolvedKeyGenerator = keyGenerator ?? createArchiveKeyGenerator();

  return {
    async email(
      message: IngestEmail,
      env: IngestEnvironment,
      executionContext?: { readonly tracing?: WorkerTracing },
    ): Promise<void> {
      const edgeContext = createOperationContext();
      const telemetry = createIngestTelemetry({
        ...(executionContext?.tracing === undefined
          ? {}
          : { tracing: executionContext.tracing }),
        subjectKeySecret: () => telemetrySubjectKeySecret(env),
      });
      const receivedAt = now().toISOString();
      const reportingDomain = env.REPORTING_DOMAIN;
      if (reportingDomain === undefined || reportingDomain.trim() === '') {
        const error = new Error(
          'REPORTING_DOMAIN is required for email ingest',
        );
        logger.error('operation-failed', edgeContext, error, {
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
          logger.info('request-received', edgeContext, {
            reportType: 'unknown',
            outcome: 'rejected',
            itemCount: 1,
          });
          logger.warn('request-rejected', edgeContext, {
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
          logger.error('operation-failed', edgeContext, error, {
            reportType: 'unknown',
            outcome: 'unavailable',
          });
          throw error;
        }
      }

      const plannedR2Key = resolvedKeyGenerator({
        reportType: 'unknown',
        receivedAt,
        extension: 'eml',
      });
      const context = correlationFromR2Key(plannedR2Key);
      logger.info('request-received', context, {
        reportType: 'unknown',
        outcome: 'accepted',
        itemCount: 1,
      });
      try {
        await telemetry.received({
          correlationId: context.correlationId,
          reportType: 'unknown',
          reporter: message.from,
          domain: message.to,
          worker: 'ingest',
        });
      } catch {
        // Receipt and queueing remain available when telemetry is unavailable.
      }

      try {
        await telemetry.withSpan(
          INGEST_SPANS.emailReceipt,
          {
            correlationId: context.correlationId,
            reportType: 'unknown',
            stage: 'email',
            worker: 'ingest',
          },
          async () => {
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
              keyGenerator: () => plannedR2Key,
              ...(fixedLengthStreamFactory === undefined
                ? {}
                : { fixedLengthStreamFactory }),
            });
            logger.info('archive-written', context, {
              reportType: 'unknown',
              outcome: 'accepted',
              itemCount: 1,
            });

            const recipientIdentity = parseIngestRecipientIdentity(
              message.to,
              reportingDomain,
            );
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
              ingestOrigin: 'smtp',
              ...(recipientIdentity === null ? {} : { recipientIdentity }),
            };

            await telemetry.withSpan(
              INGEST_SPANS.queuePublish,
              {
                correlationId: context.correlationId,
                reportType: 'unknown',
                stage: 'queue',
                reporter: message.from,
                domain: message.to,
                worker: 'ingest',
              },
              () => env.INGEST_QUEUE.send(ingestMessage),
            );
            logger.info('queue-enqueued', context, {
              reportType: 'unknown',
              outcome: 'accepted',
              itemCount: 1,
            });
          },
        );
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
