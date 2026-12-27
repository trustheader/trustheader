import type { IngestMessage } from "../../shared/types";
import type {
  ReceiptProvenance,
  ReconciliationCandidate,
  ReconciliationOwnershipResolver,
  ReconciliationReceiptStore,
  ReconciliationScreeningStore,
  ResolvedReconciliationReference,
} from "./retained";

interface ReconciliationRow {
  readonly tenant_id: string;
  readonly id: number;
  readonly r2_key: string;
  readonly report_type_hint: IngestMessage["reportTypeHint"];
  readonly envelope_from: string;
  readonly envelope_to: string;
  readonly message_id: string | null;
  readonly received_at: string;
  readonly raw_size: number;
  readonly sha256: string;
}

export interface D1RetainedReconciliationStore {
  readonly ownership: ReconciliationOwnershipResolver;
  readonly receipts: ReconciliationReceiptStore;
  readonly screening: ReconciliationScreeningStore;
  listCandidates(limit: number): Promise<readonly ReconciliationCandidate[]>;
  recordScreening(
    message: IngestMessage,
    targetType: "dmarc-failure" | "tlsrpt" | null,
    screenedAt: string,
  ): Promise<void>;
  /** Resolve only already-screened stale rows backed by exact tenant-local production evidence. */
  repairScreenedFailureEvidence(limit: number, repairedAt: string): Promise<number>;
}

