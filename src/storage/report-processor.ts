import {
  concatBytes,
  decodeMessage,
  DecodeError,
  DEFAULT_MAX_COMPRESSED_BYTES,
  disambiguateReport,
  type DecodedReport,
  unwrapPayload,
} from '../ingest/decode';
import { parseAggregateReport, parseTlsRptReport } from '../ingest/parse';
import type { ObservedSource } from '../enrichment/observed-source';
import { writeTlsRptReport } from '../features/tls/report-writer';
import { MalformedInput } from '../shared/errors';
import { correlationFromR2Key, createLogger } from '../shared/logging';
import type { IngestMessage } from '../shared/types';
import type { AnalyticsWriter } from './analytics';
import { PermanentQueueFailure } from './queue-consumer';
import { type ReportDatabase, writeAggregateReport } from './report-writer';
import {
  type RollupBudget,
  type RollupWriteResult,
  writeReportRollups,
} from './report-rollup';
import {
  type TriageDatabase,
  type TriageKind,
  recordTriage,
  resolveClassifiedTriage,
} from './triage';

export interface ArchiveReader {
  get(
    key: string,
  ): Promise<{ readonly body: ReadableStream<Uint8Array> } | null>;
}

export interface ArchivedReportProcessorOptions {
  readonly archive: ArchiveReader;
  readonly reports: ReportDatabase;
  readonly triage: TriageDatabase;
  readonly analytics: AnalyticsWriter;
  readonly rollupBudgetFactory: () => RollupBudget;
  readonly maxDecompressedBytes: number;
  readonly maxRawBytes?: number;
  readonly enrichSource?: (source: ObservedSource) => Promise<void>;
  readonly now?: () => Date;
  readonly logger?: ReturnType<typeof createLogger>;
}

const MAX_ENRICHED_SOURCES_PER_MESSAGE = 100;

