import type { ExternalDependency } from "../shared/errors";
import type { IngestMessage } from "../shared/types";

export const RECEIPT_EVENT_RETENTION_DAYS = 90;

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
  deleteBefore(cutoff: string): Promise<number>;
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
    async deleteBefore(cutoff) {
      const result = await database
        .prepare(
          `DELETE FROM ingest_receipt_event AS receipt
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
           RETURNING id`,
        )
        .bind(requiredTimestamp(cutoff, "receipt retention cutoff"))
        .all<{ id: number }>();
      return result.results.length;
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