export function createD1RetainedReconciliationStore(
  database: D1Database,
): D1RetainedReconciliationStore {
  const ownership: ReconciliationOwnershipResolver = {
    async resolveOwnedUnresolved(candidate): Promise<ResolvedReconciliationReference | null> {
      const row = await database
        .prepare(
          `SELECT tenant_id, id, r2_key, report_type_hint, envelope_from, envelope_to,
             message_id, received_at, raw_size, sha256
           FROM ingest_triage
           WHERE tenant_id = ? AND id = ?
             AND kind = 'unknown'
             AND error_code = 'unclassified-payload'
             AND reprocess_status != 'resolved'
             AND resolved_at IS NULL
             AND reconciliation_screened_at IS NULL`,
        )
        .bind(requiredTenant(candidate.tenantId), requiredId(candidate.triageId))
        .first<ReconciliationRow>();
      if (row === null) return null;

      const message = messageFromRow(row);
      const result = await database
        .prepare(
          `UPDATE ingest_triage
           SET envelope_from = ?, envelope_to = ?, message_id = NULL
           WHERE tenant_id = ? AND r2_key = ?
             AND EXISTS (
               SELECT 1 FROM ingest_triage AS owned
               WHERE owned.tenant_id = ? AND owned.id = ? AND owned.r2_key = ?
                 AND owned.kind = 'unknown'
                 AND owned.error_code = 'unclassified-payload'
                 AND owned.reprocess_status != 'resolved'
                 AND owned.resolved_at IS NULL
                 AND owned.reconciliation_screened_at IS NULL
             )
           RETURNING id`,
        )
        .bind(
          message.envelopeFrom,
          message.envelopeTo,
          message.tenantId,
          message.r2Key,
          message.tenantId,
          row.id,
          message.r2Key,
        )
        .all<{ readonly id: number }>();
      if (result.results.length < 1) return null;
      return { message, provenance: null };
    },
  };

  const receipts: ReconciliationReceiptStore = {
    async upsertPreservingFirst(message, provenance): Promise<void> {
      await database
        .prepare(
          `INSERT INTO ingest_receipt_event (
             tenant_id, r2_key, reporter_domain, received_at,
             diagnostics_provenance_category, ingest_origin
           ) VALUES (?, ?, ?, ?, ?, 'smtp')
           ON CONFLICT (tenant_id, r2_key) DO UPDATE SET
             diagnostics_provenance_category = CASE
               WHEN ingest_receipt_event.diagnostics_provenance_category = 'unavailable'
                 AND excluded.diagnostics_provenance_category != 'unavailable'
               THEN excluded.diagnostics_provenance_category
               ELSE ingest_receipt_event.diagnostics_provenance_category
             END,
             ingest_origin = CASE
               WHEN ingest_receipt_event.ingest_origin = 'unknown'
               THEN 'smtp'
               ELSE ingest_receipt_event.ingest_origin
             END`,
        )
        .bind(
          requiredTenant(message.tenantId),
          requiredKey(message.r2Key),
          addressDomain(message.envelopeFrom),
          requiredTimestamp(message.receivedAt),
          requiredProvenance(provenance),
        )
        .run();
    },

    async markParsedIfStoredPreservingFirst(message, observedAt): Promise<void> {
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
          requiredTimestamp(observedAt),
          requiredTenant(message.tenantId),
          requiredKey(message.r2Key),
        )
        .run();
    },
  };

  const screening: ReconciliationScreeningStore = {
    async recordResolved(candidate, message, target, screenedAt) {
      const attachmentIndexes = requiredAttachmentIndexes(target.attachmentIndexes);
      const targetIndexValues = attachmentIndexes.map(() => "(?)").join(", ");
      const tenantId = requiredTenant(candidate.tenantId);
      const r2Key = requiredKey(message.r2Key);
      const result = await database
        .prepare(
          `WITH target_index (attachment_index) AS (VALUES ${targetIndexValues}),
             owned_candidate AS (
               SELECT 1
               FROM ingest_triage
               WHERE tenant_id = ? AND id = ? AND r2_key = ?
                 AND kind = 'unknown'
                 AND error_code = 'unclassified-payload'
                 AND reconciliation_screened_at IS NULL
             )
           UPDATE ingest_triage
           SET reconciliation_screened_at = COALESCE(reconciliation_screened_at, ?),
               reconciliation_target_type = CASE
                 WHEN attachment_index IN (SELECT attachment_index FROM target_index)
                 THEN COALESCE(reconciliation_target_type, ?)
                 ELSE reconciliation_target_type
               END,
               reprocess_status = CASE
                 WHEN attachment_index IN (SELECT attachment_index FROM target_index)
                 THEN 'resolved'
                 ELSE reprocess_status
               END,
               resolved_at = CASE
                 WHEN attachment_index IN (SELECT attachment_index FROM target_index)
                 THEN COALESCE(resolved_at, ?)
                 ELSE resolved_at
               END
           WHERE tenant_id = ? AND r2_key = ?
             AND kind = 'unknown'
             AND error_code = 'unclassified-payload'
             AND reconciliation_screened_at IS NULL
             AND EXISTS (SELECT 1 FROM owned_candidate)
           RETURNING id`,
        )
        .bind(
          ...attachmentIndexes,
          tenantId,
          requiredId(candidate.triageId),
          r2Key,
          requiredTimestamp(screenedAt),
          requiredTargetType(target.targetType),
          requiredTimestamp(screenedAt),
          tenantId,
          r2Key,
        )
        .all<{ readonly id: number }>();
      if (result.results.length < 1) {
        throw new Error("resolved reconciliation screening did not update its owned payload");
      }
    },
  };

  async function recordScreening(
    message: IngestMessage,
    targetType: "dmarc-failure" | "tlsrpt" | null,
    screenedAt: string,
  ): Promise<void> {
    const result = await database
      .prepare(
        `UPDATE ingest_triage
         SET reconciliation_screened_at = COALESCE(reconciliation_screened_at, ?),
             reconciliation_target_type = COALESCE(reconciliation_target_type, ?)
         WHERE tenant_id = ? AND r2_key = ?
           AND kind = 'unknown'
           AND error_code = 'unclassified-payload'
           AND reprocess_status != 'resolved'
           AND resolved_at IS NULL
         RETURNING id`,
      )
      .bind(
        requiredTimestamp(screenedAt),
        targetType,
        requiredTenant(message.tenantId),
        requiredKey(message.r2Key),
      )
      .all<{ readonly id: number }>();
    if (result.results.length < 1) {
      throw new Error("terminal reconciliation screening did not update an active candidate");
    }
  }

  return {
    ownership,
    receipts,
    screening,
    async repairScreenedFailureEvidence(limit, repairedAt) {
      const safeLimit = requiredLimit(limit);
      const safeRepairedAt = requiredTimestamp(repairedAt);
      const eligible = await database
        .prepare(
          `SELECT stale.tenant_id, stale.r2_key
           FROM ingest_triage AS stale
           WHERE stale.kind = 'unknown'
             AND stale.error_code = 'unclassified-payload'
             AND stale.reprocess_status != 'resolved'
             AND stale.resolved_at IS NULL
             AND stale.reconciliation_screened_at IS NOT NULL
             AND stale.reconciliation_target_type IS NULL
             AND EXISTS (
               SELECT 1
               FROM ingest_receipt_event AS receipt
               WHERE receipt.tenant_id = stale.tenant_id
                 AND receipt.r2_key = stale.r2_key
             )
             AND NOT EXISTS (
               SELECT 1
               FROM failure_report_purge_tombstone AS purge
               WHERE purge.tenant_id = stale.tenant_id
                 AND purge.r2_key = stale.r2_key
             )
             AND NOT EXISTS (
               SELECT 1
               FROM ingest_triage AS classified
               WHERE classified.tenant_id = stale.tenant_id
                 AND classified.r2_key = stale.r2_key
                 AND classified.reconciliation_target_type IS NOT NULL
             )
             AND EXISTS (
               SELECT 1
               FROM ingest_triage AS evidence
               WHERE evidence.tenant_id = stale.tenant_id
                 AND evidence.r2_key = stale.r2_key
                 AND evidence.detected_report_type = 'dmarc-failure'
                 AND julianday(evidence.first_seen_at) <= julianday(stale.reconciliation_screened_at)
                 AND (
                   (
                     evidence.kind = 'unmonitored'
                     AND evidence.error_code = 'unmonitored-domain'
                     AND evidence.reprocess_status != 'resolved'
                     AND evidence.resolved_at IS NULL
                   ) OR (
                     evidence.kind = 'duplicate'
                     AND evidence.error_code = 'duplicate-report'
                     AND evidence.reprocess_status = 'resolved'
                     AND evidence.resolved_at IS NOT NULL
                   )
                 )
             )
           GROUP BY stale.tenant_id, stale.r2_key
           ORDER BY MIN(stale.id)
           LIMIT ?`,
        )
        .bind(safeLimit)
        .all<{ readonly tenant_id: string; readonly r2_key: string }>();
      if (eligible.results.length === 0) return 0;

      let repaired = 0;
      for (const target of eligible.results) {
        const updated = await database
          .prepare(
            `UPDATE ingest_triage AS stale
             SET reconciliation_target_type = 'dmarc-failure',
                 reprocess_status = 'resolved',
                 resolved_at = COALESCE(resolved_at, ?)
             WHERE stale.tenant_id = ?
               AND stale.r2_key = ?
               AND stale.kind = 'unknown'
               AND stale.error_code = 'unclassified-payload'
               AND stale.reprocess_status != 'resolved'
               AND stale.resolved_at IS NULL
               AND stale.reconciliation_screened_at IS NOT NULL
               AND stale.reconciliation_target_type IS NULL
             RETURNING id`,
          )
          .bind(safeRepairedAt, target.tenant_id, target.r2_key)
          .all<{ readonly id: number }>();
        repaired += updated.results.length;
      }
      return repaired;
    },
    async listCandidates(limit) {
      const safeLimit = requiredLimit(limit);
      const result = await database
        .prepare(
          `SELECT tenant_id, MIN(id) AS triage_id
           FROM ingest_triage
           WHERE kind = 'unknown'
             AND error_code = 'unclassified-payload'
             AND reprocess_status != 'resolved'
             AND resolved_at IS NULL
             AND reconciliation_screened_at IS NULL
           GROUP BY tenant_id, r2_key
           ORDER BY MIN(id)
           LIMIT ?`,
        )
        .bind(safeLimit)
        .all<{ readonly tenant_id: string; readonly triage_id: number }>();
      return result.results.map((row) => ({
        tenantId: requiredTenant(row.tenant_id),
        triageId: requiredId(row.triage_id),
      }));
    },
    recordScreening,
  };
}

