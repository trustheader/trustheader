import { ReceiptIngestBudget } from "../../ingest/budget";
import {
  concatBytes,
  DecodeError,
  decodeMessage,
  disambiguateReport,
  type ReportType,
  unwrapPayload,
} from "../../ingest/decode";
import type { IngestMessage } from "../../shared/types";
import { type IngestMessageProcessor, PermanentQueueFailure } from "../../storage/queue-consumer";
import { createArchivedReportProcessor } from "../../storage/report-processor";
import { createRollupBudget } from "../../storage/report-rollup";
import { createD1ReportDatabase } from "../../storage/report-writer";
import { createD1TriageDatabase } from "../../storage/triage";
import { createD1RetainedReconciliationStore } from "./d1";
import {
  type ReconciliationProcessor,
  type ReconciliationSummary,
  reconcileRetainedBatch,
} from "./retained";

/** Temporarily attach this valid trigger alongside production's normal cron, then restore it. */
export const RETAINED_RECONCILIATION_CRON = "*/5 * * * *";
/** Keep sequential R2 reads and parser/storage work inside one scheduled invocation wall budget. */
export const RETAINED_RECONCILIATION_BATCH_ITEMS = 10;

export async function runRetainedReconciliation(
  env: Cloudflare.ProcessorEnv,
): Promise<ReconciliationSummary & { readonly repairedClassificationRows: number }> {
  const store = createD1RetainedReconciliationStore(env.DB);
  const maxRawBytes = requiredPositiveInteger(env.MAX_RAW_REPORT_BYTES, "MAX_RAW_REPORT_BYTES");
  const maxDecompressedBytes = requiredPositiveInteger(
    env.MAX_DECOMPRESSED_BYTES,
    "MAX_DECOMPRESSED_BYTES",
  );
  const productionProcessor = createArchivedReportProcessor({
    archive: env.ARCHIVE,
    reports: createD1ReportDatabase(env.DB),
    triage: createD1TriageDatabase(env.DB),
    analytics: env.ANALYTICS,
    rollupBudgetFactory: createRollupBudget,
    maxRawBytes,
    maxDecompressedBytes,
  });
  const processor = createTargetReconciliationProcessor({
    archive: env.ARCHIVE,
    productionProcessor,
    recordScreening: store.recordScreening,
    maxRawBytes,
    maxDecompressedBytes,
  });
  const repairedClassificationRows = await store.repairScreenedFailureEvidence(
    RETAINED_RECONCILIATION_BATCH_ITEMS,
    new Date().toISOString(),
  );
  const candidates = await store.listCandidates(RETAINED_RECONCILIATION_BATCH_ITEMS);
  const summary = await reconcileRetainedBatch(
    candidates,
    {
      ownership: store.ownership,
      receipts: store.receipts,
      processor,
      screening: store.screening,
    },
    { maxItems: RETAINED_RECONCILIATION_BATCH_ITEMS },
  );
  return { repairedClassificationRows, ...summary };
}

export function createTargetReconciliationProcessor(options: {
  readonly archive: R2Bucket;
  readonly productionProcessor: IngestMessageProcessor;
  readonly recordScreening: (
    message: IngestMessage,
    targetType: "dmarc-failure" | "tlsrpt" | null,
    screenedAt: string,
  ) => Promise<void>;
  readonly maxRawBytes: number;
  readonly maxDecompressedBytes: number;
}): ReconciliationProcessor {
  return {
    async process(message, attempts) {
      let archived: Awaited<ReturnType<R2Bucket["get"]>>;
      try {
        archived = await options.archive.get(message.r2Key);
      } catch (error: unknown) {
        throw new Error("retained reconciliation archive read is unavailable", { cause: error });
      }
      if (archived === null) {
        await options.recordScreening(message, null, new Date().toISOString());
        throw new PermanentQueueFailure(
          "archive-missing",
          "the retained reconciliation archive does not exist",
        );
      }
      let reports: readonly {
        readonly reportType: ReportType;
        readonly error: object | null;
      }[];
      try {
        const bytes = await readBoundedArchive(archived.body, options.maxRawBytes);
        const ingestBudget = new ReceiptIngestBudget();
        reports = message.r2Key.endsWith(".json")
          ? await classifyDirectArchive(
              bytes,
              message.r2Key,
              options.maxDecompressedBytes,
              ingestBudget,
            )
          : (
              await decodeMessage(bytes, {
                maxDecompressedBytes: options.maxDecompressedBytes,
                ingestBudget,
              })
            ).reports;
      } catch (error: unknown) {
        if (!(error instanceof DecodeError)) throw error;
        await options.recordScreening(message, null, new Date().toISOString());
        throw new PermanentQueueFailure(error.code, error.message);
      }
      const accepted = reports.filter((report) => report.error === null);
      const targetType = accepted.some((report) => report.reportType === "dmarc-failure")
        ? "dmarc-failure"
        : accepted.some((report) => report.reportType === "tlsrpt")
          ? "tlsrpt"
          : null;
      if (targetType === null) {
        await options.recordScreening(message, null, new Date().toISOString());
        throw new PermanentQueueFailure(
          "reconciliation-not-target",
          "the retained payload is not a TLS or failure-report reconciliation target",
        );
      }
      const attachmentIndexes = reports.flatMap((report, attachmentIndex) =>
        report.error === null && report.reportType === targetType ? [attachmentIndex] : [],
      );
      try {
        await options.productionProcessor.process(message, attempts);
      } catch (error: unknown) {
        if (error instanceof PermanentQueueFailure) {
          await options.recordScreening(message, targetType, new Date().toISOString());
        }
        throw error;
      }
      return { targetType, attachmentIndexes };
    },
  };
}

async function classifyDirectArchive(
  bytes: Uint8Array,
  r2Key: string,
  maxDecompressedBytes: number,
  ingestBudget: ReceiptIngestBudget,
): Promise<readonly { readonly reportType: ReportType; readonly error: null }[]> {
  const payloads = await unwrapPayload(bytes, {
    filename: r2Key.split("/").at(-1) ?? null,
    maxDecompressedBytes,
    ingestBudget,
  });
  return payloads.map((payload) => {
    ingestBudget.charge("parsedChildren");
    return {
      reportType: disambiguateReport({
        bytes: payload.bytes,
        filename: payload.diagnostics.filename,
      }).reportType,
      error: null,
    };
  });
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
          "compressed-size-exceeded",
        );
      }
      chunks.push(new Uint8Array(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks);
}

function requiredPositiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}
