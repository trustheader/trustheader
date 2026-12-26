import type { ObservedSource } from "../enrichment/observed-source";
import { writeTlsRptReport } from "../features/tls/report-writer";
import {
  createEmailRoutingReceiptAuthenticationEvidence,
  createOperatorUploadAuthenticationEvidence,
  type TrustedAuthenticationEvidence,
} from "../ingest/authenticity-provenance";
import {
  pushBenignParseWarning,
  ReceiptIngestBudget,
  ReceiptIngestBudgetError,
} from "../ingest/budget";
import {
  concatBytes,
  DEFAULT_MAX_COMPRESSED_BYTES,
  type DecodedReport,
  DecodeError,
  decodeMessage,
  disambiguateReport,
  isTlsRptMessage,
  isTlsRptReportPart,
  type MimeParseResult,
  unwrapPayload,
} from "../ingest/decode";
import { parseAggregateReport, parseFailureReport, parseTlsRptReport } from "../ingest/parse";
import {
  type ReportArcAuthenticationOptions,
  verifyReportArcAuthentication,
} from "../ingest/report-arc-authentication";
import { ExternalDependencyFailure, InternalFailure, MalformedInput } from "../shared/errors";
import { correlationFromR2Key, createLogger, type OperationContext } from "../shared/logging";
import type { Resolver } from "../shared/resolver";
import type { IngestMessage, ParseWarning, ReportType } from "../shared/types";
import { recordDmarcAggregateArrival } from "./aggregate-arrivals";
import type { AnalyticsWriter } from "./analytics";
import {
  closedFailureCode,
  isFailureSensitiveIngestMessage,
  PermanentQueueFailure,
  redactFailureSensitiveMessage,
} from "./queue-consumer";
import {
  type AuthenticityReplayDetailRow,
  type AuthenticityReplayReportMetadata,
  claimPendingAuthenticityReplay,
  finishAuthenticityReplay,
  isAuthenticityReplayClaimActive,
  releaseAuthenticityReplayClaim,
} from "./report-authenticity";
import {
  type RollupBudget,
  type RollupWriteResult,
  writeReportRollups,
  writeRollup,
} from "./report-rollup";
import { type ReportDatabase, writeAggregateReport, writeFailureReport } from "./report-writer";
import {
  recordResolvedDuplicateTriage,
  recordResolvedTriage,
  recordTriage,
  resolveClassifiedTriage,
  type TriageDatabase,
  type TriageKind,
} from "./triage";

export interface ArchiveReader {
  get(key: string): Promise<{ readonly body: ReadableStream<Uint8Array> } | null>;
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
  readonly observeSpoof?: (
    observations: readonly {
      readonly tenantId: string;
      readonly observationKey: string;
      readonly reportId: number;
      readonly sourceIp: string;
      readonly observedAt: string;
      readonly volume: number;
      readonly verdict: string;
      readonly policyDomain: string;
      readonly recipientDomain: string | null;
      readonly reporterOrg: string;
      readonly reportPeriodStart: string;
      readonly reportPeriodEnd: string;
    }[],
  ) => Promise<void>;
  readonly arcAuthenticationResolver?: Resolver;
  readonly arcOptions?: ReportArcAuthenticationOptions;
  readonly now?: () => Date;
  readonly logger?: ReturnType<typeof createLogger>;
  readonly telemetry?: ArchivedReportProcessorTelemetry;
}

export interface ArchivedReportProcessorTelemetry {
  parsed(message: IngestMessage, reportType: ReportType): Promise<void>;
  deduped(message: IngestMessage, reportType: ReportType): Promise<void>;
  unknown(message: IngestMessage): Promise<void>;
  failed(message: IngestMessage, stage: "decode" | "parse" | "storage"): Promise<void>;
}

const MAX_ENRICHED_SOURCES_PER_MESSAGE = 100;