function messageFromRow(row: ReconciliationRow): IngestMessage {
  if (
    row.report_type_hint !== "unknown" &&
    row.report_type_hint !== "dmarc-aggregate" &&
    row.report_type_hint !== "dmarc-failure" &&
    row.report_type_hint !== "tlsrpt"
  ) {
    throw new Error("retained reconciliation report hint is invalid");
  }
  if (
    !Number.isSafeInteger(row.raw_size) ||
    row.raw_size < 0 ||
    !/^[a-f0-9]{64}$/u.test(row.sha256)
  ) {
    throw new Error("retained reconciliation metadata is invalid");
  }
  return {
    tenantId: requiredTenant(row.tenant_id),
    r2Key: requiredKey(row.r2_key),
    reportTypeHint: row.report_type_hint,
    envelopeFrom: addressDomain(row.envelope_from),
    envelopeTo: addressDomain(row.envelope_to),
    messageId: null,
    receivedAt: requiredTimestamp(row.received_at),
    rawSize: row.raw_size,
    sha256: row.sha256,
    ingestOrigin: "smtp",
  };
}

function addressDomain(value: string): string {
  const normalized = value.trim().toLowerCase();
  const separator = normalized.lastIndexOf("@");
  const domain = (separator >= 0 ? normalized.slice(separator + 1) : normalized)
    .replace(/\.$/u, "")
    .trim();
  return domain.length > 0 && !/[\s@<>]/u.test(domain) ? domain : "unknown.invalid";
}

function requiredTenant(value: string): string {
  const tenant = value.trim();
  if (tenant === "") throw new Error("reconciliation tenant is required");
  return tenant;
}

function requiredKey(value: string): string {
  const key = value.trim();
  if (!/^raw\/unknown\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9._-]+\.(?:eml|json)$/u.test(key)) {
    throw new Error("reconciliation archive key is outside retained raw unknown payloads");
  }
  return key;
}

function requiredTimestamp(value: string): string {
  if (!Number.isFinite(Date.parse(value))) throw new Error("reconciliation timestamp is invalid");
  return value;
}

function requiredId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("reconciliation id is invalid");
  return value;
}

function requiredLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new Error("reconciliation limit must be from 1 to 100");
  }
  return value;
}

function requiredAttachmentIndexes(values: readonly number[]): readonly number[] {
  const unique = [...new Set(values)];
  if (unique.length === 0 || unique.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw new Error("reconciliation target attachment indexes are invalid");
  }
  return unique;
}

function requiredTargetType(value: string): "dmarc-failure" | "tlsrpt" {
  if (value !== "dmarc-failure" && value !== "tlsrpt") {
    throw new Error("reconciliation target type is invalid");
  }
  return value;
}

function requiredProvenance(value: ReceiptProvenance): ReceiptProvenance {
  if (
    value !== "campaign-operator" &&
    value !== "structurally-invalid-non-report" &&
    value !== "standards-shaped-parser-routing-gap" &&
    value !== "unavailable"
  ) {
    throw new Error("reconciliation provenance is invalid");
  }
  return value;
}
