import {
  concatBytes,
  decodeMessage,
  DecodeError,
  DEFAULT_MAX_COMPRESSED_BYTES,
  disambiguateReport,
  assertNoDoctypeOrEntity,
  type DecodedReport,
  unwrapPayload,
} from '../ingest/decode';
import {
  parseAggregateReport,
  parseFailureReport,
  parseTlsRptReport,
} from '../ingest/parse';
import type { ObservedSource } from '../enrichment/observed-source';
import { writeTlsRptReport } from '../features/tls/report-writer';
import { MalformedInput } from '../shared/errors';
import { correlationFromR2Key, createLogger } from '../shared/logging';
import type { IngestMessage, ParseWarning } from '../shared/types';
import type { AnalyticsWriter } from './analytics';
import { PermanentQueueFailure } from './queue-consumer';
import {
  type ReportDatabase,
  writeAggregateReport,
  writeFailureReport,
} from './report-writer';
import {
  type RollupBudget,
  type RollupWriteResult,
  writeReportRollups,
} from './report-rollup';
import {
  type TriageDatabase,
  type TriageKind,
  recordTriage,
  recordResolvedTriage,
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
      let rawMessageBytes: Uint8Array | null = null;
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
            message:
              message.reportTypeHint === 'dmarc-failure'
                ? minimizedFailureTriageMessage(message)
                : message,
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
        rawMessageBytes = await readBoundedArchive(
          archived.body,
          options.maxRawBytes ?? DEFAULT_MAX_COMPRESSED_BYTES,
        );
        const decoded = await decodeMessage(rawMessageBytes, {
          maxDecompressedBytes: options.maxDecompressedBytes,
        });
        decodedReports = decoded.reports;
      }
      const detectedFailureIndex = decodedReports.findIndex(
        (report) => report.reportType === 'dmarc-failure',
      );
      const hintedFailureMissingChild =
        message.reportTypeHint === 'dmarc-failure' && detectedFailureIndex < 0;
      const failureChildMissingDetail =
        'The message was marked as a failure report but no failure report child was decoded.';
      const failureSensitiveIndex =
        detectedFailureIndex >= 0
          ? detectedFailureIndex
          : message.reportTypeHint === 'dmarc-failure'
            ? 0
            : null;
      const privacyScopedMessage =
        failureSensitiveIndex === null
          ? message
          : minimizedFailureTriageMessage(message);
      const indexedReports = [
        ...decodedReports.entries(),
      ] as readonly (readonly [number, DecodedReport])[];
      const reportsToProcess: readonly (readonly [number, DecodedReport])[] =
        detectedFailureIndex >= 0
          ? [
              ...indexedReports.filter(
                ([, report]) => report.reportType === 'dmarc-failure',
              ),
              ...indexedReports.filter(
                ([, report]) => report.reportType !== 'dmarc-failure',
              ),
            ]
          : indexedReports;
      let permanentFailure: PermanentQueueFailure | null =
        hintedFailureMissingChild
          ? new PermanentQueueFailure(
              'failure-child-missing',
              failureChildMissingDetail,
            )
          : null;
      let failureRejected = false;
      let failureReceiptDuplicate = false;
      for (const [attachmentIndex, decodedReport] of reportsToProcess) {
        const attachment = decodedReport.attachment;
        const isFailureTriage = failureSensitiveIndex !== null;
        const triage = (
          kind: TriageKind,
          errorCode: string,
          errorDetail: string,
        ): Promise<void> =>
          recordTriage(options.triage, {
            message: privacyScopedMessage,
            kind,
            detectedReportType: decodedReport.reportType,
            attachmentIndex,
            attachmentFilename: isFailureTriage
              ? null
              : (attachment?.filename ?? null),
            attachmentContentType: isFailureTriage
              ? null
              : (attachment?.mimeType ?? null),
            errorCode,
            errorDetail,
            attempts,
            observedAt: now().toISOString(),
          });
        const recordDuplicateReference = (): Promise<void> =>
          recordResolvedTriage(options.triage, {
            message: privacyScopedMessage,
            kind: 'duplicate',
            detectedReportType: decodedReport.reportType,
            attachmentIndex,
            attachmentFilename: null,
            attachmentContentType: null,
            errorCode: 'duplicate-report',
            errorDetail:
              'The report content was already stored; this raw receipt remains referenced for expiry.',
            attempts,
            observedAt: now().toISOString(),
          });
        if (hintedFailureMissingChild) {
          await triage(
            'malformed',
            'failure-child-missing',
            failureChildMissingDetail,
          );
          continue;
        }
        if (failureRejected && decodedReport.reportType !== 'dmarc-failure') {
          await triage(
            'malformed',
            'failure-sibling-withheld',
            'The sibling was not stored because the failure report in the same message was malformed.',
          );
          continue;
        }
        if (
          failureReceiptDuplicate &&
          decodedReport.reportType === 'unknown' &&
          (attachment?.mimeType.toLowerCase() === 'message/rfc822' ||
            attachment?.mimeType.toLowerCase() === 'text/rfc822-headers')
        ) {
          await recordDuplicateReference();
          await resolveClassifiedTriage(options.triage, {
            tenantId: message.tenantId,
            r2Key: message.r2Key,
            attachmentIndex,
            resolvedAt: now().toISOString(),
          });
          continue;
        }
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
          if (decodedReport.reportType === 'dmarc-failure') {
            failureRejected = true;
          }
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
          if (decodedReport.reportType === 'dmarc-failure') {
            failureRejected = true;
          }
          continue;
        }
        if (decodedReport.reportType === 'dmarc-failure') {
          const failureBytes =
            attachment?.mimeType.toLowerCase() === 'message/feedback-report'
              ? (rawMessageBytes ?? decodedReport.payload.bytes)
              : decodedReport.payload.bytes;
          try {
            assertNoDoctypeOrEntity(failureBytes);
          } catch (error: unknown) {
            if (!(error instanceof DecodeError)) throw error;
            await triage('malformed', error.code, error.message);
            permanentFailure ??= new PermanentQueueFailure(
              error.code,
              error.message,
            );
            failureRejected = true;
            continue;
          }
          const parsed = await parseFailureReport(failureBytes);
          if (!parsed.ok || parsed.data === null) {
            const detail = failureParseDetail(parsed.error, parsed.warnings);
            await triage('malformed', 'failure-parse-failed', detail);
            permanentFailure ??= new PermanentQueueFailure(
              'failure-parse-failed',
              detail,
            );
            failureRejected = true;
            continue;
          }

          let result: Awaited<ReturnType<typeof writeFailureReport>>;
          try {
            result = await writeFailureReport(options.reports, {
              tenantId: message.tenantId,
              r2Key: message.r2Key,
              receivedAt: message.receivedAt,
              rawSize: message.rawSize,
              sha256: message.sha256,
              envelopeFrom: privacyScopedMessage.envelopeFrom,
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
            failureRejected = true;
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
          if (result.status === 'duplicate') {
            await recordDuplicateReference();
            failureReceiptDuplicate = true;
          }
          logger.info(
            'storage-write-complete',
            correlationFromR2Key(message.r2Key),
            {
              reportType: 'dmarc-failure',
              outcome: result.status,
              itemCount: 1,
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
              envelopeFrom: privacyScopedMessage.envelopeFrom,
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
            envelopeFrom: privacyScopedMessage.envelopeFrom,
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

function minimizedFailureTriageMessage(message: IngestMessage): IngestMessage {
  return {
    ...message,
    envelopeFrom: addressDomain(message.envelopeFrom),
    envelopeTo: addressDomain(message.envelopeTo),
    messageId: null,
  };
}

function addressDomain(value: string): string {
  const normalized = value.trim().toLowerCase();
  const separator = normalized.lastIndexOf('@');
  const domain = (separator >= 0 ? normalized.slice(separator + 1) : normalized)
    .replace(/\.$/u, '')
    .trim();
  return domain.length > 0 && !/[\s@<>]/u.test(domain)
    ? domain
    : 'unknown.invalid';
}

function failureParseDetail(
  error: string | null,
  warnings: readonly ParseWarning[],
): string {
  void error;
  const summaries = warnings.slice(0, 12).map((item) => {
    const code = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(item.code)
      ? item.code
      : 'invalid-parser-warning';
    const path =
      item.path !== null &&
      /^message\/feedback-report\/[a-z0-9/-]+$/u.test(item.path)
        ? ` (${item.path})`
        : '';
    return `${code}${path}`;
  });
  return summaries.length === 0
    ? 'Failure report parsing failed.'
    : `Failure report parsing failed; warnings: ${summaries.join(', ')}.`;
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