export function createArchivedReportProcessor(options: ArchivedReportProcessorOptions) {
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? createLogger("processor");
  return {
    async process(
      message: IngestMessage,
      attempts: number,
      context?: OperationContext,
    ): Promise<void> {
      const correlation = context ?? correlationFromR2Key(message.r2Key);
      const rollupBudget = options.rollupBudgetFactory();
      const ingestBudget = new ReceiptIngestBudget();
      const enrichedSources = new Set<string>();
      const skippedSources = new Set<string>();
      let archived: Awaited<ReturnType<ArchiveReader["get"]>>;
      try {
        archived = await options.archive.get(message.r2Key);
      } catch (error: unknown) {
        throw new ExternalDependencyFailure(
          "the archived payload could not be read",
          "r2",
          "unavailable",
          { cause: error },
        );
      }
      if (archived === null) {
        throw new PermanentQueueFailure("archive-missing", "the archived payload does not exist");
      }
      let decodedReports: readonly DecodedReport[];
      let decodedMime: MimeParseResult | null = null;
      let rawMessageBytes: Uint8Array | null = null;
      try {
        if (isDirectArchiveKey(message.r2Key)) {
          decodedReports = await decodeDirectArchive(
            archived.body,
            message.r2Key,
            options.maxRawBytes ?? DEFAULT_MAX_COMPRESSED_BYTES,
            options.maxDecompressedBytes,
            ingestBudget,
          );
        } else {
          rawMessageBytes = await readBoundedArchive(
            archived.body,
            options.maxRawBytes ?? DEFAULT_MAX_COMPRESSED_BYTES,
          );
          const decoded = await decodeMessage(rawMessageBytes, {
            maxDecompressedBytes: options.maxDecompressedBytes,
            ingestBudget,
          });
          decodedMime = decoded.mime;
          decodedReports = decoded.reports;
        }
      } catch (error: unknown) {
        if (!(error instanceof DecodeError)) throw error;
        await safeTelemetry(() => options.telemetry?.failed(message, "decode"));
        const isFailureHint = isFailureSensitiveIngestMessage(message);
        const errorCode = isFailureHint ? closedFailureCode(error.code) : error.code;
        const errorDetail = isFailureHint ? errorCode : error.message;
        await recordTriage(options.triage, {
          message: isFailureHint ? redactFailureSensitiveMessage(message) : message,
          policyDomain: null,
          kind: "malformed",
          detectedReportType: message.reportTypeHint,
          attachmentIndex: 0,
          attachmentFilename: null,
          attachmentContentType: null,
          errorCode,
          errorDetail,
          attempts,
          observedAt: now().toISOString(),
        });
        throw new PermanentQueueFailure(errorCode, errorDetail, isFailureHint);
      }
      const detectedFailureIndex =
        message.ingestOrigin === "http-tlsrpt"
          ? -1
          : decodedReports.findIndex((report) => report.reportType === "dmarc-failure");
      const hintedFailureMissingChild =
        message.reportTypeHint === "dmarc-failure" && detectedFailureIndex < 0;
      const failureChildMissingDetail =
        "The message was marked as a failure report but no failure report child was decoded.";
      const failureSensitiveIndex =
        detectedFailureIndex >= 0
          ? detectedFailureIndex
          : message.reportTypeHint === "dmarc-failure"
            ? 0
            : null;
      const privacyScopedMessage =
        failureSensitiveIndex === null ? message : redactFailureSensitiveMessage(message);
      const indexedReports = [...decodedReports.entries()] as readonly (readonly [
        number,
        DecodedReport,
      ])[];
      const reportsToProcess: readonly (readonly [number, DecodedReport])[] =
        detectedFailureIndex >= 0
          ? [
              ...indexedReports.filter(([, report]) => report.reportType === "dmarc-failure"),
              ...indexedReports.filter(([, report]) => report.reportType !== "dmarc-failure"),
            ]
          : indexedReports;
      let permanentFailure: PermanentQueueFailure | null = hintedFailureMissingChild
        ? new PermanentQueueFailure("failure-child-missing", failureChildMissingDetail, true)
        : null;
      let permanentFailureStage: "parse" | "storage" = "parse";
      let failureRejected = false;
      let failureReceiptDuplicate = false;
      for (const [attachmentIndex, decodedReport] of reportsToProcess) {
        const attachment = decodedReport.attachment;
        // Mailed queue pointers intentionally carry an unknown hint. MIME metadata may select the
        // TLS parser only after magic-byte unwrapping; the parser still validates the JSON schema.
        const tlsRptParserHint =
          message.ingestOrigin === "http-tlsrpt" ||
          message.reportTypeHint === "tlsrpt" ||
          isTlsRptReportPart(attachment?.mimeType) ||
          (decodedMime !== null && isTlsRptMessage(decodedMime));
        const isFailureTriage = failureSensitiveIndex !== null;
        const triage = (
          kind: TriageKind,
          errorCode: string,
          errorDetail: string,
          policyDomain: string | null = null,
        ): Promise<void> =>
          recordTriage(options.triage, {
            message: privacyScopedMessage,
            policyDomain,
            kind,
            detectedReportType: decodedReport.reportType,
            attachmentIndex,
            attachmentFilename: isFailureTriage ? null : (attachment?.filename ?? null),
            attachmentContentType: isFailureTriage ? null : (attachment?.mimeType ?? null),
            errorCode: isFailureTriage ? closedFailureCode(errorCode) : errorCode,
            errorDetail:
              isFailureTriage && errorCode !== "failure-parse-failed"
                ? closedFailureCode(errorCode)
                : errorDetail,
            attempts,
            observedAt: now().toISOString(),
          });
        const recordDuplicateReference = (policyDomain: string | null = null): Promise<void> =>
          recordResolvedTriage(options.triage, {
            message: privacyScopedMessage,
            policyDomain,
            kind: "duplicate",
            detectedReportType: decodedReport.reportType,
            attachmentIndex,
            attachmentFilename: null,
            attachmentContentType: null,
            errorCode: "duplicate-report",
            errorDetail: isFailureTriage
              ? "duplicate-report"
              : "The report content was already stored; this raw receipt remains referenced for expiry.",
            attempts,
            observedAt: now().toISOString(),
          });
        if (hintedFailureMissingChild) {
          await triage("malformed", "failure-child-missing", failureChildMissingDetail);
          continue;
        }
        if (failureRejected && decodedReport.reportType !== "dmarc-failure") {
          await triage(
            "malformed",
            "failure-sibling-withheld",
            "The sibling was not stored because the failure report in the same message was malformed.",
          );
          continue;
        }
        if (
          failureReceiptDuplicate &&
          decodedReport.reportType === "unknown" &&
          (attachment?.mimeType.toLowerCase() === "message/rfc822" ||
            attachment?.mimeType.toLowerCase() === "text/rfc822-headers")
        ) {
          await safeTelemetry(() => options.telemetry?.unknown(message));
          await recordDuplicateReference();
          await resolveClassifiedTriage(options.triage, {
            tenantId: message.tenantId,
            r2Key: message.r2Key,
            attachmentIndex,
            resolvedAt: now().toISOString(),
          });
          continue;
        }
        if (
          detectedFailureIndex >= 0 &&
          !failureRejected &&
          decodedReport.reportType !== "dmarc-failure" &&
          decodedReport.error?.code === "doctype-or-entity" &&
          (attachment?.mimeType.toLowerCase() === "message/rfc822" ||
            attachment?.mimeType.toLowerCase() === "text/rfc822-headers")
        ) {
          // Part 3 of an ARF failure report is the original failing email (often HTML with
          // <!DOCTYPE html>) and is discarded by the failure parser rather than parsed as XML.
          await resolveClassifiedTriage(options.triage, {
            tenantId: message.tenantId,
            r2Key: message.r2Key,
            attachmentIndex,
            resolvedAt: now().toISOString(),
          });
          continue;
        }
        if (decodedReport.error !== null) {
          const errorCode = isFailureTriage
            ? closedFailureCode(decodedReport.error.code)
            : decodedReport.error.code;
          const errorDetail = isFailureTriage ? errorCode : decodedReport.error.message;
          await triage("malformed", errorCode, errorDetail);
          permanentFailure ??= new PermanentQueueFailure(errorCode, errorDetail, isFailureTriage);
          if (decodedReport.reportType === "dmarc-failure") {
            failureRejected = true;
          }
          continue;
        }
        // The generic classifier recognises fewer valid TLS variants than the TLS parser.
        // Only a successful schema parse may promote unclassified HTTPS JSON.
        let validatedTls: ReturnType<typeof parseTlsRptReport> | undefined;
        if (message.ingestOrigin === "http-tlsrpt" && decodedReport.reportType !== "tlsrpt") {
          if (decodedReport.reportType === "unknown" && decodedReport.payload?.format === "json") {
            try {
              validatedTls = parseTlsRptReport(decodedReport.payload.bytes, ingestBudget);
            } catch (error) {
              if (!(error instanceof ReceiptIngestBudgetError)) throw error;
            }
          }
          if (!validatedTls?.ok) {
            const detail = "HTTP TLS-RPT ingest accepts only TLS-RPT payloads.";
            await triage("malformed", "http-tlsrpt-non-tlsrpt-payload", detail);
            permanentFailure ??= new PermanentQueueFailure(
              "http-tlsrpt-non-tlsrpt-payload",
              detail,
            );
            continue;
          }
        }
        if (
          decodedReport.payload === null ||
          (decodedReport.reportType === "unknown" &&
            !(tlsRptParserHint && decodedReport.payload.format === "json"))
        ) {
          await triage("unknown", "unclassified-payload", "payload format was not recognised");
          if (decodedReport.reportType === "dmarc-failure") {
            failureRejected = true;
          }
          continue;
        }
        if (decodedReport.reportType === "dmarc-failure") {
          const failureBytes =
            attachment?.mimeType.toLowerCase() === "message/feedback-report"
              ? (rawMessageBytes ?? decodedReport.payload.bytes)
              : decodedReport.payload.bytes;
          let parsed: Awaited<ReturnType<typeof parseFailureReport>>;
          try {
            parsed = await parseFailureReport(failureBytes, ingestBudget);
          } catch (error: unknown) {
            if (!(error instanceof ReceiptIngestBudgetError)) throw error;
            const errorCode = closedFailureCode(error.code);
            await triage("malformed", errorCode, errorCode);
            permanentFailure ??= new PermanentQueueFailure(errorCode, errorCode, true);
            failureRejected = true;
            continue;
          }
          if (!parsed.ok || parsed.data === null) {
            const detail = failureParseDetail(parsed.warnings);
            await triage("malformed", "failure-parse-failed", detail);
            permanentFailure ??= new PermanentQueueFailure("failure-parse-failed", detail, true);
            failureRejected = true;
            continue;
          }
          const failurePolicyDomain = parsed.data.reportedDomain;
          await safeTelemetry(() => options.telemetry?.parsed(message, "dmarc-failure"));

          let result: Awaited<ReturnType<typeof writeFailureReport>>;
          try {
            result = await writeFailureReport(
              options.reports,
              {
                tenantId: message.tenantId,
                r2Key: message.r2Key,
                receivedAt: message.receivedAt,
                rawSize: message.rawSize,
                sha256: message.sha256,
                envelopeFrom: privacyScopedMessage.envelopeFrom,
                warnings: parsed.warnings,
                report: parsed.data,
              },
              { ingestBudget },
            );
          } catch (error: unknown) {
            if (!(error instanceof MalformedInput) && !(error instanceof ReceiptIngestBudgetError))
              throw error;
            const errorCode = closedFailureCode(error.code);
            await triage("malformed", errorCode, errorCode, failurePolicyDomain);
            if (permanentFailure === null) {
              permanentFailure = new PermanentQueueFailure(errorCode, errorCode, true);
              permanentFailureStage = "storage";
            }
            failureRejected = true;
            continue;
          }
          if (result.status === "unmonitored") {
            await triage(
              "unmonitored",
              "unmonitored-domain",
              `policy domain ${result.policyDomain} is not monitored`,
              result.policyDomain,
            );
            continue;
          }
          if (result.status === "duplicate") {
            await safeTelemetry(() => options.telemetry?.deduped(message, "dmarc-failure"));
            await recordDuplicateReference(failurePolicyDomain);
            failureReceiptDuplicate = true;
          }
          logger.info("storage-write-complete", correlation, {
            reportType: "dmarc-failure",
            outcome: result.status,
            itemCount: 1,
          });
          await resolveClassifiedTriage(options.triage, {
            tenantId: message.tenantId,
            r2Key: message.r2Key,
            attachmentIndex,
            resolvedAt: now().toISOString(),
          });
          continue;
        }
        if (
          decodedReport.reportType === "tlsrpt" ||
          (tlsRptParserHint && decodedReport.payload.format === "json")
        ) {
          let parsed: ReturnType<typeof parseTlsRptReport>;
          try {
            parsed = validatedTls ?? parseTlsRptReport(decodedReport.payload.bytes, ingestBudget);
          } catch (error: unknown) {
            if (!(error instanceof ReceiptIngestBudgetError)) throw error;
            await triage("malformed", error.code, error.message);
            permanentFailure ??= new PermanentQueueFailure(error.code, error.message);
            continue;
          }
          if (!parsed.ok || parsed.data === null) {
            await triage(
              "malformed",
              "tlsrpt-parse-failed",
              parsed.error ?? "TLS-RPT report parsing failed",
            );
            permanentFailure ??= new PermanentQueueFailure(
              "tlsrpt-parse-failed",
              parsed.error ?? "TLS-RPT report parsing failed",
            );
            continue;
          }
          const firstTlsPolicyDomain = parsed.data.policies[0]?.policy.policyDomain ?? null;
          const tlsPolicyDomain =
            firstTlsPolicyDomain !== null &&
            parsed.data.policies.every(({ policy }) => policy.policyDomain === firstTlsPolicyDomain)
              ? firstTlsPolicyDomain
              : null;
          await safeTelemetry(() => options.telemetry?.parsed(message, "tlsrpt"));

          let result: Awaited<ReturnType<typeof writeTlsRptReport>>;
          try {
            result = await writeTlsRptReport(
              options.reports,
              {
                tenantId: message.tenantId,
                r2Key: message.r2Key,
                receivedAt: message.receivedAt,
                rawSize: message.rawSize,
                sha256: message.sha256,
                envelopeFrom: privacyScopedMessage.envelopeFrom,
                warnings: parsed.warnings,
                report: parsed.data,
              },
              { ingestBudget },
            );
          } catch (error: unknown) {
            if (!(error instanceof MalformedInput) && !(error instanceof ReceiptIngestBudgetError))
              throw error;
            await triage("malformed", error.code, error.message, tlsPolicyDomain);
            if (permanentFailure === null) {
              permanentFailure = new PermanentQueueFailure(error.code, error.message);
              permanentFailureStage = "storage";
            }
            continue;
          }
          if (result.status === "unmonitored") {
            await triage(
              "unmonitored",
              "unmonitored-domain",
              `policy domain ${result.policyDomain} is not monitored`,
              result.policyDomain,
            );
            continue;
          }
          if (result.status === "duplicate") {
            await safeTelemetry(() => options.telemetry?.deduped(message, "tlsrpt"));
            await recordResolvedDuplicateTriage(options.triage, {
              message: privacyScopedMessage,
              policyDomain: tlsPolicyDomain,
              detectedReportType: "tlsrpt",
              attachmentIndex,
              attempts,
              observedAt: now().toISOString(),
            });
          }
          logger.info("storage-write-complete", correlation, {
            reportType: "tlsrpt",
            outcome: result.status,
            itemCount: result.failureDetailCount,
          });
          await resolveClassifiedTriage(options.triage, {
            tenantId: message.tenantId,
            r2Key: message.r2Key,
            attachmentIndex,
            resolvedAt: now().toISOString(),
          });
          continue;
        }

        if (decodedReport.reportType !== "dmarc-aggregate") {
          await triage(
            "unsupported",
            "parser-unavailable",
            "the detected report type has no storage parser yet",
          );
          permanentFailure ??= new PermanentQueueFailure(
            "parser-unavailable",
            "the detected report type has no storage parser yet",
          );
          continue;
        }

        let parsed: ReturnType<typeof parseAggregateReport>;
        try {
          parsed = parseAggregateReport(decodedReport.payload.bytes, ingestBudget);
        } catch (error: unknown) {
          if (!(error instanceof ReceiptIngestBudgetError)) throw error;
          await triage("malformed", error.code, error.message);
          permanentFailure ??= new PermanentQueueFailure(error.code, error.message);
          continue;
        }
        if (!parsed.ok || parsed.data === null) {
          await triage(
            "malformed",
            "aggregate-parse-failed",
            parsed.error ?? "aggregate report parsing failed",
          );
          permanentFailure ??= new PermanentQueueFailure(
            "aggregate-parse-failed",
            parsed.error ?? "aggregate report parsing failed",
          );
          continue;
        }
        const aggregatePolicyDomain = parsed.data.policyPublished.domain;
        const aggregateReporterEmail = parsed.data.reportMetadata.email;
        await safeTelemetry(() => options.telemetry?.parsed(message, "dmarc-aggregate"));
        const reportWarnings: ParseWarning[] = [...parsed.warnings];
        let authenticationEvidence: Promise<TrustedAuthenticationEvidence> | null = null;
        const resolveAuthenticationEvidence = (): Promise<TrustedAuthenticationEvidence> => {
          authenticationEvidence ??= resolveMessageAuthenticationEvidence(
            message,
            rawMessageBytes,
            aggregateReporterEmail,
            options.arcAuthenticationResolver,
            options.arcOptions,
            (arcWarning) => pushBenignParseWarning(ingestBudget, reportWarnings, arcWarning),
          );
          return authenticationEvidence;
        };

        let result: Awaited<ReturnType<typeof writeAggregateReport>>;
        try {
          result = await writeAggregateReport(
            options.reports,
            {
              tenantId: message.tenantId,
              r2Key: message.r2Key,
              receivedAt: message.receivedAt,
              schemaGeneration: parsed.schemaGeneration,
              rawSize: message.rawSize,
              sha256: message.sha256,
              envelopeFrom: privacyScopedMessage.envelopeFrom,
              resolveAuthenticationEvidence,
              authenticityAssessedAt: now().toISOString(),
              warnings: reportWarnings,
              report: parsed.data,
            },
            { ingestBudget },
          );
        } catch (error: unknown) {
          if (error instanceof InternalFailure) {
            await triage("processing-failure", error.code, error.message, aggregatePolicyDomain);
            if (permanentFailure === null) {
              permanentFailure = new PermanentQueueFailure(error.code, error.message);
              permanentFailureStage = "storage";
            }
            continue;
          }
          if (!(error instanceof MalformedInput) && !(error instanceof ReceiptIngestBudgetError))
            throw error;
          await triage("malformed", error.code, error.message, aggregatePolicyDomain);
          if (permanentFailure === null) {
            permanentFailure = new PermanentQueueFailure(error.code, error.message);
            permanentFailureStage = "storage";
          }
          continue;
        }
        if (result.status === "unmonitored") {
          await triage(
            "unmonitored",
            "unmonitored-domain",
            `policy domain ${result.policyDomain} is not monitored`,
            result.policyDomain,
          );
          continue;
        }
        await recordDmarcAggregateArrival(options.reports, {
          tenantId: message.tenantId,
          r2Key: message.r2Key,
          policyDomain: parsed.data.policyPublished.domain ?? "",
          receivedAt: message.receivedAt,
          parsedAt: now().toISOString(),
          ingestOrigin: message.ingestOrigin ?? "smtp",
          storageAdmission: result.status,
        });
        let completedReplay: {
          readonly report: AuthenticityReplayReportMetadata;
          readonly details: readonly AuthenticityReplayDetailRow[];
        } | null = null;
        if (result.status === "duplicate") {
          await safeTelemetry(() => options.telemetry?.deduped(message, "dmarc-aggregate"));
          await recordResolvedDuplicateTriage(options.triage, {
            message: privacyScopedMessage,
            policyDomain: aggregatePolicyDomain,
            detectedReportType: decodedReport.reportType,
            attachmentIndex,
            attempts,
            observedAt: now().toISOString(),
          });
          const replayClaim = await claimPendingAuthenticityReplay(
            options.reports,
            message.tenantId,
            result.reportId,
            now().toISOString(),
          );
          if (replayClaim !== null) {
            let analyticsWriteAttempted = false;
            try {
              const replayResult = await writeAuthenticityReplayRollups(
                options,
                message.tenantId,
                result.reportId,
                replayClaim,
                rollupBudget,
                () => {
                  analyticsWriteAttempted = true;
                },
              );
              const updatedAt = now().toISOString();
              const completed = replayResult.failed === 0 && replayResult.overflow === 0;
              await finishAuthenticityReplay(
                options.reports,
                message.tenantId,
                result.reportId,
                completed
                  ? {
                      state: "completed",
                      claimToken: replayClaim.claimToken,
                      updatedAt,
                    }
                  : {
                      state: "failed",
                      claimToken: replayClaim.claimToken,
                      failureDetail: authenticityReplayFailure(replayResult),
                      updatedAt,
                    },
              );
              if (completed) {
                completedReplay = {
                  report: replayClaim.report,
                  details: replayClaim.details,
                };
              }
              for (const issue of rollupTriageIssues(replayResult)) {
                await triage(
                  issue.kind,
                  issue.errorCode,
                  issue.errorDetail,
                  replayClaim.report.policyDomain,
                );
              }
            } catch (error: unknown) {
              await settleUnexpectedAuthenticityReplay(
                options.reports,
                message.tenantId,
                result.reportId,
                replayClaim.claimToken,
                analyticsWriteAttempted,
                error,
                now().toISOString(),
              );
              throw error;
            }
          }
        }
        logger.info("storage-write-complete", correlation, {
          reportType: "dmarc-aggregate",
          outcome: result.status,
          itemCount: result.detailRowCount,
        });
        await resolveClassifiedTriage(options.triage, {
          tenantId: message.tenantId,
          r2Key: message.r2Key,
          attachmentIndex,
          resolvedAt: now().toISOString(),
        });
        if (result.status === "stored" && result.includedInAnalytics) {
          const rollup = await writeReportRollups(options.analytics, result.rollups, rollupBudget);
          for (const issue of rollupTriageIssues(rollup)) {
            await triage(issue.kind, issue.errorCode, issue.errorDetail, aggregatePolicyDomain);
          }
        }
        const downstreamTarget =
          result.status === "stored" && result.includedInAnalytics
            ? {
                reportId: result.reportId,
                observedAt: message.receivedAt,
                policyDomain: aggregatePolicyDomain,
                reporterOrg: parsed.data.reportMetadata.orgName,
                periodStart: parsed.data.reportMetadata.dateRange.begin,
                periodEnd: parsed.data.reportMetadata.dateRange.end,
                records: parsed.data.records.map((record) => ({
                  sourceIp: record.row.sourceIp,
                  count: record.row.count,
                  dkimEvaluated: record.row.policyEvaluated.dkim,
                  spfEvaluated: record.row.policyEvaluated.spf,
                  envelopeTo: record.identifiers.envelopeTo,
                })),
              }
            : completedReplay !== null
              ? {
                  reportId: result.reportId,
                  observedAt: completedReplay.report.receivedAt,
                  policyDomain: completedReplay.report.policyDomain,
                  reporterOrg: completedReplay.report.reporterOrg,
                  periodStart: completedReplay.report.periodStart,
                  periodEnd: completedReplay.report.periodEnd,
                  records: completedReplay.details,
                }
              : null;
        if (downstreamTarget !== null && options.enrichSource !== undefined) {
          for (const record of downstreamTarget.records) {
            const ip = record.sourceIp;
            if (ip === null || enrichedSources.has(ip)) continue;
            if (enrichedSources.size >= MAX_ENRICHED_SOURCES_PER_MESSAGE) {
              skippedSources.add(ip);
              continue;
            }
            enrichedSources.add(ip);
            try {
              await options.enrichSource({
                tenantId: message.tenantId,
                ip,
                observedAt: downstreamTarget.observedAt,
              });
            } catch (error: unknown) {
              logger.error("operation-failed", correlation, error, {
                reportType: "dmarc-aggregate",
                outcome: "unavailable",
                dependency: "d1",
              });
            }
          }
        }
        if (downstreamTarget !== null && options.observeSpoof !== undefined) {
          const observations: Parameters<typeof options.observeSpoof>[0][number][] = [];
          const periodStart = reportPeriodTimestamp(downstreamTarget.periodStart);
          const periodEnd = reportPeriodTimestamp(downstreamTarget.periodEnd);
          for (const [recordIndex, record] of downstreamTarget.records.entries()) {
            const { sourceIp, count, dkimEvaluated, spfEvaluated } = record;
            if (
              sourceIp === null ||
              count === null ||
              count < 1 ||
              dkimEvaluated !== "fail" ||
              spfEvaluated !== "fail" ||
              downstreamTarget.policyDomain === null ||
              periodStart === null ||
              periodEnd === null
            ) {
              continue;
            }
            observations.push({
              tenantId: message.tenantId,
              observationKey: `${String(downstreamTarget.reportId)}:${String(recordIndex)}`,
              reportId: downstreamTarget.reportId,
              sourceIp,
              observedAt: downstreamTarget.observedAt,
              volume: count,
              verdict: "dkim-fail-spf-fail",
              policyDomain: downstreamTarget.policyDomain,
              recipientDomain: domainFromAddress(record.envelopeTo),
              reporterOrg: downstreamTarget.reporterOrg ?? "Unnamed reporter",
              reportPeriodStart: periodStart,
              reportPeriodEnd: periodEnd,
            });
          }
          if (observations.length > 0) {
            try {
              await options.observeSpoof(observations);
            } catch (error: unknown) {
              // Isolate malformed rows as before. Already committed chunks are idempotent.
              for (const observation of observations) {
                try {
                  if (observations.length === 1) throw error;
                  await options.observeSpoof([observation]);
                } catch (rowError: unknown) {
                  logger.error("operation-failed", correlation, rowError, {
                    reportType: "dmarc-aggregate",
                    outcome: "unavailable",
                    dependency: "d1",
                  });
                }
              }
            }
          }
        }
      }
      if (skippedSources.size > 0) {
        logger.warn("operation-failed", correlation, {
          reportType: "dmarc-aggregate",
          outcome: "unavailable",
          itemCount: skippedSources.size,
        });
      }
      if (permanentFailure !== null) {
        await safeTelemetry(() => options.telemetry?.failed(message, permanentFailureStage));
        if (failureSensitiveIndex !== null) {
          const code = closedFailureCode(permanentFailure.code);
          throw new PermanentQueueFailure(code, code, true);
        }
        throw permanentFailure;
      }
    },
  };
}