export function createArchivedReportProcessor(
  options: ArchivedReportProcessorOptions,
) {
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? createLogger('processor');
  return {
    async process(message: IngestMessage, attempts: number): Promise<void> {
      const rollupBudget = options.rollupBudgetFactory();
      const sourceIps = new Set<string>();
      const archived = await options.archive.get(message.r2Key);
      if (archived === null) {
        throw new PermanentQueueFailure(
          'archive-missing',
          'the archived payload does not exist',
        );
      }
      let decodedReports: readonly DecodedReport[];
      if (isDirectArchiveKey(message.r2Key)) {
        try {
          decodedReports = await decodeDirectArchive(
            archived.body,
            message.r2Key,
            options.maxRawBytes ?? DEFAULT_MAX_COMPRESSED_BYTES,
            options.maxDecompressedBytes,
          );
        } catch (error: unknown) {
          if (!(error instanceof DecodeError)) throw error;
          await recordTriage(options.triage, {
            message,
            kind: 'malformed',
            detectedReportType: message.reportTypeHint,
            attachmentIndex: 0,
            attachmentFilename: null,
            attachmentContentType: null,
            errorCode: error.code,
            errorDetail: error.message,
            attempts,
            observedAt: now().toISOString(),
          });
          throw new PermanentQueueFailure(error.code, error.message);
        }
      } else {
        const decoded = await decodeMessage(archived.body, {
          maxDecompressedBytes: options.maxDecompressedBytes,
        });
        decodedReports = decoded.reports;
      }
      let permanentFailure: PermanentQueueFailure | null = null;
      for (const [attachmentIndex, decodedReport] of decodedReports.entries()) {
        const attachment = decodedReport.attachment;
        const triage = (
          kind: TriageKind,
          errorCode: string,
          errorDetail: string,
        ): Promise<void> =>
          recordTriage(options.triage, {
            message,
            kind,
            detectedReportType: decodedReport.reportType,
            attachmentIndex,
            attachmentFilename: attachment?.filename ?? null,
            attachmentContentType: attachment?.mimeType ?? null,
            errorCode,
            errorDetail,
            attempts,
            observedAt: now().toISOString(),
          });
        if (decodedReport.error !== null) {
          await triage(
            'malformed',
            decodedReport.error.code,
            decodedReport.error.message,
          );
          permanentFailure ??= new PermanentQueueFailure(
            decodedReport.error.code,
            decodedReport.error.message,
          );
          continue;
        }
        if (
          decodedReport.payload === null ||
          (decodedReport.reportType === 'unknown' &&
            !(
              message.reportTypeHint === 'tlsrpt' &&
              decodedReport.payload.format === 'json'
            ))
        ) {
          await triage(
            'unknown',
            'unclassified-payload',
            'payload format was not recognised',
          );
          continue;
        }
        if (
          decodedReport.reportType === 'tlsrpt' ||
          (message.reportTypeHint === 'tlsrpt' &&
            decodedReport.payload.format === 'json')
        ) {
          const parsed = parseTlsRptReport(decodedReport.payload.bytes);
          if (!parsed.ok || parsed.data === null) {
            await triage(
              'malformed',
              'tlsrpt-parse-failed',
              parsed.error ?? 'TLS-RPT report parsing failed',
            );
            permanentFailure ??= new PermanentQueueFailure(
              'tlsrpt-parse-failed',
              parsed.error ?? 'TLS-RPT report parsing failed',
            );
            continue;
          }

          let result: Awaited<ReturnType<typeof writeTlsRptReport>>;
          try {
            result = await writeTlsRptReport(options.reports, {
              tenantId: message.tenantId,
              r2Key: message.r2Key,
              receivedAt: message.receivedAt,
              rawSize: message.rawSize,
              sha256: message.sha256,
              envelopeFrom: message.envelopeFrom,
              warnings: parsed.warnings,
              report: parsed.data,
            });
          } catch (error: unknown) {
            if (!(error instanceof MalformedInput)) throw error;
            await triage('malformed', error.code, error.message);
            permanentFailure ??= new PermanentQueueFailure(
              error.code,
              error.message,
            );
            continue;
          }
          if (result.status === 'unmonitored') {
            await triage(
              'unmonitored',
              'unmonitored-domain',
              `policy domain ${result.policyDomain} is not monitored`,
            );
            continue;
          }
          logger.info(
            'storage-write-complete',
            correlationFromR2Key(message.r2Key),
            {
              reportType: 'tlsrpt',
              outcome: result.status,
              itemCount: result.failureDetailCount,
            },
          );
          await resolveClassifiedTriage(options.triage, {
            tenantId: message.tenantId,
            r2Key: message.r2Key,
            attachmentIndex,
            resolvedAt: now().toISOString(),
          });
          continue;
        }

        if (decodedReport.reportType !== 'dmarc-aggregate') {
          await triage(
            'unsupported',
            'parser-unavailable',
            'the detected report type has no storage parser yet',
          );
          permanentFailure ??= new PermanentQueueFailure(
            'parser-unavailable',
            'the detected report type has no storage parser yet',
          );
          continue;
        }

        const parsed = parseAggregateReport(decodedReport.payload.bytes);
        if (!parsed.ok || parsed.data === null) {
          await triage(
            'malformed',
            'aggregate-parse-failed',
            parsed.error ?? 'aggregate report parsing failed',
          );
          permanentFailure ??= new PermanentQueueFailure(
            'aggregate-parse-failed',
            parsed.error ?? 'aggregate report parsing failed',
          );
          continue;
        }

        let result: Awaited<ReturnType<typeof writeAggregateReport>>;
        try {
          result = await writeAggregateReport(options.reports, {
            tenantId: message.tenantId,
            r2Key: message.r2Key,
            receivedAt: message.receivedAt,
            schemaGeneration: parsed.schemaGeneration,
            rawSize: message.rawSize,
            sha256: message.sha256,
            envelopeFrom: message.envelopeFrom,
            warnings: parsed.warnings,
            report: parsed.data,
          });
        } catch (error: unknown) {
          if (!(error instanceof MalformedInput)) throw error;
          await triage('malformed', error.code, error.message);
          permanentFailure ??= new PermanentQueueFailure(
            error.code,
            error.message,
          );
          continue;
        }
        if (result.status === 'unmonitored') {
          await triage(
            'unmonitored',
            'unmonitored-domain',
            `policy domain ${result.policyDomain} is not monitored`,
          );
          continue;
        }
        logger.info(
          'storage-write-complete',
          correlationFromR2Key(message.r2Key),
          {
            reportType: 'dmarc-aggregate',
            outcome: result.status,
            itemCount: result.detailRowCount,
          },
        );
        await resolveClassifiedTriage(options.triage, {
          tenantId: message.tenantId,
          r2Key: message.r2Key,
          attachmentIndex,
          resolvedAt: now().toISOString(),
        });
        if (result.status === 'stored') {
          const rollup = await writeReportRollups(
            options.analytics,
            result.rollups,
            rollupBudget,
          );
          for (const issue of rollupTriageIssues(rollup)) {
            await triage(issue.kind, issue.errorCode, issue.errorDetail);
          }
        }
        for (const { row } of parsed.data.records) {
          if (row.sourceIp !== null) sourceIps.add(row.sourceIp);
        }
      }
      if (options.enrichSource !== undefined) {
        const selectedSources = [...sourceIps].slice(
          0,
          MAX_ENRICHED_SOURCES_PER_MESSAGE,
        );
        for (const ip of selectedSources) {
          try {
            await options.enrichSource({
              tenantId: message.tenantId,
              ip,
              observedAt: message.receivedAt,
            });
          } catch (error: unknown) {
            logger.error(
              'operation-failed',
              correlationFromR2Key(message.r2Key),
              error,
              {
                reportType: 'dmarc-aggregate',
                outcome: 'unavailable',
                dependency: 'd1',
              },
            );
          }
        }
        if (sourceIps.size > selectedSources.length) {
          logger.warn('operation-failed', correlationFromR2Key(message.r2Key), {
            reportType: 'dmarc-aggregate',
            outcome: 'unavailable',
            itemCount: sourceIps.size - selectedSources.length,
          });
        }
      }
      if (permanentFailure !== null) throw permanentFailure;
    },
  };
}

