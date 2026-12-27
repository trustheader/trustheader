import { chunkArray, D1_IN_CLAUSE_CHUNK_SIZE } from "../api/d1-chunks";
import type { ExternalDependency } from "../shared/errors";
import type { IngestMessage } from "../shared/types";

export const RECEIPT_EVENT_RETENTION_DAYS = 90;
export const MAX_RECEIPT_EVENT_RETENTION_DELETES_PER_RUN = 500;
export const MAX_RECEIPT_EVENT_RETENTION_BATCHES_PER_RUN = 100;

export interface ReceiptEventDrainResult {
  readonly purged: number;
  readonly batches: number;
  readonly hasMore: boolean;
}

export interface ReceiptEventDatabase {
  recordReceived(message: IngestMessage): Promise<void>;
  recordParsedIfStored(message: IngestMessage, observedAt: string): Promise<void>;
  recordCompleted(message: IngestMessage, observedAt: string): Promise<void>;
  recordExternalDependencyFailure(
    message: IngestMessage,
    dependency: ExternalDependency,
    observedAt: string,
  ): Promise<void>;
  recordDeadLetter(message: IngestMessage, observedAt: string): Promise<void>;
  deleteBefore(cutoff: string, limit?: number): Promise<number>;
}

export function createD1ReceiptEventDatabase(database: D1Database): ReceiptEventDatabase {
  return {
    async recordReceived(message) {
      await database
        .prepare(
          `INSERT INTO ingest_receipt_event
            (tenant_id, r2_key, reporter_domain, received_at, ingest_origin)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, r2_key) DO NOTHING`,
        )
        .bind(
          required(message.tenantId, "receipt tenant"),
          required(message.r2Key, "receipt archive key"),
          reporterDomain(message.envelopeFrom, message.ingestOrigin),
          requiredTimestamp(message.receivedAt, "receipt time"),
          message.ingestOrigin ?? "smtp",
        )
        .run();
    },
    async recordParsedIfStored(message, observedAt) {
      await database
        .prepare(
          `UPDATE ingest_receipt_event
           SET parsed_at = COALESCE(parsed_at, ?)
           WHERE tenant_id = ? AND r2_key = ?
             AND EXISTS (
               SELECT 1 FROM report
               WHERE report.tenant_id = ingest_receipt_event.tenant_id
                 AND report.r2_key = ingest_receipt_event.r2_key
             )`,
        )
        .bind(
          requiredTimestamp(observedAt, "parsed time"),
          required(message.tenantId, "receipt tenant"),
          required(message.r2Key, "receipt archive key"),
        )
        .run();
    },
    async recordCompleted(message, observedAt) {
      await database
        .prepare(
          `UPDATE ingest_receipt_event
           SET completed_at = COALESCE(completed_at, ?)
           WHERE tenant_id = ? AND r2_key = ?`,
        )
        .bind(
          requiredTimestamp(observedAt, "completed time"),
          required(message.tenantId, "receipt tenant"),
          required(message.r2Key, "receipt archive key"),
        )
        .run();
    },
    async recordExternalDependencyFailure(message, dependency, observedAt) {
      await annotate(
        database,
        message,
        `external_dependency_failed_at = COALESCE(external_dependency_failed_at, ?),
         external_dependency = COALESCE(external_dependency, ?)`,
        [requiredTimestamp(observedAt, "dependency failure time"), dependency],
      );
    },
    async recordDeadLetter(message, observedAt) {
      const deadLetteredAt = requiredTimestamp(observedAt, "dead-letter time");
      await database
        .prepare(
          `INSERT INTO ingest_receipt_event
            (tenant_id, r2_key, reporter_domain, received_at, ingest_origin, dead_lettered_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, r2_key) DO UPDATE SET
             dead_lettered_at = COALESCE(ingest_receipt_event.dead_lettered_at, excluded.dead_lettered_at)`,
        )
        .bind(
          required(message.tenantId, "receipt tenant"),
          required(message.r2Key, "receipt archive key"),
          reporterDomain(message.envelopeFrom, message.ingestOrigin),
          requiredTimestamp(message.receivedAt, "receipt time"),
          message.ingestOrigin ?? "smtp",
          deadLetteredAt,
        )
        .run();
    },
    async deleteBefore(cutoff, limit = MAX_RECEIPT_EVENT_RETENTION_DELETES_PER_RUN) {
      const safeCutoff = requiredTimestamp(cutoff, "receipt retention cutoff");
      const safeLimit = boundedDeleteLimit(limit);
      const candidates = await database
        .prepare(
          `SELECT receipt.id
           FROM ingest_receipt_event AS receipt
           WHERE receipt.received_at < ?
             AND NOT EXISTS (
               SELECT 1
               FROM ingest_triage AS triage
               WHERE triage.tenant_id = receipt.tenant_id
                 AND triage.r2_key = receipt.r2_key
                 AND (
                   triage.kind IN ('unknown', 'malformed')
                   OR (triage.kind = 'duplicate' AND triage.error_code = 'duplicate-report')
                 )
             )
           ORDER BY receipt.received_at, receipt.id
           LIMIT ?`,
        )
        .bind(safeCutoff, safeLimit)
        .all<{ readonly id: number }>();
      const ids = candidates.results
        .map(({ id }) => id)
        .filter((id) => Number.isSafeInteger(id) && id > 0);
      if (ids.length === 0) return 0;
      let deleted = 0;
      for (const chunk of chunkArray(ids, D1_IN_CLAUSE_CHUNK_SIZE - 1)) {
        const result = await database
          .prepare(
            `DELETE FROM ingest_receipt_event AS receipt
             WHERE receipt.id IN (${chunk.map(() => "?").join(", ")})
               AND receipt.received_at < ?
               AND NOT EXISTS (
                 SELECT 1
                 FROM ingest_triage AS triage
                 WHERE triage.tenant_id = receipt.tenant_id
                   AND triage.r2_key = receipt.r2_key
                   AND (
                     triage.kind IN ('unknown', 'malformed')
                     OR (triage.kind = 'duplicate' AND triage.error_code = 'duplicate-report')
                   )
               )
             RETURNING id`,
          )
          .bind(...chunk, safeCutoff)
          .all<{ readonly id: number }>();
        deleted += result.results.length;
      }
      return deleted;
    },
  };
}