function reportPeriodTimestamp(value: number | null): string | null {
  if (value === null || !Number.isSafeInteger(value) || value < 0) return null;
  const milliseconds = value * 1000;
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}

function domainFromAddress(value: string | null): string | null {
  if (value === null) return null;
  const separator = value.lastIndexOf("@");
  const domain = (separator < 0 ? value : value.slice(separator + 1)).trim().toLowerCase();
  return domain === "" || domain.length > 253 ? null : domain;
}

async function resolveMessageAuthenticationEvidence(
  message: IngestMessage,
  rawMessageBytes: Uint8Array | null,
  reporterEmail: string | null,
  resolver?: Resolver,
  arcOptions?: ReportArcAuthenticationOptions,
  onWarning?: (warning: ParseWarning) => void,
): Promise<TrustedAuthenticationEvidence> {
  if (message.ingestOrigin === "operator-upload") {
    return createOperatorUploadAuthenticationEvidence(message.receivedAt);
  }
  const envelope = {
    envelopeFrom: message.envelopeFrom,
    envelopeTo: message.envelopeTo,
    messageId: message.messageId,
    receivedAt: message.receivedAt,
  };
  const reporterDomain = domainFromAddress(reporterEmail);
  if (resolver !== undefined && rawMessageBytes !== null && reporterDomain !== null) {
    const verified = await verifyReportArcAuthentication(
      rawMessageBytes,
      reporterDomain,
      message.receivedAt,
      resolver,
      arcOptions,
    );
    for (const warning of verified.warnings ?? []) {
      onWarning?.(warning);
    }
    return verified.evidence;
  }
  return createEmailRoutingReceiptAuthenticationEvidence(envelope);
}