async function decodeDirectArchive(
  body: ReadableStream<Uint8Array>,
  r2Key: string,
  maxRawBytes: number,
  maxDecompressedBytes: number,
): Promise<readonly DecodedReport[]> {
  const bytes = await readBoundedArchive(body, maxRawBytes);
  const filename = r2Key.split('/').at(-1) ?? null;
  const payloads = await unwrapPayload(bytes, {
    filename,
    maxDecompressedBytes,
  });
  return payloads.map((payload) => ({
    reportType: disambiguateReport({
      bytes: payload.bytes,
      filename: payload.diagnostics.filename,
    }).reportType,
    payload,
    attachment: null,
    error: null,
  }));
}

function isDirectArchiveKey(r2Key: string): boolean {
  return /\.(?:gz|zip|xml|json)$/u.test(r2Key);
}

async function readBoundedArchive(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        throw new DecodeError(
          `archived input exceeds ${String(maxBytes)} bytes`,
          'compressed-size-exceeded',
        );
      }
      chunks.push(new Uint8Array(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks);
}

export function rollupTriageIssues(
  result: Pick<RollupWriteResult, 'failed' | 'overflow'>,
): readonly {
  kind: Extract<TriageKind, 'rollup-failed' | 'rollup-overflow'>;
  errorCode: string;
  errorDetail: string;
}[] {
  const issues: {
    kind: Extract<TriageKind, 'rollup-failed' | 'rollup-overflow'>;
    errorCode: string;
    errorDetail: string;
  }[] = [];
  if (result.failed > 0) {
    issues.push({
      kind: 'rollup-failed',
      errorCode: 'rollup-write-failed',
      errorDetail: `${String(result.failed)} rollup points failed to write`,
    });
  }
  if (result.overflow > 0) {
    issues.push({
      kind: 'rollup-overflow',
      errorCode: 'rollup-cap-exceeded',
      errorDetail: `${String(result.overflow)} rollup points require reprocessing`,
    });
  }
  return issues;
}