async function annotate(
  database: D1Database,
  message: IngestMessage,
  assignment: string,
  values: readonly unknown[],
): Promise<void> {
  const result = await database
    .prepare(
      `UPDATE ingest_receipt_event SET ${assignment}
       WHERE tenant_id = ? AND r2_key = ?
       RETURNING id`,
    )
    .bind(
      ...values,
      required(message.tenantId, "receipt tenant"),
      required(message.r2Key, "receipt archive key"),
    )
    .all<{ id: number }>();
  if (result.results.length === 0) {
    throw new Error("receipt event must exist before its processing outcome is recorded");
  }
}

function reporterDomain(value: string, ingestOrigin?: IngestMessage["ingestOrigin"]): string {
  let address = value.trim().toLowerCase();
  if (address.startsWith("<") && address.endsWith(">")) {
    address = address.slice(1, -1).trim();
  }
  if (address === "") {
    return ingestOrigin === "http-tlsrpt" ? "http-tlsrpt" : "null-reverse-path";
  }
  const at = address.lastIndexOf("@");
  const domain = (at >= 0 ? address.slice(at + 1) : address).trim();
  if (domain === "") {
    return ingestOrigin === "http-tlsrpt" ? "http-tlsrpt" : "invalid-reporter-domain";
  }
  return domain.length <= 253 ? domain : "invalid-reporter-domain";
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`${label} is required`);
  return normalized;
}

function requiredTimestamp(value: string, label: string): string {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} is invalid`);
  return value;
}

function boundedDeleteLimit(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_RECEIPT_EVENT_RETENTION_DELETES_PER_RUN
  ) {
    throw new Error("receipt retention limit is invalid");
  }
  return value;
}

function boundedBatchLimit(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_RECEIPT_EVENT_RETENTION_BATCHES_PER_RUN
  ) {
    throw new Error("receipt retention maxBatches must be a safe integer from 1 through 100");
  }
  return value;
}

export async function drainExpiredReceiptEvents(input: {
  readonly database: ReceiptEventDatabase;
  readonly now: Date;
  readonly limit?: number;
  readonly maxBatches?: number;
  readonly checkBudget?: () => void;
}): Promise<ReceiptEventDrainResult> {
  if (Number.isNaN(input.now.valueOf())) {
    throw new Error("receipt retention time is invalid");
  }
  const cutoff = new Date(
    input.now.getTime() - RECEIPT_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const batchSize = boundedDeleteLimit(input.limit ?? MAX_RECEIPT_EVENT_RETENTION_DELETES_PER_RUN);
  const maxBatches = boundedBatchLimit(
    input.maxBatches ?? MAX_RECEIPT_EVENT_RETENTION_BATCHES_PER_RUN,
  );
  let purged = 0;
  let batches = 0;
  let hasMore = false;
  do {
    input.checkBudget?.();
    const deleted = await input.database.deleteBefore(cutoff, batchSize);
    batches += 1;
    purged += deleted;
    hasMore = deleted === batchSize;
  } while (hasMore && batches < maxBatches);
  return { purged, batches, hasMore };
}