async function safeTelemetry(operation: () => Promise<void> | undefined): Promise<void> {
  try {
    await operation();
  } catch {
    // Telemetry must never change report storage or retry behavior.
  }
}

async function decodeDirectArchive(
  body: ReadableStream<Uint8Array>,
  r2Key: string,
  maxRawBytes: number,
  maxDecompressedBytes: number,
  ingestBudget: ReceiptIngestBudget,
): Promise<readonly DecodedReport[]> {
  const bytes = await readBoundedArchive(body, maxRawBytes);
  const filename = r2Key.split("/").at(-1) ?? null;
  return decodeDirectArchiveBytes(bytes, filename, maxDecompressedBytes, ingestBudget);
}

/** Direct HTTPS and upload archives share the same hardened decode path. */
export async function decodeDirectArchiveBytes(
  bytes: Uint8Array,
  filename: string | null,
  maxDecompressedBytes: number,
  ingestBudget: ReceiptIngestBudget,
): Promise<readonly DecodedReport[]> {
  const payloads = await unwrapPayload(bytes, {
    filename,
    maxDecompressedBytes,
    ingestBudget,
  });
  const reports: DecodedReport[] = [];
  for (const payload of payloads) {
    ingestBudget.charge("parsedChildren");
    const reportType = disambiguateReport({
      bytes: payload.bytes,
      filename: payload.diagnostics.filename,
    }).reportType;
    reports.push({
      reportType,
      payload,
      attachment: null,
      error: null,
    });
  }
  return reports;
}

function isDirectArchiveKey(r2Key: string): boolean {
  return /\.(?:gz|zip|xml|json)$/u.test(r2Key);
}

function failureParseDetail(warnings: readonly ParseWarning[]): string {
  // The failure parser owns these codes. Neither paths nor input-derived text are retained.
  return (
    warnings
      .slice(0, 12)
      .map(({ code }) => code)
      .join(",") || "failure-parse-failed"
  );
}

async function readBoundedArchive(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  const reader = body.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        done = true;
        break;
      }
      total += next.value.byteLength;
      if (total > maxBytes) {
        throw new DecodeError(
          `archived input exceeds ${String(maxBytes)} bytes`,
          "compressed-size-exceeded",
        );
      }
      chunks.push(new Uint8Array(next.value));
    }
  } finally {
    if (!done) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  return concatBytes(chunks);
}

export function rollupTriageIssues(
  result: Pick<RollupWriteResult, "failed" | "overflow">,
): readonly {
  kind: Extract<TriageKind, "rollup-failed" | "rollup-overflow">;
  errorCode: string;
  errorDetail: string;
}[] {
  const issues: {
    kind: Extract<TriageKind, "rollup-failed" | "rollup-overflow">;
    errorCode: string;
    errorDetail: string;
  }[] = [];
  if (result.failed > 0) {
    issues.push({
      kind: "rollup-failed",
      errorCode: "rollup-write-failed",
      errorDetail: `${String(result.failed)} rollup points failed to write`,
    });
  }
  if (result.overflow > 0) {
    issues.push({
      kind: "rollup-overflow",
      errorCode: "rollup-cap-exceeded",
      errorDetail: `${String(result.overflow)} rollup points require reprocessing`,
    });
  }
  return issues;
}

function authenticityReplayFailure(result: RollupWriteResult): string {
  return `Authenticity replay wrote ${String(result.written)} of ${String(
    result.attempted,
  )} rollup points; ${String(result.failed)} failed and ${String(
    result.overflow,
  )} exceeded the per-message limit.`;
}

class AuthenticityReplayClaimLostError extends Error {
  constructor() {
    super("Authenticity replay claim was lost or cancelled.");
    this.name = "AuthenticityReplayClaimLostError";
  }
}

async function settleUnexpectedAuthenticityReplay(
  database: ReportDatabase,
  tenantId: string,
  reportId: number,
  claimToken: string,
  analyticsWriteAttempted: boolean,
  error: unknown,
  updatedAt: string,
): Promise<void> {
  if (error instanceof AuthenticityReplayClaimLostError) return;
  try {
    if (!analyticsWriteAttempted) {
      await releaseAuthenticityReplayClaim(database, tenantId, reportId, claimToken, updatedAt);
      return;
    }
    await finishAuthenticityReplay(database, tenantId, reportId, {
      state: "failed",
      claimToken,
      failureDetail:
        "Unexpected authenticity replay failure after an Analytics write attempt; replay stopped to prevent duplicate points.",
      updatedAt,
    });
  } catch {
    // D1 and Analytics Engine cannot transact. Preserve the in-flight claim
    // rather than rearming a set that may already contain appended points.
  }
}

async function writeAuthenticityReplayRollups(
  options: Pick<ArchivedReportProcessorOptions, "analytics" | "reports">,
  tenantId: string,
  reportId: number,
  claim: {
    readonly claimToken: string;
    readonly points: readonly import("./analytics").RollupPoint[];
  },
  budget: RollupBudget,
  markAnalyticsWriteAttempted: () => void,
): Promise<RollupWriteResult> {
  let written = 0;
  let failed = 0;
  let overflow = 0;
  for (const point of claim.points) {
    if (budget.remaining === 0) {
      overflow += 1;
      continue;
    }
    if (
      !(await isAuthenticityReplayClaimActive(
        options.reports,
        tenantId,
        reportId,
        claim.claimToken,
      ))
    ) {
      throw new AuthenticityReplayClaimLostError();
    }
    budget.remaining -= 1;
    markAnalyticsWriteAttempted();
    try {
      // D1 and Analytics Engine cannot share a transaction. The claim check
      // prevents writes after an observed cancellation, but exclusion can
      // still race the boundary between this check and the append-only write.
      await writeRollup(options.analytics, point);
      written += 1;
    } catch {
      failed += 1;
    }
  }
  return { attempted: claim.points.length, written, failed, overflow };
}
